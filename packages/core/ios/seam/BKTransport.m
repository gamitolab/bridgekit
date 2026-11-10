// BKTransport.m — strong implementation. Compile only into the public BridgeKit pod/SPM.

#import "BKTransport.h"

// Symbol retention (host-provides-runtime mode).
//
// A packaged React Native framework built with BRIDGEKIT_HOST_PROVIDES_RUNTIME=1
// leaves these 13 functions undefined and binds them through the flat namespace
// from the host executable (-undefined dynamic_lookup). The host itself calls
// only BKTransportInstall, so two release steps used to remove the rest:
//
//   1. ld -dead_strip drops every function nothing in the executable references
//      (exported globals are not dead-strip roots in an executable).
//   2. strip, which Xcode runs on apps with STRIP_STYLE=all at install/archive
//      time, keeps only undefined and REFERENCED_DYNAMICALLY symbols, so it drops
//      the remaining exports.
//
// BK_SEAM_EXPORT makes each definition a dead-strip root (`used`, which also
// holds under LTO) and keeps it exported even when the host compiles with
// -fvisibility=hidden. The `.desc ..., 0x10` directives below set
// REFERENCED_DYNAMICALLY (N_DESC bit 0x10), the one flag strip honours, so the
// exports survive the App Store strip. The host keeps no symbol list.
// Proof: scripts/ios-seam-retention-check.sh.
#define BK_SEAM_EXPORT __attribute__((used, visibility("default")))

@implementation BKTransportHooks
@end

static BKTransportHooks *_Nullable BKTransportHooksCurrent = nil;
static NSLock *BKTransportLock(void) {
  static NSLock *lock;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    lock = [[NSLock alloc] init];
  });
  return lock;
}

static NSDictionary *BKNotReady(void) {
  return @{
    @"ok": @NO,
    @"code": @"BRIDGE_NOT_READY",
    @"message": @"BridgeKit transport is not registered. Provide() on the host, then start React Native."
  };
}

BK_SEAM_EXPORT void BKTransportInstall(BKTransportHooks *_Nullable hooks) {
  [BKTransportLock() lock];
  BKTransportHooksCurrent = hooks;
  [BKTransportLock() unlock];
}

BK_SEAM_EXPORT BKTransportHooks *_Nullable BKTransportGet(void) {
  [BKTransportLock() lock];
  BKTransportHooks *hooks = BKTransportHooksCurrent;
  [BKTransportLock() unlock];
  return hooks;
}

BK_SEAM_EXPORT void BKTransportInvoke(NSDictionary *env, BKDictCallback complete) {
  BKTransportHooks *hooks = BKTransportGet();
  if (hooks.invoke == nil) {
    complete(BKNotReady());
    return;
  }
  hooks.invoke(env, complete);
}

BK_SEAM_EXPORT NSDictionary *BKTransportInvokeSync(NSDictionary *env) {
  BKTransportHooks *hooks = BKTransportGet();
  if (hooks.invokeSync == nil) {
    return BKNotReady();
  }
  return hooks.invokeSync(env);
}

BK_SEAM_EXPORT NSDictionary *BKTransportConnectDispatcher(
    NSDictionary *epochInfo,
    BKInvokeHandler onInvoke,
    BKDictHandler onStreamOpen,
    BKDictHandler onStreamClose,
    BKDictHandler onStateWrite
) {
  BKTransportHooks *hooks = BKTransportGet();
  if (hooks.connectDispatcher == nil) {
    return @{@"epoch": @0, @"snapshot": @[]};
  }
  return hooks.connectDispatcher(epochInfo, onInvoke, onStreamOpen, onStreamClose, onStateWrite);
}

BK_SEAM_EXPORT NSString *BKTransportOpenStream(NSDictionary *env, BKDictCallback onNext, BKDictCallback onEnd) {
  BKTransportHooks *hooks = BKTransportGet();
  if (hooks.openStream == nil) {
    onEnd(BKNotReady());
    return @"";
  }
  return hooks.openStream(env, onNext, onEnd);
}

BK_SEAM_EXPORT void BKTransportCloseStream(NSString *streamId) {
  BKTransportHooks *hooks = BKTransportGet();
  if (hooks.closeStream != nil) {
    hooks.closeStream(streamId);
  }
}

BK_SEAM_EXPORT void BKTransportEmitFromJs(NSString *streamId, NSDictionary *value) {
  BKTransportHooks *hooks = BKTransportGet();
  if (hooks.emitFromJs != nil) {
    hooks.emitFromJs(streamId, value);
  }
}

BK_SEAM_EXPORT void BKTransportEndFromJs(NSString *streamId, NSDictionary *end) {
  BKTransportHooks *hooks = BKTransportGet();
  if (hooks.endFromJs != nil) {
    hooks.endFromJs(streamId, end);
  }
}

BK_SEAM_EXPORT NSDictionary *BKTransportStateRead(NSDictionary *env) {
  BKTransportHooks *hooks = BKTransportGet();
  if (hooks.stateRead == nil) {
    return BKNotReady();
  }
  return hooks.stateRead(env);
}

BK_SEAM_EXPORT NSString *BKTransportStateObserve(NSDictionary *env, BKDictCallback onChange) {
  BKTransportHooks *hooks = BKTransportGet();
  if (hooks.stateObserve == nil) {
    return @"";
  }
  return hooks.stateObserve(env, onChange);
}

BK_SEAM_EXPORT void BKTransportStateUnobserve(NSString *obsId) {
  BKTransportHooks *hooks = BKTransportGet();
  if (hooks.stateUnobserve != nil) {
    hooks.stateUnobserve(obsId);
  }
}

BK_SEAM_EXPORT NSDictionary *BKTransportStateWrite(NSDictionary *env) {
  BKTransportHooks *hooks = BKTransportGet();
  if (hooks.stateWrite == nil) {
    return BKNotReady();
  }
  return hooks.stateWrite(env);
}

// REFERENCED_DYNAMICALLY: keep these exports through `strip` (see top of file).
// ld64 reports the flag as deprecated; it still honours it (checked with Xcode 27.2).
__asm__(".desc _BKTransportInstall, 0x10");
__asm__(".desc _BKTransportGet, 0x10");
__asm__(".desc _BKTransportInvoke, 0x10");
__asm__(".desc _BKTransportInvokeSync, 0x10");
__asm__(".desc _BKTransportConnectDispatcher, 0x10");
__asm__(".desc _BKTransportOpenStream, 0x10");
__asm__(".desc _BKTransportCloseStream, 0x10");
__asm__(".desc _BKTransportEmitFromJs, 0x10");
__asm__(".desc _BKTransportEndFromJs, 0x10");
__asm__(".desc _BKTransportStateRead, 0x10");
__asm__(".desc _BKTransportStateObserve, 0x10");
__asm__(".desc _BKTransportStateUnobserve, 0x10");
__asm__(".desc _BKTransportStateWrite, 0x10");
