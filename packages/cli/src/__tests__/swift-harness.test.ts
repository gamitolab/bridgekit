// Self-test of the Swift compile harness: the BridgeKit module generated code
// compiles against is built from the real ios/runtime + listed ios/engine
// sources, and a missing engine dependency fails with a message naming the file.

import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  bridgeKitModuleSources,
  buildBridgeKitModule,
  compileBridgeKitModule,
  describeOnMac,
  ENGINE_FILES_FOR_GENERATED_CODE,
  explainBridgeKitModuleFailure,
  iosEngineDir,
  iosRuntimeDir,
  makeWorkspace,
} from './swift-harness.js';

describe('Swift harness module sources', () => {
  it('takes every ios/runtime file and every listed engine file, which all exist', () => {
    const sources = bridgeKitModuleSources();
    expect(sources.filter((f) => f.startsWith(iosRuntimeDir)).length).toBeGreaterThan(0);
    for (const f of ENGINE_FILES_FOR_GENERATED_CODE) {
      expect(existsSync(path.join(iosEngineDir, f))).toBe(true);
      expect(sources).toContain(path.join(iosEngineDir, f));
    }
  });

  it('names the engine file that declares a symbol missing from the module', () => {
    const message = explainBridgeKitModuleFailure(
      "x.swift:1:1: error: cannot find 'Router' in scope\nx.swift:2:1: error: cannot find type 'StreamHub' in scope",
    );
    expect(message).toContain("'Router' is declared in packages/core/ios/engine/Router.swift");
    expect(message).toContain(
      "'StreamHub' is declared in packages/core/ios/engine/StreamHub.swift",
    );
    expect(message).toContain('ENGINE_FILES_FOR_GENERATED_CODE');
  });
});

describeOnMac('Swift harness module build', () => {
  it('builds the BridgeKit module from the real sources', () => {
    const dir = buildBridgeKitModule();
    expect(existsSync(path.join(dir, 'libBridgeKit.dylib'))).toBe(true);
  });

  it('fails readably when a runtime file depends on an engine file that is not listed', () => {
    // The incident this guards against: runtime/BridgeKitDecodeError.swift
    // started calling BridgeKitDiagnostics, an engine file the harness lacked.
    const withoutDiagnostics = bridgeKitModuleSources().filter(
      (f) => path.basename(f) !== 'BridgeKitDiagnostics.swift',
    );
    const build = compileBridgeKitModule(withoutDiagnostics, makeWorkspace('module-missing-dep'));
    expect(build.status).not.toBe(0);
    expect(explainBridgeKitModuleFailure(build.stderr, withoutDiagnostics)).toContain(
      "'BridgeKitDiagnostics' is declared in packages/core/ios/engine/BridgeKitDiagnostics.swift",
    );
  });
});
