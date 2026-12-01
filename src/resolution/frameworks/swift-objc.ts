/**
 * Swift ↔ Objective-C bridge resolver.
 *
 * Closes the cross-language flow gap in mixed iOS codebases. The pure
 * bridging name math lives in `../swift-objc-bridge.ts`; this file wires
 * it into the resolution pipeline.
 *
 * **Two directions to close:**
 *
 * 1. **Swift call → ObjC method** — A Swift caller writes
 *    `imageDownloader.download(url:completion:)`. Tree-sitter-swift parses
 *    this as a call_expression whose callee identifier is `download`
 *    (parameter labels live in the argument list, not the callee). The
 *    name-matcher tries to find any node named `download` and fails (no
 *    Swift method by that name in this project; the ObjC implementation is
 *    `-downloadURL:completion:`). We catch it here: from the bare Swift
 *    name `download`, look up ObjC methods whose bridged Swift base name
 *    would be `download` (using `swiftBaseNamesForObjcSelector`'s reverse
 *    map, precomputed once per session).
 *
 * 2. **ObjC call → Swift method** — An ObjC caller writes
 *    `[swiftThing fooWithBar:42]`. Tree-sitter-objc parses this as a
 *    message_expression with selector `fooWithBar:` (after the multi-
 *    keyword fix in this branch). The name-matcher tries to find a node
 *    named `fooWithBar:` — no Swift node has colons in its name, so it
 *    fails. We catch it: from the ObjC selector, derive candidate Swift
 *    base names (`['fooWithBar', 'foo']`), and look up Swift methods
 *    named those.
 *
 * **Provenance:** every edge produced here is recorded as a framework-
 * resolved reference (`resolvedBy: 'framework'`) with `confidence: 0.7`
 * (matches the django ORM dynamic-dispatch precedent — not exact, but
 * deterministic from the bridging rule).
 */
import { FrameworkResolver, ResolutionContext, ResolvedRef, UnresolvedRef } from '../types';
import type { Node } from '../../types';
import { resolveMethodOnType, swiftCallReceiverType, inferLocalReceiverType, objcMemberReceiverType, swiftParameters } from '../name-matcher';
import {
  swiftBaseNamesForObjcSelector,
  isObjcExposed,
  detectExplicitObjcName,
  objcSelectorForSwiftMethod,
  objcSelectorForSwiftInit,
} from '../swift-objc-bridge';

/**
 * Memoized "Swift base name → ObjC method nodes" map.
 *
 * Built lazily on first `resolve()` per resolver instance — the resolver is
 * recreated when the index is rebuilt, so this naturally invalidates with
 * the graph. Keyed by ResolutionContext identity so multiple projects sharing
 * a process (the daemon) don't bleed maps between them.
 */
const objcByCandidateSwiftBase: WeakMap<
  ResolutionContext,
  Map<string, Node[]>
> = new WeakMap();

/**
 * Build the reverse-bridge map: for every ObjC method node in the graph,
 * compute the Swift base names that would auto-bridge to its selector and
 * record the node under each.
 *
 * Runs once per resolver lifetime; the cost scales linearly with the count
 * of ObjC method nodes. On Wikipedia-iOS (~2500 files, ~25k ObjC methods)
 * this is a few hundred ms — much cheaper than re-parsing source on each
 * unresolved ref.
 */
/**
 * Names that are too generic to bridge with any precision. These are common
 * Cocoa / NSObject conventions that almost every ObjC class implements; if a
 * Swift caller writes `init()` or `description`, mapping it to an arbitrary
 * project-local ObjC method of the same name produces noise, not signal.
 *
 * Critically, refs of these names virtually always resolve via the regular
 * name-matcher (every project has many `init` nodes) — skipping them here
 * just keeps the bridge from competing with name-match on already-handled
 * refs.
 */
const GENERIC_NAMES = new Set([
  'init',
  'description',
  'debugDescription',
  'hash',
  'isEqual',
  'isEqualTo',
  'copy',
  'mutableCopy',
  'class',
  'self',
  'count',
  'length',
  'value',
  'name',
  'data',
  'string',
  'object',
  'add',
  'remove',
  'update',
  'load',
  'save',
  'reload',
  'cancel',
  'start',
  'stop',
  'pause',
  'resume',
  'close',
  'open',
  'show',
  'hide',
  'toString',
  'dealloc',
  'release',
  'retain',
  'autorelease',
]);

function buildObjcMap(context: ResolutionContext): Map<string, Node[]> {
  const cached = objcByCandidateSwiftBase.get(context);
  if (cached) return cached;

  const map = new Map<string, Node[]>();
  const objcMethods = context
    .getNodesByKind('method')
    .filter((n) => n.language === 'objc');
  for (const node of objcMethods) {
    const candidates = swiftBaseNamesForObjcSelector(node.name);
    for (const c of candidates) {
      // Skip the trivial case where the Swift base name equals the ObjC
      // method name verbatim (no colons) — the regular name-matcher
      // already handles that and our map would just duplicate the work.
      if (c === node.name && !node.name.includes(':')) continue;
      // Skip generic Cocoa names (init, description, etc.) — they would
      // false-positive against any project-local ObjC method of the same
      // name. The regular name-matcher handles them.
      if (GENERIC_NAMES.has(c)) continue;
      const arr = map.get(c);
      if (arr) arr.push(node);
      else map.set(c, [node]);
    }
  }
  objcByCandidateSwiftBase.set(context, map);
  return map;
}

