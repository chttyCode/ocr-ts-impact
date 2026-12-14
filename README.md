# ocr-ts-impact

独立的前端代码审查 CLI。根据 Git diff 和 TypeScript 语义分析收集受影响的代码。遇到未改动的定义或消费者时，保留完整代码并停止沿该节点追踪。审查时分批提交已解析的消费者，由 Claude 发现并独立验证候选问题。

## 安装

需要 Node.js 20.6+ 和 Git。在项目目录运行：

```sh
npm ci
npm pack
npm install -g ./ocr-ts-impact-0.1.0.tgz
```

## 使用

```sh
ocr-ts-impact impact --from main --to HEAD
ocr-ts-impact review --from main --to HEAD --background-file docs/acceptance.md --knowledge docs/business.md
```

`impact` 输出影响范围及送审计划。`review` 需要设置 `ANTHROPIC_API_KEY` 和 `OCR_TS_MODEL`，输出经过验证的发现及覆盖统计。省略比较端点时审查当前工作区。可重复传入 `--knowledge`，读取目标版本中的业务规则。

运行 `npm test` 验证影响分析、分批和问题核验。详见[设计方案](doc/frontend-review-design.md)。
