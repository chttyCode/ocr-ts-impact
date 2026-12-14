import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { applyBreakingChange, createAppRepo, startServer, writeFiles } from "./helpers";

function cleanup(root: string): () => void {
  return () => fs.rmSync(root, { recursive: true, force: true });
}

describe("server", () => {
  test("exposes two read-only tools", async (t) => {
    const root = createAppRepo();
    t.after(cleanup(root));
    const server = await startServer(root);
    t.after(() => server.close());

    assert.deepEqual(await server.listTools(), ["ts_impact", "ts_impact_typecheck"]);
  });

  test("rejects arguments outside the schema", async (t) => {
    const root = createAppRepo();
    t.after(cleanup(root));
    applyBreakingChange(root);
    const server = await startServer(root);
    t.after(() => server.close());

    const { text, isError } = await server.call("ts_impact", { depth: 3 });
    assert.equal(isError, true);
    assert.match(text, /Invalid arguments|depth|less than or equal to 2/i);
  });

  test("uses the TypeScript installed in the repository when it has the classic API", async (t) => {
    const root = createAppRepo();
    t.after(cleanup(root));
    const installed = path.dirname(require.resolve("typescript/package.json"));
    fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
    fs.symlinkSync(installed, path.join(root, "node_modules", "typescript"), "dir");
    applyBreakingChange(root);
    const server = await startServer(root);
    t.after(() => server.close());

    assert.match((await server.call("ts_impact")).text, /^Project: tsconfig\.json \(the repository's TypeScript 5\.9\.3;/m);
  });

  test("falls back to the bundled compiler for a repository on TypeScript 7", async (t) => {
    const root = createAppRepo();
    t.after(cleanup(root));
    writeFiles(root, {
      "node_modules/typescript/package.json": JSON.stringify({ name: "typescript", version: "7.0.2", main: "dist/tsc.js" }),
      "node_modules/typescript/dist/tsc.js": "throw new Error('native compiler only');\n",
    });
    applyBreakingChange(root);
    const server = await startServer(root);
    t.after(() => server.close());

    const { text, isError } = await server.call("ts_impact");
    assert.equal(isError, false);
    assert.match(text, /^Project: tsconfig\.json \(the bundled TypeScript 5\.9\.3;/m);
  });

  test("--check prints both reports without speaking MCP", (t) => {
    const root = createAppRepo();
    t.after(cleanup(root));
    applyBreakingChange(root);

    const output = execFileSync(process.execPath, [path.join(__dirname, "..", "src", "server.js"), "--check"], {
      cwd: root,
      encoding: "utf8",
    });

    assert.match(output, /^Changeset: working tree .* — 4 TypeScript\/JavaScript files analyzed\n/);
    assert.match(output, /\[removed\] formatPrice — function/);
    assert.match(output, /NEW type errors outside the changed files — call sites broken by this change: 4\n/);
  });

  test("handles concurrent calls from several review groups", async (t) => {
    const root = createAppRepo();
    t.after(cleanup(root));
    applyBreakingChange(root);
    const server = await startServer(root);
    t.after(() => server.close());

    const calls = await Promise.all(
      Array.from({ length: 6 }, (_, index) => server.call(index % 2 === 0 ? "ts_impact" : "ts_impact_typecheck", { symbol: index % 2 === 0 ? "useCart" : undefined })),
    );
    for (const call of calls) assert.equal(call.isError, false);
    for (const call of calls.filter((_, index) => index % 2 === 1)) assert.match(call.text, /call sites broken by this change: 4$/m);
    for (const call of calls.filter((_, index) => index % 2 === 0)) assert.match(call.text, /\[modified\] useCart — hook/);
  });
});