/**
 * Window of source text around a Swift declaration used by `isObjcExposed`
 * to spot `@objc` / `@nonobjc` annotations. Read line above + the
 * declaration line — Swift attributes typically sit on the preceding line
 * (`@objc` on a line of its own) or inline.
 */
const SOURCE_PROBE_LINES = 3;

/**
 * Read a small window of source ending at `node.startLine`, used to
 * inspect Swift attribute annotations attached to a declaration. Returns
 * an empty string if the source can't be read.
 */
function declarationSourceWindow(node: Node, context: ResolutionContext): string {
  const lines = context.getFileLines?.(node.filePath) ?? context.readFile(node.filePath)?.split(/\r?\n/);
  if (!lines) return '';
  const start = Math.max(0, node.startLine - 1);
  let first = start;
  // 只吸收紧邻的属性行，不把上一个方法的 @objc 名称带入当前声明。
  while (first > 0 && first > start - SOURCE_PROBE_LINES) {
    const line = lines[first - 1]!.trim();
    if (line && (!line.startsWith('@') || /\b(?:func|init|class|struct|enum)\b|[{}]/.test(line))) break;
    first--;
  }
  const text = lines.slice(first, Math.min(lines.length, node.endLine, start + 12)).join('\n');
  const body = text.indexOf('{');
  return body < 0 ? text : text.slice(0, body);
}

/**
 * Try to resolve a Swift caller's bare reference to an ObjC implementation.
 *
 * 从桥接名称候选中按接收者类型筛选；只有唯一目标时才建立调用边。
 */
function resolveSwiftCallToObjc(
  ref: UnresolvedRef,
  context: ResolutionContext
): ResolvedRef | null {
  // Swift call sites of `obj.foo(bar:)` reach the resolver as either bare
  // name `foo` (tree-sitter-swift) or qualified `obj.foo` — strip prefix.
  const rawName = ref.referenceName.includes('.')
    ? ref.referenceName.slice(ref.referenceName.lastIndexOf('.') + 1)
    : ref.referenceName;

  const map = buildObjcMap(context);
  const candidates = map.get(rawName);
  if (!candidates || candidates.length === 0) return null;

  // 桥接名称只提供候选，接收者类型决定候选是否属于当前调用。
  let target: Node | undefined;
  if (ref.referenceName.includes('.')) {
    const receiverType = swiftCallReceiverType(ref, context);
    if (!receiverType) return null;
    // 先在接收者及其继承类型上找 selector，不能把别的类的桥接名称当作候选。
    const matches = new Map<string, Node>();
    for (const selector of new Set(candidates.map(n => n.name))) {
      const hit = resolveMethodOnType(receiverType, selector, { ...ref, language: 'objc' }, context, 0.6, 'framework');
      const node = hit && candidates.find(n => n.id === hit.targetNodeId);
      if (node) matches.set(node.id, node);
    }
    if (matches.size !== 1) return null;
    target = [...matches.values()][0];
  } else {
    // 旧提取器的裸名称没有接收者；多个候选时不能依赖索引顺序。
    if (candidates.length !== 1) return null;
    target = candidates[0];
  }
  if (!target) return null;
  return {
    original: ref,
    targetNodeId: target.id,
    confidence: 0.6,
    resolvedBy: 'framework',
  };
}

const swiftSelectorMaps = new WeakMap<ResolutionContext, Map<string, Node[]>>();

/** 使用声明的完整导出 selector，包括显式 @objc 名称；默认参数不缩短 ObjC selector。 */
function swiftExportedSelectors(context: ResolutionContext): Map<string, Node[]> {
  const cached = swiftSelectorMaps.get(context);
  if (cached) return cached;
  const map = new Map<string, Node[]>();
  const methods = context.getNodesByKind('method').filter(n => n.language === 'swift')
    .sort((a, b) => a.filePath.localeCompare(b.filePath));
  for (const node of methods) {
    const source = declarationSourceWindow(node, context);
    if (!isObjcExposed(source)) continue;
    const explicit = detectExplicitObjcName(source);
    const params = swiftParameters(node.id, node.name, context);
    if (!explicit && !params) continue;
    const names = (params ?? []).map(p => /^\s*(?:@\w+(?:\([^)]*\))?\s+)*([A-Za-z_]\w*)(?:\s+([A-Za-z_]\w*))?\s*:/.exec(p));
    if (!explicit && names.some(n => !n)) continue;
    const labels = names.map(n => n?.[1] === '_' ? null : n?.[1] ?? null);
    const selector = node.name === 'init'
      ? objcSelectorForSwiftInit(labels, names.map(n => n?.[2] ?? n?.[1] ?? ''), explicit)
      : objcSelectorForSwiftMethod(node.name, labels, explicit);
    if (!selector) continue;
    const list = map.get(selector) ?? [];
    list.push(node); map.set(selector, list);
  }
  swiftSelectorMaps.set(context, map);
  return map;
}

