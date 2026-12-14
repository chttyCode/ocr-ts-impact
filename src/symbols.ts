import type * as tsTypes from "typescript";
import type { TS } from "./tsproject";
import { clip, intersects, squeeze, type Ranges } from "./util";

export type DeclKind =
  | "component"
  | "hook"
  | "function"
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "variable"
  | "namespace";

/** The part of a declaration that its consumers depend on. */
export interface Surface {
  /** Parameters and return type for functions; the type annotation or initializer head for everything else. */
  signature: string;
  /** Member name to member header, for interfaces, classes, enums and type literals. */
  members: Map<string, string>;
}

export interface Decl {
  name: string;
  /** Names under which the declaration is exported; empty for module-private declarations. */
  exportNames: string[];
  kind: DeclKind;
  node: tsTypes.Node;
  /** Offset of the declared name, the position `findReferences` needs. */
  position: number;
  startLine: number;
  endLine: number;
  changed: boolean;
  /** Member names of the declaration that the change touched. */
  touched: string[];
  surface: Surface;
}

/** A declaration as plain data, safe to keep after the program it came from is replaced. */
export interface DeclRecord {
  name: string;
  exportNames: string[];
  kind: DeclKind;
  position: number;
  startLine: number;
  endLine: number;
  surface: Surface;
}

const TYPE_KINDS: ReadonlySet<DeclKind> = new Set(["interface", "type", "enum"]);
const MAX_TOUCHED_MEMBERS = 8;

export function collectDecls(
  ts: TS,
  checker: tsTypes.TypeChecker,
  sourceFile: tsTypes.SourceFile,
  ranges: Ranges | null,
): Decl[] {
  const exportNames = exportedNamesByDecl(ts, checker, sourceFile);
  const decls: Decl[] = [];

  const add = (node: tsTypes.Declaration, name: tsTypes.Identifier, kind: DeclKind): void => {
    const startLine = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    const endLine = sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    const changed = ranges === null || intersects(ranges, startLine, endLine);
    decls.push({
      name: name.text,
      exportNames: exportNames.get(node) ?? [],
      kind,
      node,
      position: name.getStart(sourceFile),
      startLine,
      endLine,
      changed,
      touched: changed && ranges ? touchedMembers(ts, node, sourceFile, ranges) : [],
      surface: surfaceOf(ts, node, sourceFile),
    });
  };

  for (const statement of sourceFile.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) add(declaration, declaration.name, valueKind(ts, declaration, declaration.name.text));
      }
      continue;
    }
    const named = statement as unknown as tsTypes.NamedDeclaration;
    if (named.name && ts.isIdentifier(named.name)) {
      add(statement as unknown as tsTypes.Declaration, named.name, declarationKind(ts, statement, named.name.text));
    }
  }
  return decls;
}

/**
 * Maps each declaration to the names it is exported under. Aliases are resolved, so a re-export
 * or `export default Button` on another line still points at the declaration.
 */
function exportedNamesByDecl(ts: TS, checker: tsTypes.TypeChecker, sourceFile: tsTypes.SourceFile): Map<tsTypes.Node, string[]> {
  const map = new Map<tsTypes.Node, string[]>();
  const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
  if (!moduleSymbol) return map;

  let exported: readonly tsTypes.Symbol[];
  try {
    exported = checker.getExportsOfModule(moduleSymbol);
  } catch {
    return map;
  }
  for (const symbol of exported) {
    let target = symbol;
    if (symbol.flags & ts.SymbolFlags.Alias) {
      try {
        target = checker.getAliasedSymbol(symbol);
      } catch {
        continue;
      }
    }
    for (const declaration of target.declarations ?? []) {
      if (declaration.getSourceFile() !== sourceFile) continue;
      const names = map.get(declaration) ?? [];
      if (!names.includes(symbol.name)) names.push(symbol.name);
      map.set(declaration, names);
    }
  }
  return map;
}

function declarationKind(ts: TS, node: tsTypes.Node, name: string): DeclKind {
  if (ts.isInterfaceDeclaration(node)) return "interface";
  if (ts.isTypeAliasDeclaration(node)) return "type";
  if (ts.isEnumDeclaration(node)) return "enum";
  if (ts.isClassDeclaration(node)) return "class";
  if (ts.isModuleDeclaration(node)) return "namespace";
  return functionKind(name);
}

