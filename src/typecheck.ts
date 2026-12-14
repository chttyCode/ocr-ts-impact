import { DiagnosticCategory, flattenDiagnosticMessageText } from "typescript";
import type * as tsTypes from "typescript";
import { formatHeader, type Analysis } from "./impact";
import { clip, isIgnoredPath, pathKey, plural, relativePath, squeeze, yieldToEventLoop } from "./util";

const EXCERPT_WIDTH = 160;
const MAX_ERRORS_REPORTED = 60;
const MAX_ERRORS_INSIDE_CHANGED_FILES = 15;
const MAX_CHANGED_FILES_CHECKED = 40;

export interface TypecheckOptions {
  /** Upper bound on dependent files type-checked per project. */
  maxFiles: number;
  budgetMs: number;
}

interface PlainDiagnostic {
  /** Identity in a file whose content is the same in both revisions. */
  positionKey: string;
  /** Identity in a file the change itself modified, where line numbers may have moved. */
  messageKey: string;
  code: number;
  line: number;
  col: number;
  message: string;
  sourceLine: string;
  related: string[];
}

type FileErrors = Map<string, PlainDiagnostic[]>;

interface Collection {
  checked: number;
  stopped: string;
}

/**
 * Type-checks the files that reference changed exports and keeps only the errors that the base
 * revision did not have. Those are the call sites the change breaks; errors the change did not
 * cause are removed by evaluating the same files against the base revision.
 */
export async function typecheckImpact(analysis: Analysis, options: TypecheckOptions, signal?: AbortSignal): Promise<string> {
  const started = Date.now();
  const out: string[] = [formatHeader(analysis), ""];
  let dependentsChecked = 0;

  for (const project of analysis.projects) {
    const caseSensitive = project.ts.sys.useCaseSensitiveFileNames;
    const changedKeys = new Set(analysis.targets.map((target) => pathKey(target.abs, caseSensitive)));
    const candidates = [...(analysis.affected.get(project)?.values() ?? [])]
      .filter((file) => !changedKeys.has(pathKey(file.abs, caseSensitive)) && !isIgnoredPath(file.rel))
      .sort((a, b) => b.weight - a.weight);
    const dependents = candidates.slice(0, options.maxFiles);
    const changedFiles = analysis.targets.filter((target) => target.status !== "D");
    if (dependents.length === 0 && changedFiles.length === 0) continue;

    const service = project.languageService;

    /** Type-checks up to `limit` files in the working-tree state, pausing between files. */
    const collect = async (files: Array<{ abs: string }>, limit: number, errorsOut: FileErrors): Promise<Collection> => {
      let checked = 0;
      for (const file of files) {
        if (signal?.aborted) return { checked, stopped: "cancelled" };
        if (Date.now() - started > options.budgetMs) return { checked, stopped: "time budget exhausted" };
        if (checked >= limit) break;
        // Yield only here, in the working-tree state: the base evaluation below must not interleave.
        await yieldToEventLoop();
        const program = service.getProgram();
        const sourceFile = program?.getSourceFile(file.abs);
        if (!program || !sourceFile) continue;
        try {
          const errors = service
            .getSemanticDiagnostics(sourceFile.fileName)
            .filter((diagnostic) => diagnostic.category === DiagnosticCategory.Error);
          checked += 1;
          if (errors.length > 0) errorsOut.set(file.abs, errors.map((diagnostic) => toPlain(diagnostic, sourceFile, program, analysis)));
        } catch {
          checked += 1;
        }
      }
      return { checked, stopped: "" };
    };

    const dependentErrors: FileErrors = new Map();
    const dependentsResult = await collect(dependents, options.maxFiles, dependentErrors);
    const insideErrors: FileErrors = new Map();
    await collect(changedFiles, MAX_CHANGED_FILES_CHECKED, insideErrors);
    dependentsChecked += dependentsResult.checked;

    const baseline = new Map<string, { byPosition: Set<string>; byMessage: Set<string> }>();
    project.withBaseline(analysis.overrides, [], (baselineService) => {
      const baselineProgram = baselineService.getProgram();
      if (!baselineProgram) return;
      for (const abs of new Set([...dependentErrors.keys(), ...insideErrors.keys()])) {
        const sourceFile = baselineProgram.getSourceFile(abs);
        if (!sourceFile) continue;
        try {
          const diagnostics = baselineService.getSemanticDiagnostics(sourceFile.fileName);
          baseline.set(abs, {
            byPosition: new Set(diagnostics.map((diagnostic) => positionKey(diagnostic, sourceFile))),
            byMessage: new Set(diagnostics.map(messageKey)),
          });
        } catch {
          // Without a baseline the errors stay in the report.
        }
      }
    });

    const newDependent = [...dependentErrors].flatMap(([abs, errors]) =>
      errors.filter((diagnostic) => !baseline.get(abs)?.byPosition.has(diagnostic.positionKey)).map((diagnostic) => ({ abs, diagnostic })),
    );
    const newInside = [...insideErrors].flatMap(([abs, errors]) =>
      errors.filter((diagnostic) => !baseline.get(abs)?.byMessage.has(diagnostic.messageKey)).map((diagnostic) => ({ abs, diagnostic })),
    );

    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    const partial = dependentsResult.checked < candidates.length;
    const coverage = partial ? `${dependentsResult.checked} of ${plural(candidates.length, "dependent file")}` : plural(dependentsResult.checked, "dependent file");
    const reason = dependentsResult.stopped
      ? ` Stopped early (${dependentsResult.stopped}); ${plural(dependents.length - dependentsResult.checked, "file")} not checked.`
      : partial
        ? ` Raise max_files (currently ${options.maxFiles}) to check the rest.`
        : "";
    out.push(`Project ${project.label}: ${coverage} type-checked in ${elapsed}s.${reason}`, "");

    if (newDependent.length === 0) {
      out.push(dependents.length > 0 ? "No new type errors in the dependent files checked." : "No file outside the changeset references a changed export.");
    } else {
      out.push(`NEW type errors outside the changed files — call sites broken by this change: ${newDependent.length}`);
      out.push(...formatErrors(newDependent, analysis));
    }
    if (newInside.length > 0) {
      out.push("", `NEW type errors inside the changed files — the change does not type-check on its own: ${newInside.length}`);
      out.push(...formatErrors(newInside, analysis, MAX_ERRORS_INSIDE_CHANGED_FILES));
    }
    out.push("");
  }

  if (dependentsChecked === 0) out.push("No file outside the changeset references a changed export, so there is nothing to type-check.");
  out.push(
    "Each error under the first heading is a caller that compiled before this change. Report it in a review comment on the changed declaration, citing the file:line of the broken caller.",
  );
  return out.join("\n").trimEnd() + "\n";
}

