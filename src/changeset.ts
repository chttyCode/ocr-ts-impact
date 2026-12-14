import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { isAnalyzable, isIgnoredPath, type Ranges } from "./util";

/** The empty tree object: a valid diff endpoint in every repository, including one without commits. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const PATCH_PATHSPEC_CHUNK = 40;
const BASE_CONTENT_CONCURRENCY = 8;

export type FileStatus = "A" | "M" | "D";

export interface ChangedFile {
  /** Repository-relative path with forward slashes. */
  path: string;
  status: FileStatus;
  /** 1-based inclusive line ranges added to the new file; null means the whole file is new. */
  addedRanges: Ranges | null;
}

export interface Changeset {
  root: string;
  baseSpec: string;
  baseSha: string;
  headSpec?: string;
  headSha?: string;
  files: ChangedFile[];
  /** TypeScript/JavaScript files whose working-tree content differs from head (committed-range mode only). */
  driftedFiles: string[];
  description: string;
}

export interface RevisionOptions {
  base?: string;
  head?: string;
}

function git(root: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["--no-optional-locks", "-c", "core.quotepath=false", ...args],
      { cwd: root, maxBuffer: 256 * 1024 * 1024, encoding: "utf8" },
      (error, stdout) => {
        if (error) {
          // Outside a repository Git writes nothing to stderr for some commands, so fall back to the message.
          const details = [error.stderr ?? "", error.message ?? ""].join("\n");
          const firstLine = details.split("\n").find((line) => line.trim() !== "") ?? "";
          reject(new Error(`git ${args[0]} failed in ${root}: ${firstLine.trim()}`));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

async function resolveRevision(root: string, spec: string, what: string): Promise<string> {
  try {
    return (await git(root, ["rev-parse", "--verify", "--quiet", `${spec}^{commit}`])).trim();
  } catch {
    throw new Error(`The ${what} revision "${spec}" was not found in this repository.`);
  }
}

function parseNameStatus(output: string): ChangedFile[] {
  const tokens = output.split("\0");
  const files: ChangedFile[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i];
    const filePath = tokens[i + 1];
    if (!filePath) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      // Rename and copy entries carry a second path; --no-renames keeps them out of the output.
      i += 1;
      continue;
    }
    const normalized: FileStatus | undefined =
      status === "A" ? "A" : status === "D" ? "D" : status === "M" || status === "T" ? "M" : undefined;
    if (normalized) files.push({ path: filePath, status: normalized, addedRanges: [] });
  }
  return files;
}

/**
 * Parses `git diff --unified=0` output into the added line ranges of each new file. With zero
 * context lines every line of a `+` range is an addition, so the ranges need no filtering.
 */
export function parseZeroContextPatch(patch: string): Map<string, Ranges> {
  const ranges = new Map<string, Ranges>();
  // Set by a `+++ b/<path>` line, but only recorded once a hunk confirms textual content was added.
  let currentPath: string | undefined;
  let current: Ranges | undefined;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      currentPath = undefined;
      current = undefined;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const target = line.slice(4);
      currentPath = target === "/dev/null" ? undefined : target.startsWith("b/") ? target.slice(2) : target;
      current = currentPath ? ranges.get(currentPath) : undefined;
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && currentPath) {
      current ??= [];
      ranges.set(currentPath, current);
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (count > 0) current.push([start, start + count - 1]);
    }
  }
  return ranges;
}

export async function loadChangeset(root: string, options: RevisionOptions = {}): Promise<Changeset> {
  let topLevel: string;
  try {
    topLevel = (await git(root, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    throw new Error(`${root} is not inside a Git repository.`);
  }
  const repoRoot = fs.realpathSync.native(topLevel);

  const baseSpec = options.base ?? nonEmpty(process.env.TS_IMPACT_BASE) ?? "HEAD";
  const headSpec = options.head ?? nonEmpty(process.env.TS_IMPACT_HEAD);
  const explicitBase = Boolean(options.base ?? nonEmpty(process.env.TS_IMPACT_BASE));

  let baseSha: string;
  try {
    baseSha = await resolveRevision(repoRoot, baseSpec, "base");
  } catch (error) {
    // A repository without commits has no HEAD to compare against; everything is an addition.
    if (!explicitBase && baseSpec === "HEAD" && (await isUnborn(repoRoot))) baseSha = EMPTY_TREE;
    else throw error;
  }
  const headSha = headSpec ? await resolveRevision(repoRoot, headSpec, "head") : undefined;

  const endpoints = [baseSha, ...(headSha ? [headSha] : [])];
  const tracked = parseNameStatus(await git(repoRoot, ["diff", "--name-status", "-z", "--no-renames", ...endpoints, "--"]));
  const files = new Map<string, ChangedFile>();
  for (const file of tracked) files.set(file.path, file);

  if (!headSha) {
    const untracked = (await git(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0");
    for (const filePath of untracked) {
      if (filePath && !files.has(filePath)) files.set(filePath, { path: filePath, status: "A", addedRanges: null });
    }
  }

  const analyzable = [...files.values()].filter(
    (file) => file.status !== "D" && file.addedRanges !== null && isAnalyzable(file.path) && !isIgnoredPath(file.path),
  );
  for (let i = 0; i < analyzable.length; i += PATCH_PATHSPEC_CHUNK) {
    const chunk = analyzable.slice(i, i + PATCH_PATHSPEC_CHUNK);
    const patch = await git(repoRoot, [
      "diff",
      "--unified=0",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      ...endpoints,
      "--",
      ...chunk.map((file) => `:(top,literal)${file.path}`),
    ]);
    const parsed = parseZeroContextPatch(patch);
    for (const file of chunk) file.addedRanges = parsed.get(file.path) ?? [];
  }

  const ordered = [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
  const description = headSha
    ? `committed range ${shortSha(baseSha)}..${shortSha(headSha)}`
    : `working tree (staged, unstaged and untracked files) vs ${baseSha === EMPTY_TREE ? "the empty tree" : shortSha(baseSha)}`;

  return {
    root: repoRoot,
    baseSpec,
    baseSha,
    headSpec: headSha ? headSpec : undefined,
    headSha,
    files: ordered,
    driftedFiles: headSha ? await driftedTypeScriptFiles(repoRoot, headSha) : [],
    description,
  };
}

async function isUnborn(repoRoot: string): Promise<boolean> {
  try {
    await git(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    return false;
  } catch {
    return true;
  }
}

async function driftedTypeScriptFiles(repoRoot: string, headSha: string): Promise<string[]> {
  const typeScriptPathspecs = ["*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs"];
  const modified = (await git(repoRoot, ["diff", "--name-only", "-z", headSha, "--", ...typeScriptPathspecs])).split("\0");
  const untracked = (await git(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...typeScriptPathspecs])).split("\0");
  return [...new Set([...modified, ...untracked])].filter((filePath) => filePath !== "" && isAnalyzable(filePath));
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Reads the base-revision content of each path. A missing entry in the result means the path did
 * not exist at the base revision.
 */
export async function readBaseContents(
  repoRoot: string,
  baseSha: string,
  paths: string[],
): Promise<Map<string, string | null>> {
  const contents = new Map<string, string | null>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < paths.length) {
      const filePath = paths[next];
      next += 1;
      try {
        contents.set(filePath, await git(repoRoot, ["show", `${baseSha}:${filePath}`]));
      } catch {
        contents.set(filePath, null);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(BASE_CONTENT_CONCURRENCY, paths.length) }, worker));
  return contents;
}
