我认为这个方向值得做，而且应该将它定位为一个**专门针对前端业务逻辑的 Code Review 引擎**。

整个方案围绕一个核心目标设计：**提高真实业务缺陷的发现率，同时降低误报率。**

保留全部消费者、完整代码上下文、业务知识库、AI 多阶段审查，都服务于这个目标。

# 一、整体架构

独立 npm CLI，借鉴 OpenCodeReview 的 Agent、分组审查、问题过滤机制，针对前端重新设计影响范围分析和上下文构建。

```mermaid
flowchart TD
    A[Git Diff] --> B[AST 变更分析]
    B --> C[提取变更符号]
    C --> D[TypeScript Language Service]

    D --> E[追踪上游定义]
    D --> F[追踪下游消费者]

    E --> G{是否存在 Diff}
    F --> G

    G -->|是| H[收集完整代码并继续追踪]
    H --> D
    G -->|否| I[保留完整边界代码]

    I --> J[构建影响关系图]
    J --> K[业务知识库检索]
    K --> L[Review 上下文分组]

    L --> M[AI 业务变更分析]
    M --> N[AI 缺陷发现]
    N --> O[AI 独立验证]
    O --> P[去重与置信度评估]
    P --> Q[Review Report]

    classDef core fill:#dcfce7,stroke:#16a34a,color:#166534
    classDef knowledge fill:#fef3c7,stroke:#d97706,color:#92400e
    classDef ai fill:#dbeafe,stroke:#2563eb,color:#1e40af

    class B,C,D,E,F,G,H,I,J core
    class K knowledge
    class M,N,O,P ai
```

整个系统分为六个核心模块。

| 模块 | 职责 | 对准确率的贡献 |
|---|---|---|
| Diff Analyzer | 识别真实变更内容 | 减少无关代码干扰 |
| Impact Analyzer | 计算完整影响范围 | 减少跨文件漏报 |
| Knowledge Provider | 提供业务规则和历史知识 | 补充代码无法表达的业务约束 |
| Context Builder | 构建完整审查上下文 | 减少信息缺失和错误推断 |
| Review Agent | 分析业务场景、发现缺陷 | 提高问题召回率 |
| Verification Agent | 独立验证问题、排除误报 | 提高问题准确率 |

---

# 二、影响范围分析（核心）

## 2.1 追踪规则

按照你确定的方案，采用以下规则。

1. 从所有 Diff 涉及的代码单元出发。
2. 获取当前代码单元使用的变量、函数、组件和类型定义。
3. 获取当前代码单元的全部消费者。
4. 对存在 Diff 的关联代码单元继续递归。
5. 对没有 Diff 的关联代码单元保留完整代码，终止递归。
6. 保留全部消费者，不设置消费者数量上限。
7. 全局去重，处理循环依赖。
8. 同时分析变更前、变更后的代码。

这里有一个可以进一步优化的地方。

由于所有变更节点一开始就能够从 Diff 中提取，所以实现上可以直接对全部变更节点执行双向查询，再合并关系图。这样与上述递归规则等价，也更容易并行和控制性能。

## 2.2 实际业务场景

假设这次 PR 修改了商品价格计算逻辑。

```mermaid
flowchart TD
    A[商品详情页] --> D[Price组件]
    B[购物车页面] --> D
    C[订单确认页] --> D
    K[订单历史页] --> D

    D --> E[usePrice Hook]
    E --> F[calculatePrice]
    F --> G[优惠计算函数]
    F --> H[汇率转换函数]
    F --> I[精度处理函数]

    I --> J[Decimal第三方库]

    classDef changed fill:#dcfce7,stroke:#16a34a,color:#166534
    classDef boundary fill:#fef3c7,stroke:#d97706,color:#92400e
    classDef excluded fill:#f1f5f9,stroke:#94a3b8,color:#64748b

    class D,E,F changed
    class A,B,C,K,G,H,I boundary
    class J excluded
```

