import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CodeGraph } from '../src';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it('validates Swift labels across implicit self, properties, local receivers and free functions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-swift-gates-')); roots.push(root);
  writeFileSync(join(root, 'App.swift'), `import Foundation
extension UserDefaults {
 func set<T>(object: T, forKey key: String, encoder: Int = 0) {}
 func implicitCall() { set(true, forKey: "key") }
}
class Consumer {
 let defaults = UserDefaults.standard
 func propertyCall() { self.defaults.set(true, forKey: "key") }
 func localCall() {
  let userDefaults = UserDefaults.standard
  userDefaults.set(true, forKey: "key")
 }
 func correctCall(defaults: UserDefaults) { defaults.set(object: true, forKey: "key") }
 func translateCall() { translate("key", comment: "value") }
}
func translate(_ key: String, _ comment: String) {}
func translate(_ key: String, table: String = "", comment: String) {}
`);
  const cg = await CodeGraph.init(root, { index: true });
  try {
    const calls = (name: string) => {
      const node = cg.getNodesByName(name).find(n => n.kind === 'method')!;
      return cg.getOutgoingEdgesFrom([node.id], ['calls']).map(e => cg.getNode(e.target)!);
    };
    for (const name of ['implicitCall', 'propertyCall', 'localCall']) expect(calls(name).filter(n => n.name === 'set'), name).toEqual([]);
    expect(calls('correctCall').some(n => n.qualifiedName === 'UserDefaults::set')).toBe(true);
    expect(calls('translateCall').filter(n => n.name === 'translate').map(n => n.startLine)).toEqual([17]);
  } finally { cg.close(); }
});

it('keeps standalone Swift fixture declarations inside their own fixture scope', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-swift-fixture-')); roots.push(root);
  const files: Record<string, string> = {
    'Sources/App.swift': `import Foundation\nclass App { func run() { _ = UserDefaults.standard } }\nextension UserDefaults { func helper() {} }\n`,
    'Tests/AppTests.swift': `import Foundation\nclass AppTests { func run() { _ = UserDefaults.standard } }\n`,
    'Tests/fixtures/standalone/Double.swift': `enum UserDefaults { static var standard: UserDefaults { fatalError() } }\nfunc fixtureOwn() { _ = UserDefaults.standard }\n`,
    'Tests/fixtures/standalone/Peer.swift': `func fixturePeer() { _ = UserDefaults.standard }\n`,
    'Tests/fixtures/another/Other.swift': `import Foundation\nfunc otherFixture() { _ = UserDefaults.standard }\n`,
  };
  for (const [name, source] of Object.entries(files)) { mkdirSync(dirname(join(root, name)), { recursive: true }); writeFileSync(join(root, name), source); }
  const cg = await CodeGraph.init(root, { index: true });
  try {
    const target = cg.getNodesByName('UserDefaults').find(n => n.kind === 'enum')!;
    const sources = cg.getIncomingEdgesTo([target.id]).map(e => cg.getNode(e.source)!.filePath);
    expect(sources.length).toBeGreaterThan(0);
    expect(sources.every(p => p.startsWith('Tests/fixtures/standalone/'))).toBe(true);
    expect(sources).toContain('Tests/fixtures/standalone/Peer.swift');
  } finally { cg.close(); }
});
