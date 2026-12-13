import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

import { Plugin, Tool } from "@opencode/plugin/effect";
import { Cause, Clock, Effect, Exit, Schema, Scope } from "effect";
import { Base64 } from "effect/encoding";

import {
  captureStatus,
  captureTimeout,
  counter,
  createPending,
  findGitRoot,
  importCapture,
  invalidate,
  invalidateOwned,
  load,
  publish,
  recordState,
  releasePending,
  resolveTargetWorkdir,
  scopeFor,
} from "./capture.js";
import type { Baseline, Pending } from "./capture.js";
import { parseConfig } from "./config.js";
import { scopePattern } from "./scope.js";
import { extractGitCommits } from "./shell.js";
import { isJSONBoolean, isJSONString, isRecord } from "./types.js";
import type {
  CommitGuardConfig,
  GitCommitInvocation,
  JsonValue,
  ShellMode,
} from "./types.js";
import { validateGitCommits } from "./validator.js";

const { relative, resolve } = path;

type HookEvent = Parameters<Parameters<Plugin.Context["tool"]["hook"]>[1]>[0];

type BeforeEvent = Exclude<HookEvent, { status: string }>;

type AfterEvent = Extract<HookEvent, { status: string }>;

interface GuardState {
  ctx: Plugin.Context;
  clock: Clock.Clock;
  activationScope: Scope.Scope;
  config: CommitGuardConfig;
  generation: string;
  pending: Map<string, Pending>;
  recentExpired: Set<string>;
  preparing: Set<string>;
  lastSessionWorkdir: Map<string, string>;
  failures: Map<string, string>;
}

const isScopeClosed = (scope: Scope.Scope) => scope.state._tag === "Closed";

const taggedError = Schema.TaggedError;

const GuardErrorReason = Schema.Literals([
  "expired",
  "modified",
  "claim-mismatch",
  "ambiguous-target",
  "missing-baseline",
  "signing-config",
  "invalid-input",
  "commit-validation",
]);

class GuardError extends taggedError<GuardError>()("GuardError", {
  reason: GuardErrorReason,
  message: Schema.String,
}) {}

const CommitContextInput = Schema.Struct({
  refresh: Schema.optionalKey(Schema.Boolean),
  workdir: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Working directory of the Git repository relative to the session directory or absolute.",
    })
  ),
  directory: Schema.optionalKey(
    Schema.String.annotate({
      description: "Path to the Git repository checkout (alias for workdir).",
    })
  ),
});

const publicationGuidance =
  'Commit after the shell result reports "Frozen commit baseline"; otherwise call commit_context again with the same workdir before committing.';

const receiptGuidance =
  "RECEIPT_OK confirms only that the artifact was written, not that the baseline was published.";

const toToolError = (cause: unknown) => {
  let current = cause;

  while (Cause.isUnknownError(current)) {
    current = current.cause;
  }

  return current instanceof Tool.Error
    ? current
    : new Tool.Error({
        message:
          current instanceof Error
            ? current.message
            : "[commit-guard] Git commit validation failed.",
      });
};

const signingError = (setting: string) =>
  `[commit-guard] Git could not read ${setting} as valid. Repeating the capture will not fix it. Inspect with git config --show-origin --get-all ${setting}; fix the value without changing the intended signing policy, then call commit_context with refresh:true.`;

