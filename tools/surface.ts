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

if (import.meta.main) {
  const found = surface();
  console.log(`values (${found.values.length}): ${found.values.join(" ")}`);
  for (const name of found.callable) console.log(`${name} (${found.interfaces[name]!.length}): ${found.interfaces[name]!.join(" ")}`);
}
