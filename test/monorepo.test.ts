import assert from "node:assert/strict";
import * as fs from "node:fs";
import { describe, test } from "node:test";
import { applyBreakingChange, createAppRepo, createRepo, REACT_TYPES, startServer, writeFiles } from "./helpers";

function cleanup(root: string): () => void {
  return () => fs.rmSync(root, { recursive: true, force: true });
}

const BASE_TSCONFIG = JSON.stringify({
  compilerOptions: {
    jsx: "react-jsx",
    strict: true,
    target: "ES2022",
    module: "ESNext",
    moduleResolution: "Bundler",
    skipLibCheck: true,
    noEmit: true,
  },
});

const UI_BUTTON = (size: '"sm" | "lg"' | '"small" | "large"'): string => `
export interface ButtonProps {
  size: ${size};
  children?: React.ReactNode;
}

export function Button({ size, children }: ButtonProps) {
  return <button className={\`btn-\${size}\`}>{children}</button>;
}
`;

const USE_CART = (signature: "()" | "(id: string)"): string => `
export function useCart${signature}: { items: string[] } {
  return { items: [] };
}
`;

/** npm workspaces: a component package and a hook package, consumed by an app through paths aliases (source) and by another app through built declarations. */
function createMonorepo(): string {
  return createRepo("monorepo", {
    "package.json": JSON.stringify({ name: "shop-monorepo", private: true, workspaces: ["packages/*", "apps/*"] }),
    "tsconfig.base.json": BASE_TSCONFIG,
    "packages/ui/package.json": JSON.stringify({ name: "@shop/ui", version: "1.0.0", main: "src/index.ts", types: "src/index.ts" }),
    "packages/ui/tsconfig.json": JSON.stringify({ extends: "../../tsconfig.base.json", include: ["src"] }),
    "packages/ui/src/index.ts": 'export { Button } from "./Button";\nexport type { ButtonProps } from "./Button";\n',
    "packages/ui/src/Button.tsx": UI_BUTTON('"sm" | "lg"'),
    "packages/hooks/package.json": JSON.stringify({ name: "@shop/hooks", version: "1.0.0", main: "src/index.ts", types: "src/index.ts" }),
    "packages/hooks/tsconfig.json": JSON.stringify({ extends: "../../tsconfig.base.json", include: ["src"] }),
    "packages/hooks/src/index.ts": 'export { useCart } from "./useCart";\n',
    "packages/hooks/src/useCart.ts": USE_CART("()"),
    "apps/web/package.json": JSON.stringify({ name: "web", dependencies: { "@shop/ui": "1.0.0", "@shop/hooks": "1.0.0" } }),
    "apps/web/tsconfig.json": JSON.stringify({
      extends: "../../tsconfig.base.json",
      compilerOptions: {
        baseUrl: ".",
        paths: { "@shop/ui": ["../../packages/ui/src"], "@shop/hooks": ["../../packages/hooks/src"] },
      },
      include: ["src"],
    }),
    "apps/web/src/main.tsx": `
import { Button } from "@shop/ui";
import { useCart } from "@shop/hooks";

export function WebMain() {
  const cart = useCart();
  return <Button size="sm">{cart.items.length}</Button>;
}
`,
    "apps/docs/package.json": JSON.stringify({ name: "docs", dependencies: { "@shop/ui": "1.0.0" } }),
    "apps/docs/tsconfig.json": JSON.stringify({ extends: "../../tsconfig.base.json", include: ["src"] }),
    "apps/docs/src/main.tsx": `
import { Button } from "@shop/ui";

export function DocsMain() {
  return <Button size="sm">docs</Button>;
}
`,
    "apps/docs/node_modules/@shop/ui/package.json": JSON.stringify({ name: "@shop/ui", version: "1.0.0", types: "index.d.ts" }),
    "apps/docs/node_modules/@shop/ui/index.d.ts": 'export declare function Button(props: { size: "sm" | "lg"; children?: any }): any;\n',
    ...REACT_TYPES,
  });
}

function applyMonorepoChange(root: string): void {
  writeFiles(root, {
    "packages/ui/src/Button.tsx": UI_BUTTON('"small" | "large"'),
    "packages/hooks/src/useCart.ts": USE_CART("(id: string)"),
  });
}

