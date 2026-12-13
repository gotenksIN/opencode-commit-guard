import { describe, expect, test } from "bun:test";

import { parseConfig } from "../src/config.js";
import type { JsonValue } from "../src/types.js";

describe("parseConfig", () => {
  test.each([null, [], false, "options", 1].map((options) => ({ options })))(
    "rejects non-object configuration: %j",
    ({ options }) => {
      expect(() => parseConfig(options)).toThrow("expected an object");
    }
  );

  test("normalizes defaults, null-prototype objects, and allowedScopes", () => {
    expect(parseConfig(undefined).allowedScopes).toBeUndefined();
    expect(parseConfig({ allowedScopes: [] }).allowedScopes).toBeUndefined();
    expect(parseConfig({ allowedScopes: [" core "] }).allowedScopes).toEqual([
      "core",
    ]);

    const emptyOptions: Record<string, JsonValue> = {};

    Object.setPrototypeOf(emptyOptions, null);
    expect(parseConfig(emptyOptions).requireScope).toBe(true);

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
      { allowedScopes: [""] },
      "Invalid plugin option allowedScopes; expected an array of non-empty strings.",
    ],
    [
      { allowedScopes: [1] },
      "Invalid plugin option allowedScopes; expected an array of non-empty strings.",
    ],
    [
      { maxLineLength: -5 },
      "Invalid plugin option maxLineLength; expected an integer greater than or equal to 0.",
    ],
    [
      { maxLineLength: 1.5 },
      "Invalid plugin option maxLineLength; expected an integer greater than or equal to 0.",
    ],
    [
      { maxLineLength: Number.NaN },
      "Invalid plugin option maxLineLength; expected an integer greater than or equal to 0.",
    ],
    [{ requireSignoff: true }, "Plugin option requireSignoff has been removed"],
    [
      { typo: true },
      "Valid options: requireScope, allowedScopes, maxLineLength",
    ],
  ])("rejects invalid option %j", (options, expected) => {
    expect(() => parseConfig(options)).toThrow(expected);
  });

  test.each([
    "bad scope",
    "foo@bar",
    "core:",
    "core: Subject",
    "feat()",
    "(core)",
  ])("rejects impossible allowed scope %s", (scope) => {
    expect(() => parseConfig({ allowedScopes: [scope] })).toThrow(
      `scope ${JSON.stringify(scope)} cannot match`
    );
  });
});
