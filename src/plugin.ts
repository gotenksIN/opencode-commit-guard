import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

import { Plugin, Tool } from "@opencode/plugin/effect";
import { Cause, Effect, Schema, Semaphore } from "effect";

import {
  extractObservedScopes,
  findGitRoot,
  GpgSignSchema,
  loadBaseline,
  removeBaseline,
  resolveTargetWorkdir,
  saveBaseline,
  scopeFor,
} from "./capture.js";
import type { Baseline, GpgSignState } from "./capture.js";
import { parseConfig } from "./config.js";
import { extractGitCommits } from "./shell.js";
import {
  isJSONBoolean,
  isJSONNumber,
  isJSONString,
  isRecord,
} from "./types.js";
import type {
  CommitGuardConfig,
  GitCommitInvocation,
  JsonValue,
  ShellMode,
} from "./types.js";
import { validateGitCommits } from "./validator.js";

const { isAbsolute, relative, resolve } = path;

type HookEvent = Parameters<Parameters<Plugin.Context["tool"]["hook"]>[1]>[0];

type BeforeEvent = Exclude<HookEvent, { status: string }>;

interface GuardState {
  ctx: Plugin.Context;
  config: CommitGuardConfig;
  storageLock: Semaphore.Semaphore;
  captureLocks: Map<string, Semaphore.Semaphore>;
  lastSessionWorkdir: Map<string, string>;
}

const captureLockFor = (state: GuardState, scope: string) => {
  const existing = state.captureLocks.get(scope);

  if (existing !== undefined) {
    return existing;
  }

  const created = Semaphore.makeUnsafe(1);
  state.captureLocks.set(scope, created);

  return created;
};

const taggedError = Schema.TaggedError;

class GuardError extends taggedError<GuardError>()("GuardError", {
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

const CommitContextOutput = Schema.Struct({
  directory: Schema.String,
  workdir: Schema.String,
  requireScope: Schema.Boolean,
  allowedScopes: Schema.NullOr(Schema.Array(Schema.String)),
  maxLineLength: Schema.Number,
  enforceSignoff: Schema.Boolean,
  gpgsign: GpgSignSchema,
  observedScopes: Schema.Array(Schema.String),
});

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
  const examples =
    baseline.observedScopes.length > 0
      ? `Observed scope examples (not an allowlist): ${baseline.observedScopes.join(", ")}.\n`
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
    "Signoff is not a cryptographic signature.\n" +
    "Set refresh:true after a branch switch, changed signing settings, or changed commit instructions."
  );
};

const toCommitContextOutput = (
  baseline: Baseline,
  config: CommitGuardConfig
) => ({
  directory: baseline.directory,
  workdir: baseline.workdir,
  requireScope: config.requireScope,
  allowedScopes:
    config.allowedScopes === undefined ? null : [...config.allowedScopes],
  maxLineLength: config.maxLineLength,
  enforceSignoff: baseline.gpgsign === "true",
  gpgsign: baseline.gpgsign,
  observedScopes: [...baseline.observedScopes],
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
      message:
        "[commit-guard] Cannot inspect non-object tool input. Supply literal command and workdir fields.",
    });
  }

  for (const field of fields) {
    if (input[field] !== undefined && !isJSONString(input[field])) {
      throw new GuardError({
        message: `[commit-guard] Invalid ${field}; expected a string.`,
      });
    }
  }

  for (const field of booleans) {
    if (input[field] !== undefined && !isJSONBoolean(input[field])) {
      throw new GuardError({
        message: `[commit-guard] Invalid ${field}; expected a boolean.`,
      });
    }
  }

  return input;
};

const mapStorageDefect = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  message: string
) =>
  effect.pipe(
    Effect.catchDefect(() => Effect.fail(new GuardError({ message })))
  );

const allowedMetadataKeys = new Set(["status", "exit", "truncated", "timeout"]);

const unexpectedMetadataKeys = (
  metadata: Record<string, JsonValue | undefined>
) => Object.keys(metadata).filter((key) => !allowedMetadataKeys.has(key));

