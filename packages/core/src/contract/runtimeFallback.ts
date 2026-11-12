// Guarded lazy load of the runtime, used ONLY when nothing registered the runtime
// accessors (see runtimeAccess.ts). This keeps the contract-entry-only usage working
// exactly as before: React Native (Metro) and Node CommonJS load the runtime on the first
// getState() / hook call. The paths are literal so Metro bundles them, and Metro resolves
// '../runtime/defaultInstance' to defaultInstance.native.ts (Nitro) for RN builds.
//
// These are the ONLY `require` calls in the package source. Pure Node ESM has no `require`
// (typeof is 'undefined'), so there the guard returns false and the caller throws the
// clear "import the runtime entry" error. A cleaner layout (a separate module reached only
// through the `react-native` and `require` export conditions, so dist/module has no
// `require` at all) needs a new `imports`/`exports` entry in package.json, which this
// change may not edit.

/** Loads the runtime (default instance + ambient scope). False when `require` is absent. */
export function loadRuntimeFallback(): boolean {
  if (typeof require !== 'function') return false;
  require('../runtime/defaultInstance');
  return true;
}

/** Loads the React layer (hook body + useProvide; it also loads the runtime). */
export function loadReactFallback(): boolean {
  if (typeof require !== 'function') return false;
  require('../react/hooks');
  return true;
}
