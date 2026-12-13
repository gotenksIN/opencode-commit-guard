import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Tool } from "@opencode/plugin/effect";
import { Effect } from "effect";

import { parseConfig } from "../src/config.js";
import type { JsonValue } from "../src/types.js";
import { isJSONString, isRecord } from "../src/types.js";
import { createTempRepo, expectRejects } from "./helpers.test-utils.js";
import { createHost } from "./host.test-utils.js";
import type { Host, HostOptions } from "./host.test-utils.js";

const pwshBinary = Bun.which("pwsh");

const hasPwsh = process.platform === "win32" || pwshBinary !== null;

const { join } = path;

const timeout = 30_000;

const frozen = "Frozen commit baseline";

const unverified =
  "Shell capture result lacks verified foreground completion metadata";

interface Fixture {
  readonly repo: (signing?: string, parent?: string) => string;
  readonly temp: (prefix: string) => string;
  readonly host: (options: HostOptions) => Promise<Host>;
}

const withFixture = async (run: (fixture: Fixture) => Promise<void>) => {
  const teardown: (() => void)[] = [];
  const hosts: Host[] = [];

  try {
    await run({
      repo: (signing, parent) => createTempRepo(teardown, signing, parent),
      temp: (prefix) => {
        const directory = mkdtempSync(join(tmpdir(), prefix));

        teardown.push(() => {
          rmSync(directory, { recursive: true, force: true });
        });

        return directory;
      },
      host: async (options) => {
        const host = await createHost(options);

        hosts.push(host);

        return host;
      },
    });
  } finally {
    await Promise.allSettled(
      hosts.map(async (host) => {
        await host.close();
      })
    );

    for (const close of teardown.toReversed()) {
      close();
    }
  }
};

const scenario = (run: (fixture: Fixture) => Promise<void>) => async () => {
  await withFixture(run);
};

type Result = Awaited<ReturnType<Host["execute"]>>;

const text = (result: Result) =>
  result.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");

const shell = async (
  host: Host,
  command: string,
  workdir?: string,
  extra: Record<string, JsonValue> = {}
) =>
  await host.execute(
    "shell",
    workdir === undefined
      ? { ...extra, command }
      : { ...extra, command, workdir }
  );

const rejects = async (
  promise: Promise<unknown>,
  expected: string | RegExp
) => {
  const error = await expectRejects(promise, expected);

  expect(error).toBeInstanceOf(Tool.Error);

  return error;
};

const commitInRepo = (directory: string, message: string) => {
  expect(
    Bun.spawnSync([
      "git",
      "-C",
      directory,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      message,
    ]).exitCode
  ).toBe(0);
};

const setGpgSign = (directory: string, value: string) => {
  expect(
    Bun.spawnSync(["git", "-C", directory, "config", "commit.gpgsign", value])
      .exitCode
  ).toBe(0);
};