const readShellOutput = (result: Tool.Result) => {
  if (isRecord(result.output) && isJSONString(result.output.output)) {
    return result.output.output;
  }

  if (isJSONString(result.content)) {
    return result.content;
  }

  if (Array.isArray(result.content)) {
    return result.content
      .filter(
        (item): item is Tool.TextContent =>
          isRecord(item) && item.type === "text" && isJSONString(item.text)
      )
      .map((item) => item.text)
      .join("\n");
  }

  return "";
};

const runShellCapture = Effect.fnUntraced(function* captureShell(
  toolContext: Tool.Context,
  command: string,
  workdir: string
) {
  const result = yield* toolContext.tool.call("shell", { command, workdir });
  const { metadata } = result;

  if (!isRecord(metadata)) {
    return yield* Effect.fail(
      new GuardError({
        message:
          "[commit-guard] Shell capture result lacks verified foreground completion metadata.",
      })
    );
  }

  const unexpected = unexpectedMetadataKeys(metadata);

  if (unexpected.length > 0) {
    return yield* Effect.fail(
      new GuardError({
        message: `[commit-guard] Shell capture result lacks verified foreground completion metadata (unexpected keys: ${unexpected.join(", ")}).`,
      })
    );
  }

  if (
    metadata.status !== "completed" ||
    metadata.truncated !== false ||
    (metadata.timeout !== undefined && metadata.timeout !== false) ||
    !isJSONNumber(metadata.exit) ||
    !Number.isSafeInteger(metadata.exit)
  ) {
    return yield* Effect.fail(
      new GuardError({
        message:
          "[commit-guard] Shell capture result lacks verified foreground completion metadata.",
      })
    );
  }

  return {
    exit: metadata.exit,
    output: readShellOutput(result),
  };
});

const captureRepoRoot = Effect.fnUntraced(function* readRepoRoot(
  toolContext: Tool.Context,
  workdir: string
) {
  const result = yield* runShellCapture(
    toolContext,
    "git rev-parse --show-toplevel",
    workdir
  );

  if (result.exit !== 0) {
    return yield* Effect.fail(
      new GuardError({
        message:
          "[commit-guard] Failed to verify Git repository root via git rev-parse --show-toplevel.",
      })
    );
  }

  const rawRoot = result.output.trim();
  const expectedRoot = findGitRoot(workdir);

  if (!isAbsolute(rawRoot) || expectedRoot === undefined) {
    return yield* Effect.fail(
      new GuardError({
        message:
          "[commit-guard] Verified Git repository root does not match the target workdir.",
      })
    );
  }

  const canonicalRoot = yield* Effect.try({
    try: () => realpathSync(resolve(rawRoot)),
    catch: () =>
      new GuardError({
        message:
          "[commit-guard] Cannot canonicalize the verified Git repository root.",
      }),
  });

  if (canonicalRoot !== expectedRoot) {
    return yield* Effect.fail(
      new GuardError({
        message:
          "[commit-guard] Verified Git repository root does not match the target workdir.",
      })
    );
  }

  return canonicalRoot;
});

const captureGpgSign = Effect.fnUntraced(function* readGpgSign(
  state: GuardState,
  toolContext: Tool.Context,
  workdir: string,
  scope: string,
  shellMode: ShellMode
) {
  const result = yield* runShellCapture(
    toolContext,
    "git config --type=bool --get commit.gpgsign",
    workdir
  );

  let gpgsign: GpgSignState | "error" = "error";

  if (result.exit === 0) {
    const value = result.output.trim();

    if (value === "true" || value === "false") {
      gpgsign = value;
    }
  } else if (
    result.exit === 1 &&
    (shellMode === "posix" || result.output.trim() === "")
  ) {
    gpgsign = "unset";
  }

  if (gpgsign === "error") {
    yield* removeBaseline(state.ctx, state.storageLock, scope).pipe(
      Effect.catchCause(() => Effect.void)
    );

    return yield* Effect.fail(
      new GuardError({
        message: signingError("commit.gpgsign"),
      })
    );
  }

  return gpgsign;
});

