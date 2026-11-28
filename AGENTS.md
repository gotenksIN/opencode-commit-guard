# Agent instructions

## Tooling and dependencies

- Use Bun for all repository operations; never use `npm`, `npx`, or `bunx`.
- Keep non-pinned devDependencies on `latest` rather than pinning exact versions.
- Keep `"@interfere/landmines": "0.1.1"` pinned until Ultracite updates `ultracite/oxlint/landmines` for `@interfere/landmines >= 0.2.0`.
- Keep `effect` at `4.1.0` in devDependencies and externalize both `@opencode/plugin` (`^2.4.1` peer floor) and `effect` (`^4.1.0` peer floor) in the bundle so the plugin shares the host's `Tool.Error` class and Effect runtime.
- Never import `@opencode/core` from `src/` or `index.ts`; it is test-only and must never enter `dist/`.
- Keep Ultracite core, anti-slop, and landmines lint rules unrelaxed; `landmines-testing/no-flake-masking` allowlists only the exact real-subprocess timeout counts (`src/capture.test.ts`: 3, `test/plugin.test.ts`: 36).
- Keep `proseWrap: "preserve"` in `oxfmt.config.ts`.
- Because `landmines-style/no-comments` forbids prose comments in source and test files (allowing only functional directives, `// SAFETY:` annotations on every type assertion, and TSDoc on exported public API symbols), record non-obvious design rationale and invariants here.
- Do not use the substring `shape` in any symbol name.

## Architecture and capture invariants

- Validate `git commit` in `execute.before` and reject violations via `Effect.fail(new Tool.Error(...))` rather than Effect defects so parallel tool calls settle independently and Git hooks or repository configuration stay untouched.
- Map internal `Schema.TaggedError` failures to `Tool.Error` at the `execute.before` and `commit_context` boundaries without attaching raw native or schema error objects.
- Delegate Git capture to the foreground `shell` tool through `commit_context` instead of spawning `git` directly, so OpenCode's normal shell permission flow authorizes every read of repository history and configuration. Never run Git commands or read repository history or config from the plugin itself. Keep raw Git results inside the private artifact, print only `RECEIPT_OK` from the capture command so no Git output enters the shell result, and return bounded guidance (never full historical messages) after import.
- Keep `commit_context` Code Mode-eligible and unpinned so non-Git sessions avoid full catalog token cost and parallel `tools.shell` captures receive distinct call IDs. Ask for foreground execution in plain words rather than a `background` argument because the `full_codemode` shell schema has no `background` field.
- Target PowerShell 7 (`pwsh`) exclusively on `win32`; do not add `powershell.exe`, `cmd.exe`, `gzip`, `Invoke-Expression`, or `taskkill.exe` fallbacks. Pass `platform` explicitly to capture helpers instead of mutating `process.platform`.
- Separate logical ownership (`Pending.scope`) from physical resource ownership (`Pending.resourceScope`, a `Scope.Closeable` forked from the plugin activation `Scope`). Acquire the temp directory and private `0o600` descriptor in two separate `Effect.acquireRelease` calls so teardown closes the descriptor once before removing the directory, wrap acquisition-to-map handoff in `Effect.uninterruptibleMask` with an `onExit` rollback, and isolate per-attempt storage bookkeeping from scope closure on unload.
- Keep `node:fs` for descriptor open (`O_CREAT | O_EXCL | O_NOFOLLOW | O_RDWR`, `0o600`) and same-fd `fstatSync` checks because `@effect/platform-node`'s `FileSystem` rejects `noFollow` on Windows; do not claim a POSIX `O_NOFOLLOW` guarantee on Windows.
- Decode `signingkey` base64 unconditionally even when `unset` or `error` before branching on state. Preserve the original `raw.baseline` object reference when validating snapshots with `Schema.is` so checksum serialization order stays unchanged.
- `commit_context` uses `Schema.Struct` (`Tool.ValueSchema`) so OpenCode emits a closed catalog JSON Schema (`additionalProperties: false`). `execute.before` runs before the shell tool's own decoder and receives `unknown`, so it keeps direct field validation.
- Read time through Effect `Clock.Clock` captured in `plugin.effect`; never call `Date.now()` in `src/`.
- Reject the removed `requireSignoff` option because signoff policy derives from the captured effective `commit.gpgsign` setting.

## Hook-order and publication boundaries

- Publish a baseline only when shell metadata is exact (`status: "completed"`, `exit: 0`, `truncated: false`, optional `timeout: false`, and no `shellID`, `pid`, `killed`, or other unexpected keys—name unexpected keys in the failure reason) and the artifact `END` sentinel is present. This guards against OpenCode `v2.4.1` background-on-timeout (`status: "running"`, `shellID`) and daemon loss (`killed: true`).
- A top-level call to a Code Mode-only `shell` reaches `execute.before` with `codemode: false` and `execute.after` with `codemode: true`. Match claimed captures in `execute.after` by call ID, message ID, session, and agent before checking the tool name; never require `codemode` equality.
- Keep `execute.after` infallible; release the artifact and invalidate the counter on every failure.
- OpenCode V2 hooks run in registration order with no priority. Fail publication if a later `execute.before` hook mutates the claimed command. If a later hook renames the claimed capture call away from `shell`, fail publication, release the artifact in `execute.after`, and leave the replacement tool's result unchanged. Accept two host boundaries: if a later hook renames a claimed capture to an unavailable tool, `execute.after` never runs (recover with `commit_context({ refresh: true })`); if a later plugin renames another tool to `shell`, this guard cannot inspect it.

## Test contracts

- Load `index.ts` in the real in-process `@opencode/core` host (`test/host.test-utils.ts`); never imitate `Plugin.Context`, `Tool.Context`, sessions, or hook registries, and never import `./dist/index.js` from `bun test`.
- Replace host layers only to isolate state or control permissions, flags, storage failures, shell selection, and output limits.
- Give every host and repository its own temp directory for concurrent execution (`bunfig.toml`), and provide a plugin-scoped Effect `TestClock` (`testClock: true`) instead of replacing the host clock, patching `Date.now`, or using `test.serial`.
- Use `test.each` instead of `Promise.all` loops inside one test.
- Real `pwsh` capture, watchdog, and host E2E tests run unconditionally on `win32` and on POSIX whenever `pwsh` is on `PATH`.
