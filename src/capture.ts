import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import type { Plugin } from "@opencode/plugin/effect";
import {
  Duration,
  Effect,
  Exit,
  Result,
  Schema,
  Scope,
  Semaphore,
} from "effect";
import { Base64 } from "effect/encoding";

import { isJSONString, isRecord } from "./types.js";
import type { CommitGuardConfig, JsonValue } from "./types.js";

const { dirname, isAbsolute, join, relative, resolve } = nodePath;

const version = 1;

const maxBytes = 262_144;

export const captureTimeout = Duration.toMillis(Duration.seconds(20));

const policy = "commit-guard-context-v1";

const storageLock = Semaphore.makeUnsafe(1);

type Context = Parameters<Plugin.Plugin["effect"]>[0];

export interface Baseline {
  readonly directory: string;
  readonly workdir: string;
  readonly gitDir: string;
  readonly commonDir: string;
  readonly branch: string | null;
  readonly head: string | null;
  readonly messages: readonly string[];
  readonly gpgsign: "true" | "false" | "unset" | "error";
  readonly signingkey: string | null;
}

const taggedError = Schema.TaggedError;

export class CaptureArtifactError extends taggedError<CaptureArtifactError>()(
  "CaptureArtifactError",
  {
    message: Schema.String,
  }
) {}

export interface CaptureArtifact {
  readonly directory: string;
  readonly artifactPath: string;
  readonly fd: number;
}

export interface Pending {
  readonly scope: string;
  readonly command: string;
  readonly artifactPath: string;
  readonly directory: string;
  readonly workdir: string;
  readonly fd: number;
  readonly identity: { dev: number; ino: number; uid: number };
  expires: number;
  readonly counter: number;
  readonly agent: string;
  readonly sessionID: string;
  readonly resourceScope: Scope.Closeable;
  claimed?: { messageID: string; id: string };
}

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");

export const scopeFor = (
  ctx: Context,
  sessionID: string,
  config: CommitGuardConfig,
  targetDir?: string
) => {
  const { location } = ctx;

  const directory = targetDir ?? location.directory;
  const root = findGitRoot(directory) ?? realpathSync(directory);

  return digest(
    JSON.stringify([
      version,
      location.project.id,
      sessionID,
      root,
      location.workspaceID ?? null,
      policy,
      config.requireScope,
      config.allowedScopes ?? null,
      config.maxLineLength,
    ])
  );
};

const isGitDirectory = (dir: string) => {
  try {
    return existsSync(join(dir, ".git"));
  } catch {
    return false;
  }
};

export const findGitRoot = (startDir: string) => {
  let found: string | undefined;
  let current: string;

  try {
    current = realpathSync(startDir);
  } catch {
    return found;
  }

  while (true) {
    if (isGitDirectory(current)) {
      found = current;
      break;
    }

    const parent = dirname(current);

    if (parent === current) {
      break;
    }

    current = parent;
  }

  return found;
};

const findSubRepos = (dir: string, maxDepth = 2) => {
  const repos: string[] = [];

  const search = (currentDir: string, currentDepth: number) => {
    if (currentDepth > maxDepth) {
      return;
    }

    let entries: Dirent[] = [];

    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue;
      }

      if (
        entry.name.startsWith(".") ||
        entry.name === "node_modules" ||
        entry.name === "dist"
      ) {
        continue;
      }

      const fullPath = join(currentDir, entry.name);

      if (isGitDirectory(fullPath)) {
        repos.push(fullPath);
      } else if (currentDepth < maxDepth) {
        search(fullPath, currentDepth + 1);
      }
    }
  };

  search(dir, 1);

  return repos;
};