const baselineGuidance = (baseline: Baseline, config: CommitGuardConfig) => {
  if (baseline.gpgsign === "error" || baseline.signingkey === "error") {
    return signingError(
      baseline.gpgsign === "error" ? "commit.gpgsign" : "user.signingkey"
    );
  }

  const observed = [
    ...new Set(
      baseline.messages
        .map((message) => scopePattern.exec(message.split("\n")[0] ?? "")?.[1])
        .filter((scope) => scope !== undefined && scope.length <= 40)
    ),
  ].slice(0, 3);

  const examples =
    observed.length > 0
      ? `Observed scope examples (not an allowlist): ${observed.join(", ")}.\n`
      : "";

  const scopes =
    config.allowedScopes === undefined
      ? "No configured scope allowlist."
      : `Configured scope allowlist: ${config.allowedScopes.join(", ").slice(0, 512)}.`;

  const signoff =
    baseline.gpgsign === "true"
      ? "Add -s or --signoff."
      : "Signoff is not required; add it only if repository instructions require it.";

  return (
    `[commit-guard] Frozen commit baseline for ${baseline.directory.slice(0, 4096)}.\n` +
    `Use <scope>: <subject>${config.requireScope ? " (required)" : " (optional)"}; maximum line length: ${config.maxLineLength || "unlimited"}.\n` +
    `${scopes}\n${examples}Effective commit.gpgsign: ${baseline.gpgsign}. ${signoff}\n` +
    `user.signingkey: ${baseline.signingkey === null ? "unset" : "configured"}. Signoff is not a cryptographic signature.\n` +
    "A second commit_context call is optional.\nSet refresh:true after a branch switch, changed signing settings, or changed commit instructions."
  );
};

const captureInstructions = (attempt: Pending, status: string) =>
  `${status}Run this shell command immediately, unchanged, in the foreground with workdir ${attempt.workdir} (do not run it in the background). ` +
  `Do not wrap it or chain another command onto it. ${publicationGuidance} ${receiptGuidance}\n${attempt.command}`;

const rememberExpired = (state: GuardState, command: string) => {
  const trimmed = command.trim();
  state.recentExpired.delete(trimmed);
  state.recentExpired.add(trimmed);

  if (state.recentExpired.size > 64) {
    const oldest = state.recentExpired.values().next().value;

    if (oldest !== undefined) {
      state.recentExpired.delete(oldest);
    }
  }
};

const expiredCaptureError = () =>
  new GuardError({
    reason: "expired",
    message: `[commit-guard] This commit_context capture command expired after ${captureTimeout / 1000} seconds before it was claimed. Call commit_context right before committing and run the returned command immediately, unchanged, in the foreground.`,
  });

const sweep = Effect.fnUntraced(function* sweepPending(state: GuardState) {
  const now = yield* state.clock.currentTimeMillis;

  for (const attempt of [...state.pending.values()].slice(0, 32)) {
    if (state.pending.get(attempt.scope) !== attempt) {
      continue;
    }

    state.pending.delete(attempt.scope);

    if (attempt.claimed === undefined && now >= attempt.expires) {
      rememberExpired(state, attempt.command);
      yield* releasePending(attempt);
      yield* recordState(state.ctx, attempt, "expired");
      yield* invalidateOwned(state.ctx, attempt);
    } else {
      state.pending.set(attempt.scope, attempt);
    }
  }
});

const resolveCanonicalWorkdir = (
  sessionDirectory: string,
  workdir: JsonValue | undefined
) => {
  try {
    return realpathSync(
      isJSONString(workdir)
        ? resolve(sessionDirectory, workdir)
        : sessionDirectory
    );
  } catch {
    throw new GuardError({
      reason: "ambiguous-target",
      message:
        "[commit-guard] Cannot access the shell workdir. Supply an existing checkout directory and call commit_context there.",
    });
  }
};

const validateFields = (
  input: BeforeEvent["input"],
  fields: readonly string[],
  booleans: readonly string[]
) => {
  if (!isRecord(input)) {
    throw new GuardError({
      reason: "invalid-input",
      message:
        "[commit-guard] Cannot inspect non-object tool input. Supply literal command and workdir fields.",
    });
  }

  for (const field of fields) {
    if (input[field] !== undefined && !isJSONString(input[field])) {
      throw new GuardError({
        reason: "invalid-input",
        message: `[commit-guard] Invalid ${field}; expected a string.`,
      });
    }
  }

  for (const field of booleans) {
    if (input[field] !== undefined && !isJSONBoolean(input[field])) {
      throw new GuardError({
        reason: "invalid-input",
        message: `[commit-guard] Invalid ${field}; expected a boolean.`,
      });
    }
  }

  return input;
};