const captureObservedScopes = Effect.fnUntraced(function* readObservedScopes(
  toolContext: Tool.Context,
  workdir: string,
  shellMode: ShellMode
) {
  const result = yield* runShellCapture(
    toolContext,
    "git log -10 --format=%s",
    workdir
  );

  if (result.exit === 0) {
    return extractObservedScopes(result.output);
  }

  if (result.exit === 128 || (shellMode === "pwsh" && result.exit === 1)) {
    const headCheck = yield* runShellCapture(
      toolContext,
      "git symbolic-ref -q HEAD",
      workdir
    );

    if (headCheck.exit === 0) {
      return [] satisfies string[];
    }
  }

  return yield* Effect.fail(
    new GuardError({
      message:
        "[commit-guard] Failed to inspect recent commit history for scope examples.",
    })
  );
});

const captureBaseline = Effect.fnUntraced(function* capture(
  state: GuardState,
  toolContext: Tool.Context,
  workdir: string,
  scope: string,
  refresh: boolean
) {
  if (refresh) {
    yield* mapStorageDefect(
      removeBaseline(state.ctx, state.storageLock, scope),
      "[commit-guard] Failed to clear previous commit baseline."
    );
  } else {
    const existing = yield* mapStorageDefect(
      loadBaseline(state.ctx, state.storageLock, scope),
      "[commit-guard] Failed to load cached commit baseline."
    );

    if (existing !== undefined && existing.directory === findGitRoot(workdir)) {
      return {
        content: baselineGuidance(existing, state.config),
        output: toCommitContextOutput(existing, state.config),
      };
    }
  }

  const shellMode = yield* resolveShellModeFromTools(state.ctx, "shell");
  const directory = yield* captureRepoRoot(toolContext, workdir);

  const gpgsign = yield* captureGpgSign(
    state,
    toolContext,
    workdir,
    scope,
    shellMode
  );

  const observedScopes = yield* captureObservedScopes(
    toolContext,
    workdir,
    shellMode
  );

  const baseline: Baseline = {
    directory,
    workdir,
    gpgsign,
    observedScopes,
  };

  yield* mapStorageDefect(
    saveBaseline(state.ctx, state.storageLock, scope, baseline),
    "[commit-guard] Failed to persist commit baseline."
  );

  return {
    content: baselineGuidance(baseline, state.config),
    output: toCommitContextOutput(baseline, state.config),
  };
});

const runCommitContext = Effect.fnUntraced(function* context(
  state: GuardState,
  input: BeforeEvent["input"],
  toolContext: Tool.Context
) {
  const { ctx } = state;

  if (ctx.location.workspaceID !== undefined) {
    return yield* Effect.fail(
      new GuardError({
        message:
          "[commit-guard] Commit context capture is unavailable for remote workspaces.",
      })
    );
  }

  const request = yield* Effect.try({
    try: () => validateFields(input, ["workdir", "directory"], ["refresh"]),
    catch: (error) =>
      error instanceof GuardError
        ? error
        : new GuardError({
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
    return yield* Effect.fail(
      new GuardError({
        message:
          "[commit-guard] Commit context capture is unavailable for remote workspaces.",
      })
    );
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
    return yield* Effect.fail(
      new GuardError({
        message: target.error ?? "Could not determine target Git repository.",
      })
    );
  }

  const { workdir } = target;
  state.lastSessionWorkdir.set(toolContext.sessionID, workdir);
  const scope = scopeFor(ctx, toolContext.sessionID, state.config, workdir);

  return yield* captureLockFor(state, scope).withPermits(1)(
    captureBaseline(
      state,
      toolContext,
      workdir,
      scope,
      request.refresh === true
    )
  );
}, Effect.mapError(toToolError));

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
            message:
              "[commit-guard] Cannot access the shell workdir. Supply an existing checkout directory and call commit_context there.",
          }),
  });

  const root = findGitRoot(workdir);

  const baseline = yield* mapStorageDefect(
    loadBaseline(
      ctx,
      state.storageLock,
      scopeFor(ctx, event.sessionID, config, workdir)
    ),
    "[commit-guard] Failed to load cached commit baseline."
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
        message: `[commit-guard] No published baseline for ${expected}. Call commit_context({ workdir: ${hint} }) before committing.`,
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
        message:
          error instanceof Error
            ? error.message
            : "[commit-guard] Git commit validation failed.",
      }),
  });

  return yield* Effect.void;
});