- 🟢 绿色为本次变更代码，完整收集并继续追踪。
- 🟡 黄色为未变更的消费者和依赖，完整收集并停止追踪。
- ⚪ 灰色为追踪范围之外的代码。

最终 AI 可以同时看到价格组件的变更和所有使用场景。

这样就有机会发现：

- 商品详情页展示正确，但购物车重复计算优惠。
- 订单确认页的金额与实际支付金额不一致。
- 历史订单使用当前汇率重新计算价格。
- 不同币种的小数位处理错误。

这些都是需要结合消费者使用方式才能判断的业务问题。

## 2.3 追踪粒度

必须采用符号级、代码单元级分析。

| 前端代码类型 | 收集内容 |
|---|---|
| React Component | 完整组件及 Props 定义 |
| Custom Hook | 完整 Hook 及返回值 |
| Function | 完整函数体 |
| Variable | 完整声明及相关赋值 |
| Interface / Type | 相关字段及类型定义 |
| Enum | 完整枚举 |
| Redux / Zustand | 相关 State、Action、Selector |
| API | 请求参数、响应类型、数据转换 |
| JSX | 所属组件及事件处理逻辑 |
| Context | Provider、Consumer 及相关声明 |
| 配置对象 | 相关属性及所属配置结构 |
| Class | 相关方法、字段及构造逻辑 |

例如修改函数内部的一个数字常量：

```diff
 function canSubmit(count: number) {
-  return count > 0;
+  return count >= 0;
 }
```

Diff 行中的主要标识符是 `count`。

如果只追踪 `count`，得到的可能仅仅是函数内部的参数引用。

系统还必须识别变更所属的 `canSubmit` 函数，再追踪所有调用它的消费者。

**所属代码单元的识别，是 AST 分析中非常重要的一步。**

---

# 三、前端特有的影响范围

TypeScript Language Service 能够解决大量静态引用关系，但前端存在很多隐式依赖，需要专门处理。

这是我认为当前方案最大的技术风险。

| 场景 | TS Language Service 支持程度 | 补充方案 |
|---|---|---|
| 普通函数调用 | 高 | 直接查询引用 |
| import / export | 高 | 解析别名 |
| re-export | 高 | 透传追踪 |
| React 组件使用 | 高 | JSX AST 分析 |
| Props 传递 | 中高 | 属性与参数映射 |
| Hook 返回值解构 | 中 | 解构关系分析 |
| Callback 传递 | 中 | 参数与事件映射 |
| Context | 中 | Provider/Consumer 关联 |
| Redux / Zustand | 中 | Store 专用分析器 |
| EventBus | 低 | 事件名索引 |
| 动态路由 | 低 | 路由配置分析 |
| localStorage | 低 | Key 读写索引 |
| CSS Modules | 中低 | 样式引用分析 |
| 动态属性访问 | 低 | 静态推断及覆盖标记 |

以上是工程支持程度的定性判断，实际覆盖率需要通过业务仓库验证。

建议将影响范围分析设计成可扩展的 Analyzer。

```typescript
interface ImpactAnalyzer {
  name: string;

  supports(unit: CodeUnit): boolean;

  findDependencies(unit: CodeUnit): Promise<Relation[]>;

  findConsumers(unit: CodeUnit): Promise<Relation[]>;
}
```

初期实现：

```text
TypeScriptAnalyzer
ReactAnalyzer
ImportExportAnalyzer
```

后续按业务项目扩展：

```text
ReduxAnalyzer
ZustandAnalyzer
EventBusAnalyzer
RouterAnalyzer
StorageAnalyzer
VueAnalyzer
```

所有 Analyzer 共同构建一张影响关系图。

需要明确的是，**保留全部消费者的承诺，应覆盖所有已解析出来的消费者**。动态运行时依赖可能无法通过静态分析完全识别，这部分需要在报告中明确标记。

---

# 四、保留全部消费者的上下文方案

