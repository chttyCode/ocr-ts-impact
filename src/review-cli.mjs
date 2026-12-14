#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import path from 'node:path';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import Anthropic from '@anthropic-ai/sdk';
import { comparison } from './review-git.mjs';
import { analyzeImpact } from './review-impact.mjs';
import { planReview, runReview } from './review.mjs';
import { repositoryKnowledge, retrieveKnowledge } from './review-knowledge.mjs';

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, repo: { type: 'string', default: '.' },
    from: { type: 'string' }, to: { type: 'string' }, 'background-file': { type: 'string' },
    knowledge: { type: 'string', multiple: true, default: [] },
    'batch-bytes': { type: 'string', default: '180000' },
  } });
  const [command = 'review'] = positionals;
  if (values.help) {
    console.log('Usage: ocr-ts-impact [impact|review] [--repo DIR] [--from REF] [--to REF] [--background-file PATH] [--knowledge PATH] [--batch-bytes N]');
    return;
  }
  if (positionals.length > 1 || !['impact', 'review'].includes(command)) throw new Error('Expected impact or review.');
  const maxBytes = Number(values['batch-bytes']);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('--batch-bytes must be a positive integer.');
  const input = comparison(values.repo, { from: values.from, to: values.to });
  const impact = analyzeImpact(input);
  const background = values['background-file']
    ? readFileSync(path.resolve(input.root, values['background-file']), 'utf8') : '';
  const knowledge = await retrieveKnowledge(repositoryKnowledge(input, values.knowledge), impact, background);
  const plan = planReview(impact, background, knowledge, maxBytes);
  if (command === 'impact') {
    console.log(JSON.stringify({ ...impact, ...plan }, null, 2));
    if (plan.skipped.length) process.exitCode = 1;
    return;
  }
  const model = process.env.OCR_TS_MODEL;
  const key = process.env.ANTHROPIC_API_KEY;
  if (plan.batches.length && (!model || !key)) throw new Error('Set OCR_TS_MODEL and ANTHROPIC_API_KEY.');
  const client = plan.batches.length ? new Anthropic({ apiKey: key, timeout: 120000 }) : undefined;
  const result = await runReview(plan, async (system, payload) => {
    const message = await client.messages.create({
      model, system, max_tokens: 4096, messages: [{ role: 'user', content: JSON.stringify(payload) }],
    });
    if (message.stop_reason === 'max_tokens') throw new Error('Model response exceeded its output budget.');
    return message.content.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n');
  });
  const consumers = new Set(impact.links.filter(({ relation }) => relation === 'consumer').map(({ to }) => to));
  const submitted = new Set(result.submitted);
  const completed = new Set(result.completed);
  console.log(JSON.stringify({ base: impact.base, target: impact.target, ...result,
    limits: impact.limits, skipped: plan.skipped,
    coverage: {
      consumers: consumers.size,
      submittedConsumers: [...consumers].filter((id) => submitted.has(id)).length,
      completedConsumers: [...consumers].filter((id) => completed.has(id)).length,
    },
  }, null, 2));
  if (result.failed.length || plan.skipped.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`[ocr-ts-impact] ${error.message}`);
  process.exitCode = 1;
});
