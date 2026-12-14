import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { applyBreakingChange, commitAll, createAppRepo, git, startServer, writeFiles } from "./helpers";

function cleanup(root: string): () => void {
  return () => fs.rmSync(root, { recursive: true, force: true });
}

const LEGACY_PAGE = `
import { Button } from "../components";

export function Legacy() {
  const count: number = "many";
  return <Button size="lg" />;
}
`;

describe("ts_impact_typecheck", () => {
  test("reports the errors the change introduced in dependent files", async (t) => {
    const root = createAppRepo();
    t.after(cleanup(root));
    applyBreakingChange(root);
    const server = await startServer(root);
    t.after(() => server.close());

    const { text, isError } = await server.call("ts_impact_typecheck");
    assert.equal(isError, false);
    assert.match(text, /^Project tsconfig\.json: 2 dependent files type-checked in \d+\.\ds\.$/m);
    assert.match(text, /^NEW type errors outside the changed files — call sites broken by this change: 4$/m);
    assert.match(
      text,
      /TS2305 src\/pages\/Cart\.tsx:4:10  Module '"\.\.\/components"' has no exported member 'formatPrice'\.\n\s+import \{ formatPrice \} from "\.\.\/components";/,
    );
    assert.match(
      text,
      /TS2554 src\/pages\/Cart\.tsx:7:16  Expected 1 arguments, but got 0\.\n\s+const cart = useCart\(\);\n\s+related: An argument for 'id' was not provided\. \(src\/hooks\/useCart\.ts:6:25\)/,
    );
    assert.match(
      text,
      /TS2322 src\/pages\/Home\.tsx:5:18  Type '"sm"' is not assignable to type '"small" \| "large"'\.\n\s+return <Button size="sm" onClick=\{\(\) => undefined\}>Home<\/Button>;\n\s+related: The expected type comes from property 'size' .* \(src\/components\/Button\.tsx:5:3\)/,
    );
    assert.doesNotMatch(text, /inside the changed files/);
  });

  test("drops errors that the base revision already had", async (t) => {
    const root = createAppRepo({ "src/pages/Legacy.tsx": LEGACY_PAGE });
    t.after(cleanup(root));
    applyBreakingChange(root);
    const server = await startServer(root);
    t.after(() => server.close());

    const { text } = await server.call("ts_impact_typecheck");
    assert.match(text, /TS2322 src\/pages\/Legacy\.tsx:6:18  Type '"lg"' is not assignable to type '"small" \| "large"'\./);
    assert.doesNotMatch(text, /Type '"many"' is not assignable to type 'number'/);
    assert.match(text, /call sites broken by this change: 5$/m);
  });

  test("a change that keeps every caller valid reports no new errors", async (t) => {
    const root = createAppRepo();
    t.after(cleanup(root));
    const button = path.join(root, "src/components/Button.tsx");
    writeFiles(root, { "src/components/Button.tsx": fs.readFileSync(button, "utf8").replace("(clicked)", "(done)") });
    const server = await startServer(root);
    t.after(() => server.close());

    const { text } = await server.call("ts_impact_typecheck");
    assert.match(text, /No new type errors in the dependent files checked\./);
    assert.doesNotMatch(text, /NEW type errors/);
  });

  test("reports new errors inside the changed files but not pre-existing ones", async (t) => {
    const stale = '\nconst stale: number = "x";\n';
    const baseButton = `
import { forwardRef } from "react";

interface ButtonProps {
  size: "sm" | "lg";
  children?: React.ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ size, children }, ref) {
  return <button ref={ref} className={size}>{children}</button>;
});
${stale}`;
    const root = createAppRepo({ "src/components/Button.tsx": baseButton });
    t.after(cleanup(root));
    applyBreakingChange(root);
    const button = path.join(root, "src/components/Button.tsx");
    writeFiles(root, { "src/components/Button.tsx": fs.readFileSync(button, "utf8") + stale });
    const cart = path.join(root, "src/hooks/useCart.ts");
    writeFiles(root, { "src/hooks/useCart.ts": `${fs.readFileSync(cart, "utf8")}const broken: number = "x";\n` });
    const server = await startServer(root);
    t.after(() => server.close());

    const { text } = await server.call("ts_impact_typecheck");
    assert.match(text, /NEW type errors inside the changed files — the change does not type-check on its own: 1\nTS2322 src\/hooks\/useCart\.ts:9:7  Type 'string' is not assignable to type 'number'\./);
    assert.doesNotMatch(text, /src\/components\/Button\.tsx:\d+:\d+  Type 'string' is not assignable to type 'number'/);
  });

  test("evaluates a committed range and flags a working tree that differs from it", async (t) => {
    const root = createAppRepo();
    t.after(cleanup(root));
    applyBreakingChange(root);
    const head = commitAll(root);
    const base = git(root, "rev-parse", "HEAD~1").trim();
    const server = await startServer(root, { TS_IMPACT_BASE: base, TS_IMPACT_HEAD: head });
    t.after(() => server.close());

    const committed = (await server.call("ts_impact_typecheck")).text;
    assert.match(committed, new RegExp(`^Changeset: committed range ${base.slice(0, 7)}\\.\\.${head.slice(0, 7)} — 4 TypeScript/JavaScript files analyzed$`, "m"));
    assert.match(committed, /call sites broken by this change: 4$/m);
    assert.doesNotMatch(committed, /differs from the head revision/);

    writeFiles(root, { "src/scratch.ts": "export const scratch = 1;\n" });
    const drifted = (await server.call("ts_impact_typecheck")).text;
    assert.match(drifted, /Note: the working tree differs from the head revision in 1 TypeScript file; results reflect the working tree, not revision [0-9a-f]{7}\./);
  });

  test("says so when nothing outside the changeset depends on it", async (t) => {
    const root = createAppRepo();
    t.after(cleanup(root));
    writeFiles(root, { "src/components/Badge.tsx": 'export function Badge({ label }: { label: string }) {\n  return <span>{label}</span>;\n}\n' });
    const server = await startServer(root);
    t.after(() => server.close());

    const { text } = await server.call("ts_impact_typecheck");
    assert.match(text, /No file outside the changeset references a changed export, so there is nothing to type-check\./);
  });
});