我同意保留全部消费者，不采用 Top-K 截断。

但需要解决上下文容量和模型注意力分散的问题。

## 4.1 按影响关系分组

假设一个公共组件有 500 个消费者。

```text
Price Component
    ├── 商品详情       100
    ├── 购物车          80
    ├── 订单确认        60
    ├── 营销活动       120
    └── 其他业务       140
```

根据业务目录、依赖关系、组件使用方式进行分组。

每一组都携带：

- 原始 Diff。
- 完整变更代码。
- 当前组全部消费者代码。
- 直接依赖的完整定义。
- 相关业务知识。
- 符号关联关系。

```mermaid
flowchart TD
    A[完整影响范围] --> B[共享变更上下文]

    B --> C[商品详情 Review]
    B --> D[购物车 Review]
    B --> E[订单确认 Review]
    B --> F[营销活动 Review]
    B --> G[其他业务 Review]

    C --> H[问题汇总]
    D --> H
    E --> H
    F --> H
    G --> H

    H --> I[跨组一致性检查]
    I --> J[独立问题验证]
```

某一业务组超过模型容量时继续拆分，直到所有消费者都得到审查。

## 4.2 上下文覆盖率

每次 Review 都需要记录覆盖情况。

示例：

```json
{
  "changedSymbols": 12,
  "dependencies": 38,
  "consumers": 500,
  "reviewGroups": 15,
  "submittedConsumers": 500,
  "reviewedConsumers": 500,
  "failedConsumers": 0,
  "unresolvedRelations": 3,
  "consumerCoverage": 1
}
```

其中至少区分三个指标：

- 已识别的消费者。
- 已提交给模型的消费者。
- 模型成功返回审查结果所覆盖的消费者。

模型请求失败、上下文超长、预算不足时，必须留下未完成记录。

100% 送审覆盖率仅表示已识别代码都被提交，缺陷识别效果仍然需要单独评估。

---

# 五、业务知识库设计

**业务知识库是提高业务 Review 准确率的重要组成部分。**

代码可以告诉模型当前系统如何运行，业务知识库能够补充系统应该如何运行。

例如：

```typescript
function getRefundAmount(order: Order) {
  return order.totalAmount;
}
```

单看代码很难判断它是否正确。

如果业务知识库提供以下规则：

> 退款金额必须以用户实际支付金额为上限。优惠券金额、积分抵扣金额不可退还现金。

AI 就能够进一步检查 `totalAmount` 和 `actualPaidAmount` 的业务含义。

## 5.1 知识库来源

第一版就预留统一接口，支持后续接入不同的数据来源。

| 知识来源 | 内容 |
|---|---|
| 本地 Markdown | 业务规则、领域知识 |
| PRD | 产品需求、验收条件 |
| API 文档 | 字段含义、接口契约 |
| 历史 Bug | 曾经出现的问题及触发条件 |
| 历史 CR | 人工确认过的 Review 问题 |
| 项目规范 | 团队开发约束 |
| Confluence / 飞书 | 内部业务文档 |
| MCP | 外部知识系统 |
| 向量数据库 | 相关业务知识检索 |

## 5.2 统一知识库接口

```typescript
interface KnowledgeProvider {
  name: string;

  search(
    query: KnowledgeQuery
  ): Promise<KnowledgeDocument[]>;

  getDocument(
    id: string
  ): Promise<KnowledgeDocument>;
}
```

```typescript
interface KnowledgeQuery {
  repository: string;
  revision: string;
  changedFiles: string[];
  affectedFiles: string[];
  symbols: string[];
  businessDomains: string[];
  apiEndpoints: string[];
  background?: string;
}
```

```typescript
interface KnowledgeDocument {
  id: string;
  title: string;
  content: string;
  source: string;
  version?: string;
  updatedAt?: string;
  scope?: string[];
  authority?: 'requirement' | 'rule' | 'historical';
}
```

