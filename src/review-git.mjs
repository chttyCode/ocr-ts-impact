// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const sourceFile = /\.(?:tsx?|mts|cts)$/;

function git(cwd, ...args) {
  return execFileSync('git', ['--literal-pathspecs', ...args], {
    cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
  });
}

const nulList = (text) => text.split('\0').filter(Boolean);

function changedRanges(patch) {
  const old = [];
  const next = [];
  for (const match of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const [, oldStart, oldCount = '1', newStart, newCount = '1'] = match;
    if (+oldCount) old.push([+oldStart, +oldStart + +oldCount - 1]);
    if (+newCount) next.push([+newStart, +newStart + +newCount - 1]);
  }
  return { old, new: next };
}

function snapshot(root, ref) {
  const paths = ref
    ? nulList(git(root, 'ls-tree', '-rz', '--full-tree', ref))
      .filter((entry) => /^100(?:644|755) blob /.test(entry))
      .map((entry) => entry.slice(entry.indexOf('\t') + 1))
    : nulList(git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'))
      .filter((relative) => {
        const file = path.join(root, relative);
        return fs.existsSync(file) && fs.realpathSync.native(file) === file && fs.statSync(file).isFile();
      });
  const files = new Set(paths.map((file) => path.join(root, file)));
  const cache = new Map();
  return {
    files,
    read(file) {
      if (!files.has(file)) return undefined;
      if (!cache.has(file)) {
        const contents = ref ? git(root, 'show', `${ref}:${path.relative(root, file)}`)
          : fs.readFileSync(file, 'utf8');
        cache.set(file, contents);
      }
      return cache.get(file);
    },
  };
}

export function comparison(cwd, { from = 'HEAD', to } = {}) {
  const root = fs.realpathSync(git(cwd, 'rev-parse', '--show-toplevel').trimEnd());
  const resolve = (ref) => git(root, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim();
  const fromCommit = resolve(from);
  const target = to ? resolve(to) : undefined;
  const base = target ? git(root, 'merge-base', fromCommit, target).trim() : fromCommit;
  const endpoints = target ? [base, target] : [base];
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
  const files = nulList(git(root, ...diff, '--name-only', '-z', ...endpoints, '--')).filter((file) => sourceFile.test(file));
  const untracked = target ? [] : nulList(git(root, 'ls-files', '-z', '--others', '--exclude-standard'))
    .filter((file) => sourceFile.test(file));
  const next = snapshot(root, target);
  const changes = files.map((file) => {
    const patch = git(root, ...diff, '--no-color', '--unified=0', ...endpoints, '--', file);
    return { file, patch, ranges: changedRanges(patch) };
  });
  for (const file of untracked) {
    const source = next.read(path.join(root, file));
    if (source === undefined) continue;
    const lines = source.split('\n');
    if (lines.at(-1) === '') lines.pop();
    changes.push({ file, patch: lines.map((line) => '+' + line).join('\n'),
      ranges: { old: [], new: lines.length ? [[1, lines.length]] : [] } });
  }
  return { root, base, target, changes, old: snapshot(root, base), new: next };
}