describe("single-turn commit_context capture", () => {
  test(
    "captures baseline in one call with typed output and observed scopes",
    scenario(async ({ repo, host: start }) => {
      const directory = repo("true");
      const canonical = realpathSync(directory);

      commitInRepo(directory, "build: Initial setup");
      commitInRepo(directory, "shell: Add wrapper support");
      commitInRepo(directory, "build: Second build tweak");
      commitInRepo(directory, "plugin: Single-turn capture");
      commitInRepo(directory, "docs: Fourth scope ignored");

      const host = await start({ directory });

      await rejects(
        shell(host, 'git commit --allow-empty -s -m "core: Before baseline"'),
        "No published baseline"
      );

      const captured = await host.execute("commit_context", {});
      const body = text(captured);

      expect(body).toContain(frozen);
      expect(body).toContain(
        "Effective commit.gpgsign: true. Add -s or --signoff."
      );
      expect(body).toContain(
        "Observed scope examples (not an allowlist): docs, plugin, build."
      );
      expect(body).not.toContain("user.signingkey");
      expect(captured.output).toEqual({
        directory: canonical,
        workdir: canonical,
        requireScope: true,
        allowedScopes: null,
        maxLineLength: 72,
        enforceSignoff: true,
        gpgsign: "true",
        observedScopes: ["docs", "plugin", "build"],
      });

      await rejects(
        shell(host, 'git commit --allow-empty -m "core: Missing signoff"'),
        "Missing commit signoff"
      );

      const committed = await shell(
        host,
        'git commit --no-gpg-sign --allow-empty -s -m "core: Valid signed off commit"'
      );

      expect(committed.metadata?.exit).toBe(0);
    }),
    timeout
  );

  test.each([
    ["true", "true", true],
    ["false", "false", false],
    [undefined, "unset", false],
  ] as const)(
    "enforces signoff policy from commit.gpgsign=%s",
    async (signing, expectedState, enforceSignoff) => {
      await withFixture(async ({ repo, host: start }) => {
        const directory = repo(signing);
        const host = await start({ directory });
        const captured = await host.execute("commit_context", {});

        expect(captured.output).toMatchObject({
          gpgsign: expectedState,
          enforceSignoff,
          observedScopes: [],
        });

        if (enforceSignoff) {
          await rejects(
            shell(host, 'git commit --allow-empty -m "core: Unsigned"'),
            "Missing commit signoff"
          );
        }

        const committed = await shell(
          host,
          enforceSignoff
            ? 'git commit --no-gpg-sign --allow-empty -s -m "core: Signed"'
            : 'git commit --allow-empty -m "core: Unsigned ok"'
        );

        expect(committed.metadata?.exit).toBe(0);
      });
    },
    timeout
  );

  test(
    "reuses cached baseline until refresh:true is passed",
    scenario(async ({ repo, host: start }) => {
      const directory = repo("false");
      const host = await start({ directory });

      const first = await host.execute("commit_context", {});

      expect(first.output).toMatchObject({
        gpgsign: "false",
        enforceSignoff: false,
      });

      setGpgSign(directory, "true");

      const cached = await host.execute("commit_context", {});

      expect(cached.output).toMatchObject({
        gpgsign: "false",
        enforceSignoff: false,
      });

      const refreshed = await host.execute("commit_context", { refresh: true });

      expect(refreshed.output).toMatchObject({
        gpgsign: "true",
        enforceSignoff: true,
      });

      await rejects(
        shell(host, 'git commit --allow-empty -m "core: Needs signoff now"'),
        "Missing commit signoff"
      );
    }),
    timeout
  );

  test(
    "rejects invalid commit.gpgsign and clears any previously published baseline on refresh",
    scenario(async ({ repo, host: start }) => {
      const directory = repo("false");
      const host = await start({ directory });

      await host.execute("commit_context", {});
      setGpgSign(directory, "maybe");

      await rejects(
        host.execute("commit_context", { refresh: true }),
        "Git could not read commit.gpgsign as valid"
      );

      await rejects(
        shell(host, 'git commit --allow-empty -m "core: Should be blocked"'),
        "No published baseline"
      );
    }),
    timeout
  );
});

