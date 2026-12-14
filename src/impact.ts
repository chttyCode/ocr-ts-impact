import * as fs from "node:fs";
import * as path from "node:path";
import type * as tsTypes from "typescript";
import { loadChangeset, readBaseContents, type Changeset, type RevisionOptions } from "./changeset";
import { changedExportStatements, collectDecls, describeChange, nodeAt, toRecord, type Decl, type DeclKind, type DeclRecord } from "./symbols";
import { Overrides, Project, ProjectManager, fileNamesCaseSensitive, describeTypeScript } from "./tsproject";
import { clip, isAnalyzable, isIgnoredPath, pathKey, relativePath, squeeze, plural, type Ranges } from "./util";

const MAX_TARGET_FILES = 40;
const MAX_REFS_SHOWN = 40;
const MAX_FILES_SHOWN = 25;
const MAX_INDIRECT_FILES = 30;
const MAX_INDIRECT_OWNERS = 40;
const EXCERPT_WIDTH = 140;

export type TargetStatus = "A" | "M" | "D" | "export";

export interface Target {
  abs: string;
  rel: string;
  status: TargetStatus;
  /** Added line ranges in the working-tree file; null analyzes the whole file. */
  ranges: Ranges | null;
}

export interface RawRef {
  abs: string;
  rel: string;
  position: number;
  line: number;
  col: number;
  text: string;
}

export type EntryChange = "added" | "removed" | "modified" | "affected" | "export" | "re-export";

export interface Entry {
  name: string;
  kind: DeclKind | "re-export";
  change: EntryChange;
  lines: string;
  detail: string;
  /** Module-private changed declarations this declaration uses. */
  usesChanged: string[];
  /** Cross-file references, keyed by `rel:line`. */
  refs: Map<string, RawRef>;
  sameFileRefs: number;
  touched: string[];
  /** Files that depend on the direct consumers of this declaration. */
  indirect: Set<string>;
}

export interface FileAnalysis {
  rel: string;
  status: TargetStatus;
  entries: Map<string, Entry>;
  internal: Set<string>;
  skipped: string | null;
}

export interface AnalysisOptions extends RevisionOptions {
  /** Restrict the analysis to these repository-relative files; default: every changed TypeScript/React file. */
  files?: string[];
  /** Only the export with this name. */
  symbol?: string;
}

export interface Analysis {
  changeset: Changeset;
  overrides: Overrides;
  targets: Target[];
  files: Map<string, FileAnalysis>;
  projects: Project[];
  notes: string[];
  /** Dependent configs that reach the changed package only through its built declarations. */
  declarationOnly: Set<string>;
  /** Per project, the unchanged files that reference a changed export. */
  affected: Map<Project, Map<string, { abs: string; rel: string; weight: number }>>;
}

interface Work {
  target: Target;
  sourceFile?: tsTypes.SourceFile;
  after: Decl[];
  before: DeclRecord[];
  removedRefs: Map<string, RawRef[]>;
  skipReason?: string;
}

export async function analyze(root: string, options: AnalysisOptions): Promise<Analysis> {
  const changeset = await loadChangeset(root, options);
  const selection = selectTargets(changeset, options.files);
  const overrides = await buildOverrides(changeset);
  const manager = new ProjectManager(changeset.root);
  const analysis: Analysis = {
    changeset,
    overrides,
    targets: selection.targets,
    files: new Map(),
    projects: [],
    notes: selection.notes,
    declarationOnly: new Set(),
    affected: new Map(),
  };

  const byProject = new Map<Project, Target[]>();
  for (const target of analysis.targets) {
    analysis.files.set(pathKey(target.abs, true), {
      rel: target.rel,
      status: target.status,
      entries: new Map(),
      internal: new Set(),
      skipped: null,
    });
    const found = manager.projectsFor(target.abs);
    for (const project of found.projects) {
      const group = byProject.get(project);
      if (group) group.push(target);
      else byProject.set(project, [target]);
      if (!analysis.projects.includes(project)) analysis.projects.push(project);
    }
    for (const note of found.notes) {
      if (!analysis.notes.includes(note)) analysis.notes.push(note);
    }
    for (const config of found.declarationOnly) analysis.declarationOnly.add(config);
  }

  for (const [project, targets] of byProject) analyzeInProject(project, targets, analysis, options.symbol);
  return analysis;
}