const shellDescriptionPattern = /using (?<shell>[a-z0-9._-]+)\./iu;

const parseShellModeFromDescription = (description: string) => {
  const matched = shellDescriptionPattern.exec(description)?.[1];

  if (matched === undefined) {
    return null;
  }

  const normalized = matched.toLowerCase().replace(/\.exe$/u, "");

  if (normalized === "pwsh") {
    return "pwsh" as const;
  }

  if (normalized === "powershell" || normalized === "cmd") {
    throw new GuardError({
      message:
        "[commit-guard] PowerShell 7 (pwsh) is required on Windows. Configure OpenCode to use pwsh instead of powershell or cmd.",
    });
  }

  return "posix" as const;
};

const tryParseShellMode = (description: string) =>
  Effect.try({
    try: () => parseShellModeFromDescription(description),
    catch: (error) =>
      error instanceof GuardError
        ? error
        : new GuardError({
            message: "[commit-guard] Failed to detect active shell.",
          }),
  });

const resolveShellModeFromTools = Effect.fnUntraced(function* detectToolShell(
  ctx: Plugin.Context,
  toolName: string
) {
  const tools = yield* ctx.tool.list().pipe(Effect.orElseSucceed(() => []));

  const shellTool =
    tools.find((item) => item.id === toolName) ??
    tools.find((item) => item.id === "shell");

  if (shellTool !== undefined && isJSONString(shellTool.description)) {
    const mode = yield* tryParseShellMode(shellTool.description);

    if (mode !== null) {
      return mode;
    }
  }

  return process.platform === "win32" ? ("pwsh" as const) : ("posix" as const);
});

const resolveShellMode = Effect.fnUntraced(function* detectShell(
  state: GuardState,
  event: BeforeEvent
) {
  const description = event.info?.description;

  if (isJSONString(description)) {
    const mode = yield* tryParseShellMode(description);

    if (mode !== null) {
      return mode;
    }
  }

  return yield* resolveShellModeFromTools(state.ctx, event.tool);
});

const handleBeforeExecute = Effect.fnUntraced(function* before(
  state: GuardState,
  event: BeforeEvent
) {
  if (event.tool !== "shell" && event.tool !== "bash") {
    return;
  }

  const input = yield* Effect.try({
    try: () => validateFields(event.input, ["workdir"], ["background"]),
    catch: (error) =>
      error instanceof GuardError
        ? error
        : new GuardError({
            message:
              error instanceof Error
                ? error.message
                : "[commit-guard] Invalid tool input.",
          }),
  });

  if (!isJSONString(input.command)) {
    yield* Effect.fail(
      new GuardError({
        message:
          "[commit-guard] Invalid command; expected a literal command string.",
      })
    );

    return;
  }

  const { command } = input;
  const shellMode = yield* resolveShellMode(state, event);

  const invocations = yield* Effect.try({
    try: () => extractGitCommits(command, { shell: shellMode }),
    catch: (error) =>
      new GuardError({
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

export const plugin = Plugin.define({
  id: "opencode-commit-guard",
  effect: (ctx) =>
    Effect.gen(function* setup() {
      const config = yield* Effect.sync(() => parseConfig(ctx.options));

      const state: GuardState = {
        ctx,
        config,
        storageLock: Semaphore.makeUnsafe(1),
        captureLocks: new Map(),
        lastSessionWorkdir: new Map(),
      };

      yield* ctx.tool.transform((editor) => {
        editor.add({
          name: "commit_context",
          description: String.raw`Capture a Git baseline before your first commit in each session and checkout.
Set workdir when targeting another repository.
Set refresh:true after switching branches, changing signing settings, or changing commit instructions.
Returns the commit formatting rules, observed scope examples, and effective commit.gpgsign policy.
Use literal message text and real body newlines.
Example: git commit -m $'scope: Subject\n\nBody line one.\nBody line two.'
Add -s only when the returned policy or repository instructions require it.`,
          input: CommitContextInput,
          output: CommitContextOutput,
          execute: (input, toolContext) =>
            runCommitContext(state, input, toolContext),
        });
      });
      yield* ctx.tool.hook("execute.before", (event) =>
        handleBeforeExecute(state, event)
      );
    }),
});

export default plugin;
