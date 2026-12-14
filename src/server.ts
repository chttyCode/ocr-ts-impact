#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { analyze, formatImpact } from "./impact";
import { typecheckImpact } from "./typecheck";

const IMPACT_DESCRIPTION = [
  "Analyze how the current changes affect OTHER files, using the TypeScript language service.",
  "For every changed TypeScript/React file it lists the exports whose declaration changed (components, hooks, functions, classes, interfaces, props types, enums) and every place that references them — imports, JSX usages, call sites, re-exports — as file:line with a code excerpt.",
  "Call it whenever a diff touches an exported function signature, a React component, a hook, a props/interface/type definition, a class, or a module's exports: those are the changes that can break callers in files outside the diff.",
  "Unlike text search it resolves aliases, re-exports and JSX semantically. The changed lines come from git: by default the working tree is compared with HEAD.",
  "Read-only.",
].join("\n");

const TYPECHECK_DESCRIPTION = [
  "Type-check the files that depend on the current TypeScript/React changes and report only the errors that are NEW compared with the base revision: concrete call sites the change breaks (wrong prop or argument types, removed exports, changed hook signatures), each as file:line with the source line.",
  "Pre-existing errors are filtered out by evaluating the same files against the base revision.",
  "Call it after a signature, props or type change to confirm which callers actually fail.",
  "Read-only.",
].join("\n");

const revisionParameters = {
  base: z.string().min(1).optional().describe("Git revision to compare against. Default: HEAD, i.e. the uncommitted changes."),
  head: z
    .string()
    .min(1)
    .optional()
    .describe("Git revision that holds the changes of a committed range, compared with base. Default: none, the working tree is analyzed."),
};

const changedFiles = z
  .array(z.string())
  .optional()
  .describe("Repository-relative paths to analyze. Default: every changed TypeScript/JavaScript file. A path that is not part of the change is analyzed as a whole.");

const server = new McpServer({ name: "ocr-ts-impact", version: "0.1.0" });

function failure(error: unknown): { content: { type: "text"; text: string }[]; isError: true } {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[ts-impact] ${message}\n`);
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

server.registerTool(
  "ts_impact",
  {
    title: "Impact of the change on other files",
    description: IMPACT_DESCRIPTION,
    inputSchema: {
      files: changedFiles,
      symbol: z.string().min(1).optional().describe("Only the export with this name, for example \"Button\" or \"useCart\"."),
      depth: z.number().int().min(1).max(2).optional().describe("1: files that reference the changed exports. 2: also files that depend on those files. Default: 1."),
      ...revisionParameters,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async (args) => {
    try {
      const result = await analyze(process.cwd(), {
        files: args.files,
        symbol: args.symbol,
        base: args.base,
        head: args.head,
      });
      if (result.targets.length === 0) return { content: [{ type: "text", text: noTargets(result) }] };
      return { content: [{ type: "text", text: formatImpact(result, args.depth ?? 1) }] };
    } catch (error) {
      return failure(error);
    }
  },
);

server.registerTool(
  "ts_impact_typecheck",
  {
    title: "New type errors in dependent files",
    description: TYPECHECK_DESCRIPTION,
    inputSchema: {
      files: changedFiles,
      max_files: z.number().int().min(1).max(300).optional().describe("Maximum number of dependent files to type-check per project. Default: 60."),
      ...revisionParameters,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async (args, extra) => {
    try {
      const result = await analyze(process.cwd(), { files: args.files, base: args.base, head: args.head });
      if (result.targets.length === 0) return { content: [{ type: "text", text: noTargets(result) }] };
      const text = await typecheckImpact(result, { maxFiles: args.max_files ?? 60, budgetMs: 120_000 }, extra.signal);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return failure(error);
    }
  },
);

function noTargets(result: { changeset: { description: string } }): string {
  return [
    `No changed TypeScript/JavaScript file in the changeset (${result.changeset.description}).`,
    "If the review covers a commit or a range while the working tree is checked out elsewhere, pass base and head, or set TS_IMPACT_BASE and TS_IMPACT_HEAD.",
  ].join(" ");
}

async function main(): Promise<void> {
  if (process.argv.includes("--check")) {
    process.stdout.write(await selfCheck(process.cwd()));
    return;
  }
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

/** Runs both tools once in `root` and prints what the model would see, to verify an installation without a review run. */
async function selfCheck(root: string): Promise<string> {
  const result = await analyze(root, {});
  if (result.targets.length === 0) return `${noTargets(result)}\n`;
  const typecheck = await typecheckImpact(result, { maxFiles: 60, budgetMs: 120_000 });
  return `${formatImpact(result, 1).trimEnd()}\n\n${typecheck}`;
}

main().catch((error: unknown) => {
  process.stderr.write(`[ts-impact] failed to start: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
