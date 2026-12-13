import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Schema } from "effect";

import { createTempRepo } from "../test/helpers.test-utils.js";
import {
  baselineKey,
  BaselineRecordSchema,
  extractObservedScopes,
  findGitRoot,
  resolveTargetWorkdir,
} from "./capture.js";

const { join } = path;

const withTempDir = (run: (dir: string) => void) => {
  const dir = mkdtempSync(join(tmpdir(), "commit-guard-capture-"));

  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("capture helpers", () => {
  test("extracts up to three unique valid scopes within 40 characters", () => {
    const longScope = `${"a".repeat(41)}: Too long scope`;

    expect(
      extractObservedScopes(
        [
          "feat(parser): Add case tracking",
          "shell: Fix wrapper",
          "feat(parser): Duplicate scope",
          longScope,
          "not a scoped subject",
          "plugin: Single-turn capture",
          "docs: Should be ignored as fourth",
        ].join("\n")
      )
    ).toEqual(["feat(parser)", "shell", "plugin"]);

    expect(extractObservedScopes("")).toEqual([]);
  });

  test("validates schema v2 baseline records with Schema.is", () => {
    const isRecord = Schema.is(BaselineRecordSchema);

    expect(
      isRecord({
        schema: 2,
        directory: "/repo",
        workdir: "/repo/sub",
        gpgsign: "true",
        observedScopes: ["core", "shell"],
      })
    ).toBe(true);

    expect(
      isRecord({
        schema: 1,
        directory: "/repo",
        workdir: "/repo",
        gpgsign: "true",
        observedScopes: [],
      })
    ).toBe(false);

    expect(
      isRecord({
        schema: 2,
        directory: "/repo",
        workdir: "/repo",
        gpgsign: "error",
        observedScopes: [],
      })
    ).toBe(false);

    expect(baselineKey("abc123")).toBe("baseline/abc123");
  });

  test("resolves repository roots, nested subdirectories, and sub-repositories", () => {
    withTempDir((root) => {
      const cleanup: (() => void)[] = [];

      try {
        const repo = createTempRepo(cleanup, undefined, root);
        const nested = join(repo, "packages", "core");
        mkdirSync(nested, { recursive: true });
        const canonicalRepo = realpathSync(repo);
        const canonicalNested = realpathSync(nested);

        expect(findGitRoot(nested)).toBe(canonicalRepo);
        expect(resolveTargetWorkdir(nested)).toEqual({
          workdir: canonicalNested,
        });
        expect(resolveTargetWorkdir(root)).toEqual({ workdir: canonicalRepo });

        const secondRepo = createTempRepo(cleanup, undefined, root);
        const multi = resolveTargetWorkdir(root);

        expect(multi.error).toContain("Multiple Git repositories were found");
        expect(resolveTargetWorkdir(root, secondRepo)).toEqual({
          workdir: realpathSync(secondRepo),
        });

        const filePath = join(root, "file.txt");
        writeFileSync(filePath, "hello");
        expect(resolveTargetWorkdir(root, filePath).error).toContain(
          "is not a directory"
        );
        expect(
          resolveTargetWorkdir(root, join(root, "missing")).error
        ).toContain("does not exist");
      } finally {
        for (const close of cleanup.toReversed()) {
          close();
        }
      }
    });
  });
});
