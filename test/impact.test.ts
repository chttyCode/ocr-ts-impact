import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";
import { applyBreakingChange, createAppRepo, removeFiles, startServer, writeFiles } from "./helpers";

function cleanup(root: string): () => void {
  return () => fs.rmSync(root, { recursive: true, force: true });
}

describe("ts_impact", () => {
  test("reports removed exports, affected components, re-exports, changed hooks and new files", async (t) => {
    const root = createAppRepo();
    t.after(cleanup(root));
    applyBreakingChange(root);
    const server = await startServer(root);
    t.after(() => server.close());

    const { text, isError } = await server.call("ts_impact");
    assert.equal(isError, false);
    assert.match(text, /^Changeset: working tree \(staged, unstaged and untracked files\) vs [0-9a-f]{7} — 4 TypeScript\/JavaScript files analyzed$/m);
    assert.match(text, /^Project: tsconfig\.json \(the bundled TypeScript 5\.9\.3; 7 files; program ready in \d+\.\ds\)$/m);

    assert.match(text, /src\/components\/Badge\.tsx \(added\)\n  \[added\] Badge — component, lines 2-4\. new export\n    no references in other files yet/);

    assert.match(
      text,
      /src\/components\/Button\.tsx \(modified\)\n  \[removed\] formatPrice — function, lines 10-12\n    3 references in other files that no longer resolve:\n\s+src\/components\/index\.ts:1  .*\n\s+src\/pages\/Cart\.tsx:4  import \{ formatPrice \} from "\.\.\/components";\n\s+src\/pages\/Cart\.tsx:11  <span>\{formatPrice\(1999\)\}<\/span>/,
    );

    assert.match(text, /\[affected\] Button — component, lines 10-18\. not changed itself; uses changed ButtonProps \(members changed: ~size\)/);
    assert.match(text, /referenced by 5 places in 3 other files:/);
    assert.equal(text.match(/src\/pages\/Cart\.tsx:10  /g)?.length, 1, "an opening and a closing JSX tag count as one reference");
    assert.doesNotMatch(text, /\[(modified|added|removed|affected)\] ButtonProps/, "a private type is reported through the component that uses it");

    assert.match(text, /\[re-export\] re-export statement changed: export \{ Button \} from "\.\/Button";\n    referenced by 3 places in 2 other files:/);

    assert.match(
      text,
      /src\/hooks\/useCart\.ts \(modified\)\n  \[modified\] useCart — hook, lines 6-8\. signature changed: \(\): Cart -> \(id: string\): Cart\n    referenced by 2 places in 1 other file:\n\s+src\/pages\/Cart\.tsx:3  .*\n\s+src\/pages\/Cart\.tsx:7  const cart = useCart\(\);/,
    );
    assert.match(text.trimEnd(), /ts_impact_typecheck reports which of these call sites fail to type-check\.$/);
  });

  test("an implementation-only change keeps the signature", async (t) => {
    const root = createAppRepo();
    t.after(cleanup(root));
    const button = path.join(root, "src/components/Button.tsx");
    writeFiles(root, { "src/components/Button.tsx": fs.readFileSync(button, "utf8").replace("(clicked)", "(done)") });
    const server = await startServer(root);
    t.after(() => server.close());

    const { text } = await server.call("ts_impact");
    assert.match(text, /\[modified\] Button — component, lines 14-22\. implementation changed \(signature unchanged\)\n    referenced by 5 places in 3 other files:/);
  });

  test("a deleted file lists the exports whose references no longer resolve", async (t) => {
    const root = createAppRepo();
    t.after(cleanup(root));
    removeFiles(root, ["src/hooks/useCart.ts"]);
    const server = await startServer(root);
    t.after(() => server.close());

    const { text } = await server.call("ts_impact");
    assert.match(text, /^src\/hooks\/useCart\.ts \(deleted\)$/m);
    assert.match(
      text,
      /\[removed\] useCart — hook, lines 6-8\n    2 references in other files that no longer resolve:\n\s+src\/pages\/Cart\.tsx:3  import \{ useCart \} from "\.\.\/hooks\/useCart";\n\s+src\/pages\/Cart\.tsx:7  const cart = useCart\(\);/,
    );
    assert.match(text, /\[removed\] Cart — interface, lines 2-4\n    no references in other files\n/, "an exported type is still listed as removed");
  });

  test("narrows to a symbol, to given files and to a depth", async (t) => {
    const root = createAppRepo();
    t.after(cleanup(root));
    applyBreakingChange(root);
    const server = await startServer(root);
    t.after(() => server.close());

    const bySymbol = (await server.call("ts_impact", { symbol: "Button" })).text;
    assert.match(bySymbol, /\[affected\] Button — component/);
    assert.doesNotMatch(bySymbol, /\[removed\] formatPrice/);
    assert.doesNotMatch(bySymbol, /\[added\] Badge/);

    const byFiles = (await server.call("ts_impact", { files: ["src/hooks/useCart.ts"] })).text;
    assert.match(byFiles, /^src\/hooks\/useCart\.ts \(modified\)$/m);
    assert.doesNotMatch(byFiles, /src\/components\/Button\.tsx/);

    const direct = (await server.call("ts_impact")).text;
    assert.doesNotMatch(direct, /depth 2/);
    const transitive = (await server.call("ts_impact", { depth: 2 })).text;
    assert.match(transitive, /files that depend on those consumers \(depth 2\): src\/App\.tsx/);
  });

  test("analyzes an unchanged file as a whole on request and explains an unknown path", async (t) => {
    const root = createAppRepo();
    t.after(cleanup(root));
    applyBreakingChange(root);
    const server = await startServer(root);
    t.after(() => server.close());

    const { text } = await server.call("ts_impact", { files: ["./src/pages/Home.tsx", "src/Nope.tsx"] });
    assert.match(text, /^Note: "src\/Nope\.tsx" is neither a changed file nor an existing TypeScript\/JavaScript file; skipped\.$/m);
    assert.match(
      text,
      /^src\/pages\/Home\.tsx\n  \[export\] HomePage — component, lines 4-6\. export of a file outside the changeset\n    referenced by 2 places in 1 other file:\n\s+src\/App\.tsx:2  import \{ HomePage \} from "\.\/pages\/Home";\n\s+src\/App\.tsx:5  return <HomePage \/>;/m,
    );
  });

  test("a clean working tree explains that there is nothing to analyze", async (t) => {
    const root = createAppRepo();
    t.after(cleanup(root));
    const server = await startServer(root);
    t.after(() => server.close());

    const { text } = await server.call("ts_impact");
    assert.match(text, /^No changed TypeScript\/JavaScript file in the changeset \(working tree \(staged, unstaged and untracked files\) vs [0-9a-f]{7}\)\. /);
    assert.match(text, /pass base and head, or set TS_IMPACT_BASE and TS_IMPACT_HEAD\.$/);
  });

  test("fails with a readable error outside a Git repository", async (t) => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tsi-nogit-")));
    t.after(cleanup(root));
    const server = await startServer(root);
    t.after(() => server.close());

    const { text, isError } = await server.call("ts_impact");
    assert.equal(isError, true);
    assert.match(text, /^Error: .* is not inside a Git repository\.$/);
  });
});