function selectTargets(changeset: Changeset, requested: string[] | undefined): { targets: Target[]; notes: string[] } {
  const notes: string[] = [];
  let targets: Target[];
  if (requested && requested.length > 0) {
    const byPath = new Map(changeset.files.map((file) => [file.path, file]));
    targets = requested.flatMap((raw): Target[] => {
      const rel = path.isAbsolute(raw)
        ? relativePath(changeset.root, raw)
        : path.posix.normalize(raw.replace(/\\/g, "/")).replace(/^\.\//, "");
      const changed = byPath.get(rel);
      if (changed) return [{ abs: path.resolve(changeset.root, rel), rel, status: changed.status, ranges: changed.addedRanges }];
      const abs = path.resolve(changeset.root, rel);
      if (!isAnalyzable(rel) || !fs.existsSync(abs)) {
        notes.push(`"${rel}" is neither a changed file nor an existing TypeScript/JavaScript file; skipped.`);
        return [];
      }
      if (isIgnoredPath(rel)) {
        notes.push(`"${rel}" is build output or vendored code; skipped.`);
        return [];
      }
      return [{ abs, rel, status: "export", ranges: null }];
    });
  } else {
    targets = changeset.files
      .filter((file) => isAnalyzable(file.path) && !isIgnoredPath(file.path))
      .map((file) => ({ abs: path.resolve(changeset.root, file.path), rel: file.path, status: file.status, ranges: file.addedRanges }));
    if (targets.length > MAX_TARGET_FILES) {
      notes.push(`Only the first ${MAX_TARGET_FILES} of ${targets.length} changed TypeScript/JavaScript files were analyzed; pass "files" to analyze the rest.`);
      targets = targets.slice(0, MAX_TARGET_FILES);
    }
  }
  return { targets, notes };
}

async function buildOverrides(changeset: Changeset): Promise<Overrides> {
  const overrides = new Overrides(fileNamesCaseSensitive());
  const changed = changeset.files.filter((file) => isAnalyzable(file.path) && !isIgnoredPath(file.path));
  const baseContents = await readBaseContents(
    changeset.root,
    changeset.baseSha,
    changed.filter((file) => file.status !== "A").map((file) => file.path),
  );
  for (const file of changed) {
    // An added file is recorded as absent so the base evaluation neither loads it nor resolves to it.
    overrides.set(path.resolve(changeset.root, file.path), file.status === "A" ? null : (baseContents.get(file.path) ?? null), changeset.baseSha);
  }
  return overrides;
}

function analyzeInProject(project: Project, targets: Target[], analysis: Analysis, symbol: string | undefined): void {
  const ts = project.ts;
  const service = project.languageService;
  const program = service.getProgram();
  if (!program) return;
  const checker = program.getTypeChecker();
  const caseSensitive = ts.sys.useCaseSensitiveFileNames;
  const isOtherFile = (ref: RawRef, abs: string): boolean => pathKey(ref.abs, caseSensitive) !== pathKey(abs, caseSensitive);

  const works: Work[] = targets.map((target) => ({ target, after: [], before: [], removedRefs: new Map() }));
  const findRefs = (fileName: string, position: number): RawRef[] => findReferences(project, fileName, position, analysis);
  const refsOf = new Map<Decl, RawRef[]>();

  for (const work of works) {
    if (work.target.status === "D") continue;
    const sourceFile = program.getSourceFile(work.target.abs);
    if (!sourceFile) {
      work.skipReason = "not loaded by this project's program (excluded by tsconfig, or a JavaScript file with allowJs off)";
      continue;
    }
    work.sourceFile = sourceFile;
    work.after = collectDecls(ts, checker, sourceFile, work.target.ranges);
  }

  for (const work of works) {
    for (const decl of work.after) {
      if (decl.changed) {
        refsOf.set(decl, findRefs(work.sourceFile!.fileName, decl.position));
      }
    }
  }

  const needsBase = targets.some((target) => target.status === "M" || target.status === "D");
  if (needsBase) {
    const deletedRoots = targets.filter((target) => target.status === "D").map((target) => target.abs);
    project.withBaseline(analysis.overrides, deletedRoots, (baselineService) => {
      const baselineProgram = baselineService.getProgram();
      if (!baselineProgram) return;
      const baselineChecker = baselineProgram.getTypeChecker();
      for (const work of works) {
        if (work.target.status !== "M" && work.target.status !== "D") continue;
        const beforeFile = baselineProgram.getSourceFile(work.target.abs);
        if (!beforeFile) continue;
        work.before = collectDecls(ts, baselineChecker, beforeFile, null).map(toRecord);
        const currentNames = new Set(work.after.map((decl) => decl.name));
        for (const record of work.before) {
          if (!currentNames.has(record.name) && matchesSymbol(record.name, record.exportNames, symbol)) {
            work.removedRefs.set(record.name, findReferences(project, work.target.abs, record.position, analysis));
          }
        }
      }
    });
  }

  const affected = affectedMap(analysis, project);
  const noteAffected = (ref: RawRef): void => {
    const key = pathKey(ref.abs, caseSensitive);
    affected.set(key, { abs: ref.abs, rel: ref.rel, weight: (affected.get(key)?.weight ?? 0) + 1 });
  };

  const enclosingCache = new Map<tsTypes.SourceFile, Map<tsTypes.Node, Decl>>();
  const enclosingDecls = (sourceFile: tsTypes.SourceFile, position: number): Decl[] => {
    let declByNode = enclosingCache.get(sourceFile);
    if (!declByNode) {
      declByNode = new Map(collectDecls(ts, checker, sourceFile, null).map((decl) => [decl.node, decl]));
      enclosingCache.set(sourceFile, declByNode);
    }
    const decls: Decl[] = [];
    for (let node = nodeAt(ts, sourceFile, position); node; node = node.parent) {
      const decl = declByNode.get(node);
      if (decl) decls.push(decl);
    }
    return decls;
  };

  for (const work of works) {
    const file = analysis.files.get(pathKey(work.target.abs, true));
    if (!file) continue;
    if (work.skipReason) {
      file.skipped ??= work.skipReason;
      continue;
    }
    // A deleted file has no working-tree source; only its removed exports can be reported.
    if (!work.sourceFile && work.target.status !== "D") continue;

    const entryOf = new Map<Decl, Entry>();
    const pendingUses = new Map<string, string[]>();
    const beforeByName = new Map(work.before.map((record) => [record.name, record]));
    const afterNames = new Set(work.after.map((decl) => decl.name));

    const addEntry = (
      decl: { name: string; kind: DeclKind | "re-export"; startLine: number; endLine: number },
      change: EntryChange,
      detail: string,
      refs: RawRef[],
      sameFileRefs: number,
    ): Entry => {
      const entry: Entry = {
        name: decl.name,
        kind: decl.kind,
        change,
        lines: decl.startLine > 0 ? `${decl.startLine}-${decl.endLine}` : "",
        detail,
        usesChanged: [],
        // One reference per line: an opening and a closing JSX tag name the same usage.
        refs: new Map([...refs].sort((a, b) => a.rel.localeCompare(b.rel) || a.line - b.line || a.col - b.col).map((ref) => [`${ref.rel}:${ref.line}`, ref])),
        sameFileRefs,
        touched: [],
        indirect: new Set(),
      };
      for (const ref of refs) noteAffected(ref);
      return mergeEntry(file, entry);
    };

    for (const decl of work.after) {
      if (!decl.changed) continue;
      const refs = refsOf.get(decl) ?? [];
      const cross = refs.filter((ref) => isOtherFile(ref, work.target.abs));
      const exported = decl.exportNames.length > 0;

      // A declaration matters beyond its own references through the exported declarations
      // of this file that use it: a props type reaches a component's consumers that way.
      const owners = new Set<string>();
      for (const ref of refs) {
        if (isOtherFile(ref, work.target.abs)) continue;
        for (const owner of enclosingDecls(work.sourceFile!, ref.position)) {
          if (owner.exportNames.length > 0 && owner.name !== decl.name && matchesSymbol(owner.name, owner.exportNames, symbol)) {
            owners.add(owner.name);
          }
        }
      }
      if (!exported && cross.length === 0) {
        if (owners.size === 0) file.internal.add(decl.name);
        else attachUses(pendingUses, owners, beforeByName, decl);
        continue;
      }
      if (owners.size > 0) attachUses(pendingUses, owners, beforeByName, decl);
      if (!matchesSymbol(decl.name, decl.exportNames, symbol)) continue;

      const before = beforeByName.get(decl.name);
      const change: EntryChange = work.target.status === "export" ? "export" : before ? "modified" : "added";
      const detail =
        change === "modified"
          ? describeChange(before!, toRecord(decl))
          : change === "added"
            ? "new export"
            : "export of a file outside the changeset";
      const entry = addEntry(decl, change, detail, cross, refs.length - cross.length);
      entry.touched = decl.touched;
      entryOf.set(decl, entry);
    }

    for (const record of work.before) {
      if (afterNames.has(record.name) || !matchesSymbol(record.name, record.exportNames, symbol)) continue;
      const refs = work.removedRefs.get(record.name) ?? [];
      const cross = refs.filter((ref) => isOtherFile(ref, work.target.abs));
      if (record.exportNames.length === 0 && cross.length === 0) continue;
      addEntry(record, "removed", "", cross, 0);
    }

    for (const [ownerName, used] of pendingUses) {
      const owner = work.after.find((decl) => decl.name === ownerName);
      if (!owner) continue;
      const existing = entryOf.get(owner);
      if (existing) {
        existing.usesChanged.push(...used);
        continue;
      }
      const refs = findRefs(work.sourceFile!.fileName, owner.position);
      const cross = refs.filter((ref) => isOtherFile(ref, work.target.abs));
      if (cross.length > 0) {
        const entry = addEntry(owner, "affected", `not changed itself; uses changed ${[...new Set(used)].join(", ")}`, cross, refs.length - cross.length);
        entryOf.set(owner, entry);
      }
    }

    for (const statement of work.sourceFile ? changedExportStatements(ts, work.sourceFile, work.target.ranges) : []) {
      addEntry({ name: statement, kind: "re-export", startLine: 0, endLine: 0 }, "re-export", "", importersOf(project, work.target.abs, analysis), 0);
    }
  }
}

/** Records that each owner declaration uses `decl`, with what changed in it. */
function attachUses(pendingUses: Map<string, string[]>, owners: Set<string>, beforeByName: Map<string, DeclRecord>, decl: Decl): void {
  const before = beforeByName.get(decl.name);
  const what = before ? `${decl.name} (${describeChange(before, toRecord(decl))})` : decl.name;
  for (const owner of owners) pendingUses.set(owner, [...(pendingUses.get(owner) ?? []), what]);
}

function affectedMap(analysis: Analysis, project: Project): Map<string, { abs: string; rel: string; weight: number }> {
  let affected = analysis.affected.get(project);
  if (!affected) {
    affected = new Map();
    analysis.affected.set(project, affected);
  }
  return affected;
}

/** Entries for the same declaration found in several projects are reported once, with their references united. */
function mergeEntry(file: FileAnalysis, entry: Entry): Entry {
  const key = `${entry.change}|${entry.kind}|${entry.name}`;
  const existing = file.entries.get(key);
  if (!existing) {
    file.entries.set(key, entry);
    return entry;
  }
  for (const [refKey, ref] of entry.refs) existing.refs.set(refKey, ref);
  existing.sameFileRefs = Math.max(existing.sameFileRefs, entry.sameFileRefs);
  return existing;
}

function matchesSymbol(name: string, exportNames: string[], symbol: string | undefined): boolean {
  return !symbol || name === symbol || exportNames.includes(symbol);
}

function findReferences(project: Project, fileName: string, position: number, analysis: Analysis): RawRef[] {
  const service = project.languageService;
  const program = service.getProgram();
  if (!program) return [];
  let referenced: tsTypes.ReferencedSymbol[] | undefined;
  try {
    referenced = service.findReferences(fileName, position);
  } catch {
    return [];
  }
  const refs: RawRef[] = [];
  for (const group of referenced ?? []) {
    for (const reference of group.references) {
      if (reference.isDefinition) continue;
      const refFile = program.getSourceFile(reference.fileName);
      const line = refFile?.getLineAndCharacterOfPosition(reference.textSpan.start);
      refs.push({
        abs: reference.fileName,
        rel: relativePath(analysis.changeset.root, reference.fileName),
        position: reference.textSpan.start,
        line: (line?.line ?? 0) + 1,
        col: (line?.character ?? 0) + 1,
        text: excerpt(refFile, reference.textSpan.start),
      });
    }
  }
  return refs;
}

/** Modules that import the file, one reference per import or re-export statement. */
function importersOf(project: Project, absFile: string, analysis: Analysis): RawRef[] {
  const ts = project.ts;
  const program = project.languageService.getProgram();
  if (!program) return [];
  const checker = program.getTypeChecker();
  const target = pathKey(absFile, ts.sys.useCaseSensitiveFileNames);
  const refs: RawRef[] = [];
  for (const sourceFile of program.getSourceFiles()) {
    for (const specifier of moduleSpecifiers(ts, sourceFile)) {
      const declaration = checker.getSymbolAtLocation(specifier)?.declarations?.[0];
      if (!declaration || !ts.isSourceFile(declaration) || pathKey(declaration.fileName, ts.sys.useCaseSensitiveFileNames) !== target) continue;
      const position = specifier.getStart(sourceFile);
      const line = sourceFile.getLineAndCharacterOfPosition(position);
      refs.push({
        abs: sourceFile.fileName,
        rel: relativePath(analysis.changeset.root, sourceFile.fileName),
        position,
        line: line.line + 1,
        col: line.character + 1,
        text: excerpt(sourceFile, position),
      });
    }
  }
  return refs;
}

/** Module specifiers of a file's static imports and re-exports. */
function moduleSpecifiers(ts: typeof import("typescript"), sourceFile: tsTypes.SourceFile): tsTypes.StringLiteralLike[] {
  const specifiers: tsTypes.StringLiteralLike[] = [];
  for (const statement of sourceFile.statements) {
    const moduleSpecifier = (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier;
    if (moduleSpecifier && ts.isStringLiteralLike(moduleSpecifier)) specifiers.push(moduleSpecifier);
  }
  return specifiers;
}

function excerpt(sourceFile: tsTypes.SourceFile | undefined, position: number): string {
  if (!sourceFile) return "";
  const line = sourceFile.getLineAndCharacterOfPosition(position).line;
  return clip(squeeze(sourceFile.text.slice(sourceFile.getLineStarts()[line], sourceFile.getLineEndOfPosition(position))), EXCERPT_WIDTH);
}

/** Depth 2: for each export, the files that use its direct consumers. */
export function addIndirectDependents(analysis: Analysis): void {
  let budget = MAX_INDIRECT_OWNERS;
  for (const project of analysis.projects) {
    if (budget <= 0) break;
    const ts = project.ts;
    const program = project.languageService.getProgram();
    if (!program) continue;
    const checker = program.getTypeChecker();
    const caseSensitive = ts.sys.useCaseSensitiveFileNames;
    const declsCache = new Map<tsTypes.SourceFile, Map<tsTypes.Node, Decl>>();
    const exportedDeclsIn = (sourceFile: tsTypes.SourceFile): Map<tsTypes.Node, Decl> => {
      let decls = declsCache.get(sourceFile);
      if (!decls) {
        decls = new Map(collectDecls(ts, checker, sourceFile, null).map((decl) => [decl.node, decl]));
        declsCache.set(sourceFile, decls);
      }
      return decls;
    };

    for (const file of analysis.files.values()) {
      for (const entry of file.entries.values()) {
        const directFiles = new Map<string, RawRef[]>();
        for (const ref of entry.refs.values()) {
          const key = pathKey(ref.abs, caseSensitive);
          directFiles.set(key, [...(directFiles.get(key) ?? []), ref]);
        }
        for (const refs of directFiles.values()) {
          const consumer = program.getSourceFile(refs[0].abs);
          if (!consumer) continue;
          const decls = exportedDeclsIn(consumer);
          const owners = new Set<Decl>();
          for (const ref of refs) {
            for (let node = nodeAt(ts, consumer, ref.position); node; node = node.parent) {
              const decl = decls.get(node);
              if (decl && decl.exportNames.length > 0) owners.add(decl);
            }
          }
          for (const owner of owners) {
            if (budget-- <= 0) return;
            for (const ref of findReferences(project, consumer.fileName, owner.position, analysis)) {
              if (directFiles.has(pathKey(ref.abs, caseSensitive)) || analysis.files.has(pathKey(ref.abs, true))) continue;
              if (!isIgnoredPath(ref.rel)) entry.indirect.add(ref.rel);
            }
          }
        }
      }
    }
  }
}

export function formatHeader(analysis: Analysis): string {
  const changeset = analysis.changeset;
  const lines = [
    `Changeset: ${changeset.description} — ${plural(analysis.targets.length, "TypeScript/JavaScript file")} analyzed`,
    ...analysis.projects.map(
      (project) =>
        `Project: ${project.label} (${describeTypeScript(project)}; ${project.spec.standalone ? "single file" : plural(project.fileCount, "file")}; program ready in ${(project.programLoadMs / 1000).toFixed(1)}s)`,
    ),
  ];
  if (changeset.driftedFiles.length > 0) {
    lines.push(
      `Note: the working tree differs from the head revision in ${plural(changeset.driftedFiles.length, "TypeScript file")}; results reflect the working tree, not revision ${changeset.headSha!.slice(0, 7)}.`,
    );
  }
  for (const note of analysis.notes) lines.push(`Note: ${note}`);
  if (analysis.declarationOnly.size > 0) {
    lines.push(
      `Not checked, because they resolve the changed package through its built .d.ts output and cannot see this change: ${[...analysis.declarationOnly].join(", ")}. Map the package to its sources (a paths alias, or "types" pointing at a source file) to include them.`,
    );
  }
  return lines.join("\n");
}

export function formatImpact(analysis: Analysis, depth: number): string {
  if (depth >= 2) addIndirectDependents(analysis);
  const out: string[] = [formatHeader(analysis), ""];
  let entryCount = 0;

  for (const file of analysis.files.values()) {
    out.push(file.status === "export" ? file.rel : `${file.rel} (${statusLabel(file.status)})`);
    if (file.skipped && file.entries.size === 0) out.push(`  skipped: ${file.skipped}`);

    const ordered = [...file.entries.values()].sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name));
    for (const entry of ordered) {
      entryCount += 1;
      const label = entry.change === "re-export" ? `re-export statement changed: ${entry.name}` : `${entry.name} — ${entry.kind}${entry.lines ? `, lines ${entry.lines}` : ""}`;
      const parts = [label, entry.detail];
      if (entry.change === "modified" && entry.touched.length > 0) parts.push(`touched: ${entry.touched.join(", ")}`);
      if (entry.usesChanged.length > 0) parts.push(`uses changed ${[...new Set(entry.usesChanged)].join(", ")}`);
      out.push(`  [${entry.change}] ${parts.filter((part) => part !== "").join(". ")}`);

      const refs = [...entry.refs.values()];
      if (entry.change === "removed" && refs.length > 0) out.push(`    ${plural(refs.length, "reference")} in other files that no longer resolve:`);
      else if (refs.length > 0) {
        out.push(`    referenced by ${plural(refs.length, "place")} in ${plural(new Set(refs.map((ref) => ref.rel)).size, "other file")}:`);
      } else if (entry.change === "added") out.push("    no references in other files yet");
      else out.push("    no references in other files");
      out.push(...formatRefs(refs));
      if (entry.indirect.size > 0) {
        const indirect = [...entry.indirect].sort();
        out.push(
          `    files that depend on those consumers (depth 2): ${indirect.slice(0, MAX_INDIRECT_FILES).join(", ")}${indirect.length > MAX_INDIRECT_FILES ? `, +${indirect.length - MAX_INDIRECT_FILES} more` : ""}`,
        );
      }
    }
    if (file.internal.size > 0) out.push(`  internal changes without cross-file impact: ${[...file.internal].join(", ")}`);
    out.push("");
  }

  out.push(
    entryCount === 0
      ? "No changed export is referenced from another file, so the change has no cross-file impact through TypeScript symbols."
      : "Files outside the changeset cannot receive review comments directly: cite their file:line in a comment on the changed declaration. ts_impact_typecheck reports which of these call sites fail to type-check.",
  );
  return out.join("\n").trimEnd() + "\n";
}