describe("capture verification and failure paths", () => {
  test.each([
    ["shellID", { shellID: "sh_bg" }, "unexpected keys: shellID"],
    ["pid", { pid: 1234 }, "unexpected keys: pid"],
    ["signal", { signal: "SIGTERM" }, "unexpected keys: signal"],
    ["killed", { killed: true }, "unexpected keys: killed"],
    ["truncated", { truncated: true }, unverified],
    ["timeout", { timeout: true }, unverified],
    ["status running", { status: "running" }, unverified],
    ["non-numeric exit", { exit: "0" }, unverified],
  ] as const)(
    "rejects unverified nested shell metadata: %s",
    async (_label, patch, expected) => {
      await withFixture(async ({ repo, host: start }) => {
        const directory = repo("false");
        const host = await start({ directory });

        await host.hookAfter((event) =>
          Effect.sync(() => {
            if (event.tool === "shell" && event.status === "completed") {
              event.result = {
                ...event.result,
                metadata: {
                  ...event.result.metadata,
                  ...patch,
                },
              };
            }
          })
        );

        await rejects(host.execute("commit_context", {}), expected);
        await rejects(
          shell(host, 'git commit --allow-empty -m "core: No baseline"'),
          "No published baseline"
        );
      });
    },
    timeout
  );

  test(
    "fails cleanly when shell permission is denied during commit_context",
    scenario(async ({ repo, host: start }) => {
      const directory = repo("false");
      const host = await start({ directory });

      host.deny("shell");

      await rejects(
        host.execute("commit_context", {}),
        /permission|blocked|denied/iu
      );
    }),
    timeout
  );

  test(
    "fails cleanly when KV storage fails during baseline publication",
    scenario(async ({ repo, host: start }) => {
      const directory = repo("false");
      const host = await start({ directory });

      host.failStorage();

      await rejects(
        host.execute("commit_context", {}),
        "Failed to persist commit baseline"
      );
      host.clearStorageFailure();
      await rejects(
        shell(host, 'git commit --allow-empty -m "core: Not published"'),
        "No published baseline"
      );
    }),
    timeout
  );
});

describe("repository, session, and persistence flows", () => {
  test(
    "supports directory alias, subdirectories, symlinks, and single sub-repo discovery",
    scenario(async ({ repo, temp, host: start }) => {
      const parent = temp("commit-guard-parent-");
      const repoDir = repo("false", parent);
      const canonical = realpathSync(repoDir);
      const nested = join(repoDir, "src", "nested");
      const link = join(temp("commit-guard-link-"), "repo-link");

      mkdirSync(nested, { recursive: true });
      symlinkSync(repoDir, link);

      const host = await start({ directory: parent });
      const discovered = await host.execute("commit_context", {});

      expect(discovered.output).toMatchObject({
        directory: canonical,
        workdir: canonical,
      });

      const viaAlias = await host.execute("commit_context", {
        directory: nested,
        refresh: true,
      });

      expect(viaAlias.output).toMatchObject({
        directory: canonical,
        workdir: realpathSync(nested),
      });

      const committed = await shell(
        host,
        'git commit --allow-empty -m "core: Commit via symlink"',
        link
      );

      expect(committed.metadata?.exit).toBe(0);
    }),
    timeout
  );

  test(
    "rejects non-repo, missing, file, and ambiguous multi-repo targets",
    scenario(async ({ repo, temp, host: start }) => {
      const parent = temp("commit-guard-multi-");
      const filePath = join(parent, "notes.txt");

      writeFileSync(filePath, "hello");
      const host = await start({ directory: parent });

      await rejects(
        host.execute("commit_context", {}),
        "No Git repository found"
      );
      await rejects(
        host.execute("commit_context", { workdir: "missing" }),
        "does not exist"
      );
      await rejects(
        host.execute("commit_context", { workdir: filePath }),
        "is not a directory"
      );

      repo("false", parent);
      repo("false", parent);

      await rejects(
        host.execute("commit_context", {}),
        "Multiple Git repositories were found"
      );
    }),
    timeout
  );

  test.each(["remote", "mismatch"] as const)(
    "rejects remote workspace mode: %s",
    async (mode) => {
      await withFixture(async ({ repo, host: start }) => {
        const directory = repo("false");

        const host = await start({
          directory,
          workspace: mode === "remote" ? "wrk_remote" : undefined,
          sessionWorkspace: "wrk_remote",
        });

        await rejects(
          host.execute("commit_context", {}),
          "unavailable for remote workspaces"
        );
        await rejects(
          shell(host, 'git commit --allow-empty -m "core: Remote"'),
          mode === "remote"
            ? "Remote workspace commits cannot use local commit context"
            : "Commit target is ambiguous"
        );
      });
    },
    timeout
  );

  test(
    "persists single-key baseline across plugin unload and reload",
    scenario(async ({ repo, temp, host: start }) => {
      const directory = repo("true");
      const database = join(temp("commit-guard-persist-"), "opencode.db");
      const host = await start({ directory, database });

      await host.execute("commit_context", {});
      await host.unload();
      await host.reload();

      await rejects(
        shell(host, 'git commit --allow-empty -m "core: Missing signoff"'),
        "Missing commit signoff"
      );

      const committed = await shell(
        host,
        'git commit --no-gpg-sign --allow-empty -s -m "core: Persisted"'
      );

      expect(committed.metadata?.exit).toBe(0);
    }),
    timeout
  );
});