const prepareCapture = Effect.fnUntraced(function* prepare(
  state: GuardState,
  toolContext: Tool.Context,
  request: Record<string, JsonValue | undefined>,
  workdir: string,
  scope: string
) {
  const { ctx, pending, config } = state;
  const now = yield* state.clock.currentTimeMillis;
  const previous = pending.get(scope);

  if (previous !== undefined) {
    if (request.refresh !== true && previous.claimed !== undefined) {
      return {
        content: `Capture claimed; permission approval or execution is pending. Wait for its foreground shell result. ${publicationGuidance} ${receiptGuidance}`,
      };
    }

    if (request.refresh !== true && previous.workdir === workdir) {
      previous.expires = now + captureTimeout;

      return {
        content: captureInstructions(
          previous,
          "Capture still pending and unclaimed. "
        ),
      };
    }

    pending.delete(scope);
    yield* releasePending(previous);
    yield* recordState(
      ctx,
      previous,
      "failed",
      request.refresh === true
        ? "capture replaced by refresh"
        : "capture replaced by workdir change"
    );
    yield* invalidateOwned(ctx, previous);
  }

  if (request.refresh !== true) {
    const baseline = yield* load(ctx, scope);

    if (baseline !== undefined && baseline.directory === findGitRoot(workdir)) {
      return { content: baselineGuidance(baseline, config) };
    }
  }

  if (isScopeClosed(state.activationScope)) {
    return yield* Effect.fail(
      new GuardError({
        reason: "claim-mismatch",
        message: "[commit-guard] Plugin unloaded before capture preparation.",
      })
    );
  }

  const count = yield* invalidate(ctx, scope);

  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* handoffAndFinish() {
      if (isScopeClosed(state.activationScope)) {
        return yield* Effect.fail(
          new GuardError({
            reason: "claim-mismatch",
            message: "[commit-guard] Plugin unloaded before capture handoff.",
          })
        );
      }

      const attempt = yield* createPending(
        state.activationScope,
        scope,
        toolContext.sessionID,
        toolContext.agent,
        count,
        workdir,
        15,
        process.platform,
        now
      );

      pending.set(scope, attempt);

      return yield* restore(
        Effect.gen(function* finishPrepare() {
          const status =
            state.failures.get(scope) ?? (yield* captureStatus(ctx, scope));

          const recorded = yield* recordState(ctx, attempt, "prepared");

          if (
            !recorded ||
            isScopeClosed(state.activationScope) ||
            isScopeClosed(attempt.resourceScope) ||
            pending.get(scope) !== attempt
          ) {
            return yield* Effect.fail(
              new GuardError({
                reason: "claim-mismatch",
                message:
                  "[commit-guard] Capture preparation was superseded before completion. Call commit_context again.",
              })
            );
          }

          return { content: captureInstructions(attempt, status) };
        })
      ).pipe(
        Effect.onExit((exit) =>
          Exit.isFailure(exit)
            ? Effect.gen(function* rollbackPrepared() {
                if (pending.get(scope) === attempt) {
                  pending.delete(scope);
                }

                yield* invalidateOwned(ctx, attempt).pipe(
                  Effect.catchCause(() => Effect.void)
                );
              }).pipe(
                Effect.ensuring(
                  Scope.close(attempt.resourceScope, exit).pipe(
                    Effect.catchCause(() => Effect.void)
                  )
                )
              )
            : Effect.void
        )
      );
    })
  );
});