/**
 * Try to resolve an ObjC caller's selector reference to a Swift `@objc`
 * implementation.
 *
 * 按 Swift 声明的完整导出 selector 查找，再核对接收者、继承和类/实例方法。
 * 多个合法候选仍不能唯一确定时，保留未解析。
 */
function resolveObjcCallToSwift(
  ref: UnresolvedRef,
  context: ResolutionContext
): ResolvedRef | null {
  // ObjC call sites get receiver-prefixed when the receiver isn't self/super
  // (see tree-sitter.ts message_expression handling): `[obj foo:bar:]`
  // becomes `obj.foo:bar:`. Strip the receiver prefix to recover the raw
  // selector for the bridge math.
  const rawSelector = ref.referenceName.includes('.')
    ? ref.referenceName.slice(ref.referenceName.lastIndexOf('.') + 1)
    : ref.referenceName;

  // Bridge math only applies to selector-shape names (contain `:`).
  if (!rawSelector.includes(':')) return null;

  const candidates = swiftExportedSelectors(context).get(rawSelector) ?? [];
  if (candidates.length === 0) return null;
  const dot = ref.referenceName.lastIndexOf('.');
  const receiver = dot < 0 ? null : ref.referenceName.slice(0, dot);
  let type: string | null = null;
  let classCall: boolean | undefined;
  if (receiver) {
    type = inferLocalReceiverType(receiver, ref, context) ?? objcMemberReceiverType(receiver, ref, context);
    if (type) classCall = false;
    else if (/^[A-Z]\w*$/.test(receiver)) { type = receiver; classCall = true; }
    if (!type) return null;
  } else {
    const caller = context.getNodeById?.(ref.fromNodeId);
    if (caller) {
      type = caller.qualifiedName.slice(0, caller.qualifiedName.lastIndexOf('::')) || null;
      classCall = caller.isStatic;
    }
  }
  const owners = new Set<string>();
  if (type) {
    const pending = [type];
    while (pending.length && owners.size < 64) {
      const next = pending.pop()!;
      if (owners.has(next)) continue;
      owners.add(next);
      for (const language of ['swift', 'objc'] as const) pending.push(...(context.getSupertypes?.(next, language) ?? []));
    }
  }
  const matches = candidates.filter(n => {
    if (type && !owners.has(n.qualifiedName.slice(0, n.qualifiedName.lastIndexOf('::')))) return false;
    const isClass = n.isStatic === true || /\b(?:class|static)\s+func\b/.test(declarationSourceWindow(n, context));
    return classCall === undefined || classCall === isClass;
  });
  if (matches.length === 1) return {
    original: ref, targetNodeId: matches[0]!.id, confidence: 0.6, resolvedBy: 'framework',
  };
  return null;
}

export const swiftObjcBridgeResolver: FrameworkResolver = {
  name: 'swift-objc-bridge',
  // Applies to both languages — bridging crosses the boundary.
  languages: ['swift', 'objc'],

  /**
   * Detect: this resolver is relevant when the project has both Swift and
   * Objective-C source. Either-side-only projects don't need bridging
   * (and the empty reverse-map would be a no-op anyway).
   */
  detect(context) {
    const files = context.getAllFiles();
    let hasSwift = false;
    let hasObjc = false;
    for (const f of files) {
      if (f.endsWith('.swift')) hasSwift = true;
      else if (f.endsWith('.m') || f.endsWith('.mm')) hasObjc = true;
      if (hasSwift && hasObjc) return true;
    }
    return false;
  },

  /**
   * Let selector-shape references (anything containing a `:`) through the
   * resolver's name-exists pre-filter — no Swift node has a colon in its
   * name, so without this opt-in those refs would be dropped before
   * `resolve()` sees them. Also opt-in `setX:`-style names that aren't
   * otherwise declared symbols, in case the Swift side is a property.
   */
  claimsReference(name) {
    if (name.includes(':')) return true;
    // Bare names without colons are handled by the regular name-exists
    // pre-filter — no need to opt them in here.
    return false;
  },

  /**
   * Route based on which language the caller is in. The two directions are
   * symmetric in shape but very different in implementation (forward
   * direction uses the precomputed reverse-bridge map; reverse direction
   * uses the deterministic name-derivation).
   */
  resolve(ref, context) {
    if (ref.language === 'swift') {
      return resolveSwiftCallToObjc(ref, context);
    }
    if (ref.language === 'objc') {
      return resolveObjcCallToSwift(ref, context);
    }
    return null;
  },
};