这样后续更换知识库实现时，Review Agent 可以继续使用统一接口。

## 5.3 知识库检索策略

建议分两次检索。

**第一次：基于影响范围自动检索**

提取以下信息：

- 变更文件及影响文件路径。
- 组件名称。
- 函数名称。
- API 地址。
- 类型和字段名称。
- 业务模块。
- PR 需求背景。

**第二次：基于 AI 发现的问题进行针对性检索**

例如 AI 发现退款金额可能计算错误，再查询：

```text
Refund calculation
Coupon refund policy
Actual payment amount
Partial refund
```

获取对应业务规则，用于最终问题验证。

## 5.4 知识库可信度

需要考虑知识过期、相互矛盾和适用范围的问题。

建议采用以下优先级作为默认策略，允许业务项目自行配置。

| 优先级 | 信息来源 |
|---|---|
| P0 | 本次明确的需求及验收条件 |
| P1 | 当前有效的业务规则、API 契约 |
| P2 | 已确认的业务测试用例 |
| P3 | 历史 Bug、历史 CR |
| P4 | 根据现有代码推断的业务逻辑 |

知识之间发生冲突时，记录冲突并生成待确认项，避免模型自行选择一条规则作为确定事实。

---

# 六、AI Review 方案（准确率核心）

我建议采用三个相互独立的推理阶段。

这里借鉴 OCR 的多阶段审查思路，同时强化业务行为分析。

## 第一阶段：理解变更

让模型先理解业务行为变化。

输入：

- Diff。
- 变更前后完整代码。
- 影响关系图。
- 业务知识。
- 需求背景。

输出结构化的行为变化：

```json
{
  "intent": "Allow users to submit an order",
  "changes": [
    {
      "symbol": "canSubmit",
      "before": "count > 0",
      "after": "count >= 0",
      "affectedConsumers": [
        "Checkout",
        "QuickOrder"
      ]
    }
  ],
  "scenarios": [
    "Empty cart",
    "Normal checkout",
    "Inventory unavailable"
  ]
}
```

该阶段形成审查计划，后续阶段也保留完整原始代码，避免第一阶段的理解偏差限制问题发现。

## 第二阶段：发现问题

以提高召回率为主要目标，允许生成待验证的问题候选。

建议针对前端预置以下审查维度。

| 审查维度 | 重点 |
|---|---|
| 业务正确性 | 条件判断、金额、状态转换 |
| 数据流 | Props、参数、返回值是否一致 |
| React 生命周期 | Effect、闭包、依赖数组 |
| 异步逻辑 | 竞态、重复请求、过期响应 |
| 状态管理 | 数据同步、缓存、状态污染 |
| 用户交互 | 禁用、重复点击、异常操作 |
| 接口契约 | 字段、空值、类型、兼容性 |
| 边界场景 | 空数组、0、false、null |
| 异常流程 | 请求失败、回滚、重试 |
| 兼容性 | 旧消费者是否仍然满足新逻辑 |
| 业务规则 | 是否违反知识库约束 |

候选问题需要明确触发条件、执行路径和实际后果。

## 第三阶段：独立验证问题

这是控制误报率最重要的环节之一。

使用新的模型上下文，对每个候选问题进行独立验证。

重点检查：

1. 这条执行路径是否真实存在？
2. 调用方是否已经处理了该情况？
3. 上游是否存在约束条件？
4. 是否存在其他校验或兜底逻辑？
5. 问题是否由本次变更引入或扩大？
6. 是否属于需求明确要求的行为？
7. 业务知识是否真实有效且适用于该场景？
8. 能否给出具体的复现场景和代码证据？

验证阶段可以通过只读工具补充查询缺失证据。默认影响范围仍然遵循你定义的终止条件，额外验证查询单独记录。

最终输出三类结果。

