# opencode-commit-guard

`opencode-commit-guard` checks Git commit messages before an agent runs `git commit` in OpenCode.
If a commit breaks a rule, the plugin rejects the command and lists each violation.
The plugin does not modify Git hooks or repository configuration.

Requires OpenCode 2.5.1 or newer.
Windows requires PowerShell 7 (`pwsh`).
The plugin rejects Windows PowerShell 5.1 (`powershell`) and `cmd`.

## Installation

Add the plugin to `opencode.json` or `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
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

Omit `"options"` to use the default settings.
The plugin rejects unknown options.

| Option          | Default | Description                                                           |
| --------------- | ------- | --------------------------------------------------------------------- |
| `requireScope`  | `true`  | Require a `<scope>: <subject>` subject line.                          |
| `allowedScopes` | none    | Restrict scopes to listed names. An empty array allows any scope.     |
| `maxLineLength` | `72`    | Limit each subject and body line. Set `0` to disable the length rule. |

## Usage

1. Ask your agent to commit changes in your repository.
2. Approve the read-only `git` commands when the agent calls `commit_context` before the first commit in a session and checkout.
3. Ask your agent to refresh the baseline (`commit_context` with `refresh: true`) after you switch branches, change `commit.gpgsign`, or update commit rules.

## Enforced rules

- **Scope and length**: The subject line must match `requireScope` and `allowedScopes` (including `type(scope)` prefixes).
  Every subject and body line must stay within `maxLineLength`.
- **Signoff**: When the captured `commit.gpgsign` value is `true`, commits must include `-s`, `--signoff`, or a `Signed-off-by:` trailer.
- **Literal messages**: Commits must supply literal inline messages without shell expansion, external message files, or `--trailer`.
- **Direct target**: Commits must run directly in the captured checkout without `git -C`, Git directory or environment overrides, or directory-changing wrappers.
