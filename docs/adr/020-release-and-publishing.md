# ADR 020: Release and publishing

- Status: Accepted (plan decision D18, approved by the owner on 2026-11-08; Trusted Publishing
  chosen by the owner on 2026-11-04); the refinements below are to be reported to the owner for
  confirmation
- Date: 2026-12-15

## Context

The specification asks for a release workflow that publishes the VSIX to the Visual Studio
Marketplace and to Open VSX with the personal access tokens `VSCE_PAT` and `OVSX_PAT` as repository
secrets. Two things changed since it was written:

- Azure DevOps ends global personal access tokens on 2026-12-01, and a long-lived token with
  publish rights in a repository secret is the most valuable thing a workflow could leak.
- Both registries accept Trusted Publishing: the workflow exchanges the job's short-lived OIDC token
  for a publishing token. `@vscode/vsce` 4.1.0 does it with `vsce publish --oidc`; `ovsx` 1.3.0
  does it by itself when a CI system offers an ID token and no access token is given
  (`--trusted-publishing` forces it). The Marketplace checks a policy of the publisher (repository
  owner, repository, workflow file, environment); Open VSX registers trusted publishers per
  extension, which needs a first version.

The owner chose Trusted Publishing on 2026-11-04 and approved the plan with D18 on 2026-11-08. Phase
1 ends with release 0.1.0 as a pre-release; nothing is published without the owner's approval.

## Decision

**Package once, publish that VSIX.** `.github/workflows/release.yml` runs on `v*` tags. Its `ci`
job calls `.github/workflows/ci.yml` (`workflow_call` with the inputs `release-ref` and
`pre-release`), which runs every test and packages the VSIX once, with `--githubBranch <tag>` and,
for versions 0.x, `--pre-release`. The package job names the file `<name>-<version>.vsix` from
`package.json`, writes `SHA256SUMS`, logs the SHA-256 once and uploads both as one artifact, kept
for 35 days in release runs. Both publishes and the GitHub release use that file.

**Jobs of the release workflow:**

1. `check`: `scripts/release-check.mjs --tag <tag>` checks that the tag is `v<version>`, that
   `package.json`, `ENGINE_VERSION` and `engine/pyproject.toml` agree, and the `CHANGELOG.md`
   section of the version; then that the tagged commit is on `main`. Tags only on `main`.
2. `ci`: the reusable CI, as above.
3. `publish`, in the GitHub environment `release` with `id-token: write`: `sha256sum --check`, then
   `vsce publish --packagePath <vsix> --oidc --skip-duplicate --pre-release`, then
   `npx --yes ovsx@1.3.0 publish <vsix> --skip-duplicate`. `OVSX_PAT` exists as a secret of the
   environment only for the first Open VSX version; afterwards the trusted publisher replaces it.
   The publish steps stay in `release.yml` itself, so the OIDC token's `workflow_ref` names it.
4. `github-release`, with `contents: write`: `gh release create --prerelease --verify-tag` with the
   VSIX and `SHA256SUMS`.

A `workflow_dispatch` run is a dry run: it checks, tests and packages, and never publishes.