describe("strict Windows pwsh detection", () => {
  test.each(["powershell", "powershell.exe", "cmd", "cmd.exe"])(
    "fails fast when shell description reports %s",
    async (shellName) => {
      await withFixture(async ({ repo, host: start }) => {
        const directory = repo("false");

        const host = await start({
          directory,
          setup: (ctx) =>
            ctx.tool.hook("execute.before", (event) =>
              Effect.sync(() => {
                if (event.tool === "shell" && event.info !== undefined) {
                  Object.defineProperty(event, "info", {
                    value: {
                      ...event.info,
                      description: `Execute a shell command. Commands run on Windows using ${shellName}.`,
                    },
                    configurable: true,
                  });
                }
              })
            ),
        });

        await rejects(
          shell(host, "git status"),
          "PowerShell 7 (pwsh) is required on Windows"
        );
        await rejects(
          host.execute("commit_context", {}),
          "PowerShell 7 (pwsh) is required on Windows"
        );
      });
    },
    timeout
  );
});

describe("tool pass-through and guardrails", () => {
  test(
    "allows help, non-commit commands, and non-Git dynamic commands without a baseline",
    scenario(async ({ repo, host: start }) => {
      const directory = repo("true");

      const host = await start({
        directory,
        shell:
          process.platform === "win32"
            ? (pwshBinary ?? "pwsh")
            : (Bun.which("bash") ?? "/bin/sh"),
      });

      await shell(host, "git commit --help");
      await shell(host, "git status");

      if (process.platform === "win32") {
        await shell(host, "Write-Output 'ok'");
        await rejects(
          shell(host, "iex 'git commit -m bad'"),
          "Cannot validate git commit through iex"
        );
      } else {
        await shell(host, 'case "a" in cd) echo ok ;; a) echo ok ;; esac');
        await shell(host, `echo "\${DIR:-$(pwd)}"`);
        await rejects(
          shell(host, 'eval "git commit -m bad"'),
          "Cannot validate git commit through eval"
        );
      }
    }),
    timeout
  );

  test(
    "rejects ambiguous targets on git commit",
    scenario(async ({ repo, host: start }) => {
      const directory = repo("false");
      const host = await start({ directory });

      await host.execute("commit_context", {});
      await rejects(
        shell(host, `git -C "${directory}" commit --allow-empty -m "core: C"`),
        "Commit target is ambiguous"
      );
      await rejects(
        shell(host, 'cd . && git commit --allow-empty -m "core: Cd"'),
        "Commit target is ambiguous"
      );
    }),
    timeout
  );

  test.each([
    ["non-object input", "git status", "Cannot inspect non-object tool input"],
    [
      "non-string command",
      { command: 42 },
      "Invalid command; expected a literal command string",
    ],
    [
      "non-string workdir",
      { command: "git status", workdir: 42 },
      "Invalid workdir; expected a string",
    ],
    [
      "non-boolean background",
      { command: "git status", background: "true" },
      "Invalid background; expected a boolean",
    ],
  ] as const)(
    "validates raw shell input in execute.before before the tool decoder: %s",
    async (_label, rawInput, expected) => {
      await withFixture(async ({ repo, host: start }) => {
        const host = await start({ directory: repo("false") });

        await rejects(host.execute("shell", rawInput), expected);
      });
    }
  );
});