function valueKind(ts: TS, declaration: tsTypes.VariableDeclaration, name: string): DeclKind {
  const initializer = declaration.initializer;
  if (initializer && isFunctionLike(ts, initializer)) return functionKind(name);
  if (initializer && ts.isCallExpression(initializer) && /^(React\.)?(memo|forwardRef)$/.test(squeeze(initializer.expression.getText()))) {
    return functionKind(name);
  }
  return "variable";
}

function functionKind(name: string): DeclKind {
  if (/^use[A-Z0-9]/.test(name)) return "hook";
  return /^[A-Z]/.test(name) ? "component" : "function";
}

function isFunctionLike(ts: TS, node: tsTypes.Node): node is tsTypes.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

export function surfaceOf(ts: TS, node: tsTypes.Node, sourceFile: tsTypes.SourceFile): Surface {
  const text = (child?: tsTypes.Node): string => (child ? squeeze(child.getText(sourceFile)) : "");
  const noMembers = new Map<string, string>();

  if (isFunctionLike(ts, node)) return { signature: signatureOf(node, sourceFile), members: noMembers };
  if (ts.isInterfaceDeclaration(node)) {
    return { signature: `interface ${node.name.text}`, members: membersOf(ts, node.members, sourceFile) };
  }
  if (ts.isTypeAliasDeclaration(node)) {
    if (ts.isTypeLiteralNode(node.type)) {
      return { signature: `type ${node.name.text}`, members: membersOf(ts, node.type.members, sourceFile) };
    }
    return { signature: clip(`type ${node.name.text} = ${text(node.type)}`, 200), members: noMembers };
  }
  if (ts.isClassDeclaration(node)) {
    return { signature: `class ${node.name?.text ?? ""}`, members: membersOf(ts, node.members, sourceFile) };
  }
  if (ts.isEnumDeclaration(node)) {
    return { signature: `enum ${node.name.text}`, members: membersOf(ts, node.members, sourceFile) };
  }
  if (ts.isVariableDeclaration(node)) {
    const name = ts.isIdentifier(node.name) ? node.name.text : text(node.name);
    if (node.type) return { signature: `${name}: ${text(node.type)}`, members: noMembers };
    const initializer = node.initializer;
    if (initializer && isFunctionLike(ts, initializer)) return { signature: signatureOf(initializer, sourceFile), members: noMembers };
    // memo/forwardRef wrappers: keep the type arguments and the render function's signature, not its body.
    if (initializer && ts.isCallExpression(initializer)) {
      const typeArguments = initializer.typeArguments?.length ? `<${initializer.typeArguments.map(text).join(", ")}>` : "";
      const render = initializer.arguments.find((argument) => isFunctionLike(ts, argument));
      const renderSignature = render ? signatureOf(render, sourceFile) : "";
      return { signature: clip(`${name} = ${text(initializer.expression)}${typeArguments}(${renderSignature})`, 200), members: noMembers };
    }
    return { signature: clip(`${name} = ${text(initializer)}`, 160), members: noMembers };
  }
  return { signature: "", members: noMembers };
}

function signatureOf(fn: tsTypes.FunctionLikeDeclaration, sourceFile: tsTypes.SourceFile): string {
  const text = (child?: tsTypes.Node): string => (child ? squeeze(child.getText(sourceFile)) : "");
  const typeParameters = fn.typeParameters?.length ? `<${fn.typeParameters.map(text).join(", ")}>` : "";
  const parameters = fn.parameters.map(text).join(", ");
  const returnType = fn.type ? `: ${text(fn.type)}` : "";
  return `${typeParameters}(${parameters})${returnType}`;
}

function membersOf(ts: TS, members: readonly tsTypes.Node[], sourceFile: tsTypes.SourceFile): Map<string, string> {
  const result = new Map<string, string>();
  const text = (child?: tsTypes.Node): string => (child ? squeeze(child.getText(sourceFile)) : "");
  for (const member of members) {
    const named = member as tsTypes.NamedDeclaration;
    if (!named.name) continue;
    const name = ts.isIdentifier(named.name) || ts.isStringLiteralLike(named.name) ? named.name.text : text(named.name);
    let header: string;
    if (isFunctionLike(ts, member)) header = `${name}${signatureOf(member, sourceFile)}`;
    else if (ts.isPropertyDeclaration(member) || ts.isPropertySignature(member)) {
      header = clip(`${name}${member.questionToken ? "?" : ""}${member.type ? `: ${text(member.type)}` : ""}`, 160);
    } else header = clip(text(member), 160);
    result.set(name, header);
  }
  return result;
}

