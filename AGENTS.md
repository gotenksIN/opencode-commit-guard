# Agent instructions

## Tooling and dependencies

- Run all repository commands with `bun` / `bun run`; do not use `npm`, `npx`, or `bunx`.
- Keep `devDependencies` on `"latest"` except `"@interfere/landmines": "0.1.1"` (until `ultracite/oxlint/landmines` supports `>= 0.2.0`) and `"effect"` (pinned to the `peerDependencies.effect` floor and externalized with `@opencode/plugin` so `Tool.Error` and Effect runtime identity match the host).
- Fix lint findings in source rather than weakening rules in `oxlint.config.ts`; adjust `landmines-testing/no-flake-masking` only when adding or removing real-subprocess host E2E tests.

## Design invariants

- Fail plugin boundaries via `Effect.fail(new Tool.Error({ message }))`—catching storage defects and omitting raw native or schema `cause` objects—so parallel tool calls settle independently, and never modify Git hooks or repository configuration.
- Route all Git reads through `toolContext.tool.call("shell", ...)` rather than reading `.git` contents directly so OpenCode's shell permission flow authorizes every read.
- Keep mutable state and locks on per-activation `GuardState` rather than at module scope.
- Keep `commit_context` unpinned and Code Mode-eligible so non-Git sessions avoid direct catalog token cost.
- Target PowerShell 7 (`pwsh`) exclusively on Windows; fail fast on `powershell` (5.1) and `cmd` rather than falling back to POSIX or adding legacy Windows shell support.
- Keep `src/shell.ts` focused on `git commit` as a cooperative guardrail: allow unrelated non-Git commands and expansions, and fail closed only on ambiguous `git` invocations or literal `git commit` inside dynamic wrappers.

## Testing

- Exercise plugin integration in the real in-process `@opencode/core` host (`test/host.test-utils.ts`) rather than hand-rolled context, session, or hook fakes, replacing host Effect layers only to isolate temp state or control permissions, flags, storage failures, shell selection, and output limits.
- Use `test.each` for parameterized async cases rather than `Promise.all` loops inside a single test.