const runCommitContext = Effect.fnUntraced(function* context(
  state: GuardState,
  input: BeforeEvent["input"],
  toolContext: Tool.Context
) {
  yield* sweep(state);
  const { ctx } = state;

  if (ctx.location.workspaceID !== undefined) {
    return {
      content: "Commit context capture is unavailable for remote workspaces.",
    };
  }

  const request = yield* Effect.try({
    try: () => validateFields(input, ["workdir", "directory"], ["refresh"]),
    catch: (error) =>
      error instanceof GuardError
        ? error
        : new GuardError({
            reason: "invalid-input",
            message:
              error instanceof Error
                ? error.message
                : "[commit-guard] Invalid tool input.",
          }),
  });

  const session = yield* ctx.session.get({
    sessionID: toolContext.sessionID,
  });

  if (session.location.workspaceID !== ctx.location.workspaceID) {
    return {
      content: "Commit context capture is unavailable for remote workspaces.",
    };
  }

  const requestedDir = isJSONString(request.workdir)
    ? request.workdir
    : request.directory;

  const explicitDir = isJSONString(requestedDir) ? requestedDir : undefined;

  const sessionDirectory = session.location.directory ?? ctx.location.directory;

  let target = resolveTargetWorkdir(sessionDirectory, explicitDir);

  if (target.workdir === undefined && explicitDir === undefined) {
    const remembered = state.lastSessionWorkdir.get(toolContext.sessionID);

    if (
      remembered !== undefined &&
      existsSync(remembered) &&
      findGitRoot(remembered) !== undefined
    ) {
      target = { workdir: remembered };
    }
  }

  if (target.error !== undefined || target.workdir === undefined) {
    return {
      content: target.error ?? "Could not determine target Git repository.",
    };
  }

  const { workdir } = target;
  state.lastSessionWorkdir.set(toolContext.sessionID, workdir);
  const scope = scopeFor(ctx, toolContext.sessionID, state.config, workdir);

  if (state.preparing.has(scope)) {
    return {
      content:
        "A commit context capture is preparing for this session and checkout. Wait for its command, then follow its instructions.",
    };
  }

  state.preparing.add(scope);

  return yield* prepareCapture(
    state,
    toolContext,
    request,
    workdir,
    scope
  ).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        state.preparing.delete(scope);
      })
    )
  );
}, Effect.mapError(toToolError));

const claimMismatchReason = (
  event: BeforeEvent,
  input: Record<string, JsonValue | undefined>,
  attempt: Pending,
  sessionDirectory: string
) => {
  if (event.tool !== "shell") {
    return `tool "${event.tool}" is not "shell"`;
  }

  if (event.sessionID !== attempt.sessionID || event.agent !== attempt.agent) {
    return "session or agent does not match the original commit_context call";
  }

  if (input.background === true) {
    return "background: true is not allowed; run the capture in the foreground";
  }

  if (attempt.claimed !== undefined) {
    return "capture was already claimed";
  }

  let resolvedWorkdir: string | undefined;

  try {
    resolvedWorkdir = resolveCanonicalWorkdir(sessionDirectory, input.workdir);
  } catch {
    return `shell workdir is inaccessible; expected ${attempt.workdir}`;
  }

  if (resolvedWorkdir !== attempt.workdir) {
    return `resolved workdir ${resolvedWorkdir} does not match expected workdir ${attempt.workdir}`;
  }

  return null;
};

const claimCapture = Effect.fnUntraced(function* claim(
  state: GuardState,
  event: BeforeEvent,
  input: Record<string, JsonValue | undefined>,
  attempt: Pending
) {
  const now = yield* state.clock.currentTimeMillis;

  if (attempt.claimed === undefined && now >= attempt.expires) {
    state.pending.delete(attempt.scope);
    rememberExpired(state, attempt.command);
    yield* releasePending(attempt);
    yield* recordState(state.ctx, attempt, "expired");
    yield* invalidateOwned(state.ctx, attempt);
    yield* Effect.fail(expiredCaptureError());

    return;
  }

  const session = yield* state.ctx.session.get({
    sessionID: event.sessionID,
  });

  const sessionDirectory =
    session.location.directory ?? state.ctx.location.directory;

  const nowAfterSession = yield* state.clock.currentTimeMillis;

  if (
    isScopeClosed(state.activationScope) ||
    isScopeClosed(attempt.resourceScope) ||
    state.pending.get(attempt.scope) !== attempt
  ) {
    yield* Effect.fail(
      new GuardError({
        reason: "claim-mismatch",
        message:
          "[commit-guard] Capture is no longer active. Call commit_context with refresh: true.",
      })
    );

    return;
  }

  if (attempt.claimed === undefined && nowAfterSession >= attempt.expires) {
    state.pending.delete(attempt.scope);
    rememberExpired(state, attempt.command);
    yield* releasePending(attempt);
    yield* recordState(state.ctx, attempt, "expired");
    yield* invalidateOwned(state.ctx, attempt);
    yield* Effect.fail(expiredCaptureError());

    return;
  }

  const reason = claimMismatchReason(event, input, attempt, sessionDirectory);

  if (reason !== null) {
    yield* Effect.fail(
      new GuardError({
        reason: "claim-mismatch",
        message: `[commit-guard] Capture must use its exact foreground shell command in the original session and workdir (${reason}). Call commit_context with refresh: true.`,
      })
    );

    return;
  }

  attempt.claimed = { messageID: event.messageID, id: event.id };
  yield* recordState(state.ctx, attempt, "claimed");
});

