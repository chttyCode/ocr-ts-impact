import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "core.quotepath=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  }
}

export function removeFiles(root: string, relatives: string[]): void {
  for (const relative of relatives) fs.rmSync(path.join(root, relative), { force: true });
}

/** A Git repository with one commit holding `files`. */
export function createRepo(name: string, files: Record<string, string>): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `tsi-${name}-`)));
  writeFiles(root, { ".gitignore": "node_modules/\n", ...files });
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
  return root;
}

export function commitAll(root: string, message = "change"): string {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
  return git(root, "rev-parse", "HEAD").trim();
}

const JSX_NAMESPACE = `
  namespace JSX {
    interface Element extends React.ReactElement {}
    interface ElementClass { render(): unknown }
    interface ElementAttributesProperty { props: {} }
    interface ElementChildrenAttribute { children: {} }
    interface IntrinsicElements { div: any; button: any; span: any; a: any; input: any; }
  }
`;

/** The smallest @types/react that lets the checker type-check JSX and props. */
export const REACT_TYPES: Record<string, string> = {
  "node_modules/@types/react/package.json": JSON.stringify({ name: "@types/react", version: "18.0.0", types: "index.d.ts" }),
  "node_modules/@types/react/index.d.ts": `
declare namespace React {
  type ReactNode = string | number | boolean | null | undefined | ReactElement | ReactNode[];
  interface ReactElement { type: unknown; props: unknown; key: string | null }
  interface RefObject<T> { readonly current: T | null }
  type Ref<T> = RefObject<T> | ((instance: T | null) => void) | null;
  interface RefAttributes<T> { ref?: Ref<T> }
  type ForwardedRef<T> = Ref<T>;
  interface ForwardRefRenderFunction<T, P> { (props: P, ref: ForwardedRef<T>): ReactNode }
  function forwardRef<T, P>(render: ForwardRefRenderFunction<T, P>): (props: P & RefAttributes<T>) => ReactElement;
  interface Attributes { key?: string | null }
  type FC<P> = (props: P) => ReactElement | null;
  function memo<P>(component: (props: P) => ReactElement | null): (props: P) => ReactElement | null;
  function useState<S>(initialState: S): [S, (value: S) => void];
  interface MouseEvent<T> { currentTarget: T }
}
declare module "react" { export = React; }
`,
  "node_modules/@types/react/jsx-runtime.d.ts": `
declare namespace React {
${JSX_NAMESPACE}
}
declare module "react/jsx-runtime" {
${JSX_NAMESPACE}
  export function jsx(...args: unknown[]): unknown;
  export function jsxs(...args: unknown[]): unknown;
  export const Fragment: unknown;
}
`,
};

export const APP_TSCONFIG = JSON.stringify({
  compilerOptions: {
    jsx: "react-jsx",
    strict: true,
    target: "ES2022",
    module: "ESNext",
    moduleResolution: "Bundler",
    skipLibCheck: true,
    noEmit: true,
    baseUrl: ".",
    paths: { "@/*": ["./src/*"] },
  },
  include: ["src"],
});

export interface ToolCall {
  name: string;
  args?: Record<string, unknown>;
}

/** Spawns the server the way open-code-review does: over stdio, with the repository as working directory. */
export async function startServer(cwd: string, env: NodeJS.ProcessEnv = {}): Promise<{
  listTools: () => Promise<string[]>;
  call: (name: string, args?: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;
  close: () => Promise<void>;
}> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(__dirname, "..", "src", "server.js")],
    cwd,
    env: Object.fromEntries(Object.entries({ ...process.env, ...env }).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    stderr: "pipe",
  });
  const client = new Client({ name: "ocr-ts-impact-test", version: "0" });
  await client.connect(transport);
  return {
    listTools: async () => (await client.listTools()).tools.map((tool) => tool.name),
    call: async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as Array<{ type: string; text?: string }>)
        .filter((block) => block.type === "text")
        .map((block) => block.text ?? "")
        .join("\n");
      return { text, isError: Boolean(result.isError) };
    },
    close: async () => {
      await client.close();
    },
  };
}

/** A single-repository React application with a component, a hook and two consumers. */
export function createAppRepo(extra: Record<string, string> = {}): string {
  return createRepo(
    "app",
    Object.assign(
      {
        "package.json": JSON.stringify({ name: "shop", private: true }),
        "tsconfig.json": APP_TSCONFIG,
        "src/components/Button.tsx": `
import { forwardRef } from "react";

interface ButtonProps {
  size: "sm" | "lg";
  onClick?: () => void;
  children?: React.ReactNode;
}

export function formatPrice(cents: number): string {
  return (cents / 100).toFixed(2);
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ size, onClick, children }, ref) {
  const [clicked, setClicked] = React.useState(false);
  return (
    <button ref={ref} className={\`btn-\${size}\`} onClick={() => { setClicked(true); onClick?.(); }}>
      {children}
      {clicked ? " (clicked)" : ""}
    </button>
  );
});
`,
        "src/components/index.ts": `export { Button, formatPrice } from "./Button";\n`,
        "src/hooks/useCart.ts": `
export interface Cart {
  items: string[];
}

export function useCart(): Cart {
  return { items: [] };
}
`,
        "src/pages/Home.tsx": `
import { Button } from "@/components";

export function HomePage() {
  return <Button size="sm" onClick={() => undefined}>Home</Button>;
}
`,
        "src/App.tsx": `
import { HomePage } from "./pages/Home";

export function App() {
  return <HomePage />;
}
`,
        "src/pages/Cart.tsx": `
import { Button } from "../components";
import { useCart } from "../hooks/useCart";
import { formatPrice } from "../components";

export function CartPage() {
  const cart = useCart();
  return (
    <div>
      <Button size="lg">{cart.items.length}</Button>
      <span>{formatPrice(1999)}</span>
    </div>
  );
}
`,
      },
      REACT_TYPES as Record<string, string>,
      extra,
    ),
  );
}

/** Props narrowed, the hook's signature changed, a helper removed and a component added. */
export function applyBreakingChange(root: string): void {
  writeFiles(root, {
    "src/components/Button.tsx": `
import { forwardRef } from "react";

interface ButtonProps {
  size: "small" | "large";
  onClick?: () => void;
  children?: React.ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ size, onClick, children }, ref) {
  const [clicked, setClicked] = React.useState(false);
  return (
    <button ref={ref} className={\`btn-\${size}\`} onClick={() => { setClicked(true); onClick?.(); }}>
      {children}
      {clicked ? " (clicked)" : ""}
    </button>
  );
});
`,
    "src/components/index.ts": `export { Button } from "./Button";\n`,
    "src/hooks/useCart.ts": `
export interface Cart {
  items: string[];
}

export function useCart(id: string): Cart {
  return { items: [id] };
}
`,
    "src/components/Badge.tsx": `
export function Badge({ label }: { label: string }) {
  return <span>{label}</span>;
}
`,
  });
}
