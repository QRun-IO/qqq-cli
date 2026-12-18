# Release runbook

From "main is green" to "qqq X.Y.Z is published and installable everywhere". A release is one tag,
`v<CLI version>`, on the merge commit; Gitea CI (`.gitea/workflows/release.yaml`) does the rest. Nothing
publishes from a branch.

> **Since 2026-11-08** releases run on Gitea. The CircleCI/qqq-orb path (npm packages on a
> `v<client version>` tag, binaries on a GitHub release `cli-v<version>`, hand-made tap and bucket pull
> requests) is retired. Older releases (1.0.0 and before) stay on GitHub.

What ships:

| Artifact | Where | Made by |
|---|---|---|
| `qqq` binaries with the terminal UI, 5 targets (linux x64/arm64, darwin x64/arm64, windows x64), plus `SHA256SUMS` | Gitea release `v<version>` of `QRun-IO/qqq-cli` | `release.yaml`: Linux targets in the container, both darwin targets on the macOS runner, windows-x64 on the Windows runner |
| `@qrun-io/qqq-ui-api-client`, `qqq-core`, `qqq-ui-api-conformance`, `qqq-cli` | QRun-IO Gitea npm registry, `https://git.kof22.com/api/packages/QRun-IO/npm/` | `release.yaml` publish job |
| Homebrew formula `qqq` | `QRun-IO/homebrew-tap`, `Formula/qqq.rb` | pull request from `release.yaml` (final versions), merged by a human |
| Scoop manifest `qqq` | `QRun-IO/scoop-bucket`, `bucket/qqq.json` | pull request from `release.yaml` (final versions), merged by a human |

## 1. Versions

On a branch from `main`:

| File | Change |
|---|---|
| `packages/cli/package.json`, `packages/cli/src/version.ts` (`CLI_VERSION`) | the CLI version, e.g. `1.1.0-rc.1` or `1.1.0` |
| `packages/core/package.json`, `packages/conformance/package.json` | bump any package whose content changed |
| `packages/ui-api-client/package.json` | follows the UI API version of `openapi/qqq-v1.json` |
| workspace dependencies in `packages/cli` and `packages/core` | the same versions, exact |
| `CHANGELOG.md` | a `## [X.Y.Z] - <date>` entry that becomes the shared workflow's release notes |

Then `npm install` (refreshes `package-lock.json`), `npm run build` (refreshes the bundled changelog),
`npm run lint` (fails if any version disagrees) and
`node scripts/release.mjs` (the same gate CI runs; add `--skip-binaries` to save time). A final version
must pass the readiness gate (`npm run release -- --check`: parity, findings filed, CHANGELOG entry,
documented commands, all four packages final); a prerelease is not gated. Merge through a pull request.

Each package version is published once. The publish job skips a package whose exact version is already
in the registry (unchanged packages ride along), so bump every package whose content changed.

## 2. Tag

Confirm the [security assessment](security/best-practices.md), conformance results,
protected release tags, isolated runners and required hosted checks before signing.
Use the merged commit and verify the CLI version first.

```sh
git checkout main && git pull --ff-only
version=$(node -p 'require("./packages/cli/package.json").version')
git tag -s "v$version" -m "qqq $version" && git push origin "v$version"
```

The tag must match `packages/cli/package.json` or the release fails at once. A version with a `-` (`-rc.N`) is a
prerelease: npm dist-tag `next` for prerelease packages, a Gitea prerelease, and no tap or bucket update.

## 3. What CI does

1. **checks** reruns the [build and security gates](ci-lanes.md) on the protected version tag.
2. **linux** builds the Linux binaries and stages the npm tarballs. It validates a
   separate CycloneDX 1.6 inventory per package and an inventory of the combined
   npm and Bun graphs. The manifest digest comes from the builder before upload.