export const resolveTargetWorkdir = (
  baseDir: string,
  requestedDir?: string
) => {
  if (requestedDir !== undefined) {
    const resolvedDir = resolve(baseDir, requestedDir);

    if (!existsSync(resolvedDir)) {
      return { error: `Directory "${requestedDir}" does not exist.` };
    }

    try {
      if (!statSync(resolvedDir).isDirectory()) {
        return { error: `Path "${requestedDir}" is not a directory.` };
      }
    } catch {
      return { error: `Could not access directory "${requestedDir}".` };
    }

    const gitRoot = findGitRoot(resolvedDir);

    if (gitRoot === undefined) {
      return {
        error: `Directory "${requestedDir}" is not a Git repository or inside one.`,
      };
    }

    return { workdir: realpathSync(resolvedDir) };
  }

  const currentGitRoot = findGitRoot(baseDir);

  if (currentGitRoot !== undefined) {
    return { workdir: realpathSync(baseDir) };
  }

  const subRepos = findSubRepos(baseDir);
  const [firstRepo] = subRepos;

  if (firstRepo === undefined) {
    return {
      error: `No Git repository found in ${baseDir}. Specify the repository directory with the 'workdir' option, for example: commit_context({ workdir: "path/to/repo" }).`,
    };
  }

  if (subRepos.length === 1) {
    return { workdir: realpathSync(firstRepo) };
  }

  const repoList = subRepos.map((repo) => relative(baseDir, repo)).join(", ");

  return {
    error: `The directory ${baseDir} is not a Git repository. Multiple Git repositories were found: ${repoList}.\nSpecify which repository to target with the 'workdir' option, for example:\ncommit_context({ workdir: "${relative(baseDir, firstRepo)}" })`,
  };
};

const counterKey = (scope: string) => `counter/${scope}`;

const prefix = (scope: string) => `snap/${scope}/`;

export const counter = (ctx: Context, scope: string) =>
  Effect.gen(function* readCounter() {
    const value = yield* ctx.storage.get(counterKey(scope));

    if (value === undefined) {
      return 0;
    }

    return Number.isSafeInteger(value) && Number(value) >= 0
      ? Number(value)
      : -1;
  });

export const invalidate = (ctx: Context, scope: string) =>
  storageLock.withPermits(1)(
    Effect.gen(function* incrementCounter() {
      const previous = yield* counter(ctx, scope);

      const next = previous < 0 ? 1 : previous + 1;

      yield* ctx.storage.set(counterKey(scope), next);

      return next;
    })
  );

export const invalidateOwned = (ctx: Context, attempt: Pending) =>
  storageLock.withPermits(1)(
    Effect.gen(function* invalidateAttempt() {
      if ((yield* counter(ctx, attempt.scope)) === attempt.counter) {
        yield* ctx.storage.set(counterKey(attempt.scope), attempt.counter + 1);
      }
    })
  );

type CaptureState = "prepared" | "claimed" | "published" | "expired" | "failed";

export const recordState = (
  ctx: Context,
  attempt: Pending,
  state: CaptureState,
  reason = ""
) =>
  storageLock.withPermits(1)(
    Effect.gen(function* storeState() {
      if ((yield* counter(ctx, attempt.scope)) !== attempt.counter) {
        return false;
      }

      yield* ctx.storage.set(`state/${attempt.scope}`, {
        state,
        reason: reason.slice(0, 256),
      });

      return true;
    })
  );

export const captureStatus = (ctx: Context, scope: string) =>
  Effect.gen(function* readCaptureStatus() {
    const value = yield* ctx.storage.get(`state/${scope}`);

    if (!isRecord(value)) {
      return "";
    }

    if (value.state === "expired") {
      return "The previous capture expired before its command was claimed; no matching shell result was observed. ";
    }

    if (value.state === "failed" && isJSONString(value.reason)) {
      return `The previous capture failed: ${value.reason}. `;
    }

    if (value.state === "prepared" || value.state === "claimed") {
      return "The previous capture was interrupted before publication. ";
    }

    return "";
  });

const HeadHashSchema = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{40,64}$/u)
);

const BaselineSchema = Schema.Struct({
  directory: Schema.String,
  workdir: Schema.String,
  gitDir: Schema.String,
  commonDir: Schema.String,
  branch: Schema.NullOr(Schema.String),
  head: Schema.NullOr(HeadHashSchema),
  messages: Schema.Array(Schema.String).check(Schema.isMaxLength(10)),
  gpgsign: Schema.Literals(["true", "false", "unset", "error"]),
  signingkey: Schema.NullOr(Schema.String),
});

const validBaseline = Schema.is(BaselineSchema);

const scanStoragePrefix = (
  ctx: Context,
  keyPrefix: string,
  visitor: (entry: { key: string; value: JsonValue }) => Effect.Effect<void>
) =>
  Effect.gen(function* scan() {
    let after: string | undefined;

    do {
      const page = yield* ctx.storage.scan({
        prefix: keyPrefix,
        after,
        limit: 100,
      });

      for (const entry of page.entries) {
        yield* visitor(entry);
      }

      after = page.next;
    } while (after !== undefined);
  });

