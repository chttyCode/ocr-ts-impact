import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import * as bundledTypeScript from "typescript";
import type * as tsTypes from "typescript";
import { isIgnoredPath, pathKey, relativePath } from "./util";

export type TS = typeof bundledTypeScript;

/** The last JavaScript-based TypeScript major; 7 and later ship only the native compiler. */
const LAST_CLASSIC_MAJOR = 6;
const MAX_DEPENDENT_PROJECTS = 5;
const CONFIG_NAMES = ["tsconfig.json", "jsconfig.json"] as const;

export interface LoadedTypeScript {
  ts: TS;
  version: string;
  source: "repo" | "bundled";
}

/** Prefers the compiler installed in the repository so that options and syntax match the project. */
export function loadTypeScript(startDir: string, root: string): LoadedTypeScript {
  let dir = path.resolve(startDir);
  for (;;) {
    const found = tryLoadFrom(dir);
    if (found) return found;
    if (dir === root || path.dirname(dir) === dir) break;
    dir = path.dirname(dir);
  }
  return loadBundled();
}

let bundled: LoadedTypeScript | undefined;

function loadBundled(): LoadedTypeScript {
  bundled ??= { ts: bundledTypeScript, version: bundledTypeScript.version, source: "bundled" };
  return bundled;
}

function tryLoadFrom(dir: string): LoadedTypeScript | undefined {
  const manifest = readJson(path.join(dir, "node_modules", "typescript", "package.json"));
  if (!manifest || typeof manifest.version !== "string") return undefined;
  if (Number(manifest.version.split(".")[0]) > LAST_CLASSIC_MAJOR) return undefined;
  try {
    const candidate = createRequire(path.join(dir, "package.json"))("typescript") as TS;
    if (hasClassicLanguageServiceApi(candidate)) {
      return { ts: candidate, version: candidate.version, source: "repo" };
    }
  } catch {
    // A broken or exotic install falls through to the bundled compiler.
  }
  return undefined;
}

function hasClassicLanguageServiceApi(ts: TS): boolean {
  return (
    typeof ts.createLanguageService === "function" &&
    typeof ts.createDocumentRegistry === "function" &&
    typeof ts.parseJsonConfigFileContent === "function" &&
    typeof ts.ScriptSnapshot?.fromString === "function"
  );
}