**The environment `release`** has the owner as required reviewer, "prevent self-review" off, no
admin bypass and the deployment tag rule `v*`. Approving its deployment is the owner's release
decision. Agents never push a `v*` tag, never publish and never change the environment
([docs/releasing.md](../releasing.md) has the owner's steps).

**Names and pins.** Names come from `package.json` (`node -p "require('./package.json').name"`).
Every action is pinned by commit SHA with its version in a comment, `actions/download-artifact` at
v8.0.2 (`9000827ccba6bdab643e8b6fd33ac0654aef8333`). ovsx is never a dependency (ADR 009); it runs
through `npx` at the exact version 1.3.0 in the publish job only.

**Gates that guard the release (WP27).** `test/repo/workflows.test.ts` checks the SHA pins,
minimal permissions per job, `id-token: write` on the publish job only, the environment, and that
no literal token appears; actionlint 1.7.12 lints both workflows in CI from its checksum-verified
release. The package job rejects tests, fixtures, source maps, bytecode and more than 2,000 files,
requires every expected file, checks the VSIX manifest's Identity and PreRelease property, compares
`elk.bundled.js` byte for byte with npm's, and reports the size against a budget of 12 MB. A CI job
checks the subjects of the commits of every push and pull request against Conventional Commits.

### Refinements of the approved plan (to be reported to the owner for confirmation)

1. **A second SHA-256 channel.** `ci.yml` reports the VSIX's SHA-256 as a workflow output; the
   publish and GitHub release jobs compare the downloaded file with it in addition to
   `sha256sum --check SHA256SUMS`, which only proves that the artifact arrived as uploaded.
2. **Permissions.** `release.yml`'s default is `permissions: {}` and every job names its own:
   `contents: read` for `check`, `ci` and `publish` (it checks out the lockfile), `id-token: write`
   on `publish` only, `contents: write` on `github-release` only. `ci.yml` keeps
   `contents: read`.
3. **Tools in the publish job.** vsce comes from the lockfile (`npm ci --ignore-scripts`; publishing
   needs no install script). ovsx runs with `NPM_CONFIG_IGNORE_SCRIPTS=true`. No cache is restored
   in a job that holds the OIDC token. An unset `OVSX_PAT` is empty, and ovsx then uses Trusted
   Publishing. ovsx ignores `--pre-release` for a packaged VSIX, so it is not passed; the VSIX
   carries the flag.
4. **The dry run** passes its branch as `release-ref`, so it packages like a tag run (README links
   at that branch, artifacts kept 35 days) and its VSIX can serve the manual checklist. It skips
   the tag and `main` checks; `CHANGELOG.md` must already have the dated section.
5. **Pre-release from the version.** `release-check.mjs` reports `pre-release=true` for versions
   0.x (the CHANGELOG's rule), and the workflow passes it on to packaging, `vsce publish` and
   `gh release create`. The package job checks that the PreRelease property is there exactly for
   a pre-release.
6. **The CHANGELOG rules** of `release-check.mjs`: a section `## [x.y.z] - YYYY-MM-DD` with a real
   date, the newest version section, only Keep a Changelog subsections (Added, Changed, Deprecated,
   Removed, Fixed, Security) in that order and each with entries, a link reference
   `[x.y.z]: …/releases/tag/vx.y.z` or `…/compare/v<previous>...vx.y.z`, a link reference for every
   section heading, `https` links only, and relative links that name files of the repository. Older
   version sections need a date too.
7. **The VSIX manifest check** also compares the engine and the extension kind with `package.json`
   and, once `package.json` names an icon, requires the icon in the manifest and the VSIX.
8. **The size budget** is 12,000,000 bytes for the VSIX file; above it the job warns (the plan says
   "reported"), and it also reports the unpacked size. 0.0.1 packs to 3.3 MB (11.4 MB unpacked).
9. **GitHub release.** It needs the publish job, so a release that is rejected or fails to publish
   gets none. Its title is the tag; its notes are the CHANGELOG section
   (`scripts/release-notes.mjs`, relative links made absolute at the tag, wrapped lines joined) with
   the SHA-256 of both files.
10. **One publish at a time.** The publish job is in the concurrency group `hearback-publish`
    without cancelling. The CI's group (`<workflow>-<ref>`) differs from it; GitHub compares group
    names case-insensitively, and a caller and its reusable workflow in one group would deadlock.
11. **Commit subjects** (`scripts/check-commits.mjs`): the types of
    `@commitlint/config-conventional` (build, chore, ci, docs, feat, fix, perf, refactor, revert,
    style, test) with an optional lower-case scope and `!`; merge commits with `merge: …` or with
    the subject git or GitHub gives them (`Merge branch …`, `Merge pull request #…`), which also
    lets the history of Phases 0 and 1 pass; git's `Revert "…"`; root commits are skipped;
    `fixup!`, `squash!` and `amend!` fail. A push checks `before..after`, a new branch the commits
    no other branch has, a pull request `base..head`; release and dry runs check none.
12. **The accessibility job** (D-M4-9) runs `npm run check:a11y` with the runner's Google Chrome
    through `HEARBACK_CHROMIUM`, so the job downloads no browser; the screenshots and `report.txt`
    are uploaded also when the check fails.
13. **More repository tests** of WP27: `purity.test.ts` partitions `src/` exactly into pure modules
    and adapters by following runtime imports (type-only imports do not count);
    `noNetwork.test.ts` also covers the webview, where the page's fetch of its own worker scripts is
    the one documented use (ADR 008, ADR 018), and requires the runtime dependencies to be the ones
    the ADRs name; `bidi.test.ts` rejects raw bidirectional controls in the repository's text files
    (four unit tests still hold one each as input and are listed until they use escapes).

## Consequences

- No long-lived Marketplace token exists. The Open VSX token exists for one release and is then
  deleted; until then it is readable only by jobs in the environment `release`, after the owner's
  approval.
- What the owner tests from the release run's artifact is byte for byte what both registries and
  the GitHub release receive.
- The Marketplace policy names the repository, `release.yml` and the environment. Renaming the
  repository (ADR 010) or the workflow file needs a new policy, at both registries.
- Re-running a failed publish is safe: `--skip-duplicate` skips a version that is already there.
- A tag that is not on `main`, a version mismatch or a CHANGELOG without the dated section stops
  the release before anything is built.
- Every push now also runs actionlint, the commit-subject check, the combined coverage gate, the
  accessibility check and Restricted Mode on macOS; the CI run of a release takes about as long as
  a normal one.

## Alternatives considered

- **`VSCE_PAT` and `OVSX_PAT` as the specification says:** global Azure DevOps tokens end on
  2026-12-01, and both would be long-lived publish secrets.
- **Manual uploads only:** no reproducible link between the tested and the published file; they
  stay the fallback ([docs/releasing.md](../releasing.md)).
- **Packaging again in the publish job:** the published bytes would not be the tested ones.
- **ovsx as a devDependency:** EPL-2.0 tooling for one job (ADR 009); `npx` at an exact version is
  enough.
- **Build attestations:** not in 0.1.0 (plan, open question on release mechanics).
- **Publishing from `ci.yml`:** the OIDC token's `workflow_ref` would name `ci.yml`, which every
  push runs.