function touchedMembers(ts: TS, node: tsTypes.Node, sourceFile: tsTypes.SourceFile, ranges: Ranges): string[] {
  const holder = node as { members?: readonly tsTypes.Node[] };
  if (!holder.members) return [];
  const touched: string[] = [];
  for (const member of holder.members) {
    const startLine = sourceFile.getLineAndCharacterOfPosition(member.getStart(sourceFile)).line + 1;
    const endLine = sourceFile.getLineAndCharacterOfPosition(member.getEnd()).line + 1;
    if (!intersects(ranges, startLine, endLine)) continue;
    const named = member as tsTypes.NamedDeclaration;
    if (named.name && (ts.isIdentifier(named.name) || ts.isStringLiteralLike(named.name))) touched.push(named.name.text);
    if (touched.length >= MAX_TOUCHED_MEMBERS) break;
  }
  return touched;
}

/** How a declaration's consumer-facing shape differs from the base revision. */
export function describeChange(before: DeclRecord, after: DeclRecord): string {
  if (before.surface.signature !== after.surface.signature) {
    if (after.kind === "variable" || after.kind === "enum" || after.kind === "namespace" || after.kind === "class") {
      return `declaration changed: ${clip(before.surface.signature, 120) || "(empty)"} -> ${clip(after.surface.signature, 120) || "(empty)"}`;
    }
    return `signature changed: ${clip(before.surface.signature, 120) || "(none)"} -> ${clip(after.surface.signature, 120) || "(none)"}`;
  }
  const beforeMembers = before.surface.members;
  const afterMembers = after.surface.members;
  const diff = [
    ...[...afterMembers.keys()].filter((name) => !beforeMembers.has(name)).map((name) => `+${name}`),
    ...[...beforeMembers.keys()].filter((name) => !afterMembers.has(name)).map((name) => `-${name}`),
    ...[...afterMembers.keys()].filter((name) => beforeMembers.has(name) && beforeMembers.get(name) !== afterMembers.get(name)).map((name) => `~${name}`),
  ];
  if (diff.length > 0) return `members changed: ${diff.slice(0, 12).join(", ")}${diff.length > 12 ? `, +${diff.length - 12} more` : ""}`;
  if (TYPE_KINDS.has(after.kind)) return "declaration changed";
  if (after.kind === "variable" || after.kind === "enum" || after.kind === "namespace") return "declaration changed";
  return "implementation changed (signature unchanged)";
}

export function toRecord(decl: Decl): DeclRecord {
  return {
    name: decl.name,
    exportNames: [...decl.exportNames],
    kind: decl.kind,
    position: decl.position,
    startLine: decl.startLine,
    endLine: decl.endLine,
    surface: decl.surface,
  };
}

/** The innermost node containing `position`. */
/** The innermost node containing `position`. */
export function nodeAt(ts: TS, node: tsTypes.Node, position: number): tsTypes.Node | undefined {
  if (position < node.getStart() || position >= node.getEnd()) return undefined;
  let inner: tsTypes.Node | undefined;
  ts.forEachChild(node, (child) => {
    if (child.getFullStart() <= position && position < child.getEnd()) inner = nodeAt(ts, child, position);
    return inner !== undefined;
  });
  return inner ?? node;
}

/** Re-export and default-export statements touched by the change: a barrel edit affects importers of the module as a whole. */
export function changedExportStatements(ts: TS, sourceFile: tsTypes.SourceFile, ranges: Ranges | null): string[] {
  const statements: string[] = [];
  for (const statement of sourceFile.statements) {
    if (!ts.isExportDeclaration(statement) && !ts.isExportAssignment(statement)) continue;
    const startLine = sourceFile.getLineAndCharacterOfPosition(statement.getStart(sourceFile)).line + 1;
    const endLine = sourceFile.getLineAndCharacterOfPosition(statement.getEnd()).line + 1;
    if (ranges !== null && !intersects(ranges, startLine, endLine)) continue;
    statements.push(clip(squeeze(statement.getText(sourceFile)), 160));
  }
  return statements;
}
