# Releasing

## Version policy

The host app chooses React Native and Nitro. BridgeKit's own version is not a
React Native minor. Peer ranges on `@gamitolab/bridgekit` declare the minimum
supported RN/Nitro; bump those peers (and regenerate Nitrogen) when the
supported floor moves.

Use patch and minor releases for compatible BridgeKit fixes and features.
Bump the major when BridgeKit itself breaks.

### Pre-stable line

Before the first stable release BridgeKit ships on the `0.x` line. The current
line is `0.3.0-alpha.N`, and it deliberately does not continue the earlier
`0.0.1-beta.x` numbering:

- The contract hash and wire format changed between the two lines with no
  migration path, so continuing the beta numbering would imply a compatibility
  that does not exist.
- `alpha` after `beta` is intentional. The beta line advertised iOS/Android
  parity that was never verified — `packages/core/ios` had no CI and did not
  compile for 23 days. The label now matches what is actually proven.

Both packages share one version. They are released together and version skew
between them has already caused confusion once.

## Tag convention

The packages are released independently with package-specific tags:

- Core package: `core-vX.Y.Z`
- CLI package: `cli-vX.Y.Z`
- Swift Package Manager: `X.Y.Z` (bare, no prefix). Created by the release
  workflow, never by hand; see [SPM tag](#spm-tag).

The tag is the release trigger and the single source of truth for what ships.
Tag a commit that is already on `main`; the workflow refuses any other.

### Order: core, then CLI

`@gamitolab/bridgekit-cli` depends on `@gamitolab/bridgekit` through
`workspace:*`, which pnpm publishes as the exact core version committed in
`packages/core/package.json`. Release core first and wait for its run to
publish; a `cli-vX.Y.Z` run fails before any build if
`@gamitolab/bridgekit@X.Y.Z` is not on npm, or if the CLI would pin a core
version other than its own.

## dist-tag policy

`.github/workflows/release.yml` derives the npm dist-tag from the version, so a
prerelease can never become the default install:

| Version contains | dist-tag |
| ---------------- | -------- |
| `-alpha.`        | `alpha`  |
| `-beta.`         | `beta`   |
| `-rc.`           | `rc`     |
| any other `-`    | `next`   |
| no prerelease    | `latest` |

Publishing by hand bypasses this. It is how `latest` ended up pointing at
`0.0.1-beta.0` — the oldest build ever published — while newer betas sat under
the `beta` tag.

## Release checklist

1. Bump `packages/core/package.json` and `packages/cli/package.json` to the
   same version. For core, also update `PACKAGE_VERSION` in
   `src/runtime/defaultInstance{,.native}.ts`
   (`packages/core/src/__tests__/package-version.web.test.ts` enforces it).
2. Add a `## [X.Y.Z] - YYYY-MM-DD` section to each package `CHANGELOG.md`.
3. Merge to `main` through a pull request, so `CI Baseline` has run on it.
4. Tag and push core: `git tag core-vX.Y.Z <sha-on-main> && git push origin core-vX.Y.Z`.
5. Wait for the `Release` run to finish (publish and SPM tag).
6. Tag and push the CLI on the same commit: `cli-vX.Y.Z`.

The iOS facade is not part of this checklist; see [iOS facade](#ios-facade-not-maintained-by-ci).

To check package contents locally, the authoritative assertions are the
"Verify publish tarball contents" step in `.github/workflows/ci-baseline.yml`;
copy them from there rather than from a document that can drift.

## Automated publish

Publishing is tag-driven. Do not run `pnpm publish` by hand — every gate that
protects release provenance lives in the workflow.

The workflow refuses to publish unless all of the following hold:

- the tagged commit is on `main`;
- the tag version matches the committed `package.json` version exactly;
- that version does not already exist on npm;
- the package `CHANGELOG.md` contains a `## [X.Y.Z]` heading for it;
- for `cli-v*`: the exact core version the CLI pins is already on npm;
- every `CI Baseline` job passes on the tagged commit. `release.yml` calls
  `ci-baseline.yml` itself, so a release runs exactly the gates a pull request
  runs (Biome, build, typecheck, core web + native + Expo plugin suites, the
  Ruby runtime-mode test, tarball contents, the six `generate --check` drift
  gates, the CLI Jest suite with the Kotlin gate, the Gradle gates, and the
  Swift job: compiler harness, iOS engine typecheck, `swift test`, seam
  linkage and symbol retention). New PR gates belong in `ci-baseline.yml`;
- for `core-v*` also: `iOS Nitro` (builds the BridgeKitNitro pod in
  `apps/example` and runs its XCTests) and `iOS Brownfield Package`
  (Release-packages `apps/example-callstack-brownfield` with
  `brownfield package:ios`, device + simulator, then builds its Node-free
  native host against the XCFrameworks). Both are path-filtered on pull
  requests and unconditional for a core release. The package job takes
  roughly 35-60 minutes.

It then publishes with npm provenance under the dist-tag derived above.

## iOS facade (not maintained by CI)

`packages/core/ios-facade/` is a generated, C++-clean `BridgeKit.framework`
skeleton (Swift interface, module map, headers, no binary). Nobody consumes it
today, so CI does not maintain it: no pull request, push or release waits on
it or can fail because of it, and it can drift from `packages/core/ios`. It
still ships in the npm package; the files, `scripts/build-ios-xcframework.sh`
and `.github/workflows/ios-facade.yml` are kept so it can be brought back if a
consumer appears.

To regenerate it (macOS with Xcode and CocoaPods, about 30 minutes):

```sh
pnpm install --frozen-lockfile
packages/core/scripts/build-ios-xcframework.sh
git add packages/core/ios-facade && git commit -m "chore: regenerate the iOS facade"
```

To check it, run the `iOS Facade` workflow by hand (Actions → iOS Facade → Run
workflow, on the branch to check). It archives the xcframework, compares the
committed facade's declarations with a fresh build, checks the interface is
C++-clean, and runs the CLI's facade typechecks
(`BRIDGEKIT_FACADE_TYPECHECK=1`, set only in that workflow). Locally:
`BRIDGEKIT_FACADE_TYPECHECK=1 pnpm --filter @gamitolab/bridgekit-cli exec jest --config ./jest.config.cjs compile-swift.test.ts`.

A facade generated with one Swift may not load in an older one: the current
copy was printed by Swift 6.4.2 (Xcode 27.2) with module selectors
(`Swift::Int64`). The workflow reports both toolchains first.

## SPM tag

Swift Package Manager hosts depend on the root `Package.swift` through a bare
tag:

```swift
.package(url: "https://github.com/gamitolab/bridgekit.git", exact: "X.Y.Z")
```

After a successful core publish, the `SPM tag` job in `release.yml` creates
`X.Y.Z` on the same commit as `core-vX.Y.Z`. If `X.Y.Z` already exists on that
commit the job passes; if it exists on another commit the job fails and does
not move it.

Why the workflow and not a manual step: before this, bare tags were made by
hand and `0.3.0-alpha.5` points at `6b47ac0` while `core-v0.3.0-alpha.5`
points at `670dec8`: two commits for one version. The SPM-visible sources
(`Package.swift`, `packages/core/ios`) happen to be identical between them,
but nothing guaranteed it. Creating the tag after publish means it only ever exists for
a version that shipped, at the commit that shipped.

Trade-offs:

- The job needs `contents: write`. It is a separate job with no dependency
  install, so that token never coexists with third-party install scripts or
  the npm publish.
- A tag pushed with `GITHUB_TOKEN` does not trigger other workflows. Nothing
  needs it to: `release.yml` only listens to `core-v*` and `cli-v*`.
- If the job fails after npm already has the version (network, a tag
  ruleset), npm and SPM are briefly out of step. Re-run only the `SPM tag`
  job; it is idempotent. If a tag ruleset blocks `github-actions[bot]`, allow
  it for bare `X.Y.Z` tags, or create the tag by hand on the exact
  `core-vX.Y.Z` commit (`git tag X.Y.Z core-vX.Y.Z^{commit}`).
- Existing tags are never moved, including the mismatched `0.3.0-alpha.5`.
  SwiftPM records the resolved commit, so moving a published tag breaks hosts
  that already resolved it.

`CI Baseline` carries the complementary guard: a pull request that changes
`packages/<pkg>/src` fails if that package still declares an already-published
version. That is the check that would have caught `packages/cli/src` drifting
nine commits — across a wire-breaking hash change — under a frozen
`0.0.1-beta.0`.

## Deliberate exclusions

Changesets are intentionally excluded for the first publish cycle. BridgeKit is a
single-maintainer repository with two pre-first-publish packages, so manual
package versions and changelogs are lower ceremony and easier to audit.

Renovate and Dependabot are also intentionally excluded for now. The Nitro
Modules version is pinned during the pre-1.0 stabilization window, and automated
dependency churn would add noise before the first stable release. Revisit this
after the first stable publish.

Package `CHANGELOG.md` files are repo-only release notes and are deliberately
excluded from npm tarballs. The published artifacts keep runtime/build inputs
small while source control keeps the audit trail.
