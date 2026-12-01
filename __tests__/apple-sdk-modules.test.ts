import { afterEach, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { discoverSdkModules } from '../src/resolution/apple-symbol-graphs';
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));
it('recognizes SDK framework, Clang and Swift modules without accepting project imports', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-modules-')); roots.push(root);
  const sdk = path.join(root, 'SDK'); const swift = path.join(root, 'swift');
  for (const dir of ['System/Library/Frameworks/Foundation.framework/Modules', 'System/Library/Frameworks/Legacy.framework', 'usr/include/objc']) fs.mkdirSync(path.join(sdk, dir), { recursive: true });
  fs.mkdirSync(path.join(swift, 'Swift.swiftmodule'), { recursive: true });
  fs.writeFileSync(path.join(sdk, 'usr/include/objc/module.modulemap'), 'module ObjectiveC [system] { header "objc.h" }\n');
  const modules = discoverSdkModules(sdk, [swift, path.join(root, 'missing')]);
  expect([...modules].sort()).toEqual(['Foundation', 'ObjectiveC', 'Swift']);
  expect(modules.has('VendorNetworkKit')).toBe(false);
  expect(modules.has('Legacy')).toBe(false);
});
it('does not infer availability from module names when SDK paths are empty', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-empty-')); roots.push(root);
  expect([...discoverSdkModules(root, [])]).toEqual([]);
});
