import * as path from "node:path";

const ANALYZABLE_EXT = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const IGNORED_SEGMENTS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "coverage",
  ".turbo",
  ".cache",
  ".output",
]);

export type Ranges = Array<[number, number]>;

export function extOf(filePath: string): string {
  const base = path.basename(filePath);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
}

/** TypeScript and JavaScript sources the language service can load. */
export function isAnalyzable(filePath: string): boolean {
  return ANALYZABLE_EXT.has(extOf(filePath));
}

/** Build output and vendored code: never a review target and never a place to report impact. */
export function isIgnoredPath(relativePath: string): boolean {
  if (/\.min\.(js|mjs|cjs)$/.test(relativePath)) return true;
  return relativePath.split("/").some((segment) => IGNORED_SEGMENTS.has(segment));
}

export function toPosix(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

export function relativePath(root: string, absolutePath: string): string {
  return toPosix(path.relative(root, absolutePath));
}

/** Identity of a path for map lookups: lower-cased where the file system is case-insensitive. */
export function pathKey(filePath: string, caseSensitive: boolean): string {
  return caseSensitive ? filePath : filePath.toLowerCase();
}

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}...`;
}

export function squeeze(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

export function intersects(range: Ranges, startLine: number, endLine: number): boolean {
  return range.some(([from, to]) => from <= endLine && startLine <= to);
}