const verifyBaselineAndValidate = Effect.fnUntraced(function* validate(
  state: GuardState,
  event: BeforeEvent,
  input: Record<string, JsonValue | undefined>,
  command: string,
  shellMode: ShellMode,
  invocations: readonly GitCommitInvocation[]
) {
  const { ctx, config } = state;

  if (ctx.location.workspaceID !== undefined) {
    return yield* Effect.fail(
      new GuardError({
        reason: "ambiguous-target",
        message:
          "[commit-guard] Remote workspace commits cannot use local commit context. Capture from a verified local checkout.",
      })
    );
  }

  const session = yield* ctx.session.get({ sessionID: event.sessionID });

  if (
    session.location.workspaceID !== ctx.location.workspaceID ||
    invocations.some((invocation) => invocation.targetError !== undefined)
  ) {
    return yield* Effect.fail(
      new GuardError({
        reason: "ambiguous-target",
        message:
          "[commit-guard] Commit target is ambiguous. Use a direct git commit without -C, Git directory/configuration flags, environment overrides, or cd wrappers. Set shell workdir to the captured checkout and call commit_context there.",
      })
    );
  }

  const sessionDirectory = session.location.directory ?? ctx.location.directory;

  const workdir = yield* Effect.try({
    try: () => resolveCanonicalWorkdir(sessionDirectory, input.workdir),
    catch: (error) =>
      error instanceof GuardError
        ? error
        : new GuardError({
            reason: "ambiguous-target",
            message:
              "[commit-guard] Cannot access the shell workdir. Supply an existing checkout directory and call commit_context there.",
          }),
  });

  const root = findGitRoot(workdir);

  const baseline = yield* load(
    ctx,
    scopeFor(ctx, event.sessionID, config, workdir)
  );

  if (
    baseline === undefined ||
    root === undefined ||
    baseline.directory !== root
  ) {
    const expected = root ?? workdir;
    const hint = JSON.stringify(relative(sessionDirectory, expected) || ".");

    return yield* Effect.fail(
      new GuardError({
        reason: "missing-baseline",
        message: `[commit-guard] No published baseline for ${expected}. Call commit_context({ workdir: ${hint} }), then run the returned command immediately, unchanged, in the foreground with that workdir (do not run it in the background). Do not wrap it or chain another command onto it. ${publicationGuidance} RECEIPT_OK alone is insufficient.`,
      })
    );
  }

  if (baseline.gpgsign === "error" || baseline.signingkey === "error") {
    return yield* Effect.fail(
      new GuardError({
        reason: "signing-config",
        message: signingError(
          baseline.gpgsign === "error" ? "commit.gpgsign" : "user.signingkey"
        ),
      })
    );
  }

  yield* Effect.try({
    try: () => {
      validateGitCommits(
        invocations,
        { ...config, enforceSignoff: baseline.gpgsign === "true" },
        command,
        shellMode
      );
    },
    catch: (error) =>
      new GuardError({
        reason: "commit-validation",
        message:
          error instanceof Error
            ? error.message
            : "[commit-guard] Git commit validation failed.",
      }),
  });

  return yield* Effect.void;
});

const isPwshTool = Effect.fnUntraced(function* detectPwsh(
  state: GuardState,
  event: BeforeEvent
) {
  const description = event.info?.description;

  if (isJSONString(description)) {
    return /using pwsh\./iu.test(description);
  }

  const tools = yield* state.ctx.tool
    .list()
    .pipe(Effect.orElseSucceed(() => []));

  const shellTool =
    tools.find((item) => item.id === event.tool) ??
    tools.find((item) => item.id === "shell");

  if (shellTool !== undefined && isJSONString(shellTool.description)) {
    return /using pwsh\./iu.test(shellTool.description);
  }

  return process.platform === "win32";
});

