import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodeGraph } from '../src';
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it('matches the exact exported selector and receiver for ObjC to Swift calls', async () => {
 const root=mkdtempSync(join(tmpdir(),'cg-reverse-')); roots.push(root);
 writeFileSync(join(root,'Bridge.swift'), `import Foundation
class BridgeCache: NSObject {
 @objc func fetch(key: String) {}
 @objc(customFetch:) func renamed(_ value: String) {}
 @objc class func sharedValue(_ key: String) {}
}
class Other: NSObject {
 @objc class func string(_ key: String, comment: String = "") {}
 @objc func fetch(key: String) {}
}
`);
 writeFileSync(join(root,'Caller.m'), `@interface ChildCache : BridgeCache
@end
@implementation ChildCache
@end
@interface Caller : NSObject
@property(nonatomic, strong) BridgeCache *cache;
@end
@implementation Caller
- (void)valid:(BridgeCache *)cache { [cache fetchWithKey:@"x"]; }
- (void)inherited:(ChildCache *)cache { [cache fetchWithKey:@"x"]; }
- (void)propertyCall { [self.cache fetchWithKey:@"x"]; }
- (void)custom:(BridgeCache *)cache { [cache customFetch:@"x"]; }
- (void)unknown:(id)cache { [cache fetchWithKey:@"x"]; }
- (void)wrongType:(NSString *)text { [text fetchWithKey:@"x"]; }
- (void)wrongSelector { [NSString stringWithFormat:@"x"]; }
- (void)wrongKind { [BridgeCache fetchWithKey:@"x"]; }
- (void)validClass { [BridgeCache sharedValue:@"x"]; }
@end
`);
 const cg=await CodeGraph.init(root,{index:true});
 try {
  const targets=(name:string)=>{
   const n=cg.getNodesByName(name).find(n=>n.language==='objc'&&n.kind==='method')!;
   return cg.getOutgoingEdgesFrom([n.id],['calls']).map(e=>cg.getNode(e.target)!.qualifiedName);
  };
  expect(targets('valid:')).toContain('BridgeCache::fetch');
  expect(targets('inherited:')).toContain('BridgeCache::fetch');
  expect(targets('propertyCall')).toContain('BridgeCache::fetch');
  expect(targets('custom:')).toContain('BridgeCache::renamed');
  expect(targets('validClass')).toContain('BridgeCache::sharedValue');
  for(const name of ['unknown:','wrongType:','wrongSelector','wrongKind']) expect(targets(name).filter(n=>/BridgeCache::|Other::/.test(n)),name).toEqual([]);
 } finally {cg.close();}
});

it('does not resolve a Swift parameter as a same-named method reference',async()=>{
 const root=mkdtempSync(join(tmpdir(),'cg-bound-param-'));roots.push(root);
 writeFileSync(join(root,'Bound.swift'), `class Box {
 func object() {}
 func consume(_ value: Any) {}
 func parameter<T>(object: T) { consume(object) }
 func renamed(label object: String) { consume(object) }
 func methodValue() { consume(object) }
 func explicit(object: String) { self.object() }
}
`);
 const cg=await CodeGraph.init(root,{index:true});
 try {
  const target=cg.getNodesByName('object').find(n=>n.kind==='method')!;
  const callers=cg.getIncomingEdgesTo([target.id]).map(e=>cg.getNode(e.source)!.name);
  expect(callers).not.toContain('parameter');
  expect(callers).not.toContain('renamed');
  expect(callers).toContain('methodValue');
  expect(callers).toContain('explicit');
 }finally{cg.close();}
});
