// What the contracts specify, read from the contracts themselves: the values an
// entry point must export and the members of every interface. Syntax only, so
// it takes milliseconds. The dogfood probe compares this with what runs.

import { readFileSync } from "node:fs";
import ts from "ts-floor";

export interface Surface {
  /** Declared functions and constants, without the type-level brand symbols. */
  readonly values: readonly string[];
  /** Interface name to member names. A nested namespace appears as `str.contains`. */
  readonly interfaces: Readonly<Record<string, readonly string[]>>;
  /** The interfaces with at least one callable member. */
  readonly callable: readonly string[];
}

const exported = (node: ts.Node): boolean =>
  (ts.canHaveModifiers(node) ? ts.getModifiers(node) ?? [] : []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

const isCall = (member: ts.TypeElement): boolean =>
  ts.isMethodSignature(member) || (ts.isPropertySignature(member) && member.type !== undefined && ts.isFunctionTypeNode(member.type));

function members(list: ts.NodeArray<ts.TypeElement>, prefix = ""): { names: string[]; calls: number } {
  const names = new Set<string>();
  let calls = 0;
  for (const member of list) {
    if (!member.name || !(ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))) continue; // symbols, index signatures
    const name = prefix + member.name.text;
    if (ts.isPropertySignature(member) && member.type?.kind === ts.SyntaxKind.NeverKeyword) continue; // `then?: never` (L1): must not exist
    if (ts.isPropertySignature(member) && member.type && ts.isTypeLiteralNode(member.type) && member.type.members.some(isCall)) {
      const inner = members(member.type.members, `${name}.`);
      inner.names.forEach((n) => names.add(n));
      calls += inner.calls;
    } else {
      names.add(name);
      if (isCall(member)) calls++;
    }
  }
  return { names: [...names], calls };
}

export function surface(path = "spec/contracts.ts"): Surface {
  const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.ES2022, true);
  const values = new Set<string>();
  const interfaces: Record<string, string[]> = {};
  const callable: string[] = [];
  const add = (name: string, list: ts.NodeArray<ts.TypeElement>): void => {
    const found = members(list);
    interfaces[name] = [...new Set([...(interfaces[name] ?? []), ...found.names])];
    if (found.calls > 0 && !callable.includes(name)) callable.push(name);
  };
  for (const node of file.statements) {
    if (!exported(node)) continue;
    if (ts.isFunctionDeclaration(node) && node.name) values.add(node.name.text);
    else if (ts.isInterfaceDeclaration(node)) add(node.name.text, node.members);
    else if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) continue;
        const type = declaration.type;
        if (type && ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.UniqueKeyword) continue; // a brand, not a value
        values.add(declaration.name.text);
        if (type && ts.isTypeLiteralNode(type)) add(declaration.name.text, type.members); // `law: { unique(...) … }`
      }
    }
  }
  return { values: [...values], interfaces, callable };
}

/**
 * What a callable member takes, by its contract: at most `most` arguments (`Infinity` for a rest parameter), and where
 * its last parameter is a record of options (named `options`), the keys that record may hold and whether it may be left
 * out. Over every overload, the longest. Named as `surface` names them: `count`, `Frame.limit`, `StringAccessors.str.slice`.
 */
export interface Takes {
  readonly most: number;
  readonly options?: { readonly keys: readonly string[]; readonly optional: boolean };
}