const snapshotChecksum = (
  scope: string,
  count: number,
  generation: string,
  sequence: string,
  baseline: Baseline
) =>
  digest(
    JSON.stringify([version, scope, count, generation, sequence, baseline])
  );

export const load = (ctx: Context, scope: string) =>
  storageLock.withPermits(1)(
    Effect.gen(function* readBaseline() {
      const current = yield* counter(ctx, scope);

      if (current < 0) {
        return yield* Effect.succeed(undefined);
      }

      let newest: { sequence: string; baseline: Baseline } | undefined;
      yield* scanStoragePrefix(ctx, prefix(scope), (record) =>
        Effect.sync(() => {
          const raw = record.value;

          if (
            !isRecord(raw) ||
            raw.schema !== version ||
            raw.scope !== scope ||
            raw.counter !== current ||
            !isJSONString(raw.generation) ||
            !isJSONString(raw.sequence) ||
            !isJSONString(raw.checksum) ||
            !validBaseline(raw.baseline)
          ) {
            return;
          }

          const { baseline } = raw;

          if (
            snapshotChecksum(
              scope,
              current,
              raw.generation,
              raw.sequence,
              baseline
            ) !== raw.checksum
          ) {
            return;
          }

          if (newest === undefined || raw.sequence > newest.sequence) {
            newest = { sequence: raw.sequence, baseline };
          }
        })
      );

      return newest?.baseline;
    })
  );

const captureCommand = (
  path: string,
  watchdogSeconds: number,
  platform: NodeJS.Platform
) => {
  if (platform === "win32") {
    return windowsCaptureCommand(path, watchdogSeconds);
  }

  const quoted = `'${path.replaceAll("'", "'\\''")}'`;

  const script = `set -euo pipefail
ulimit -f 256
out=$1
printf "CTX1\\n" > "$out"
field() { "$@" 2>/dev/null | base64 | tr -d "\\r\\n" >> "$out"; printf "\\n" >> "$out"; }
field git rev-parse --show-toplevel
field git rev-parse --absolute-git-dir
field git rev-parse --path-format=absolute --git-common-dir
if git symbolic-ref -q --short HEAD >/dev/null 2>&1; then printf "branch\\n" >> "$out"; field git symbolic-ref -q --short HEAD; else status=$?; if [ "$status" -ne 1 ]; then exit "$status"; fi; printf "detached\\n\\n" >> "$out"; fi
if git rev-parse --verify HEAD >/dev/null 2>&1; then printf "head\\n" >> "$out"; field git rev-parse --verify HEAD; field git log -10 -z --format=%B%x00; else status=$?; if [ "$status" -ne 128 ] || ! git symbolic-ref -q HEAD >/dev/null 2>&1 || ! git status --porcelain >/dev/null 2>&1; then exit 1; fi; printf "unborn\\n\\n\\n" >> "$out"; fi
if git config --type=bool --get commit.gpgsign >/dev/null 2>&1; then printf "set\\n" >> "$out"; field git config --type=bool --get commit.gpgsign; else status=$?; if [ "$status" -eq 1 ]; then printf "unset\\n\\n" >> "$out"; else printf "error\\n\\n" >> "$out"; fi; fi
if git config --get user.signingkey >/dev/null 2>&1; then printf "set\\n" >> "$out"; field git config --get user.signingkey; else status=$?; if [ "$status" -eq 1 ]; then printf "unset\\n\\n" >> "$out"; else printf "error\\n\\n" >> "$out"; fi; fi
printf "END\\n" >> "$out"
printf "RECEIPT_OK\\n"`;

  return `bash -c 'set -m
bash -c "$1" bash "$2" &
worker=$!
(
  sleep ${watchdogSeconds} &
  timer=$!
  trap "kill $timer 2>/dev/null" EXIT
  trap "exit 0" TERM
  wait "$timer"
  kill -KILL -- "-$worker" 2>/dev/null
) &
watchdog=$!
wait "$worker"
status=$?
kill "$watchdog" 2>/dev/null
wait "$watchdog" 2>/dev/null
exit "$status"' bash '${script.replaceAll("'", "'\\''")}' ${quoted} 2>/dev/null`;
};

