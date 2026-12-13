import antiSlop from "ultracite/oxlint/anti-slop";
import core from "ultracite/oxlint/core";
import landmines from "ultracite/oxlint/landmines";

const bunTestMockPath = {
  name: "bun:test",
  importNames: ["jest", "mock", "vi"],
  message:
    "Use the real in-process @opencode/core host in test/host.test-utils.ts instead of bun:test mocks.",
};

const distImportPattern = {
  regex: "(^|/)dist(/|$)",
  message:
    "Import index.ts or source modules directly instead of built dist/ artifacts.",
};

export default {
  extends: [core, antiSlop, landmines],
  jsPlugins: [...antiSlop.jsPlugins, ...landmines.jsPlugins],
  env: core.env,
  ignorePatterns: [...(core.ignorePatterns ?? []), "dist/**"],
  rules: {
    "oxc/no-accumulating-spread": "error",
    "anti-slop/no-runtime-typeof": ["error", { allowInTypeGuards: false }],
    "landmines-testing/no-flake-masking": [
      "error",
      { allow: { "test/plugin.test.ts": 18 } },
    ],
    "no-restricted-imports": [
      "error",
      {
        paths: [bunTestMockPath],
        patterns: [distImportPattern],
      },
    ],
  },
  overrides: [
    {
      files: ["src/shell.ts"],
      rules: {
        "no-bitwise": ["error", { allow: ["&", "|"] }],
      },
    },
    {
      files: ["index.ts", "src/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              bunTestMockPath,
              {
                name: "child_process",
                message:
                  'Run Git commands through toolContext.tool.call("shell", ...) instead of child_process.',
              },
              {
                name: "node:child_process",
                message:
                  'Run Git commands through toolContext.tool.call("shell", ...) instead of node:child_process.',
              },
            ],
            patterns: [
              distImportPattern,
              {
                regex: "^@opencode/(core|schema|util)(/|$)",
                message:
                  "Keep @opencode/core and host internals restricted to test/; runtime code uses @opencode/plugin.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["index.ts", "src/**/*.ts"],
      excludeFiles: ["**/*.test.ts"],
      rules: {
        "no-restricted-properties": [
          "error",
          {
            object: "Bun",
            property: "spawn",
            message:
              'Run Git commands through toolContext.tool.call("shell", ...) instead of Bun.spawn.',
          },
          {
            object: "Bun",
            property: "spawnSync",
            message:
              'Run Git commands through toolContext.tool.call("shell", ...) instead of Bun.spawnSync.',
          },
          {
            object: "Bun",
            property: "$",
            message:
              'Run Git commands through toolContext.tool.call("shell", ...) instead of Bun.$.',
          },
        ],
      },
    },
  ],
};