| 类型 | 含义 | 展示方式 |
|---|---|---|
| Confirmed | 代码及业务证据足以证明问题 | 正式 CR 评论 |
| Needs Verification | 存在具体风险，但缺少关键证据 | 待确认事项 |
| Rejected | 已找到反证或不构成问题 | 内部记录 |

正式 CR 评论只展示 Confirmed。

模型自行给出的置信度分数可以用于排序，最终确认要依赖证据和验证结果。

---

# 七、与当前 OCR 方案对比

| 能力 | 当前 OpenCodeReview | 新的前端 CLI |
|---|---|---|
| 编程语言 | Go | Node.js / TypeScript |
| 定位 | 通用 Code Review | 前端业务 Code Review |
| Diff 分析 | Git Diff | Git Diff + AST |
| 上下文获取 | Agent 工具查询 | 静态分析自动收集 |
| 影响范围 | 模型主动探索 | 符号关系图 |
| 追踪终止 | Agent 判断及预算 | 首个无 Diff 节点 |
| 消费者覆盖 | 按需读取 | 全部已识别消费者 |
| 上下文粒度 | Diff、文件及代码片段 | 完整代码单元 |
| 业务知识 | Background、Rules、MCP | 统一知识库接口及主动检索 |
| 分组 | 关联文件分组 | 关联符号及业务场景分组 |
| 行为分析 | 独立 Analysis 流程 | Review 主流程 |
| 误报控制 | Review Filter | 独立证据验证 |
| 覆盖统计 | 文件级覆盖 | 符号、消费者、审查组覆盖 |

---

# 八、独立 npm CLI 架构

建议将目前 MVP 逐步调整为以下结构。

```text
ocr-ts/
├── package.json
├── tsconfig.json
├── src/
│   ├── cli/
│   │   ├── review.ts
│   │   ├── impact.ts
│   │   └── config.ts
│   │
│   ├── git/
│   │   ├── diff.ts
│   │   └── snapshot.ts
│   │
│   ├── analyzer/
│   │   ├── ast.ts
│   │   ├── symbol.ts
│   │   ├── language-service.ts
│   │   └── react.ts
│   │
│   ├── impact/
│   │   ├── graph.ts
│   │   ├── collector.ts
│   │   └── grouping.ts
│   │
│   ├── knowledge/
│   │   ├── provider.ts
│   │   ├── retriever.ts
│   │   └── providers/
│   │       ├── local.ts
│   │       ├── mcp.ts
│   │       └── remote.ts
│   │
│   ├── context/
│   │   ├── builder.ts
│   │   └── budget.ts
│   │
│   ├── agent/
│   │   ├── analysis.ts
│   │   ├── review.ts
│   │   └── verification.ts
│   │
│   ├── llm/
│   │   ├── provider.ts
│   │   └── claude.ts
│   │
│   ├── prompts/
│   │   ├── analysis.md
│   │   ├── review.md
│   │   └── verification.md
│   │
│   └── report/
│       ├── findings.ts
│       └── coverage.ts
└── tests/
```

### 技术选型

| 组件 | 推荐方案 |
|---|---|
| Runtime | Node.js |
| 开发语言 | TypeScript |
| AST | TypeScript Compiler API |
| 符号追踪 | TypeScript Language Service |
| Git | Node child_process + Git CLI |
| 模型调用 | `@anthropic-ai/sdk` |
| 知识库扩展 | `@modelcontextprotocol/sdk`，可选 |
| 数据结构校验 | Zod |
| 配置文件 | `.ocr-ts.json` |

MCP 在这个架构中主要承担外部知识库和工具扩展职责。

## CLI 使用设计

```bash
# Review 当前工作区
ocr-ts review

# Review 分支差异
ocr-ts review --from main --to HEAD

# 查看完整影响范围
ocr-ts impact --from main --to HEAD

# 带业务需求审查
ocr-ts review --background-file ./prd.md

# 输出结构化报告
ocr-ts review --format json

# 深度审查
ocr-ts review --effort high
```