const handleBeforeExecute = Effect.fnUntraced(function* before(
  state: GuardState,
  event: BeforeEvent
) {
  yield* sweep(state);

  if (event.tool !== "shell" && event.tool !== "bash") {
    return;
  }

  const input = yield* Effect.try({
    try: () => validateFields(event.input, ["workdir"], ["background"]),
    catch: (error) =>
      error instanceof GuardError
        ? error
        : new GuardError({
            reason: "invalid-input",
            message:
              error instanceof Error
                ? error.message
                : "[commit-guard] Invalid tool input.",
          }),
  });

  if (!isJSONString(input.command)) {
    yield* Effect.fail(
      new GuardError({
        reason: "invalid-input",
        message:
          "[commit-guard] Invalid command; expected a literal command string.",
      })
    );

    return;
  }

  const { command } = input;

  const attempt = [...state.pending.values()].find(
    (item) => item.command === command
  );

  if (attempt !== undefined) {
    yield* claimCapture(state, event, input, attempt);

    return;
  }

  const trimmed = command.trim();

  const modified = [...state.pending.values()].find((item) => {
    const encodedPath = Base64.encode(item.artifactPath);
    const slashArtifact = item.artifactPath.replaceAll("\\", "/");
    const slashDirectory = item.directory.replaceAll("\\", "/");

    return (
      item.command.trim() === trimmed ||
      command.includes(item.command) ||
      command.includes(item.artifactPath) ||
      command.includes(slashArtifact) ||
      command.includes(item.directory) ||
      command.includes(slashDirectory) ||
      command.includes(encodedPath)
    );
  });

  if (modified !== undefined) {
    yield* Effect.fail(
      new GuardError({
        reason: "modified",
        message:
          "[commit-guard] Capture command was modified, wrapped, or chained. Run the exact command returned by commit_context unchanged in the foreground, or call commit_context({ refresh: true }).",
      })
    );

    return;
  }

  if (
    state.recentExpired.has(trimmed) ||
    [...state.recentExpired].some((expired) => command.includes(expired))
  ) {
    yield* Effect.fail(expiredCaptureError());

    return;
  }

  const shellMode = (yield* isPwshTool(state, event)) ? "pwsh" : "posix";

  const invocations = yield* Effect.try({
    try: () => extractGitCommits(command, { shell: shellMode }),
    catch: (error) =>
      new GuardError({
        reason: "commit-validation",
        message:
          error instanceof Error
            ? error.message
            : "[commit-guard] Git commit validation failed.",
      }),
  });

  if (
    invocations.length > 0 &&
    !invocations.every((invocation) => invocation.isHelp)
  ) {
    yield* verifyBaselineAndValidate(
      state,
      event,
      input,
      command,
      shellMode,
      invocations
    );
  }
}, Effect.mapError(toToolError));

const allowedMetadataKeys = new Set(["status", "exit", "truncated", "timeout"]);

const unexpectedMetadataKeys = (
  metadata: Record<string, JsonValue | undefined>
) => Object.keys(metadata).filter((key) => !allowedMetadataKeys.has(key));

const isVerifiedShellMetadata = (
  metadata: unknown
): metadata is {
  status: "completed";
  exit: 0;
  truncated: false;
  timeout?: false;
} =>
  isRecord(metadata) &&
  metadata.status === "completed" &&
  metadata.exit === 0 &&
  metadata.truncated === false &&
  (metadata.timeout === undefined || metadata.timeout === false) &&
  unexpectedMetadataKeys(metadata).length === 0;

