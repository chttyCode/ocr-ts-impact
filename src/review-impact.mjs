// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { sourceFile } from './review-git.mjs';

const libDir = path.dirname(fileURLToPath(import.meta.resolve('typescript')));

function projectHost(root, snapshot) {
  const directories = new Map();
  function entries(directory) {
    if (!directories.has(directory)) {
      directories.set(directory, { files: [], directories: [] });
      if (directory !== root) entries(path.dirname(directory)).directories.push(path.basename(directory));
    }
    return directories.get(directory);
  }
  for (const file of snapshot.files) entries(path.dirname(file)).files.push(path.basename(file));

  const isCompilerLib = (file) => path.dirname(file) === libDir && /^lib\..*\.d\.ts$/.test(path.basename(file));
  const readFile = (file) => snapshot.read(file) ?? (isCompilerLib(file) ? ts.sys.readFile(file) : undefined);
  return {
    getCurrentDirectory: () => root,
    useCaseSensitiveFileNames: () => true,
    fileExists: (file) => snapshot.files.has(file) || (isCompilerLib(file) && ts.sys.fileExists(file)),
    directoryExists: (directory) => directories.has(directory) || directory === libDir,
    getDirectories: (directory) => directories.get(directory)?.directories ?? [],
    readFile,
    readDirectory: (directory, extensions, excludes, includes, depth) =>
      ts.matchFiles(directory, extensions, excludes, includes, true, root, depth,
        (dir) => directories.get(dir) ?? { files: [], directories: [] }, (file) => file),
    getScriptVersion: () => '0',
    getScriptSnapshot: (file) => {
      const text = readFile(file);
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
    },
    getDefaultLibFileName: ts.getDefaultLibFilePath,
  };
}

function projects(root, snapshot) {
  const host = projectHost(root, snapshot);
  const services = new Map();
  return {
    get(file) {
      const config = ts.findConfigFile(path.dirname(file), host.fileExists);
      const key = config ?? root;
      if (!services.has(key)) {
        const fallback = { jsx: ts.JsxEmit.Preserve, noEmit: true };
        const parsed = config && ts.getParsedCommandLineOfConfigFile(config, fallback, {
          ...host, useCaseSensitiveFileNames: true, onUnRecoverableConfigFileDiagnostic: () => {},
        });
        const files = parsed?.fileNames ?? [...snapshot.files].filter((name) => sourceFile.test(name));
        const service = ts.createLanguageService({
          ...host,
          getCompilationSettings: () => parsed?.options ?? fallback,
          getScriptFileNames: () => files,
          getProjectReferences: () => parsed?.projectReferences,
        });
        services.set(key, { service, config, parsed });
      }
      return services.get(key);
    },
    dispose() {
      for (const { service } of services.values()) service.dispose();
    },
  };
}

function owner(tsNode) {
  let node = tsNode;
  while (node.parent && !ts.isSourceFile(node.parent)) node = node.parent;
  return node;
}

function names(node) {
  if (ts.isVariableStatement(node)) return node.declarationList.declarations.map((declaration) => declaration.name);
  return node.name ? [node.name] : [];
}

function forwarding(node) {
  return ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isImportEqualsDeclaration(node);
}

function analyzeSide(input, side) {
  const snapshot = input[side];
  const project = projects(input.root, snapshot);
  const units = new Map();
  const links = new Map();
  const limits = new Set();
  const seeds = [];
  try {
    for (const change of input.changes) {
      const file = path.join(input.root, change.file);
      const ranges = change.ranges[side];
      if (!ranges.length) continue;
      if (!snapshot.files.has(file)) {
        limits.add(`Cannot read ${change.file} (${side}).`);
        continue;
      }
      const { service, parsed, config } = project.get(file);
      if (config && (!parsed || parsed.errors.length)) limits.add(`Configuration diagnostics for ${config} (${side}).`);
      const source = service.getProgram()?.getSourceFile(file);
      if (!source) {
        limits.add(`TypeScript did not load ${change.file} (${side}).`);
        continue;
      }
      for (const statement of source.statements) {
        const first = source.getLineAndCharacterOfPosition(statement.getStart(source)).line + 1;
        const last = source.getLineAndCharacterOfPosition(statement.end - 1).line + 1;
        if (ranges.some(([start, end]) => first <= end && last >= start)) {
          seeds.push({ statement, source, service, id: add(statement, source, true) });
        }
      }
    }
    for (const { statement, source, service, id } of seeds) {
      const program = service.getProgram();
      const checker = program.getTypeChecker();
      function connect(statement, target, relation) {
        const targetId = add(statement, target);
        if (targetId === id) return;
        const edge = { from: id, to: targetId, relation };
        links.set(JSON.stringify(edge), edge);
      }
      function addConsumer(entry) {
        if (!snapshot.files.has(entry.fileName)) return;
        const target = program.getSourceFile(entry.fileName);
        if (!target) return;
        const statement = target.statements.find((node) => node.getStart(target) <= entry.textSpan.start && node.end > entry.textSpan.start);
        if (statement) connect(statement, target, 'consumer');
      }
      const queried = new Set();
      function visit(node) {
        if (ts.isIdentifier(node)) {
          const symbol = checker.getSymbolAtLocation(node);
          if (symbol && !queried.has(symbol)) {
            queried.add(symbol);
            const resolved = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
            for (const declaration of resolved.declarations ?? []) {
              const target = declaration.getSourceFile();
              if (snapshot.files.has(target.fileName) && !ts.isSourceFile(declaration)) {
                connect(owner(declaration), target, 'definition');
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(statement);
      const anchors = names(statement).flatMap((name) => {
        const identifiers = [];
        function binding(node) {
          if (ts.isIdentifier(node)) identifiers.push(node);
          else if (ts.isBindingPattern(node)) {
            for (const element of node.elements) if (ts.isBindingElement(element)) binding(element.name);
          }
        }
        binding(name);
        return identifiers;
      });
      if (forwarding(statement)) {
        function aliases(node) {
          if (ts.isIdentifier(node)) anchors.push(node);
          ts.forEachChild(node, aliases);
        }
        aliases(statement);
      }
      for (const anchor of anchors) {
        for (const group of service.findReferences(source.fileName, anchor.getStart(source)) ?? []) {
          for (const entry of group.references) if (!entry.isDefinition) addConsumer(entry);
        }
      }
    }
  } finally {
    project.dispose();
  }
  return { units: [...units.values()], links: [...links.values()], limits: [...limits] };

  function add(statement, source, changed = false) {
    const start = statement.getStart(source);
    const end = statement.end;
    const file = path.relative(input.root, source.fileName);
    const id = JSON.stringify([side, file, start, end]);
    if (!units.has(id)) units.set(id, {
      id, side, file, changed, startLine: source.getLineAndCharacterOfPosition(start).line + 1,
      endLine: source.getLineAndCharacterOfPosition(Math.max(start, end - 1)).line + 1,
      code: source.text.slice(start, end),
    });
    return id;
  }
}

export function analyzeImpact(input) {
  const sides = [analyzeSide(input, 'old'), analyzeSide(input, 'new')];
  return {
    base: input.base, target: input.target ?? 'working-tree', changes: input.changes,
    units: sides.flatMap((side) => side.units), links: sides.flatMap((side) => side.links),
    limits: ['Static references are scoped to the owning TypeScript project. Dynamic relationships and external dependencies may be unresolved.',
      ...sides.flatMap((side) => side.limits)],
  };
}
