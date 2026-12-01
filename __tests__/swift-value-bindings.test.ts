import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodeGraph } from '../src';
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it('respects Swift value scopes without discarding real method references', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-swift-bindings-')); roots.push(root);
  writeFileSync(join(root, 'App.swift'), `class Owner {
 func consume(_ value: Any) {}
 func item(_ value: Int) {}
 func field(_ value: Int) {}
 func error(code: Int) {}
 func make() -> Int { 1 }
 func local() {
  let item = make()
  consume(item)
 }
 func closure() { callback { error in consume(error) } }
 func typedClosure() { callback { (error: Error) in consume(error) } }
 func fieldRead() { consume(field) }
 lazy var field = 1
 func genuine() { consume(item) }
 func outsideBlock() {
  if true {
   let item = 1
   consume(item)
  }
  consume(item)
 }
 func afterConditional() {
  if let item = optional() { consume(item) }
  consume(item)
 }
 func initializer() {
  let item =
    item(1)
  consume(item)
 }
 func comments() {
  // let item = 1
  consume("let item = 1")
  consume(item)
 }
 func explicit(item: Int) { self.item(1) }
}
`);
  const cg = await CodeGraph.init(root, { index: true });
  try {
    const edges = (name: string, target: string) => {
      const source = cg.getNodesByName(name).find(n => n.kind === 'method')!;
      return cg.getOutgoingEdgesFrom([source.id]).filter(e => cg.getNode(e.target)?.qualifiedName === `Owner::${target}`);
    };
    for (const [name,target] of [['local','item'],['closure','error'],['typedClosure','error'],['fieldRead','field']]) {
      expect(edges(name!,target!).filter(e => cg.getNode(e.target)?.kind === 'method'), name).toEqual([]);
    }
    for (const name of ['genuine','outsideBlock','afterConditional','comments','explicit']) expect(edges(name,'item').length,name).toBeGreaterThan(0);
    expect(edges('outsideBlock','item').map(e=>e.line)).toEqual([21]);
    expect(edges('afterConditional','item').map(e=>e.line)).toEqual([25]);
    expect(edges('initializer','item').filter(e=>e.kind==='calls').map(e=>e.line)).toEqual([29]);
    expect(edges('initializer','item').filter(e=>e.kind==='references')).toEqual([]);
  } finally { cg.close(); }
});

it('requires a C export for an Objective-C call to a Swift global function', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-swift-c-export-')); roots.push(root);
  writeFileSync(join(root, 'Global.swift'), `func hiddenGlobal() {}\n@_cdecl("cEntry")\nfunc cEntry() {}\n`);
  writeFileSync(join(root, 'Caller.m'), `@implementation Caller\n- (void)run { hiddenGlobal(); cEntry(); }\n@end\n`);
  const cg = await CodeGraph.init(root,{index:true});
  try {
    const from=cg.getNodesByName('run').find(n=>n.kind==='method')!;
    const names=cg.getOutgoingEdgesFrom([from.id],['calls']).map(e=>cg.getNode(e.target)!.name);
    expect(names).not.toContain('hiddenGlobal');
    expect(names).toContain('cEntry');
  } finally {cg.close();}
});

it('counts literal initializers while keeping comment text out of scope analysis', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-swift-literal-')); roots.push(root);
  writeFileSync(join(root, 'App.swift'), `class Owner {
  func item(_ value: Int) {}
  func consume(_ value: Any) {}
  func run() {
    let item = "value"
    consume(item)
  }
  func guardScope() {
    guard let item = optional() else { consume(item); return }
    consume(item)
  }
}`);
  const cg = await CodeGraph.init(root, { index: true });
  try {
    const target = cg.getNodesByName('item').find(n => n.kind === 'method')!;
    const edges = cg.getIncomingEdgesTo([target.id], ['references']);
    expect(edges.map(e => e.line)).toEqual([9]);
  } finally { cg.close(); }
});

it('makes each guard binding visible to later conditions but not its initializer or else body', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-swift-guard-')); roots.push(root);
  writeFileSync(join(root, 'App.swift'), `class Owner {
  func key(_ first: Int, _ second: Int) -> Int? { nil }
  func record(_ key: Int) -> Int? { nil }
  func consume(_ value: Any) {}
  func run() {
    guard let key = key(1, 2),
          var record = record(key), check(key, record) else {
      consume(key)
      consume(record)
      return
    }
    consume(key)
    consume(record)
  }
  func sibling() { consume(key); consume(record) }
}`);
  const cg = await CodeGraph.init(root, { index: true });
  try {
    const run = cg.getNodesByName('run').find(n => n.kind === 'method')!;
    const edges = cg.getOutgoingEdgesFrom([run.id]);
    for (const [name, line] of [['key', 6], ['record', 7]] as const) {
      const target = cg.getNodesByName(name).find(n => n.kind === 'method')!;
      const hits = edges.filter(e => e.target === target.id);
      expect(hits.filter(e => e.kind === 'calls').map(e => e.line)).toEqual([line]);
      expect(hits.filter(e => e.kind === 'references').map(e => e.line)).toEqual([name === 'key' ? 8 : 9]);
      const sibling = cg.getNodesByName('sibling').find(n => n.kind === 'method')!;
      expect(cg.getOutgoingEdgesFrom([sibling.id], ['references']).some(e => e.target === target.id)).toBe(true);
    }
  } finally { cg.close(); }
});

it('distinguishes standard collection properties from explicit method values and unrelated methods', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-swift-collection-')); roots.push(root);
  writeFileSync(join(root, 'App.swift'), `extension Collection {
  func indices(where predicate: (Element) -> Bool) -> [Index] { [] }
  func read() { consume(indices); consume(self.indices) }
  func call() { consume(indices(where: { _ in true })) }
  func methodValue() { consume(indices(where:)) }
}
class Other {
  func indices(where predicate: (Int) -> Bool) -> [Int] { [] }
  func read() { consume(indices) }
}
extension RandomAccessCollection {
  func inheritedProperty() { consume(indices) }
}
`);
  const cg = await CodeGraph.init(root, { index: true });
  try {
    const target = cg.getNodesByName('indices').find(n => n.qualifiedName === 'Collection::indices')!;
    const edges = cg.getIncomingEdgesTo([target.id], ['calls', 'references']);
    expect(edges.filter(e => e.line === 3 || e.line === 12)).toEqual([]);
    expect(edges.some(e => e.line === 4 && e.kind === 'calls')).toBe(true);
    // 提取器目前把带标签的方法值记为 calls；本门禁必须保留目标，边类型不在本次范围。
    expect(edges.some(e => e.line === 5 && e.kind === 'calls')).toBe(true);
    const other = cg.getNodesByName('indices').find(n => n.qualifiedName === 'Other::indices')!;
    expect(cg.getIncomingEdgesTo([other.id], ['references']).some(e => e.line === 9)).toBe(true);
  } finally { cg.close(); }
});