以上是建议的目标接口，当前 MVP 尚未全部实现。

---

# 九、如何衡量准确率

这是我认为整个项目必须从第一版就建设的能力。

使用真实历史 PR、线上 Bug 和人工 CR 记录建立评测集。

## 核心指标

| 指标 | 计算方式 | 目标 |
|---|---|---|
| Precision 精确率 | 真实问题数 / 报告问题数 | 降低误报 |
| Recall 召回率 | 发现的真实问题数 / 已知真实问题数 | 降低漏报 |
| F1 Score | 精确率与召回率的调和平均 | 综合评估 |
| 消费者送审覆盖率 | 已送审消费者 / 已识别消费者 | 100% |
| 影响范围召回率 | 找到的关键节点 / 人工标注关键节点 | 检验分析引擎 |
| 单个有效问题成本 | 总模型费用 / 真实问题数 | 控制成本 |
| Review 耗时 | 单次审查耗时 | 工程可用性 |

## 对照实验

建议使用相同的模型和相同的历史 PR，分阶段验证每一个模块的价值。

| 实验组 | 方案 |
|---|---|
| A | 纯 Diff Review |
| B | 当前 OCR |
| C | Diff + AST + 完整影响范围 |
| D | C + 业务知识库 |
| E | D + 独立问题验证 |

评测时隐藏后续修复代码和 Bug 答案，避免知识库提前泄露结果，并加入没有真实缺陷的正常 PR。

建议第一阶段设定以下**实验验收目标**：

- Precision ≥ 85%。
- Recall 相比当前 OCR 提升至少 20%（相对提升）。
- 已识别消费者送审覆盖率 100%。
- 严重业务缺陷单独统计。

这些是建议的目标值，目前还没有实测数据。

---

# 十、实施优先级

| 优先级 | 建设内容 | 目的 |
|---|---|---|
| P0 | Diff + AST 完整代码单元提取 | 正确识别变更 |
| P0 | 双向追踪及全部消费者收集 | 减少漏报 |
| P0 | 变更前后完整代码对比 | 识别行为回归 |
| P0 | 影响关系分组及覆盖统计 | 保证全部送审 |
| P0 | Claude SDK Review | 实现独立审查 |
| P0 | 知识库接口 + 本地 Markdown | 引入业务约束 |
| P0 | 独立问题验证 | 降低误报 |
| P0 | 历史缺陷评测集 | 验证真实效果 |
| P1 | React 隐式依赖分析 | 扩大前端覆盖 |
| P1 | 历史 Bug、CR 知识检索 | 提高业务理解 |
| P1 | MCP 外部知识库接入 | 对接企业系统 |
| P2 | 缓存、增量索引、并发优化 | 降低运行成本 |

---

# 十一、最终评估

| 评估维度 | 我的判断 |
|---|---|
| 技术可行性 | 高 |
| 前端领域适用性 | 高 |
| 提高跨文件问题召回率的潜力 | 高 |
| 提高业务缺陷识别率的潜力 | 高，依赖业务知识质量 |
| 实现复杂度 | 中高 |
| 大型项目性能风险 | 中高 |
| 模型成本风险 | 中高，主要来自全部消费者送审 |
| 相比通用 OCR 的差异化 | 明显 |

我建议最终确定三个核心设计原则：

1. **代码分析确定影响范围。** 通过 AST、Language Service 和前端专用分析器，完整收集变更及其上下游代码。
2. **业务知识确定正确性标准。** 通过需求、业务规则、接口契约和历史经验，明确代码应该满足的行为。
3. **AI 负责发现问题并验证问题。** 第一阶段尽可能发现真实风险，第二阶段严格验证证据，最终输出可信的 CR 评论。

其中最值得投入的是**影响范围分析引擎、业务知识库和缺陷验证机制**。这三个模块分别解决模型看不到关键代码、不理解业务约束、错误判断业务问题的情况，也是这套方案提高 CR 准确率的主要着力点。