export function takes(path = "spec/contracts.ts"): ReadonlyMap<string, Takes> {
  const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.ES2022, true);
  const declared = new Map<string, ts.InterfaceDeclaration | ts.TypeAliasDeclaration>();
  for (const node of file.statements) if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && !declared.has(node.name.text)) declared.set(node.name.text, node);
  /** The keys an object type names: a literal's, an interface's with what it extends, a union's or an intersection's. */
  const keysOf = (type: ts.Node | undefined, seen: ReadonlySet<string> = new Set()): string[] => {
    if (!type) return [];
    if (ts.isParenthesizedTypeNode(type)) return keysOf(type.type, seen);
    if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) return [...new Set(type.types.flatMap((part) => keysOf(part, seen)))];
    if (ts.isTypeLiteralNode(type)) return type.members.flatMap((m) => (m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) ? [m.name.text] : []));
    const name = ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) ? type.typeName.text : ts.isExpressionWithTypeArguments(type) && ts.isIdentifier(type.expression) ? type.expression.text : undefined;
    const found = name === undefined || seen.has(name) ? undefined : declared.get(name);
    if (!found) return [];
    const inner = new Set([...seen, name!]);
    if (ts.isTypeAliasDeclaration(found)) return keysOf(found.type, inner);
    const inherited = (found.heritageClauses ?? []).flatMap((clause) => clause.types.flatMap((base) => keysOf(base, inner)));
    return [...new Set([...inherited, ...keysOf(ts.factory.createTypeLiteralNode(found.members), inner)])];
  };
  const signatures = (member: ts.Node): readonly ts.SignatureDeclarationBase[] =>
    ts.isMethodSignature(member) || ts.isFunctionDeclaration(member) || ts.isCallSignatureDeclaration(member)
      ? [member]
      : ts.isPropertySignature(member) && member.type && ts.isFunctionTypeNode(member.type)
        ? [member.type]
        : [];
  const found = new Map<string, Takes>();
  const add = (name: string, signature: ts.SignatureDeclarationBase): void => {
    const params = signature.parameters.filter((p) => !(ts.isIdentifier(p.name) && p.name.text === "this"));
    const most = params.some((p) => p.dotDotDotToken) ? Infinity : params.length;
    const last = params[params.length - 1];
    const options = last && ts.isIdentifier(last.name) && last.name.text === "options" ? { keys: keysOf(last.type), optional: last.questionToken !== undefined } : undefined;
    const before = found.get(name);
    // An overload that takes fewer arguments, such as `sum()` beside `sum(options)`, leaves the options out.
    const fewer = before !== undefined && before.most < most;
    if (!before || most > before.most) found.set(name, options ? { most, options: { ...options, optional: options.optional || fewer } } : { most });
    else if (before.options && most < before.most) found.set(name, { ...before, options: { ...before.options, optional: true } });
    else if (before.options && options && most === before.most)
      found.set(name, { most, options: { keys: [...new Set([...before.options.keys, ...options.keys])], optional: before.options.optional || options.optional } });
  };
  const walk = (prefix: string, list: ts.NodeArray<ts.TypeElement>): void => {
    for (const member of list) {
      if (ts.isCallSignatureDeclaration(member)) {
        add(prefix.slice(0, -1), member);
        continue;
      }
      if (!member.name || !(ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))) continue;
      const name = prefix + member.name.text;
      if (ts.isPropertySignature(member) && member.type && ts.isTypeLiteralNode(member.type)) walk(`${name}.`, member.type.members);
      for (const signature of signatures(member)) add(name, signature);
    }
  };
  for (const node of file.statements) {
    if (!exported(node)) continue;
    if (ts.isFunctionDeclaration(node) && node.name) add(node.name.text, node);
    else if (ts.isInterfaceDeclaration(node)) walk(`${node.name.text}.`, node.members);
    else if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) {
        const type = declaration.type;
        if (!ts.isIdentifier(declaration.name) || !type) continue;
        if (ts.isTypeLiteralNode(type)) walk(`${declaration.name.text}.`, type.members);
        // A value typed by an interface with call signatures, such as `param: ParamBuilder`, is called as itself.
        const named = ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) ? declared.get(type.typeName.text) : undefined;
        if (named && ts.isInterfaceDeclaration(named)) for (const member of named.members) if (ts.isCallSignatureDeclaration(member)) add(declaration.name.text, member);
      }
    }
  }
  return found;
}

if (import.meta.main) {
  const found = surface();
  console.log(`values (${found.values.length}): ${found.values.join(" ")}`);
  for (const name of found.callable) console.log(`${name} (${found.interfaces[name]!.length}): ${found.interfaces[name]!.join(" ")}`);
}
