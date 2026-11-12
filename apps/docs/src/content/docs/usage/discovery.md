---
title: Auto-discovery (Android)
description: ServiceLoader-based registration for global-scope providers shipped in feature AARs, the BridgeKitHost dependency locator, ordering and R8 rules. iOS uses explicit registration instead.
sidebar:
  order: 5
---

This page covers **Android auto-discovery**. `java.util.ServiceLoader` and R8 rules are JVM
concepts. iOS has no equivalent — see [Swift: provide & consume](/usage/swift/) for how iOS
providers are registered explicitly.

A feature shipped as an AAR can register its global-scope providers without the host app
wiring each one by hand: implement `BridgeKitModule`, list it as a service, and have the host
call `BridgeKit.default.initialize(host)` once.

## A discovery module

```kotlin
class AppBridgeModule : BridgeKitModule {
  override fun register(bridgekit: BridgeKitApi, host: BridgeKitHost) {
    // host carries the Application Context and the host-installed dependency locator
    bridgekit.provide(SegmentsContract, Scope.Global) { SegmentsProvider(host.locate()) }
  }
}
```

The class needs a public zero-argument constructor. Register it as a service:

```text
// META-INF/services/com.bridgekit.discovery.BridgeKitModule
com.example.app.AppBridgeModule
```

`BridgeKit.default.initialize(host)` runs `ServiceLoader.load` and calls each module's
`register()`.

## `BridgeKitHost` — the DI bridge

Real providers need the app's DI graph, but `ServiceLoader` instantiates zero-argument
classes. `BridgeKitHost` carries the application context and a locator function that the host
supplies when it builds the host object:

```kotlin
val host = BridgeKitHost(applicationContext) { type -> appGraph.find(type) }
BridgeKit.default.initialize(host)
```

Modules call `host.locate<T>()`, which throws `IllegalStateException` when the locator returns
`null` for that type. Provider factories stay lazy (resolved on first use) unless the module
passes `eager = true`.

## Ordering

`initialize()` loads the modules and runs every `register()` synchronously. Call it in
`Application.onCreate` before React Native starts, so the providers are registered when the JS
dispatcher connects and their state is in the snapshot JS receives on connect.

## Duplicates

Two modules providing the same contract id at `Scope.Global` is an error: `register()` of the
second module throws `IllegalStateException` naming both modules.

## R8 / minification

BridgeKit's AAR ships consumer rules (`consumer-rules.pro`) so discovery survives a minified
release build, including:

```text
-keep interface com.bridgekit.discovery.BridgeKitModule
-keep class * implements com.bridgekit.discovery.BridgeKitModule {
    <init>();
}
```

The same file keeps `BridgeKitHost`, `BridgeContractDefinition` subclasses and the
`BridgeValue` hierarchy.

## What discovery is for

Discovery is meant for **global** providers that live as long as the app. Feature- and
instance-scoped providers belong to a surface: provide them when the surface starts
(`Scope.Feature(name)` or `Scope.Instance(feature, tag)`) and close the returned `Binding` when
it goes away.

## iOS: explicit registration

iOS has no `ServiceLoader` equivalent. Register every provider explicitly, typically in
`AppDelegate.application(_:didFinishLaunchingWithOptions:)` or the `@main` App initializer,
before React Native starts:

```swift
import BridgeKit

// In AppDelegate, before React Native starts:
_ = BridgeKitRuntime.default.provide(ExampleHostContract()) { ExampleHostImpl() }
```

Feature-scoped providers are registered when the feature surface appears and closed when it
goes away. See [Swift: provide & consume](/usage/swift/) for the full API and scope options,
and [Installation](/start/installation/) for the iOS setup.