const publishCapturedAttempt = Effect.fnUntraced(function* publishAttempt(
  state: GuardState,
  event: AfterEvent,
  attempt: Pending
) {
  const { ctx } = state;

  if (!isRecord(event.input) || event.input.command !== attempt.command) {
    return "claimed capture command was modified before execution";
  }

  if (event.status !== "completed") {
    return "shell result did not complete successfully";
  }

  if ((yield* counter(ctx, attempt.scope)) !== attempt.counter) {
    return "capture was superseded by a refresh";
  }

  if (!isVerifiedShellMetadata(event.result.metadata)) {
    const unexpected = isRecord(event.result.metadata)
      ? unexpectedMetadataKeys(event.result.metadata)
      : [];

    return unexpected.length > 0
      ? `shell result lacks verified foreground completion metadata (unexpected keys: ${unexpected.join(", ")})`
      : "shell result lacks verified foreground completion metadata";
  }

  const session = yield* Effect.orElseSucceed(
    ctx.session.get({ sessionID: event.sessionID }),
    () => null
  );

  if (
    session === null ||
    session.location.workspaceID !== ctx.location.workspaceID
  ) {
    return "capture session or workspace no longer matches";
  }

  const isAttemptActive = () =>
    !isScopeClosed(state.activationScope) &&
    !isScopeClosed(attempt.resourceScope) &&
    state.pending.get(attempt.scope) === attempt;

  if (!isAttemptActive()) {
    return "capture was superseded by a refresh";
  }

  const baseline = yield* Effect.try(() => importCapture(attempt)).pipe(
    Effect.orElseSucceed(() => null)
  );

  if (
    baseline === null ||
    baseline.workdir !== attempt.workdir ||
    ctx.location.workspaceID !== undefined
  ) {
    return "private artifact is invalid or incomplete (END required)";
  }

  if (!isAttemptActive()) {
    return "capture was superseded by a refresh";
  }

  const now = yield* state.clock.currentTimeMillis;

  if (
    !(yield* publish(
      ctx,
      attempt,
      state.generation,
      baseline,
      now,
      isAttemptActive
    ).pipe(Effect.catchCause(() => Effect.succeed(false))))
  ) {
    return "capture storage failed or its counter changed";
  }

  if (!isAttemptActive()) {
    return "capture was superseded by a refresh";
  }

  state.failures.delete(attempt.scope);

  return baseline;
});

const appendCaptureNote = (result: Tool.Result, note: string) => {
  const content: readonly Tool.Content[] = isJSONString(result.content)
    ? [{ type: "text", text: result.content }]
    : (result.content ?? []);

  const annotated: Tool.Result = {
    ...result,
    content: [...content, { type: "text", text: note }],
  };

  return isRecord(result.output) && isJSONString(result.output.output)
    ? {
        ...annotated,
        output: {
          ...result.output,
          output: `${result.output.output}\n\n${note}`,
        },
      }
    : annotated;
};

const rememberFailure = (state: GuardState, scope: string, reason: string) => {
  state.failures.delete(scope);
  state.failures.set(
    scope,
    `The previous capture failed: ${reason.slice(0, 256)}. `
  );

  if (state.failures.size > 128) {
    const oldest = state.failures.keys().next().value;

    if (oldest !== undefined) {
      state.failures.delete(oldest);
    }
  }
};

const finalizeAttempt = Effect.fnUntraced(function* finalize(
  state: GuardState,
  attempt: Pending,
  outcome: Baseline | string
) {
  yield* Effect.gen(function* recordOutcome() {
    if (state.pending.get(attempt.scope) === attempt) {
      state.pending.delete(attempt.scope);
    }

    if (isJSONString(outcome)) {
      rememberFailure(state, attempt.scope, outcome);
      yield* recordState(state.ctx, attempt, "failed", outcome).pipe(
        Effect.catchCause(() => Effect.void)
      );
      yield* invalidateOwned(state.ctx, attempt).pipe(
        Effect.catchCause(() => Effect.void)
      );
    }
  }).pipe(
    Effect.ensuring(
      releasePending(attempt).pipe(Effect.catchCause(() => Effect.void))
    ),
    Effect.catchCause(() => Effect.void)
  );
});