function formatErrors(errors: Array<{ abs: string; diagnostic: PlainDiagnostic }>, analysis: Analysis, limit = MAX_ERRORS_REPORTED): string[] {
  const relOf = (abs: string): string => relativePath(analysis.changeset.root, abs);
  const sorted = [...errors].sort((a, b) => relOf(a.abs).localeCompare(relOf(b.abs)) || a.diagnostic.line - b.diagnostic.line);
  const lines = sorted.slice(0, limit).flatMap(({ abs, diagnostic }) => [
    `TS${diagnostic.code} ${relOf(abs)}:${diagnostic.line}:${diagnostic.col}  ${diagnostic.message}`,
    ...(diagnostic.sourceLine ? [`    ${diagnostic.sourceLine}`] : []),
    ...diagnostic.related.map((related) => `    related: ${related}`),
  ]);
  if (sorted.length > limit) lines.push(`... ${sorted.length - limit} more errors not shown.`);
  return lines;
}

function toPlain(diagnostic: tsTypes.Diagnostic, sourceFile: tsTypes.SourceFile, program: tsTypes.Program, analysis: Analysis): PlainDiagnostic {
  const line = diagnostic.start !== undefined ? sourceFile.getLineAndCharacterOfPosition(diagnostic.start) : undefined;
  const message = flattenDiagnosticMessageText(diagnostic.messageText, "\n");
  const sourceLine =
    line !== undefined
      ? clip(squeeze(sourceFile.text.slice(sourceFile.getLineStarts()[line.line], sourceFile.getLineEndOfPosition(diagnostic.start!))), EXCERPT_WIDTH)
      : "";
  return {
    positionKey: positionKey(diagnostic, sourceFile),
    messageKey: messageKey(diagnostic),
    code: diagnostic.code,
    line: (line?.line ?? 0) + 1,
    col: (line?.character ?? 0) + 1,
    message,
    sourceLine,
    related: (diagnostic.relatedInformation ?? []).slice(0, 2).map((info) => {
      const file = info.file ? program.getSourceFile(info.file.fileName) : undefined;
      const position = file && info.start !== undefined ? file.getLineAndCharacterOfPosition(info.start) : undefined;
      const location = file && position ? ` (${relativePath(analysis.changeset.root, file.fileName)}:${position.line + 1}:${position.character + 1})` : "";
      return `${flattenDiagnosticMessageText(info.messageText, "\n")}${location}`;
    }),
  };
}

function positionKey(diagnostic: tsTypes.Diagnostic, sourceFile: tsTypes.SourceFile): string {
  const line = diagnostic.start !== undefined ? sourceFile.getLineAndCharacterOfPosition(diagnostic.start) : undefined;
  return `${diagnostic.code}@${line?.line ?? -1}:${line?.character ?? -1}`;
}

function messageKey(diagnostic: tsTypes.Diagnostic): string {
  return `${diagnostic.code}@${flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`;
}