describe("full Code Mode", () => {
  test(
    "exposes unpinned commit_context with typed Code Mode output",
    scenario(async ({ repo, host: start }) => {
      const directory = repo("true");
      const canonical = realpathSync(directory);

      commitInRepo(directory, "codemode: Seed scope");

      const host = await start({ directory, codemode: true });
      const directDefs = await host.definitions();

      expect(directDefs.some((item) => item.name === "commit_context")).toBe(
        false
      );

      const result = await host.execute("execute", {
        code: `const found = search({ namespace: "commit_context" });
const baseline = await tools.commit_context({});
return { found: found.items.map((item) => item.path), baseline };`,
      });

      const output = isRecord(result.output) ? result.output.output : "";

      expect(JSON.parse(isJSONString(output) ? output : "")).toEqual({
        found: ["tools.commit_context"],
        baseline: {
          directory: canonical,
          workdir: canonical,
          requireScope: true,
          allowedScopes: null,
          maxLineLength: 72,
          enforceSignoff: true,
          gpgsign: "true",
          observedScopes: ["codemode"],
        },
      });

      const committed = await shell(
        host,
        'git commit --no-gpg-sign --allow-empty -s -m "codemode: Commit after typed capture"'
      );

      expect(committed.metadata?.exit).toBe(0);
    }),
    timeout
  );
});

describe("PowerShell 7 (pwsh) host E2E", () => {
  test.skipIf(!hasPwsh)(
    "captures context in one turn, handles unborn repos and invalid gpgsign, and validates pwsh here-string commits",
    scenario(async ({ repo, host: start }) => {
      const directory = repo("true");

      const host = await start({
        directory,
        shell: pwshBinary ?? "pwsh",
      });

      const unborn = await host.execute("commit_context", {});

      expect(unborn.output).toMatchObject({
        gpgsign: "true",
        enforceSignoff: true,
        observedScopes: [],
      });

      commitInRepo(directory, "pwsh: Seed scope");

      const captured = await host.execute("commit_context", { refresh: true });

      expect(captured.output).toMatchObject({
        gpgsign: "true",
        enforceSignoff: true,
        observedScopes: ["pwsh"],
      });

      await rejects(
        shell(
          host,
          "@'\ncore: Missing signoff\n'@ | git commit --allow-empty -F -"
        ),
        "Missing commit signoff"
      );

      const committed = await shell(
        host,
        "@'\ncore: Piped pwsh body\n\nSecond line from here-string.\n'@ | git commit --no-gpg-sign --allow-empty -s -F -"
      );

      expect(committed.metadata?.exit).toBe(0);

      setGpgSign(directory, "maybe");
      await rejects(
        host.execute("commit_context", { refresh: true }),
        "Git could not read commit.gpgsign as valid"
      );
    }),
    timeout
  );
});