const windowsCaptureCommand = (path: string, watchdogSeconds: number) => {
  const watchdogMs = Math.round(watchdogSeconds * 1000);

  const script = `$ErrorActionPreference = 'Stop'
$clock = [Diagnostics.Stopwatch]::StartNew()
$lines = [Collections.Generic.List[string]]::new()
$lines.Add('CTX1')
function gitResult([string]$arguments) {
  $info = [Diagnostics.ProcessStartInfo]::new('git', $arguments)
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $p = [Diagnostics.Process]::new()
  $p.StartInfo = $info
  $memory = [IO.MemoryStream]::new()
  $started = $false
  try {
    $started = $p.Start()
    if (!$started) { throw 'Git did not start' }
    $p.BeginErrorReadLine()
    $buffer = [byte[]]::new(4096)
    while ($true) {
      $task = $p.StandardOutput.BaseStream.ReadAsync($buffer, 0, $buffer.Length)
      $remaining = ${watchdogMs} - [int]$clock.ElapsedMilliseconds
      if ($remaining -le 0 -or !$task.Wait($remaining)) { throw 'Capture timed out' }
      $count = $task.Result
      if ($count -eq 0) { break }
      if ($memory.Length + $count -gt ${maxBytes}) { throw 'Capture exceeds size limit' }
      $memory.Write($buffer, 0, $count)
    }
    $remaining = ${watchdogMs} - [int]$clock.ElapsedMilliseconds
    if ($remaining -le 0 -or !$p.WaitForExit($remaining)) { throw 'Capture timed out' }
    return @{ Code = $p.ExitCode; Bytes = $memory.ToArray() }
  } finally {
    if ($started -and !$p.HasExited) { try { $p.Kill($true) } catch {} }
    $p.Dispose()
    $memory.Dispose()
  }
}
function field([string]$arguments) {
  $result = gitResult $arguments
  if ($result.Code -ne 0) { throw 'Git capture failed' }
  $lines.Add([Convert]::ToBase64String($result.Bytes))
}
try {
  field 'rev-parse --show-toplevel'
  field 'rev-parse --absolute-git-dir'
  field 'rev-parse --path-format=absolute --git-common-dir'
  $branch = gitResult 'symbolic-ref -q --short HEAD'
  if ($branch.Code -eq 0) { $lines.Add('branch'); $lines.Add([Convert]::ToBase64String($branch.Bytes)) }
  elseif ($branch.Code -eq 1) { $lines.Add('detached'); $lines.Add('') }
  else { throw 'Invalid branch' }
  $head = gitResult 'rev-parse --verify HEAD'
  if ($head.Code -eq 0) {
    $lines.Add('head'); $lines.Add([Convert]::ToBase64String($head.Bytes))
    field 'log -10 -z --format=%B%x00'
  } elseif ($head.Code -eq 128 -and (gitResult 'symbolic-ref -q HEAD').Code -eq 0 -and (gitResult 'status --porcelain').Code -eq 0) {
    $lines.Add('unborn'); $lines.Add(''); $lines.Add('')
  } else { throw 'Invalid HEAD' }
  foreach ($arguments in @('config --type=bool --get commit.gpgsign', 'config --get user.signingkey')) {
    $result = gitResult $arguments
    if ($result.Code -eq 0) { $lines.Add('set'); $lines.Add([Convert]::ToBase64String($result.Bytes)) }
    elseif ($result.Code -eq 1) { $lines.Add('unset'); $lines.Add('') }
    else { $lines.Add('error'); $lines.Add('') }
  }
  $lines.Add('END')
  $bytes = [Text.Encoding]::UTF8.GetBytes(($lines -join "\`n") + "\`n")
  if ($bytes.Length -gt ${maxBytes} -or $clock.ElapsedMilliseconds -ge ${watchdogMs}) { throw 'Capture exceeds limits' }
  $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Base64.encode(path)}'))
  $file = [IO.FileStream]::new($path, [IO.FileMode]::Truncate, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
  try { $file.Write($bytes, 0, $bytes.Length) } finally { $file.Dispose() }
  [Console]::Write("RECEIPT_OK\`n")
} catch { exit 1 }`;

  return `pwsh -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Base64.encode(Buffer.from(script, "utf16le"))}`;
};

