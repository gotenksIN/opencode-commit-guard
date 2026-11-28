import type { Plugin } from "@opencode/plugin/effect";
import { Result, Schema } from "effect";

import { scopePattern } from "./scope.js";
import { defaultConfig, isRecord } from "./types.js";
import type { CommitGuardConfig, JsonValue } from "./types.js";

const RequireScopeSchema = Schema.Boolean;

const MaxLineLengthSchema = Schema.Number.check(
  Schema.makeFilter((value) => Number.isSafeInteger(value) && value >= 0)
);

const RawAllowedScopesSchema = Schema.Array(Schema.Unknown);

const NonEmptyStringSchema = Schema.String.check(
  Schema.makeFilter((value) => value.trim().length > 0)
);

export const parseConfig = (
  options: Plugin.Context["options"] | JsonValue | undefined
) => {
  if (options === undefined) {
    return defaultConfig;
  }

  if (!isRecord(options)) {
    throw new Error("Invalid plugin options; expected an object.");
  }

  if (options.requireSignoff !== undefined) {
    throw new Error(
      "Plugin option requireSignoff has been removed; signoff follows the captured effective commit.gpgsign value. Valid options: requireScope, allowedScopes, maxLineLength."
    );
  }

  const validOptions = ["requireScope", "allowedScopes", "maxLineLength"];

  const unknownKeys = Object.keys(options).filter(
    (key) => !validOptions.includes(key)
  );

  if (unknownKeys.length > 0) {
    throw new Error(
      `Unrecognized plugin options: ${unknownKeys.join(", ")}. Valid options: ${validOptions.join(", ")}.`
    );
  }

  const requireScope = Result.getOrThrowWith(
    Schema.decodeUnknownResult(RequireScopeSchema)(
      options.requireScope === undefined
        ? defaultConfig.requireScope
        : options.requireScope
    ),
    () => new Error("Invalid plugin option requireScope; expected a boolean.")
  );

  const maxLineLength = Result.getOrThrowWith(
    Schema.decodeUnknownResult(MaxLineLengthSchema)(
      options.maxLineLength === undefined
        ? defaultConfig.maxLineLength
        : options.maxLineLength
    ),
    () =>
      new Error(
        "Invalid plugin option maxLineLength; expected an integer greater than or equal to 0."
      )
  );

  let allowedScopes: string[] | undefined;

  if (options.allowedScopes !== undefined) {
    const rawScopes = Result.getOrThrowWith(
      Schema.decodeUnknownResult(RawAllowedScopesSchema)(options.allowedScopes),
      () =>
        new TypeError(
          "Invalid plugin option allowedScopes; expected an array of non-empty strings."
        )
    );

    const scopes: string[] = [];

    for (const item of rawScopes) {
      const value = Result.getOrThrowWith(
        Schema.decodeUnknownResult(NonEmptyStringSchema)(item),
        () =>
          new Error(
            "Invalid plugin option allowedScopes; expected an array of non-empty strings."
          )
      );

      const trimmed = value.trim();

      if (scopePattern.exec(`${trimmed}: Subject`)?.[1] !== trimmed) {
        throw new Error(
          `Invalid plugin option allowedScopes; scope ${JSON.stringify(item)} cannot match the commit scope syntax.`
        );
      }

      scopes.push(trimmed);
    }

    allowedScopes = scopes.length > 0 ? scopes : undefined;
  }

  return {
    requireScope,
    allowedScopes,
    maxLineLength,
    enforceSignoff: defaultConfig.enforceSignoff,
  } satisfies CommitGuardConfig;
};
