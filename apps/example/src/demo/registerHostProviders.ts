// ---------------------------------------------------------------------------
// registerHostProviders — process-global provider registration.
//
// Imported once at the JS entry point (index.js) after
// '@gamitolab/bridgekit' initialises the singleton. Registers demo.jsinfo so
// native DemoActivity can call getReactNativeVersion / getUserLevel /
// getUserSegments / clockTicks at any time, regardless of which RN screen
// is visible. Also registers demo.local before BridgekitDemo renders, so
// local-first state handles resolve to LocalStateMirror on the first snapshot.
//
// Must NOT be imported inside React components — this is a module-load
// side-effect, not a hook.
// ---------------------------------------------------------------------------

import { getDefaultBridgeKit } from '@gamitolab/bridgekit';
import { useDemoFeature } from './contracts/demo-feature.contract';
import { useDemoJsinfo } from './contracts/demo-jsinfo.contract';
import { useLocalhost } from './contracts/localhost.contract';
import { demoFeatureImpl, jsInfoImpl, localhostImpl } from './providers';

const bk = getDefaultBridgeKit();

// Provide demo.jsinfo globally (native consumes JS).
// The binding lives for the lifetime of the bundle — never closed.
export const jsInfoBinding = bk.provide(useDemoJsinfo, jsInfoImpl);

// Provide bridgekit.demo-feature globally: native calls getGreeting once JS is up.
export const demoFeatureBinding = bk.provide(useDemoFeature, demoFeatureImpl);

// Provide demo.local globally before any same-screen consumer snapshot is built.
// This keeps the local State handle local-first instead of accidentally creating
// a transport-backed mirror during the first render.
export const localhostBinding = bk.provide(useLocalhost, localhostImpl);
