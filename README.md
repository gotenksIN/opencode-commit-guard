# opencode-commit-guard

This OpenCode V2 plugin checks Git commit messages before an agent runs `git commit`.
It requires `@opencode/plugin` 2.5.1 or newer and `effect` 4.1.0 or newer.

## Overview

The plugin inspects every `shell` and `bash` tool call before it runs, across POSIX shells and PowerShell 7 (`pwsh`).
If a `git commit` breaks a formatting rule, the plugin rejects the tool call with an error.
The error lists each violation and shows a conforming example, so the agent can fix the message and retry.

Before the first commit in each session and checkout, the agent captures a Git baseline with the `commit_context` tool.
`commit_context` runs three read-only Git checks through OpenCode's `shell` tool in one turn, stores the baseline, and returns both human-readable rules and typed Code Mode output.
The baseline records the effective `commit.gpgsign` setting, which determines whether a commit needs a signoff.
On Windows, the plugin requires PowerShell 7 (`pwsh`) and rejects `powershell` (5.1) and `cmd`.

The plugin does not change Git hooks or repository configuration.

## Installation

Add the package to your `opencode.json` or `opencode.jsonc` file:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-commit-guard",
    },
  ],
}
```

Set options on the plugin entry:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-commit-guard",
      "options": {
        "requireScope": true,
        "allowedScopes": ["kernel", "build", "ui"],
        "maxLineLength": 72,
      },
    },
  ],
}
```

| Option          | Default | Allowed values                                                                     |
| --------------- | ------- | ---------------------------------------------------------------------------------- |
| `requireScope`  | `true`  | Boolean. Requires a `<scope>: <subject>` first line.                               |
| `allowedScopes` | none    | Array of non-empty scope names. An empty array allows any scope.                   |
| `maxLineLength` | `72`    | Integer of 0 or more. Limits each subject and body line. Set `0` to remove limits. |

The plugin rejects unknown options, including `requireSignoff`.

## Usage

1. Ask your agent to commit changes in your repository.
2. Before the first commit in a session and checkout, your agent calls `commit_context`.
   Approve the nested read-only `git` shell commands when OpenCode prompts you.
3. Wait for `commit_context` to return `Frozen commit baseline` with the commit rules for the checkout.

Ask your agent to refresh the baseline (`commit_context` with `refresh: true`) after you switch branches, change signing settings, or change commit instructions.

## Formatting rules

- **Scope**: The first line uses `<scope>: <subject>`, for example `kernel: fix race` or `feat(parser): add subshells`.
- **Allowed scopes**: If `allowedScopes` has entries, the scope must match one of them.
- **Line length**: No subject or body line exceeds `maxLineLength`.
- **Signoff**: If the captured `commit.gpgsign` is `true`, add `-s` or a `Signed-off-by:` trailer.
  Signoff is not a cryptographic signature.
- **Literal messages**: Supply messages with `-m`, `--message`, one quoted heredoc on POSIX standard input, or a single literal here-string pipeline in PowerShell 7.
  The plugin rejects message files, shell expansion in messages, and `--trailer`.
- **Direct target**: Run `git commit` directly in the captured checkout.
  The plugin rejects `git -C`, Git directory flags, Git environment overrides, and directory-changing wrappers.

In POSIX shells, use real newlines inside `$'...'` for a message body:

```bash
git commit -s -m $'kernel: Fix race in thermal driver\n\nHold the lock while the sensor list changes.'
```

In PowerShell 7 (`pwsh`), use single quotes or pipe a literal here-string to `git commit -F -`:

```powershell
@'
kernel: Fix race in thermal driver

Hold the lock while the sensor list changes.
'@ | git commit -s -F -
```

`git commit --help` and `git commit -h` do not need a baseline.
