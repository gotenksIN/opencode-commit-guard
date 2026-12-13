import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import nodePath from "node:path";

import type { Plugin } from "@opencode/plugin/effect";
import { Effect, Schema } from "effect";
import type { Semaphore } from "effect";

import { scopePattern } from "./scope.js";
import type { CommitGuardConfig } from "./types.js";

const { dirname, join, relative, resolve } = nodePath;

const version = 2;

const policy = "commit-guard-context-v2";

type Context = Parameters<Plugin.Plugin["effect"]>[0];

export const GpgSignSchema = Schema.Literals(["true", "false", "unset"]);

export type GpgSignState = typeof GpgSignSchema.Type;

export interface Baseline {
  readonly directory: string;
  readonly workdir: string;
  readonly gpgsign: GpgSignState;
  readonly observedScopes: readonly string[];
}

export const BaselineRecordSchema = Schema.Struct({
  schema: Schema.Literal(2),
  directory: Schema.String,
  workdir: Schema.String,
  gpgsign: GpgSignSchema,
  observedScopes: Schema.Array(Schema.String),
});

const isBaselineRecord = Schema.is(BaselineRecordSchema);

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");

export const baselineKey = (scope: string) => `baseline/${scope}`;

export const scopeFor = (
  ctx: Context,
  sessionID: string,
  config: CommitGuardConfig,
  targetDir?: string
) => {
  const { location } = ctx;

  const directory = targetDir ?? location.directory;
  const root = findGitRoot(directory) ?? realpathSync(directory);

  return digest(
    JSON.stringify([
      version,
      location.project.id,
      sessionID,
      root,
      location.workspaceID ?? null,
      policy,
      config.requireScope,
      config.allowedScopes ?? null,
      config.maxLineLength,
    ])
  );
};

const isGitDirectory = (dir: string) => {
  try {
    return existsSync(join(dir, ".git"));
  } catch {
    return false;
  }
};

export const findGitRoot = (startDir: string) => {
  let found: string | undefined;
  let current: string;

  try {
    current = realpathSync(startDir);
  } catch {
    return found;
  }

  while (true) {
    if (isGitDirectory(current)) {
      found = current;
      break;
    }

    const parent = dirname(current);

    if (parent === current) {
      break;
    }

    current = parent;
  }

  return found;
};

const findSubRepos = (dir: string, maxDepth = 2) => {
  const repos: string[] = [];

  const search = (currentDir: string, currentDepth: number) => {
    if (currentDepth > maxDepth) {
      return;
    }

    let entries: Dirent[] = [];

    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue;
      }

      if (
        entry.name.startsWith(".") ||
        entry.name === "node_modules" ||
        entry.name === "dist"
      ) {
        continue;
      }

      const fullPath = join(currentDir, entry.name);

      if (isGitDirectory(fullPath)) {
        repos.push(fullPath);
      } else if (currentDepth < maxDepth) {
        search(fullPath, currentDepth + 1);
      }
    }
  };

  search(dir, 1);

  return repos;
};

export const resolveTargetWorkdir = (
  baseDir: string,
  requestedDir?: string
) => {
  if (requestedDir !== undefined) {
    const resolvedDir = resolve(baseDir, requestedDir);

    if (!existsSync(resolvedDir)) {
      return { error: `Directory "${requestedDir}" does not exist.` };
    }

    try {
      if (!statSync(resolvedDir).isDirectory()) {
        return { error: `Path "${requestedDir}" is not a directory.` };
      }
    } catch {
      return { error: `Could not access directory "${requestedDir}".` };
    }

    const gitRoot = findGitRoot(resolvedDir);

    if (gitRoot === undefined) {
      return {
        error: `Directory "${requestedDir}" is not a Git repository or inside one.`,
      };
    }

    return { workdir: realpathSync(resolvedDir) };
  }

  const currentGitRoot = findGitRoot(baseDir);

  if (currentGitRoot !== undefined) {
    return { workdir: realpathSync(baseDir) };
  }

  const subRepos = findSubRepos(baseDir);
  const [firstRepo] = subRepos;

  if (firstRepo === undefined) {
    return {
      error: `No Git repository found in ${baseDir}. Specify the repository directory with the 'workdir' option, for example: commit_context({ workdir: "path/to/repo" }).`,
    };
  }

  if (subRepos.length === 1) {
    return { workdir: realpathSync(firstRepo) };
  }

  const repoList = subRepos.map((repo) => relative(baseDir, repo)).join(", ");

  return {
    error: `The directory ${baseDir} is not a Git repository. Multiple Git repositories were found: ${repoList}.\nSpecify which repository to target with the 'workdir' option, for example:\ncommit_context({ workdir: "${relative(baseDir, firstRepo)}" })`,
  };
};

export const extractObservedScopes = (logOutput: string) => {
  const scopes: string[] = [];
  const seen = new Set<string>();

  for (const line of logOutput.split(/\r?\n/u)) {
    const scope = scopePattern.exec(line)?.[1];

    if (scope !== undefined && scope.length <= 40 && !seen.has(scope)) {
      seen.add(scope);
      scopes.push(scope);

      if (scopes.length === 3) {
        break;
      }
    }
  }

  return scopes;
};

export const loadBaseline = (
  ctx: Context,
  lock: Semaphore.Semaphore,
  scope: string
) =>
  lock.withPermits(1)(
    Effect.gen(function* readBaseline() {
      const raw = yield* ctx.storage.get(baselineKey(scope));

      return isBaselineRecord(raw)
        ? ({
            directory: raw.directory,
            workdir: raw.workdir,
            gpgsign: raw.gpgsign,
            observedScopes: [...raw.observedScopes],
          } satisfies Baseline)
        : undefined;
    })
  );

export const saveBaseline = (
  ctx: Context,
  lock: Semaphore.Semaphore,
  scope: string,
  baseline: Baseline
) =>
  lock.withPermits(1)(
    ctx.storage.set(baselineKey(scope), {
      schema: version,
      directory: baseline.directory,
      workdir: baseline.workdir,
      gpgsign: baseline.gpgsign,
      observedScopes: [...baseline.observedScopes],
    })
  );

export const removeBaseline = (
  ctx: Context,
  lock: Semaphore.Semaphore,
  scope: string
) => lock.withPermits(1)(ctx.storage.remove(baselineKey(scope)));