const acquireCaptureArtifact = Effect.fnUntraced(function* acquireArtifact() {
  const directory = yield* Effect.acquireRelease(
    Effect.try({
      try: () => mkdtempSync(join(tmpdir(), "commit-context-")),
      catch: () =>
        new CaptureArtifactError({
          message: "[commit-guard] Failed to create private capture directory.",
        }),
    }),
    (dir) =>
      Effect.sync(() => {
        rmSync(dir, { recursive: true, force: true });
      }).pipe(Effect.catchCause(() => Effect.void))
  );

  const file = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const artifactPath = join(directory, randomUUID());

        const fd = openSync(
          artifactPath,
          constants.O_CREAT |
            constants.O_EXCL |
            constants.O_NOFOLLOW |
            constants.O_RDWR,
          0o600
        );

        return { artifactPath, fd };
      },
      catch: () =>
        new CaptureArtifactError({
          message: "[commit-guard] Failed to open private capture artifact.",
        }),
    }),
    (resource) =>
      Effect.sync(() => {
        closeSync(resource.fd);
      }).pipe(Effect.catchCause(() => Effect.void))
  );

  return {
    directory,
    artifactPath: file.artifactPath,
    fd: file.fd,
  } satisfies CaptureArtifact;
});

export const withCaptureArtifact = <A, E, R>(
  parentScope: Scope.Scope,
  use: (
    artifact: CaptureArtifact,
    resourceScope: Scope.Closeable
  ) => Effect.Effect<A, E, R>
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* allocate() {
      if (parentScope.state._tag === "Closed") {
        return yield* Effect.fail(
          new CaptureArtifactError({
            message:
              "[commit-guard] Plugin unloaded before capture artifact acquisition.",
          })
        );
      }

      const resourceScope = yield* Scope.fork(parentScope);

      return yield* Effect.gen(function* build() {
        const artifact = yield* acquireCaptureArtifact().pipe(
          Scope.provide(resourceScope)
        );

        return yield* restore(use(artifact, resourceScope));
      }).pipe(
        Effect.onExit((exit) =>
          Exit.isFailure(exit)
            ? Scope.close(resourceScope, exit).pipe(
                Effect.catchCause(() => Effect.void)
              )
            : Effect.void
        )
      );
    })
  );

export const createPending = Effect.fnUntraced(function* createPendingAttempt(
  parentScope: Scope.Scope,
  scope: string,
  sessionID: string,
  agent: string,
  counterValue: number,
  workdir: string,
  watchdogSeconds?: number,
  platform?: NodeJS.Platform,
  now?: number
) {
  const resolvedWatchdog = watchdogSeconds ?? 15;
  const resolvedPlatform = platform ?? process.platform;
  const resolvedNow = now ?? 0;

  return yield* withCaptureArtifact(parentScope, (artifact, resourceScope) =>
    Effect.gen(function* buildAttempt() {
      const stat = yield* Effect.try({
        try: () => fstatSync(artifact.fd),
        catch: () =>
          new CaptureArtifactError({
            message:
              "[commit-guard] Failed to inspect private capture artifact.",
          }),
      });

      const command = yield* Effect.try({
        try: () =>
          captureCommand(
            artifact.artifactPath,
            resolvedWatchdog,
            resolvedPlatform
          ),
        catch: () =>
          new CaptureArtifactError({
            message: "[commit-guard] Failed to construct capture command.",
          }),
      });

      const attempt: Pending = {
        scope,
        sessionID,
        agent,
        counter: counterValue,
        artifactPath: artifact.artifactPath,
        directory: artifact.directory,
        workdir,
        fd: artifact.fd,
        identity: { dev: stat.dev, ino: stat.ino, uid: stat.uid },
        expires: resolvedNow + captureTimeout,
        command,
        resourceScope,
      };

      return attempt;
    })
  );
});

export const releasePending = (pending: Pending) =>
  Scope.close(pending.resourceScope, Exit.void);

const decode = (line: string) => {
  if (
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(
      line
    )
  ) {
    throw new Error("Invalid capture framing");
  }

  const bytes = Result.getOrThrowWith(
    Base64.decode(line),
    () => new Error("Invalid capture framing")
  );

  return Buffer.from(bytes).toString("utf-8");
};