describe("configuration", () => {
  test.each([null, [], false, "options", 1].map((options) => ({ options })))(
    "rejects non-object configuration: %j",
    ({ options }) => {
      expect(() => parseConfig(options)).toThrow("expected an object");
    }
  );

  test("normalizes empty allowlists and rejects unknown keys", () => {
    expect(parseConfig(undefined).allowedScopes).toBeUndefined();
    expect(parseConfig({ allowedScopes: [] }).allowedScopes).toBeUndefined();
    expect(parseConfig({ allowedScopes: [" core "] }).allowedScopes).toEqual([
      "core",
    ]);
    const emptyOptions: Record<string, JsonValue> = {};

    Object.setPrototypeOf(emptyOptions, null);
    expect(parseConfig(emptyOptions).requireScope).toBe(true);

    for (const options of [
      { typo: true },
      { allowedScopes: [""] },
      { allowedScopes: [1] },
      { maxLineLength: 1.5 },
      { maxLineLength: Number.NaN },
    ]) {
      expect(() => parseConfig(options)).toThrow();
    }

    expect(() => parseConfig({ typo: true })).toThrow(
      "Valid options: requireScope, allowedScopes, maxLineLength"
    );
  });

  test("rejects impossible allowed scopes", () => {
    for (const scope of [
      "bad scope",
      "foo@bar",
      "core:",
      "core: Subject",
      "feat()",
      "(core)",
    ]) {
      expect(() => parseConfig({ allowedScopes: [scope] })).toThrow(
        `scope ${JSON.stringify(scope)} cannot match`
      );
    }

    expect(
      parseConfig({
        allowedScopes: ["core", "feat(core)", "foo/bar", "build-tools"],
      }).allowedScopes
    ).toEqual(["core", "feat(core)", "foo/bar", "build-tools"]);
  });

  test.each([
    [
      { requireScope: "invalid" },
      "Invalid plugin option requireScope; expected a boolean.",
    ],
    [
      { allowedScopes: "not-an-array" },
      "Invalid plugin option allowedScopes; expected an array of non-empty strings.",
    ],
    [
      { maxLineLength: -5 },
      "Invalid plugin option maxLineLength; expected an integer greater than or equal to 0.",
    ],
    [{ requireSignoff: true }, "Plugin option requireSignoff has been removed"],
    [
      { typo: true },
      "Valid options: requireScope, allowedScopes, maxLineLength",
    ],
  ])(
    "rejects plugin options %j during host setup",
    async (options, expected) => {
      await withFixture(async ({ repo, host: start }) => {
        await expectRejects(start({ directory: repo(), options }), expected);
      });
    },
    timeout
  );

  test(
    "applies allowedScopes, maxLineLength, and requireScope overrides",
    scenario(async ({ repo, host: start }) => {
      const directory = repo("true");

      const scoped = await start({
        directory,
        options: { allowedScopes: ["kernel", "releasetools"] },
      });

      await scoped.execute("commit_context", {});

      const scopedCommit = await shell(
        scoped,
        'git commit --no-gpg-sign --allow-empty -s -m "kernel: fix race"',
        directory
      );

      expect(scopedCommit.metadata?.exit).toBe(0);
      await rejects(
        shell(
          scoped,
          'git commit --no-gpg-sign --allow-empty -s -m "ui: update colors"',
          directory
        ),
        'Scope "ui" is not in the allowed scopes list'
      );

      const long = await start({ directory, options: { maxLineLength: 100 } });
      const eighty = `kernel: ${"a".repeat(75)}`;

      await long.execute("commit_context", {});

      const longCommit = await shell(
        long,
        `git commit --no-gpg-sign --allow-empty -s -m "${eighty}"`,
        directory
      );

      expect(longCommit.metadata?.exit).toBe(0);

      const free = await start({ directory, options: { requireScope: false } });

      await free.execute("commit_context", {});

      const freeCommit = await shell(
        free,
        'git commit --no-gpg-sign --allow-empty -s -m "Freeform commit title without scope"',
        directory
      );

      expect(freeCommit.metadata?.exit).toBe(0);
    }),
    timeout
  );

  test(
    "publishes a closed JSON Schema for commit_context in the host tool catalog",
    scenario(async ({ repo, host: start }) => {
      const directory = repo();
      const host = await start({ directory });
      const definitions = await host.definitions(["commit_context"]);
      const tool = definitions.find((item) => item.name === "commit_context");

      expect(tool).toBeDefined();
      expect(tool?.inputSchema.type).toBe("object");
      expect(tool?.inputSchema.additionalProperties).toBe(false);
      expect(tool?.inputSchema.required).toBeUndefined();
      expect(isRecord(tool?.inputSchema.properties)).toBe(true);

      const properties = isRecord(tool?.inputSchema.properties)
        ? tool.inputSchema.properties
        : {};

      expect(Object.keys(properties).toSorted()).toEqual([
        "directory",
        "refresh",
        "workdir",
      ]);
      expect(properties).toEqual({
        refresh: { type: "boolean" },
        workdir: {
          type: "string",
          description:
            "Working directory of the Git repository relative to the session directory or absolute.",
        },
        directory: {
          type: "string",
          description:
            "Path to the Git repository checkout (alias for workdir).",
        },
      });
    })
  );
});
