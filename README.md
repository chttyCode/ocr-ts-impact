# ocr-ts-impact

给 [open-code-review](https://github.com/alibaba/open-code-review)（`ocr`）用的 MCP server：用 TypeScript Language Service 分析一次改动对**其他文件**的影响。

`ocr review` 自带的跨文件手段只有 `code_search`（`git grep` 文本搜索，最多 100 条）。对 TypeScript/React 来说它既不准（同名误报）也不全（重导出、别名、JSX 用法、类型引用）。本工具补上这一块，`ocr` 本身不需要任何改动。

## 两个工具

| 工具 | 回答的问题 | 输出 |
|---|---|---|
| `ts_impact` | 这次改动改了哪些导出（组件、hook、函数、类型、Props）？谁在引用它们？ | 每个变更导出：`[added/modified/removed/affected]`、变更内容（签名前后对比 / 成员增删改）、引用方的 `文件:行` 和代码摘录 |
| `ts_impact_typecheck` | 这次改动让哪些**调用方**编译不过了？ | 只列相对基线**新增**的类型错误，带 `文件:行:列`、错误信息、出错的那行源码和相关位置 |

两者都是只读工具，结果以文本返回。

```
Changeset: working tree (staged, unstaged and untracked files) vs 4349dea — 4 TypeScript/JavaScript files analyzed
Project: tsconfig.json (the bundled TypeScript 5.9.3; 7 files; program ready in 0.1s)

src/components/Button.tsx (modified)
  [removed] formatPrice — function, lines 10-12
    3 references in other files that no longer resolve:
      src/pages/Cart.tsx:4  import { formatPrice } from "../components";
      src/pages/Cart.tsx:11  <span>{formatPrice(1999)}</span>
  [affected] Button — component, lines 10-18. not changed itself; uses changed ButtonProps (members changed: ~size)
    referenced by 5 places in 3 other files:
      src/pages/Cart.tsx:10  <Button size="lg">{cart.items.length}</Button>
      src/pages/Home.tsx:5  return <Button size="sm" onClick={() => undefined}>Home</Button>;
  ...

src/hooks/useCart.ts (modified)
  [modified] useCart — hook, lines 6-8. signature changed: (): Cart -> (id: string): Cart
    referenced by 2 places in 1 other file:
      src/pages/Cart.tsx:7  const cart = useCart();
```

```
NEW type errors outside the changed files — call sites broken by this change: 4
TS2322 src/pages/Home.tsx:5:18  Type '"sm"' is not assignable to type '"small" | "large"'.
    return <Button size="sm" onClick={() => undefined}>Home</Button>;
    related: The expected type comes from property 'size' which is declared here ... (src/components/Button.tsx:5:3)
TS2554 src/pages/Cart.tsx:7:16  Expected 1 arguments, but got 0.
```

## 工作原理

```
git diff --unified=0  →  新文件中被改动的行号
        ↓
Language Service（工作区内容）  →  变更行所在的顶层声明 = 变更导出
        ↓                         findReferences：import / JSX / 调用点 / 重导出
        ↓
同一个 Language Service 切到 base 内容（同步，不让出事件循环）
        ↓                         被删除的导出、签名前后对比、类型错误基线
        ↓
只保留 base 里没有的东西 = 这次改动真正引入的影响
```

几个设计要点：

- **变更导出的识别**：改动行落在哪个顶层声明里，哪个声明就算变更。组件函数体内任意一行改动都算组件变更，并列出被触及的成员名。
- **类型变更的提升**：`ButtonProps` 变了，而它只在同文件内被 `Button` 使用，`Button` 会作为 `affected` 条目列出，带上它的所有引用方。私有类型不单独成条。
- **基线用同一个 Language Service**：TypeScript 的 `DocumentRegistry` 按路径缓存并原地改写 SourceFile，两个 Language Service 共用 registry 会互相污染，所以基线评估通过切换 host 内容完成，只会重新解析内容不同的文件。
- **评论落点**：`ocr` 要求评论只能指向本次 diff 里的文件。工具输出末尾会提示模型把受影响的调用方写在变更声明上的评论里。

## 接入 ocr

需要 Node.js 18 或更高版本。

```bash
npm install
npm run build

ocr config set mcp_servers.ts_impact.command node
ocr config set mcp_servers.ts_impact.args '["/absolute/path/to/ocr-ts-impact/dist/src/server.js"]'
ocr config set mcp_servers.ts_impact.tools '["ts_impact", "ts_impact_typecheck"]'
```

`ocr` 以仓库根目录为工作目录启动本 server，并把这两个工具和内置工具一起提供给模型（plan 阶段和 main loop 都能看到）。

不依赖 `ocr` 和模型，先验证安装本身（在任意有改动的仓库根目录执行）：

```bash
node dist/src/server.js --check     # 直接打印两个工具的分析结果
```

接入 `ocr` 后，若 stderr 出现 `failed to start MCP server "ts_impact"`，说明命令路径或 Node 版本有问题；`ocr` 会跳过该 server 继续审查。

## 两种模式

| 场景 | 配置 | 行为 |
|---|---|---|
| 本地未提交的改动（`ocr review` 不带参数） | 无需配置 | 对比工作区与 `HEAD`，包含暂存、未暂存和未跟踪的文件 |
| 已提交的 commit 或区间（`--commit` / `--from --to`） | 启动 `ocr` 前导出 `TS_IMPACT_BASE` 和 `TS_IMPACT_HEAD` | 用这两个版本计算改动集；分析的是磁盘上的内容，若工作区与 `head` 不一致，输出开头会提示 |

```bash
TS_IMPACT_BASE=origin/main TS_IMPACT_HEAD=$PR_SHA ocr review --from origin/main --to $PR_SHA
```

模型也可以在单次调用里通过 `base` / `head` 参数指定版本。

## monorepo

一个改动文件可能属于多个项目，工具会在所有相关项目里分析并合并结果：

- 目录链上每一个把该文件纳入 `files`/`include` 的 tsconfig（solution 风格的根配置会展开成它引用的配置）；
- 其他 package 里**依赖该文件所属 package** 的项目（依据 `package.json` 的依赖、tsconfig `paths` 或 `references`），且这些项目把该 package **解析到源码**。

限制：

- 消费方通过 **构建产物 `.d.ts`** 引用被改的 package 时，看不到这次改动。工具会在输出开头明确列出这类配置（`Not checked, because they resolve ... through its built .d.ts output`）。给 package 配 `paths` 别名，或让 `types` 指向源码即可纳入。
- 不在任何 tsconfig `include` 范围内的文件会单独分析，其他文件对它的引用不可见，输出里会说明。

## 已知限制

- 只分析 `.ts .tsx .mts .cts .js .jsx .mjs .cjs`。`.vue`、`.svelte`、`.astro` 需要 Volar 之类的虚拟文件支持，未包含。
- 仓库使用 **TypeScript 7 及以上**（原生编译器，npm 包里没有 JS 版 Language Service）时，回退到本工具自带的 TypeScript 5.9。输出开头会写明用的是哪一份。
- 一次最多分析 40 个变更文件，每个导出最多展示 40 条引用，类型检查每个项目默认最多 60 个依赖文件（可用 `max_files` 调整）。超出部分会在输出里说明。
- `ts_impact_typecheck` 依赖项目自身的类型正确性：对于类型检查本就不过的仓库，基线过滤能去掉已有的错误，但无法发现被其他错误掩盖的问题。

## 开发

```bash
npm run build     # tsc → dist/
npm test          # 31 个测试：git changeset、影响面、类型检查、monorepo、MCP server
npm run check     # 只做类型检查
```

测试使用临时 Git 仓库和自带的 `@types/react` 桩，不需要联网。

```
src/
  server.ts      MCP server：工具定义、参数校验、错误处理
  changeset.ts   git 改动集：状态、新增行号、base 内容
  tsproject.ts   TypeScript 加载、tsconfig 项目发现、Language Service host（after/before 切换）
  symbols.ts     变更导出的提取与前后对比
  impact.ts      ts_impact：引用闭包、跨项目合并、格式化
  typecheck.ts   ts_impact_typecheck：依赖文件的类型检查与基线过滤
```