const readCaptureArtifact = (
  pending: Pending,
  platform: NodeJS.Platform = process.platform
) => {
  const stat = fstatSync(pending.fd);

  if (
    !stat.isFile() ||
    stat.dev !== pending.identity.dev ||
    stat.ino !== pending.identity.ino ||
    stat.uid !== pending.identity.uid ||
    (platform !== "win32" && (stat.mode & 0o777) !== 0o600) ||
    stat.size > maxBytes ||
    stat.size === 0
  ) {
    throw new Error("Invalid private capture artifact");
  }

  const bytes = Buffer.alloc(stat.size);

  if (readSync(pending.fd, bytes, 0, stat.size, 0) !== stat.size) {
    throw new Error("Incomplete private capture artifact");
  }

  const completed = fstatSync(pending.fd);

  if (
    completed.size !== stat.size ||
    completed.dev !== stat.dev ||
    completed.ino !== stat.ino
  ) {
    throw new Error("Capture changed during import");
  }

  const fields = bytes.toString("utf-8").split("\n");

  if (
    fields.length !== 15 ||
    fields[0] !== "CTX1" ||
    fields[13] !== "END" ||
    fields[14] !== ""
  ) {
    throw new Error("Incomplete capture");
  }

  return fields;
};

const decodeConfigField = (state: string, field: string) => {
  const value = decode(field).trim();

  if (state === "set") {
    return value;
  }

  return state === "unset" ? null : "error";
};

const assertBaselineIdentity = (
  baseline: Baseline,
  fields: readonly string[],
  rawLog: string
) => {
  const { directory, gitDir, commonDir, head, messages } = baseline;

  if (
    !isAbsolute(directory) ||
    !isAbsolute(gitDir) ||
    !isAbsolute(commonDir) ||
    directory !== findGitRoot(baseline.workdir) ||
    !["branch", "detached"].includes(fields[4] ?? "") ||
    !["head", "unborn"].includes(fields[6] ?? "") ||
    (head !== null && !/^[a-f0-9]{40,64}$/u.test(head)) ||
    (head === null && rawLog !== "") ||
    (head !== null &&
      (messages.length === 0 ||
        messages.length > 10 ||
        !rawLog.endsWith("\0\0")))
  ) {
    throw new Error("Invalid Git baseline");
  }
};

export const importCapture = (
  pending: Pending,
  platform: NodeJS.Platform = process.platform
) => {
  const fields = readCaptureArtifact(pending, platform);
  const rawRoot = decode(fields[1] ?? "").trimEnd();
  const root = isAbsolute(rawRoot) ? realpathSync(resolve(rawRoot)) : rawRoot;
  const gitDir = decode(fields[2] ?? "").trimEnd();
  const commonDir = decode(fields[3] ?? "").trimEnd();

  const branch =
    fields[4] === "branch" ? decode(fields[5] ?? "").trimEnd() : null;

  const head = fields[6] === "head" ? decode(fields[7] ?? "").trim() : null;

  const rawLog = decode(fields[8] ?? "");

  const messages =
    head === null
      ? []
      : rawLog.split("\0\0").filter((message) => message.length > 0);

  const value = decode(fields[10] ?? "").trim();

  let gpgsign: Baseline["gpgsign"] = fields[9] === "unset" ? "unset" : "error";

  if (fields[9] === "set" && (value === "true" || value === "false")) {
    gpgsign = value;
  }

  const baseline: Baseline = {
    directory: root,
    workdir: pending.workdir,
    gitDir,
    commonDir,
    branch,
    head,
    messages,
    gpgsign,
    signingkey: decodeConfigField(fields[11] ?? "", fields[12] ?? ""),
  };

  assertBaselineIdentity(baseline, fields, rawLog);

  return baseline;
};

export const publish = (
  ctx: Context,
  pending: Pending,
  generation: string,
  baseline: Baseline,
  now: number,
  canPublish?: () => boolean
) =>
  storageLock.withPermits(1)(
    Effect.gen(function* writeBaseline() {
      if (
        (yield* counter(ctx, pending.scope)) !== pending.counter ||
        canPublish?.() === false
      ) {
        return false;
      }

      const sequence = `${now.toString().padStart(15, "0")}-${randomUUID()}`;

      const checksum = snapshotChecksum(
        pending.scope,
        pending.counter,
        generation,
        sequence,
        baseline
      );

      yield* ctx.storage.set(prefix(pending.scope) + sequence, {
        schema: version,
        scope: pending.scope,
        counter: pending.counter,
        generation,
        sequence,
        checksum,
        baseline: { ...baseline, messages: [...baseline.messages] },
      });

      yield* scanStoragePrefix(ctx, prefix(pending.scope), (record) =>
        Effect.gen(function* removeOld() {
          if (record.key < prefix(pending.scope) + sequence) {
            yield* ctx.storage.remove(record.key);
          }
        })
      );

      return true;
    })
  );
