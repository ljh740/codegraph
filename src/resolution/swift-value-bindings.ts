import type { Node } from '../types';
import type { ResolutionContext, UnresolvedRef } from './types';
import { blankSwiftCommentsAndStrings } from './swift-type-visibility';

interface Scope { start: number; end: number; type: boolean }
interface Binding { name: string; start: number; end: number }
interface Model { offsets: number[]; bindings: Binding[] }
const cache = new WeakMap<ResolutionContext, Map<string, Model>>();

export function clearSwiftValueBindings(context: ResolutionContext): void {
  cache.delete(context);
}

function modelFor(file: string, context: ResolutionContext): Model {
  let files = cache.get(context);
  if (!files) { files = new Map(); cache.set(context, files); }
  const previous = files.get(file);
  if (previous) return previous;
  const source = context.getFileLines?.(file)?.join('\n') ?? context.readFile(file) ?? '';
  const text = blankSwiftCommentsAndStrings(source, true);
  const offsets = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') offsets.push(i + 1);
  const scopes: Scope[] = [{ start: -1, end: text.length, type: false }];
  const stack = [scopes[0]!];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') {
      const scope = { start: i, end: text.length, type: false };
      scopes.push(scope); stack.push(scope);
    } else if (text[i] === '}' && stack.length > 1) stack.pop()!.end = i;
  }
  const scopeAt = (pos: number): Scope => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const scope = scopes[i]!;
      if (scope.start < pos && pos < scope.end) return scope;
    }
    return scopes[0]!;
  };
  for (const node of context.getNodesInFile(file)) {
    if (!['class', 'struct', 'enum', 'protocol', 'interface'].includes(node.kind)) continue;
    const start = (offsets[node.startLine - 1] ?? 0) + node.startColumn;
    const brace = text.indexOf('{', start);
    const scope = scopes.find(s => s.start === brace);
    if (scope && brace < (offsets[node.endLine] ?? text.length)) scope.type = true;
  }
  const bindings: Binding[] = [];
  for (const match of text.matchAll(/\b(?:let|var)\s+([A-Za-z_]\w*)/g)) {
    const pos = match.index!;
    const scope = scopeAt(pos);
    if (scope.type) {
      bindings.push({ name: match[1]!, start: scope.start, end: scope.end });
      continue;
    }
    const prefix = text.slice(Math.max(scope.start + 1, text.lastIndexOf('\n', pos) + 1), pos);
    if (/\b(?:if|while)\s*$/.test(prefix)) {
      const brace = text.indexOf('{', pos);
      const body = scopes.find(s => s.start === brace);
      if (body) bindings.push({ name: match[1]!, start: body.start, end: body.end });
      continue;
    }
    // guard 的绑定从 else 块结束后生效；初始化表达式不受新绑定遮蔽。
    if (/\bguard\s*$/.test(prefix)) {
      const tail = text.slice(pos, scope.end);
      const otherwise = /\belse\s*\{/.exec(tail);
      const body = otherwise && scopes.find(s => s.start === pos + otherwise.index + otherwise[0].lastIndexOf('{'));
      if (body) bindings.push({ name: match[1]!, start: body.end + 1, end: scope.end });
      continue;
    }
    let depth = 0;
    let equals = false;
    let value = false;
    let end = pos + match[0].length;
    for (; end < scope.end; end++) {
      const char = text[end]!;
      if (depth === 0 && (char === ';' || (char === '\n' && (!equals || value)))) break;
      if (char === '=' && depth === 0 && !equals) { equals = true; continue; }
      if (equals && /\S/.test(char)) value = true;
      if ('([{'.includes(char)) depth++;
      if (')]}'.includes(char)) depth--;
    }
    bindings.push({ name: match[1]!, start: end, end: scope.end });
  }
  for (const scope of scopes.slice(1)) {
    const header = /^\s*(?:\[[^\]\n]*\]\s*)?(?:\(([^{}]*?)\)|([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*))\s*(?:->[^{}]*?)?\s+in\b/.exec(text.slice(scope.start + 1, scope.end));
    if (!header) continue;
    for (const param of (header[1] ?? header[2] ?? '').split(',')) {
      const name = /^\s*([A-Za-z_]\w*)\s*(?::|$)/.exec(param)?.[1];
      if (name && name !== '_') bindings.push({ name, start: scope.start + 1 + header[0].length, end: scope.end });
    }
  }
  const model = { offsets, bindings };
  files.set(file, model);
  return model;
}

/** 只判断裸名称的值绑定；显式成员访问由调用方处理。 */
export function swiftValueBindingShadows(ref: UnresolvedRef, context: ResolutionContext): boolean {
  const model = modelFor(ref.filePath, context);
  const pos = (model.offsets[ref.line - 1] ?? 0) + ref.column;
  return model.bindings.some(b => b.name === ref.referenceName && b.start <= pos && pos < b.end);
}

/** ObjC 的 C 函数调用不能落到未导出 C 符号的 Swift 全局函数。 */
export function swiftCExportMatches(node: Node, name: string, context: ResolutionContext): boolean {
  const lines = context.getFileLines?.(node.filePath) ?? context.readFile(node.filePath)?.split(/\r?\n/) ?? [];
  let start = node.startLine - 1;
  while (start > 0 && /^\s*@/.test(lines[start - 1] ?? '')) start--;
  const declaration = lines.slice(start, node.startLine + 1).join('\n').split(/\bfunc\b/)[0] ?? '';
  return [...declaration.matchAll(/@_cdecl\s*\(\s*"([^"\n]+)"\s*\)/g)].some(m => m[1] === name);
}
