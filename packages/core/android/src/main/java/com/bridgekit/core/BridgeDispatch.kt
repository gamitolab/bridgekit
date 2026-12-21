package com.bridgekit.core

/**
 * Where BridgeKit runs a native provider's members when JS calls them.
 *
 * Pass it to [BridgeKitApi.provide]. It applies to the whole provider:
 *
 * | Member kind                      | [Engine]                       | [Main]                              |
 * |----------------------------------|--------------------------------|-------------------------------------|
 * | async query (`suspend fun`)      | engine thread (`Dispatchers.Default`) | Android main thread          |
 * | fire (`fun`, no result)          | engine thread                  | Android main thread                 |
 * | stream factory (`fun x(): Flow`) | engine thread                  | Android main thread                 |
 * | stream collection / emissions    | engine thread                  | engine thread (not hopped)          |
 * | `querySync`                      | the calling JS thread          | the calling JS thread (never hopped)|
 * | state flows                      | collected by the engine        | collected by the engine (unaffected)|
 * | provider factory (`factory()`)   | not moved                      | not moved                           |
 *
 * [Main] hops with `Dispatchers.Main.immediate` semantics and suspends, never blocks, the
 * engine while it waits for the main thread. A `querySync` call is never hopped: JS is
 * blocked on that call, and making it wait on a busy main thread risks a deadlock or an ANR.
 * (The hop is decided by the entry point, not the member: the typed JS client always sends
 * `querySync` members through the sync entry point. An untyped async call to one of them
 * would be hopped, which is safe because JS awaits a promise there instead of blocking.)
 */
enum class BridgeDispatch {
    /** Run members on the BridgeKit engine (today's behaviour). The default. */
    Engine,

    /** Run async, fire and stream-factory members on the Android main thread. */
    Main,
}
