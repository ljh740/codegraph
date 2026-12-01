import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodeGraph } from '../src';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it('resolves Self on its owner and never guesses methods after losing a property receiver', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-swift-shared-')); roots.push(root);
  writeFileSync(join(root, 'Example.swift'), `import Foundation
class Other {
 static func finish() {}
 func post() {}
 func changeMode() {}
}
class Worker {
 static let shared = Worker()
 func changeMode() {}
}
class Owner {
 func run() { Self.finish() }
 private static func finish() {}
 func known() { Worker.shared.changeMode() }
 func unknown() { MissingManager.shared.changeMode() }
 func notify() { NotificationCenter.default.post(name: Notification.Name("x"), object: nil) }
}
extension Owner {
 func inExtension() { Self.finish() }
}
`);
  const cg = await CodeGraph.init(root, { index: true });
  try {
    const targets = (name: string) => {
      const from = cg.getNodesByName(name).find(n => n.kind === 'method')!;
      return cg.getOutgoingEdgesFrom([from.id], ['calls']).map(e => cg.getNode(e.target)!.qualifiedName).sort();
    };
    expect(targets('run')).toEqual(['Owner::finish']);
    expect(targets('inExtension')).toEqual(['Owner::finish']);
    expect(targets('known')).toEqual(['Worker::changeMode']);
    expect(targets('unknown')).toEqual([]);
    expect(targets('notify')).not.toContain('Other::post');
    const from = cg.getNodesByName('run').find(n => n.kind === 'method')!;
    const to = cg.getNodesByName('finish').find(n => n.qualifiedName === 'Owner::finish')!;
    expect(cg.findPath(from.id, to.id)).not.toBeNull();
    expect(cg.getCallers(to.id).map(x => x.node.name)).toContain('run');
  } finally { cg.close(); }
});

it('keeps typed Swift receivers and Objective-C bridge calls on their owning types', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-swift-typed-')); roots.push(root);
  writeFileSync(join(root, 'Example.swift'), `import Foundation
class WeatherEventCenter {
 func post() {}
}
extension NotificationCenter { func projectHelper() {} }
extension UIViewControllerTransitionCoordinator { func projectTransition() {} }
extension UserDefaults {
 func projectDefaults() {}
 func set<T>(object: T, forKey key: String, usingEncoder encoder: Int = 0) {}
}
class FixtureContainer {
 class Fixture {
  let center = NotificationCenter()
  func reset() {}
  func inferredMember() { center.post(name: Notification.Name("x"), object: nil) }
 }
}
class Publisher {
 let center: NotificationCenter
 init(center: NotificationCenter) { self.center = center }
 func notify() { center.post(name: Notification.Name("x"), object: nil) }
 func parameter(center: NotificationCenter) { center.post(name: Notification.Name("x"), object: nil) }
 func transition(coordinator: UIViewControllerTransitionCoordinator) { coordinator.animate(alongsideTransition: nil) }
 func defaults() { UserDefaults.standard.integer(forKey: "x") }
 func wrongLabel(defaults: UserDefaults) { defaults.set("x", forKey: "key") }
 func rightLabel(defaults: UserDefaults) { defaults.set(object: "x", forKey: "key") }
 func extensionCall(center: NotificationCenter) { center.projectHelper() }
 func inherited(cache: ChildCache) { cache.fetchEntry(forKey: "x") }
 func unknown(receiver: MissingCache) { receiver.fetchEntry(forKey: "x") }
 func valid(weather: WeatherEventCenter) { weather.post() }
 func bridge(cache: Cache) { cache.fetchEntry(forKey: "x") }
}
`);
  writeFileSync(join(root, 'Cache.m'), `@interface Cache : NSObject
- (void)fetchEntryForKey:(id)key;
@end
@implementation Cache
- (void)fetchEntryForKey:(id)key {}
@end
@interface ChildCache : Cache
@end
@implementation ChildCache
@end
@interface Other : NSObject
- (void)animateToActiveState:(BOOL)active;
- (void)integerForKey:(id)key;
@end
@implementation Other
- (void)animateToActiveState:(BOOL)active {}
- (void)integerForKey:(id)key {}
@end
`);
  const cg = await CodeGraph.init(root, { index: true });
  try {
    const targets = (name: string) => {
      const from = cg.getNodesByName(name).find(n => n.kind === 'method')!;
      return cg.getOutgoingEdgesFrom([from.id], ['calls']).map(e => cg.getNode(e.target)!.qualifiedName);
    };
    for (const name of ['notify', 'parameter', 'transition', 'defaults', 'inferredMember', 'wrongLabel']) expect(targets(name), name).toEqual([]);
    expect(targets('rightLabel')).toContain('UserDefaults::set');
    expect(targets('unknown')).toEqual([]);
    expect(targets('extensionCall')).toContain('NotificationCenter::projectHelper');
    expect(targets('inherited')).toContain('Cache::fetchEntryForKey:');
    expect(targets('valid')).toContain('WeatherEventCenter::post');
    expect(targets('bridge')).toContain('Cache::fetchEntryForKey:');
  } finally { cg.close(); }
});