describe("monorepo", () => {
  test("follows a package change into the apps that resolve it to source", async (t) => {
    const root = createMonorepo();
    t.after(cleanup(root));
    applyMonorepoChange(root);
    const server = await startServer(root);
    t.after(() => server.close());

    const impact = (await server.call("ts_impact")).text;
    assert.match(impact, /^Project: packages\/hooks\/tsconfig\.json \(/m);
    assert.match(impact, /^Project: packages\/ui\/tsconfig\.json \(/m);
    assert.match(impact, /^Project: apps\/web\/tsconfig\.json \(/m);
    assert.match(
      impact,
      /Not checked, because they resolve the changed package through its built \.d\.ts output and cannot see this change: apps\/docs\/tsconfig\.json\./,
    );
    assert.match(impact, /\[modified\] ButtonProps — interface, lines 2-5\. members changed: ~size\. touched: size\n    referenced by 1 place in 1 other file:\n\s+packages\/ui\/src\/index\.ts:2  .*/);
    assert.match(
      impact,
      /\[affected\] Button — component, lines 7-9\. not changed itself; uses changed ButtonProps \(members changed: ~size\)\n    referenced by 3 places in 2 other files:\n\s+apps\/web\/src\/main\.tsx:2  import \{ Button \} from "@shop\/ui";\n\s+apps\/web\/src\/main\.tsx:7  return <Button size="sm">\{cart\.items\.length\}<\/Button>;\n\s+packages\/ui\/src\/index\.ts:1  export \{ Button \} from "\.\/Button";/,
    );
    assert.match(
      impact,
      /\[modified\] useCart — hook, lines 2-4\. signature changed: \(\): \{ items: string\[\] \} -> \(id: string\): \{ items: string\[\] \}\n    referenced by 3 places in 2 other files:\n\s+apps\/web\/src\/main\.tsx:3  import \{ useCart \} from "@shop\/hooks";\n\s+apps\/web\/src\/main\.tsx:6  const cart = useCart\(\);\n\s+packages\/hooks\/src\/index\.ts:1  export \{ useCart \} from "\.\/useCart";/,
    );

    const typecheck = (await server.call("ts_impact_typecheck")).text;
    assert.match(typecheck, /^NEW type errors outside the changed files — call sites broken by this change: 2$/m);
    assert.match(typecheck, /TS2554 apps\/web\/src\/main\.tsx:6:16  Expected 1 arguments, but got 0\./);
    assert.match(typecheck, /TS2322 apps\/web\/src\/main\.tsx:7:18  Type '"sm"' is not assignable to type '"small" \| "large"'\./);
  });

  test("a solution-style root tsconfig delegates to the config that includes the file", async (t) => {
    const appOptions = JSON.parse(BASE_TSCONFIG).compilerOptions;
    const root = createAppRepo({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./tsconfig.app.json" }, { path: "./tsconfig.node.json" }] }),
      "tsconfig.app.json": JSON.stringify({ compilerOptions: { ...appOptions, baseUrl: ".", paths: { "@/*": ["./src/*"] } }, include: ["src"] }),
      "tsconfig.node.json": JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler", skipLibCheck: true }, include: ["vite.config.ts"] }),
      "vite.config.ts": "export default { build: {} };\n",
    });
    t.after(cleanup(root));
    applyBreakingChange(root);
    writeFiles(root, { "vite.config.ts": "export default { build: { sourcemap: true } };\n" });
    const server = await startServer(root);
    t.after(() => server.close());

    const { text } = await server.call("ts_impact");
    assert.match(text, /^Project: tsconfig\.app\.json \(the bundled TypeScript 5\.9\.3; 7 files;/m);
    assert.match(text, /^Project: tsconfig\.node\.json \(the bundled TypeScript 5\.9\.3; 1 file;/m);
    assert.match(text, /^vite\.config\.ts \(modified\)$/m);
    assert.doesNotMatch(text, /^Project: tsconfig\.json /m);
  });

  test("a file no tsconfig includes is analyzed on its own and said so", async (t) => {
    const root = createAppRepo();
    t.after(cleanup(root));
    writeFiles(root, { "scripts/copy-assets.ts": 'import { formatPrice } from "../src/components";\n\nexport const assets = formatPrice(1);\n' });
    const server = await startServer(root);
    t.after(() => server.close());

    const { text } = await server.call("ts_impact", { files: ["scripts/copy-assets.ts"] });
    assert.match(text, /^Project: tsconfig\.json \(file not included; analyzed with its options\) \(/m);
    assert.match(text, /^Note: scripts\/copy-assets\.ts is not included by any tsconfig; references to it from other files are not visible\.$/m);
    assert.match(text, /^scripts\/copy-assets\.ts \(added\)\n  \[added\] assets — variable, lines 3-3\. new export\n    no references in other files yet$/m);
  });

  test("a package that lists the changed one as a tsconfig reference is followed", async (t) => {
    const uiOptions = { ...JSON.parse(BASE_TSCONFIG).compilerOptions, composite: true };
    const root = createRepo("references", {
      "package.json": JSON.stringify({ name: "refs-monorepo", private: true }),
      "packages/ui/package.json": JSON.stringify({ name: "@refs/ui", version: "1.0.0" }),
      "packages/ui/tsconfig.json": JSON.stringify({ compilerOptions: uiOptions, include: ["src"] }),
      "packages/ui/src/index.tsx": UI_BUTTON('"sm" | "lg"'),
      "apps/site/tsconfig.json": JSON.stringify({ ...JSON.parse(BASE_TSCONFIG), references: [{ path: "../../packages/ui" }], include: ["src"] }),
      "apps/site/src/main.tsx": `
import { Button } from "../../../packages/ui/src";

export function SiteMain() {
  return <Button size="sm">site</Button>;
}
`,
      ...REACT_TYPES,
    });
    t.after(cleanup(root));
    writeFiles(root, { "packages/ui/src/index.tsx": UI_BUTTON('"small" | "large"') });
    const server = await startServer(root);
    t.after(() => server.close());

    const { text } = await server.call("ts_impact");
    assert.match(text, /^Project: apps\/site\/tsconfig\.json \(/m);
    assert.match(text, /apps\/site\/src\/main\.tsx:5  return <Button size="sm">site<\/Button>;/);
  });
});
