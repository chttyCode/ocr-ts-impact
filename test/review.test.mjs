// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { comparison } from '../src/review-git.mjs';
import { analyzeImpact } from '../src/review-impact.mjs';
import { planReview, runReview } from '../src/review.mjs';
import { repositoryKnowledge, retrieveKnowledge } from '../src/review-knowledge.mjs';

test('keeps every consumer, stops at unchanged units and verifies findings', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'impact-review-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root });
  const put = (file, text) => fs.writeFileSync(path.join(root, file), text);
  git('init', '-q');
  put('check.ts', 'export function canSubmit(count: number) { return count > 0; }\n');
  put('rules.md', 'Only positive counts can be submitted.');
  for (let i = 0; i < 37; i++) {
    put(`consumer${i}.ts`, "import { canSubmit } from './check';\nexport function checkout() { return canSubmit(0); }\n");
  }
  put('page.ts', "import { checkout } from './consumer0';\nexport const result = checkout();\n");
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'Base');
  put('check.ts', 'export function canSubmit(count: number) { return count >= 0; }\n');
  const input = comparison(root);
  const impact = analyzeImpact(input);
  assert.equal(new Set(impact.units.filter((unit) => unit.file.startsWith('consumer')).map(({ file }) => file)).size, 37);
  assert.ok(!impact.units.some(({ file }) => file === 'page.ts'));
  const rules = await retrieveKnowledge(repositoryKnowledge(input, ['rules.md']), impact, '');
  const plan = planReview(impact, '', rules, 10000);
  assert.ok(plan.batches.length > 1);
  assert.equal(plan.skipped.length, 0);
  assert.equal(new Set(plan.batches.flatMap(({ evidence }) => evidence.map(({ id }) => id))).size, impact.units.length);
  const result = await runReview(plan, async (system, payload) => {
    if (system.startsWith('Independently')) return '[0]';
    assert.match(payload.knowledge[0].content, /positive/);
    return JSON.stringify([{ file: 'check.ts', side: 'new', line: 1, title: 'Zero items can submit',
      trigger: 'count is zero', impact: 'Empty checkout allowed', evidence: [payload.evidence[0].id] }]);
  });
  assert.equal(result.findings.length, 1);
  assert.equal(result.completed.length, impact.units.length);
});