function order(entry: Entry): number {
  switch (entry.change) {
    case "removed":
      return 0;
    case "modified":
      return 1;
    case "re-export":
      return 2;
    case "affected":
      return 3;
    case "added":
      return 4;
    default:
      return 5;
  }
}

function statusLabel(status: TargetStatus): string {
  return status === "A" ? "added" : status === "D" ? "deleted" : "modified";
}

function formatRefs(refs: RawRef[]): string[] {
  const sorted = [...refs].sort((a, b) => a.rel.localeCompare(b.rel) || a.line - b.line);
  const shown = sorted.slice(0, MAX_REFS_SHOWN);
  const files = [...new Set(sorted.map((ref) => ref.rel))];
  const visible = new Set(files.slice(0, MAX_FILES_SHOWN));
  const lines = shown.filter((ref) => visible.has(ref.rel)).map((ref) => `      ${ref.rel}:${ref.line}  ${ref.text}`);
  const omitted = sorted.length - lines.length;
  if (omitted > 0) {
    const omittedFiles = files.filter((rel) => !visible.has(rel));
    lines.push(`      ... ${omitted} more in ${omittedFiles.slice(0, 6).join(", ")}${omittedFiles.length > 6 ? `, +${omittedFiles.length - 6} more files` : ""}`);
  }
  return lines;
}
