// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import path from 'node:path';

export function repositoryKnowledge(input, files) {
  return {
    async search() {
      return files.map((file) => {
        const content = input.new.read(path.resolve(input.root, file));
        if (content === undefined) throw new Error(`Knowledge file is unavailable in the target revision: ${file}`);
        return { id: file, source: file, revision: input.target ?? 'working-tree', content };
      });
    },
  };
}

export async function retrieveKnowledge(provider, impact, background) {
  return provider.search({
    revision: impact.target, base: impact.base, background,
    changedFiles: impact.changes.map(({ file }) => file),
    affectedFiles: [...new Set(impact.units.map(({ file }) => file))],
    relations: impact.links,
  });
}
