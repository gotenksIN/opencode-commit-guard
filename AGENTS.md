# Agent instructions

## Tooling and dependencies

- Use Bun for all repository operations; never use `npm`, `npx`, or `bunx`.
- Keep non-pinned devDependencies on `latest` rather than pinning exact versions.
- Keep `"@interfere/landmines": "0.1.1"` pinned until Ultracite updates `ultracite/oxlint/landmines` for `@interfere/landmines >= 0.2.0`.
- Keep `effect` at `4.1.0` in devDependencies and externalize both `@opencode/plugin` (`^2.5.1` peer floor) and `effect` (`^4.1.0` peer floor) in the bundle so the plugin shares the host's `Tool.Error` class and Effect runtime.
- Never import `@opencode/core` from `src/` or `index.ts`; it is test-only and must never enter `dist/`.
- Keep Ultracite core, anti-slop, and landmines lint rules unrelaxed; `landmines-testing/no-flake-masking` allowlists only the exact real-subprocess timeout count (`test/plugin.test.ts`: 18).
- Keep `proseWrap: "preserve"` in `oxfmt.config.ts`.
- Because `landmines-style/no-comments` forbids prose comments in source and test files (allowing only functional directives, `// SAFETY:` annotations on every type assertion, and TSDoc on exported public API symbols), record non-obvious design rationale and invariants here.
- Do not use the substring `shape` in any symbol name.

## Architecture and capture invariants

- Validate `git commit` in `execute.before` and reject violations via `Effect.fail(new Tool.Error(...))` rather than Effect defects so parallel tool calls settle independently and Git hooks or repository configuration stay untouched.
- Map internal `Schema.TaggedError` failures and storage defects to `Tool.Error` at the `execute.before` and `commit_context` boundaries without attaching raw native or schema error objects.
- Capture Git context in a single `commit_context` turn by delegating three sequential read-only Git commands (`git rev-parse --show-toplevel`, `git config --type=bool --get commit.gpgsign`, and `git log -10 --format=%s` with `git symbolic-ref -q HEAD` on exit `128`) through `toolContext.tool.call("shell", { command, workdir })`. Never spawn `git` directly or read repository history or config from the plugin itself so OpenCode's normal shell permission flow authorizes every read.
- Verify foreground completion metadata on every nested `shell` call (`status: "completed"`, `truncated: false`, optional `timeout: false`, safe integer `exit`, and no `shellID`, `pid`, `signal`, `killed`, or other unexpected keys—name unexpected keys in the failure reason).
- Collapse KV persistence to a single key `baseline/${scope}` storing `{ schema: 2, directory, workdir, gpgsign, observedScopes }` validated with `Schema.is(BaselineRecordSchema)`. Keep `storageLock` (`Semaphore.makeUnsafe(1)`) on per-activation `GuardState` rather than module scope.
- Keep `commit_context` Code Mode-eligible and unpinned so non-Git sessions avoid full catalog token cost, and wire both closed `CommitContextInput` (`Schema.Struct`, `additionalProperties: false`) and typed `CommitContextOutput` (`Schema.Struct`) onto the tool definition. `execute.before` runs before the shell tool's own decoder and receives `unknown`, so it keeps direct field validation.
- Inspect `using (?<shell>[a-z0-9._-]+)\.` from the shell tool description to choose `"pwsh"` or `"posix"` tokenization. Fail fast with a `Tool.Error` when the active shell is `powershell` (5.1) or `cmd` instead of falling back to `"posix"`.
- Keep shell inspection focused on Git commits: track top-level POSIX `case` patterns, unwrap `timeout`/`nice`/`stdbuf`/`setsid`, defer expanded Git global option errors to `commit` subcommands, recognize `git.cmd` on PowerShell 7, allow non-Git dynamic commands, parameter expansions, markdown heredoc backticks, and PowerShell constructs (marking opaque stages as target mutators before a later `git commit`), while still failing closed on ambiguous `git` invocations and literal `git commit` inside `eval`, `Invoke-Expression`/`iex`, or `Start-Process`/`saps`/`start`.
- Reject the removed `requireSignoff` option because signoff policy derives from the captured effective `commit.gpgsign` setting.

## Test contracts

- Load `index.ts` in the real in-process `@opencode/core` host (`test/host.test-utils.ts`); never imitate `Plugin.Context`, `Tool.Context`, sessions, or hook registries, and never import `./dist/index.js` from `bun test`.
- Replace host layers only to isolate state or control permissions, flags, storage failures, shell selection, and output limits.
- Give every host and repository its own temp directory for concurrent execution (`bunfig.toml`).
- Use `test.each` instead of `Promise.all` loops inside one test.
- Real `pwsh` host E2E tests run unconditionally on `win32` and on POSIX whenever `pwsh` is on `PATH`.