function readJson(filePath: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * Base-revision content of the changed files, by path. The language service consults it only
 * while a baseline evaluation is active, so the working tree stays the single "after" state.
 */
export class Overrides {
  private readonly entries = new Map<string, { content: string | null; tag: string }>();

  constructor(private readonly caseSensitive: boolean) {}

  set(absolutePath: string, content: string | null, tag: string): void {
    this.entries.set(pathKey(absolutePath, this.caseSensitive), { content, tag });
  }

  get(absolutePath: string): { content: string | null; tag: string } | undefined {
    return this.entries.get(pathKey(absolutePath, this.caseSensitive));
  }
}

export interface ProjectSpec {
  configPath: string | null;
  dir: string;
  options: tsTypes.CompilerOptions;
  roots: string[];
  /** True when no tsconfig includes the file and it is analyzed on its own. */
  standalone: boolean;
  label: string;
}

/**
 * One TypeScript project — a tsconfig, or a single file analyzed on its own — with a language
 * service over the working tree.
 *
 * The base revision is evaluated by the same service: `withBaseline` swaps the host to the
 * base content for the duration of a synchronous callback. Two services sharing a document
 * registry is not an option, because the registry keys documents by path and rewrites them in
 * place when the version changes. Switching one service re-parses only the files whose content
 * differs between the two revisions.
 */
export class Project {
  readonly ts: TS;
  readonly tsVersion: string;
  readonly tsSource: "repo" | "bundled";
  private readonly registry: tsTypes.DocumentRegistry;
  private readonly host: LanguageServiceHost;
  private service: tsTypes.LanguageService | null = null;
  private loadMs = 0;

  constructor(
    readonly spec: ProjectSpec,
    readonly loaded: LoadedTypeScript,
    readonly fileCount: number,
  ) {
    this.ts = loaded.ts;
    this.tsVersion = loaded.version;
    this.tsSource = loaded.source;
    this.registry = this.ts.createDocumentRegistry(this.ts.sys.useCaseSensitiveFileNames, spec.dir);
    this.host = new LanguageServiceHost(this.ts, spec);
  }

  get label(): string {
    return this.spec.label;
  }

  get programLoadMs(): number {
    return this.loadMs;
  }

  get languageService(): tsTypes.LanguageService {
    if (!this.service) {
      const started = Date.now();
      this.service = this.ts.createLanguageService(this.host, this.registry);
      this.service.getProgram();
      this.loadMs = Date.now() - started;
    }
    return this.service;
  }

  /**
   * Runs `fn` against the base revision. It must stay synchronous: yielding inside would let a
   * concurrent tool call observe base content as if it were the working tree. Nodes reached in
   * the callback are valid only inside it, so it must return plain data.
   */
  withBaseline<T>(overrides: Overrides, extraRoots: string[], fn: (service: tsTypes.LanguageService) => T): T {
    this.languageService;
    this.host.beginBaseline(overrides, extraRoots);
    try {
      return fn(this.languageService);
    } finally {
      this.host.endBaseline();
    }
  }
}

class LanguageServiceHost implements tsTypes.LanguageServiceHost {
  private mode: "after" | "before" = "after";
  private baselineOverrides: Overrides | null = null;
  private baselineRoots: string[] = [];
  private readonly snapshots = new Map<string, { version: string; snapshot: tsTypes.IScriptSnapshot }>();

  constructor(
    private readonly ts: TS,
    private readonly spec: ProjectSpec,
  ) {}

  beginBaseline(overrides: Overrides, extraRoots: string[]): void {
    // Files added by the change do not exist at the base revision; deleted ones are added back.
    this.baselineRoots = [
      ...this.spec.roots.filter((root) => overrides.get(root)?.content !== null),
      ...extraRoots,
    ];
    this.baselineOverrides = overrides;
    this.mode = "before";
  }

  endBaseline(): void {
    this.mode = "after";
    this.baselineOverrides = null;
  }

  private overrideFor(fileName: string): { content: string | null; tag: string } | undefined {
    return this.mode === "before" ? this.baselineOverrides?.get(fileName) : undefined;
  }

  getCompilationSettings(): tsTypes.CompilerOptions {
    return this.spec.options;
  }

  getScriptFileNames(): string[] {
    return this.mode === "before" ? this.baselineRoots : this.spec.roots;
  }

  getScriptVersion(fileName: string): string {
    const override = this.overrideFor(fileName);
    if (override) return `base:${override.tag}:${fileName}`;
    try {
      const stats = fs.statSync(fileName);
      return `${stats.mtimeMs}:${stats.size}`;
    } catch {
      return "";
    }
  }

  getScriptSnapshot(fileName: string): tsTypes.IScriptSnapshot | undefined {
    const version = this.getScriptVersion(fileName);
    const cached = this.snapshots.get(fileName);
    if (cached && cached.version === version) return cached.snapshot;
    const override = this.overrideFor(fileName);
    const text = override ? (override.content ?? undefined) : this.ts.sys.readFile(fileName);
    if (text === undefined) {
      this.snapshots.delete(fileName);
      return undefined;
    }
    const snapshot = this.ts.ScriptSnapshot.fromString(text);
    this.snapshots.set(fileName, { version, snapshot });
    return snapshot;
  }

  readFile(fileName: string): string | undefined {
    const snapshot = this.getScriptSnapshot(fileName);
    return snapshot ? snapshot.getText(0, snapshot.getLength()) : undefined;
  }

  fileExists(fileName: string): boolean {
    const override = this.overrideFor(fileName);
    if (override) return override.content !== null;
    return this.ts.sys.fileExists(fileName);
  }

  directoryExists(directoryPath: string): boolean {
    return this.ts.sys.directoryExists?.(directoryPath) ?? false;
  }

  getDirectories(directoryPath: string): string[] {
    return this.ts.sys.getDirectories?.(directoryPath) ?? [];
  }

  readDirectory(
    directoryPath: string,
    extensions?: readonly string[],
    exclude?: readonly string[],
    include?: readonly string[],
    depth?: number,
  ): string[] {
    return this.ts.sys.readDirectory?.(directoryPath, extensions, exclude, include, depth) ?? [];
  }

  realpath(fileName: string): string {
    return this.ts.sys.realpath?.(fileName) ?? fileName;
  }

  getCurrentDirectory(): string {
    return this.spec.dir;
  }

  /**
   * The language service builds its own compiler host from this one without carrying over
   * `getDefaultLibLocation`, so the default library must be named by its full path.
   */
  getDefaultLibFileName(options: tsTypes.CompilerOptions): string {
    return this.ts.getDefaultLibFilePath(options);
  }

  useCaseSensitiveFileNames(): boolean {
    return this.ts.sys.useCaseSensitiveFileNames;
  }

  getNewLine(): string {
    return "\n";
  }

  /** Files of referenced projects are read from source, not from declaration output that may be stale. */
  useSourceOfProjectReferenceRedirect(): boolean {
    return true;
  }
}

export interface ParsedConfig {
  configPath: string;
  dir: string;
  raw: Record<string, unknown>;
  options: tsTypes.CompilerOptions;
  fileNames: string[];
  /** The same file names as lookup keys. */
  fileKeys: Set<string>;
  /** True for a `files: []` + `references` config, which owns no files itself. */
  isSolution: boolean;
  references: string[];
  loaded: LoadedTypeScript;
}

interface PackageJson {
  path: string;
  name?: string;
  /** dependency name -> version, across all three dependency blocks. */
  dependencies: Record<string, string>;
}

export interface ProjectsForFile {
  projects: Project[];
  /** Configs whose package depends on this file's package but reaches it through built declarations. */
  declarationOnly: string[];
  notes: string[];
}

function readPackage(manifestPath: string): PackageJson {
  const json = readJson(manifestPath) ?? {};
  const dependencies: Record<string, string> = {};
  for (const block of ["dependencies", "devDependencies", "peerDependencies"]) {
    const values = json[block];
    if (values && typeof values === "object") Object.assign(dependencies, values as Record<string, string>);
  }
  return { path: manifestPath, name: nonEmpty(json.name) ? json.name : undefined, dependencies };
}

function defaultOptions(ts: TS): tsTypes.CompilerOptions {
  return {
    jsx: ts.JsxEmit.ReactJSX,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ES2022,
    strict: true,
    skipLibCheck: true,
    esModuleInterop: true,
    allowJs: true,
    resolveJsonModule: true,
  };
}

/** Finds the tsconfig projects that analyze each changed file and keeps one language service per project. */
export class ProjectManager {
  private readonly configs = new Map<string, ParsedConfig | null>();
  private readonly projects = new Map<string, Project>();
  private readonly manifests = new Map<string, PackageJson | null>();
  private readonly byFile = new Map<string, ProjectsForFile>();
  private discovered: string[] | null = null;

  constructor(readonly root: string) {}

  /**
   * A file can belong to several projects: every config in its directory chain whose file set
   * contains it (a solution-style root delegates to the configs it references), and — in a
   * monorepo — the projects of other packages that depend on the file's package and resolve it
   * to source. A file no config includes is analyzed on its own with the nearest config's options.
   */
  projectsFor(absolutePath: string): ProjectsForFile {
    const cached = this.byFile.get(absolutePath);
    if (cached) return cached;

    const result: ProjectsForFile = { projects: [], declarationOnly: [], notes: [] };
    const chain = this.configChain(absolutePath);
    const fileKey = pathKey(absolutePath, bundledTypeScript.sys.useCaseSensitiveFileNames);
    const including = chain.filter((config) => config.fileKeys.has(fileKey));
    // A deleted file is no longer listed by any config; the nearest one still describes its package.
    if (including.length === 0 && chain.length > 0 && !fs.existsSync(absolutePath)) including.push(chain[0]);

    for (const config of including) {
      const project = this.projectFor(config);
      if (!result.projects.includes(project)) result.projects.push(project);
    }
    if (including.length === 0) {
      const nearest = chain[0];
      const loaded = nearest ? nearest.loaded : loadTypeScript(path.dirname(absolutePath), this.root);
      const spec: ProjectSpec = {
        configPath: null,
        dir: path.dirname(absolutePath),
        options: nearest ? { ...nearest.options, configFilePath: undefined } : defaultOptions(loaded.ts),
        roots: [absolutePath],
        standalone: true,
        label: nearest
          ? `${relativePath(this.root, nearest.configPath)} (file not included; analyzed with its options)`
          : "no tsconfig found; analyzed with default options",
      };
      result.projects.push(new Project(spec, loaded, 1));
      result.notes.push(
        `${relativePath(this.root, absolutePath)} is not included by any tsconfig; references to it from other files are not visible.`,
      );
    }

    const dependents = this.dependentConfigs(absolutePath, new Set(chain.map((config) => config.dir)));
    for (const config of dependents.slice(0, MAX_DEPENDENT_PROJECTS)) {
      const project = this.projectFor(config);
      if (project.languageService.getProgram()?.getSourceFile(absolutePath)) {
        if (!result.projects.includes(project)) result.projects.push(project);
      } else if (this.resolvesThroughDeclarations(config, this.ownerName(path.dirname(absolutePath)))) {
        result.declarationOnly.push(relativePath(this.root, config.configPath));
      }
    }
    if (dependents.length > MAX_DEPENDENT_PROJECTS) {
      result.notes.push(`Checked the first ${MAX_DEPENDENT_PROJECTS} dependent packages; more may depend on this change.`);
    }

    this.byFile.set(absolutePath, result);
    return result;
  }

  /** Whether the package that owns the changed file is reached from this project through built declarations. */
  private resolvesThroughDeclarations(config: ParsedConfig, packageName: string | undefined): boolean {
    if (!packageName) return false;
    const ts = config.loaded.ts;
    const from = config.fileNames[0];
    if (!from) return false;
    try {
      return Boolean(ts.resolveModuleName(packageName, from, config.options, ts.sys).resolvedModule?.resolvedFileName?.endsWith(".d.ts"));
    } catch {
      return false;
    }
  }

  private ownerName(dir: string): string | undefined {
    return this.packageAt(dir)?.name;
  }

  private projectFor(config: ParsedConfig): Project {
    let project = this.projects.get(config.configPath);
    if (!project) {
      const spec: ProjectSpec = {
        configPath: config.configPath,
        dir: config.dir,
        options: config.options,
        roots: config.fileNames,
        standalone: false,
        label: relativePath(this.root, config.configPath),
      };
      project = new Project(spec, config.loaded, config.fileNames.length);
      this.projects.set(config.configPath, project);
    }
    return project;
  }

  /** Every config from the file's directory up to the root, nearest first; a solution-style config is replaced by the configs it references. */
  private configChain(absolutePath: string): ParsedConfig[] {
    const chain: ParsedConfig[] = [];
    let dir = path.dirname(absolutePath);
    for (;;) {
      const configPath = CONFIG_NAMES.map((name) => path.join(dir, name)).find((candidate) => fs.existsSync(candidate));
      const config = configPath ? this.parse(configPath) : null;
      if (config) {
        if (config.isSolution) {
          for (const reference of config.references) {
            const referenced = this.parse(reference);
            if (referenced) chain.push(referenced);
          }
        } else {
          chain.push(config);
        }
      }
      if (dir === this.root || path.dirname(dir) === dir) return chain;
      dir = path.dirname(dir);
    }
  }

  parse(configPath: string): ParsedConfig | null {
    const cached = this.configs.get(configPath);
    if (cached !== undefined) return cached;
    const dir = path.dirname(configPath);
    const loaded = loadTypeScript(dir, this.root);
    const ts = loaded.ts;
    const read = ts.readConfigFile(configPath, ts.sys.readFile);
    if (read.error || !read.config) {
      this.configs.set(configPath, null);
      return null;
    }
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dir, undefined, configPath);
    const raw = read.config as Record<string, unknown>;
    const files = Array.isArray(raw.files) ? (raw.files as unknown[]) : [];
    const isSolution = files.length === 0 && raw.include === undefined && Array.isArray(raw.references) && raw.references.length > 0;
    const config: ParsedConfig = {
      configPath,
      dir,
      raw,
      options: parsed.options,
      fileNames: parsed.fileNames,
      fileKeys: new Set(parsed.fileNames.map((filePath) => pathKey(filePath, ts.sys.useCaseSensitiveFileNames))),
      isSolution,
      references: (parsed.projectReferences ?? []).map((reference) => reference.path),
      loaded,
    };
    this.configs.set(configPath, config);
    return config;
  }

  /**
   * Configs outside the file's directory chain whose package may depend on the file's package.
   * Only JSON-level signals are consulted here; whether a project resolves the file to source is
   * verified afterwards against its program.
   */
  private dependentConfigs(absolutePath: string, chainDirs: Set<string>): ParsedConfig[] {
    const owner = this.packageAt(path.dirname(absolutePath));
    if (!owner?.name) return [];
    const result: ParsedConfig[] = [];
    for (const configPath of this.discover()) {
      const config = this.parse(configPath);
      if (!config || config.isSolution || chainDirs.has(config.dir)) continue;
      const pkg = this.packageAt(config.dir);
      if (pkg?.path === owner.path) continue;
      if (this.mayDependOn(config, pkg, owner)) result.push(config);
    }
    return result;
  }

  private mayDependOn(config: ParsedConfig, pkg: PackageJson | null, owner: PackageJson): boolean {
    const name = owner.name as string;
    const paths = config.options.paths ?? {};
    if ([name, `${name}/*`].some((scope) => Object.prototype.hasOwnProperty.call(paths, scope))) return true;
    if (pkg && Object.prototype.hasOwnProperty.call(pkg.dependencies, name)) return true;
    const references = Array.isArray(config.raw.references) ? (config.raw.references as Array<{ path?: unknown }>) : [];
    const ownerDir = path.dirname(owner.path);
    return references.some((reference) => {
      if (!nonEmpty(reference.path)) return false;
      const target = path.resolve(config.dir, reference.path);
      return target === ownerDir || target.startsWith(ownerDir + path.sep) || path.dirname(target) === ownerDir;
    });
  }

  /** The nearest package.json at or above `dir`. */
  private packageAt(dir: string): PackageJson | null {
    for (let current = path.resolve(dir); ; current = path.dirname(current)) {
      // Only the presence in this directory is cached; the answer may come from any ancestor.
      let manifest = this.manifests.get(current);
      if (manifest === undefined) {
        const manifestPath = path.join(current, "package.json");
        manifest = fs.existsSync(manifestPath) ? readPackage(manifestPath) : null;
        this.manifests.set(current, manifest);
      }
      if (manifest) return manifest;
      if (current === this.root || path.dirname(current) === current) return null;
    }
  }

  private discover(): string[] {
    if (this.discovered) return this.discovered;
    let listing = "";
    try {
      listing = execFileSync(
        "git",
        ["--no-optional-locks", "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "*tsconfig*.json", "*jsconfig*.json"],
        { cwd: this.root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
      );
    } catch {
      listing = "";
    }
    this.discovered = listing
      .split("\0")
      .filter((filePath) => filePath !== "" && !isIgnoredPath(filePath))
      .map((filePath) => path.resolve(this.root, filePath))
      .filter((filePath) => fs.existsSync(filePath));
    return this.discovered;
  }
}

export function fileNamesCaseSensitive(): boolean {
  return bundledTypeScript.sys.useCaseSensitiveFileNames;
}

export function describeTypeScript(project: Project): string {
  return `${project.tsSource === "repo" ? "the repository's" : "the bundled"} TypeScript ${project.tsVersion}`;
}