3. **macos** builds both Darwin targets. **windows** builds the Windows executable.
   Both build jobs stage unsigned files in the private draft and return their
   hashes. The [native signing workers](https://git.kof22.com/KofTwentyTwo/ci-workflows/src/commit/14a49f372a6da0ae13ef95d4c7cf07278b27bc5a/docs/release-native.md)
   verify those hashes, sign the files, check the results and remove temporary files.
4. **finalize** verifies the original manifest and the signed native hashes, then
   generates the Homebrew and Scoop files from the signed digests. It replaces
   the intermediate npm rollup with the complete set of published inventories.
   The final SHA256SUMS includes all five binaries, three new tarballs,
   their inventories and both packaging files.
5. **attest** signs provenance and SBOMs using the protected service. A separate
   publisher verifies the receipt, downloads and predicates before uploading
   unchanged tarballs to the QRun-IO Gitea npm registry. It checks registry
   downloads before making the draft public. No npm rebuild occurs.
6. **packaging** offers the verified files to the Homebrew tap and Scoop bucket
   for a stable version. The job token may lack cross-repository write access.
   A refused proposal leaves the signed release untouched.

The approved 1.5.0 npm set is qqq-ui-api-client 1.8.4, qqq-core 1.4.0 and
qqq-cli 1.5.0 in that order. Conformance 1.6.1 is already published.
Before any later release, reconcile the new versions against the registry,
the workflow package list, scripts/release-assets.mjs and the protected npm
policy. Existing versions are immutable. Map the channel files and all native
binaries to qqq-cli-{version}-native.cdx.json. Map each tarball to its own
.tgz.cdx.json file.

Linux musl artifacts are excluded because the glibc build container lacks the
OpenTUI musl native packages. The npm package provides the CLI on Alpine.

## 4. Homebrew and Scoop fallback

For a final version, verify qqq.rb and qqq.json against the signed manifest.
Propose qqq.rb as Formula/qqq.rb in QRun-IO/homebrew-tap and qqq.json as
bucket/qqq.json in QRun-IO/scoop-bucket. A maintainer reviews the checksums
and merges each PR. Never append files to a published release.

## 5. Signing prerequisites

Follow the [shared package verification procedure](https://git.kof22.com/KofTwentyTwo/ci-workflows/src/commit/14a49f372a6da0ae13ef95d4c7cf07278b27bc5a/docs/release-attest.md).
The npm packages can use the protected Cosign worker. The Windows worker needs timestamped Azure Artifact Signing. Both macOS
executables require Developer ID, accepted notarization and Gatekeeper
verification. Qualify these on the actual OS workers. Verify the signed
provenance and inventories using the independently published public key and
trust root before installing. Never substitute ad-hoc signing.

## 6. Smoke after publishing

Against a real server (`--server`), from clean machines or containers:

```sh
# curl installer (macOS, Linux)
curl -fsSL https://git.kof22.com/QRun-IO/qqq-cli/raw/branch/main/scripts/install.sh | sh -s -- --version 1.1.0
scripts/verify-binary.sh ~/.local/bin/qqq --server https://<server>

# Homebrew
brew install qrun-io/tap/qqq && brew test qrun-io/tap/qqq

# npm, Node 20+
echo "@qrun-io:registry=https://git.kof22.com/api/packages/QRun-IO/npm/" >> ~/.npmrc
npm install -g @qrun-io/qqq-cli@1.1.0 && scripts/verify-binary.sh qqq --cli-only --server https://<server>
```

```powershell
scoop bucket add qrun https://git.kof22.com/QRun-IO/scoop-bucket; scoop install qqq
pwsh scripts\verify-binary.ps1 -Binary (Get-Command qqq).Source -Server https://<server>
```

Users who added the tap or the bucket from GitHub re-add them from Gitea
(`brew tap qrun-io/tap https://git.kof22.com/QRun-IO/homebrew-tap`).

## When something goes wrong

- Stop publication and record the status of the draft, package versions and jobs before retrying.
- Treat a partial upload as a release incident. Keep existing versions immutable. Publish the fix under a new version and follow the shared recovery procedure.
- If a tap or bucket check fails, hold that PR. Users retain the previous version.