const handleAfterExecute = Effect.fnUntraced(function* after(
  state: GuardState,
  event: AfterEvent
) {
  const attempt = [...state.pending.values()].find(
    (item) =>
      item.claimed?.id === event.id &&
      item.claimed?.messageID === event.messageID &&
      item.sessionID === event.sessionID &&
      item.agent === event.agent
  );

  if (attempt === undefined) {
    return;
  }

  if (event.tool !== "shell") {
    yield* finalizeAttempt(
      state,
      attempt,
      "claimed capture tool was renamed away from shell"
    );

    return;
  }

  let outcome: Baseline | string = "capture import or storage failed";

  yield* Effect.gen(function* publishing() {
    const published = yield* publishCapturedAttempt(state, event, attempt);

    if (isJSONString(published)) {
      outcome = published;

      return;
    }

    const recorded = yield* recordState(state.ctx, attempt, "published");

    if (
      !recorded ||
      isScopeClosed(state.activationScope) ||
      isScopeClosed(attempt.resourceScope) ||
      state.pending.get(attempt.scope) !== attempt
    ) {
      outcome = "capture was superseded by a refresh";

      return;
    }

    state.pending.delete(attempt.scope);
    outcome = published;
  }).pipe(
    Effect.onExit(() => finalizeAttempt(state, attempt, outcome)),
    Effect.catchCause(() => Effect.void)
  );

  const note = isJSONString(outcome)
    ? `[commit-guard] This capture did not publish a usable baseline: ${outcome.slice(0, 256)}.\nRECEIPT_OK alone does not authorize a commit.\nCall commit_context with the same workdir for status and next steps.`
    : baselineGuidance(outcome, state.config);

  if (event.status === "error") {
    event.error = new Tool.Error({
      error: event.error.error,
      metadata: event.error.metadata,
      message: `${event.error.message}\n\n${note}`,
    });
  } else {
    event.result = appendCaptureNote(event.result, note);
  }
});

export const plugin = Plugin.define({
  id: "opencode-commit-guard",
  effect: (ctx) =>
    Effect.gen(function* setup() {
      const config = yield* Effect.sync(() => parseConfig(ctx.options));
      const clock = yield* Clock.Clock;
      const activationScope = yield* Effect.scope;

      const state: GuardState = {
        ctx,
        clock,
        activationScope,
        config,
        generation: randomUUID(),
        pending: new Map(),
        recentExpired: new Set(),
        preparing: new Set(),
        lastSessionWorkdir: new Map(),
        failures: new Map(),
      };

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* unload() {
          const remaining = [...state.pending.values()];

          state.pending.clear();

          for (const attempt of remaining) {
            yield* Effect.gen(function* cleanupAttempt() {
              yield* recordState(
                ctx,
                attempt,
                "failed",
                "plugin unloaded before publication"
              ).pipe(Effect.catchCause(() => Effect.void));
              yield* invalidateOwned(ctx, attempt).pipe(
                Effect.catchCause(() => Effect.void)
              );
            }).pipe(
              Effect.ensuring(
                releasePending(attempt).pipe(
                  Effect.catchCause(() => Effect.void)
                )
              ),
              Effect.catchCause(() => Effect.void)
            );
          }
        })
      );
      yield* ctx.tool.transform((editor) => {
        editor.add({
          name: "commit_context",
          description: String.raw`Prepare a Git baseline. Run the returned command unchanged in the foreground; require "Frozen commit baseline".
Call before your first commit in each session and checkout.
Set workdir when targeting another repository.
Run the returned command immediately, unchanged, in the foreground with the indicated workdir (do not run it in the background).
Do not wrap it or chain another command onto it.
${publicationGuidance} ${receiptGuidance}
The shell result includes commit rules; a second call is optional.
Repeat an explicit workdir when checking that checkout.
Set refresh:true after switching branches, changing signing settings, or changing commit instructions.
Use literal message text and real body newlines.
Example: git commit -m $'scope: Subject\n\nBody line one.\nBody line two.'
Replace scope and follow the returned line-length and signoff rules.
Add -s only when the returned policy or repository instructions require it.`,
          input: CommitContextInput,
          execute: (input, toolContext) =>
            runCommitContext(state, input, toolContext),
        });
      });
      yield* ctx.tool.hook("execute.before", (event) =>
        handleBeforeExecute(state, event)
      );
      yield* ctx.tool.hook("execute.after", (event) =>
        handleAfterExecute(state, event)
      );
    }),
});

export default plugin;
