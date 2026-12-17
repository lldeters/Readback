# ADR 020: Release and publishing

- Status: Accepted (plan decision D18, approved by the owner on 2026-11-08; Trusted Publishing
  chosen by the owner on 2026-11-04); refinements 1 to 19 below were confirmed by the owner on
  2026-12-15, refinement 20 and the decisions of the performance step after milestone 6 on
  2026-12-16
- Date: 2026-12-15

## Context

The specification asks for a release workflow that publishes the VSIX to the Visual Studio
Marketplace and to Open VSX with the personal access tokens `VSCE_PAT` and `OVSX_PAT` as repository
secrets. Two things changed since it was written:

- Azure DevOps ends global personal access tokens on 2026-12-01, and a long-lived token with
  publish rights in a repository secret is the most valuable thing a workflow could leak.
- Both registries accept Trusted Publishing: the workflow exchanges the job's short-lived OIDC token
  for a publishing token. `@vscode/vsce` 4.1.1 does it with `vsce publish --oidc`; `ovsx` 1.3.0
  does it by itself when a CI system offers an ID token and no access token is given
  (`--trusted-publishing` forces it). The Marketplace checks a policy of the publisher; Open VSX
  registers trusted publishers per extension, which needs a first version. vsce's `out/oidc.js`
  sends only the token and the publisher's name, and the Marketplace checks the token against the
  publisher's policy on its server. The policy form on the publisher's Trusted Publishing page
  (seen by the owner on 2026-12-17, [docs/releasing.md](../releasing.md), setup step 4) has a
  policy name, the provider (GitHub Actions is the only one it offers), the repository owner, the
  repository (its name without the owner) and the workflow (the file name under
  `.github/workflows`), all three required, and an optional environment that restricts publishing
  to that GitHub Actions environment. Hearback's policy names `lldeters`, `Readback`,
  `release.yml` and the environment `release`. At Open VSX the environment is optional too
  (ovsx's README: "only needed if the trusted publisher pins an environment").

The owner chose Trusted Publishing on 2026-11-04 and approved the plan with D18 on 2026-11-08. Phase
1 ends with release 0.1.0 as a pre-release; nothing is published without the owner's approval.

### The tools, as checked on 2026-12-15

Every option the release workflow uses was checked against the tool itself (CLAUDE.md, rule 3):

- **`@vscode/vsce` 4.1.0**, then the version in `package-lock.json`: `vsce publish --help`,
  `vsce package --help`, its README ("Trusted publishing") and `out/publish.js` and `out/oidc.js`.
  Version 4.1.1 replaced it on 2026-12-17: its `out/` folder is byte-identical to 4.1.0's, so the
  findings below hold for it, and its `package.json` raises `@vscode/vsce-sign` to ^2.1.1.
  vsce-sign 2.1.1's `postinstall` is byte-identical to 2.1.0's, but it now copies the native binary
  of the platform packages 2.0.8 (were 2.0.6; the linux-x64 binary differs), so the `allowScripts`
  entry approves that binary. Neither `vsce package` nor `publish --packagePath` runs it without
  signature options (`--sign-tool`, `--manifestPath`, `--signaturePath`).
  - `--oidc` works on GitHub Actions only. It requests an ID token for the audience
    `marketplace.visualstudio.com` (the job needs `id-token: write`), exchanges it together with
    the publisher's name for a Marketplace session token valid for up to 15 minutes, and never
    falls back to a personal access token. It refuses `--pat` and `--azure-credential`, and
    `VSCE_PAT` is ignored with it.
  - `--packagePath` (`-i`) publishes the given VSIX as it is, without packaging and without
    `vscode:prepublish`; it refuses a version argument and `--target`.
  - With `--packagePath`, `--pre-release` marks nothing: vsce refuses a VSIX that lacks the
    PreRelease property, so the flag checks that the tested VSIX is a pre-release.
  - `--skip-duplicate` succeeds when the gallery already lists the version or answers 409.
  - A version with a pre-release suffix (`0.1.0-rc.1`) is refused; pre-releases are marked, not
    suffixed.
  - `vsce package --githubBranch <ref>` points the README's relative links and images at that ref:
    packaged here with `--pre-release --githubBranch v0.0.1`, the README links to
    `…/blob/v0.0.1/…`, and `release-check.mjs --vsix-manifest` finds the PreRelease property.
  - Publishing a packaged VSIX needs no install script: the `postinstall` of `@vscode/vsce-sign`
    only installs the signing tool, which `publish --packagePath` uses only with signature options.
- **`ovsx` 1.3.0**: the npm package (EPL-2.0, integrity
  `sha512-U5B1YCo+6knEipsEF9O+iO+uwK+vTm8qNQyvc5zzE/2P6Zfzjhw4Xj4UJ7WZ1aU/kVGI70FuUWxv/GVXK5JmXw==`)
  unpacked and read, not run: its README and `lib/main.js`, `publish.js`, `util.js`, `oidc.js` and
  `trusted-publishing.js`.
  - `ovsx publish <file.vsix>` publishes a packaged VSIX as it is. `--pre-release` is ignored for
    it with a warning; the registry reads the PreRelease property from the VSIX.
  - The access token comes from `--pat`, else from `OVSX_PAT`, and always takes precedence; an
    empty `OVSX_PAT` counts as none. Without a token, ovsx uses Trusted Publishing whenever GitHub
    Actions offers an ID token (`id-token: write`); `--trusted-publishing` or
    `OVSX_TRUSTED_PUBLISHING=true` would require it. The audience is the registry's URL,
    `https://open-vsx.org`, and a refused exchange points to the trusted publishers registered for
    `lldeters.hearback` at `/user-settings/trusted-publishers`.
  - `--skip-duplicate` succeeds when the registry answers that the version "is already published".
    A failed publish exits with code 1.
  - It needs Node.js 22 or newer (the workflow uses `.nvmrc`'s 24). npx resolves its dependencies
    at run time from caret ranges (`@vscode/vsce` ^4.0.0, `commander`, `@inquirer/prompts`,
    `cross-keychain`, `semver`, `yauzl-promise`, `is-ci`); no lockfile pins them. Resolved on
    2026-12-15 they were 195 packages, among them `@vscode/vsce` 4.1.1, which `package-lock.json`
    has had since 2026-12-17; `@vscode/vsce-sign` is the one with an install script.
- **`gh release create`** (gh 2.89.0 here; the runner brings its own): `--verify-tag` aborts when
  the tag does not exist on GitHub; `--prerelease`, `--title` and `--notes-file` as used. With
  files to attach, gh creates a draft, uploads them and then publishes it, so a failed upload
  leaves a draft.
- **actionlint 1.7.12** (the checksum-verified release) with ShellCheck 0.10.0 reports nothing for
  either workflow.
- **GitHub's REST API** for the environment check (refinement 20): the OpenAPI description in
  `github/rest-api-description` (`descriptions/api.github.com`, version 1.1.4) and the permission
  tables of `github/docs` (`src/github-apps/data/fpt-2022-11-28`), read on 2026-12-15.
  - `GET /repos/{owner}/{repo}/environments/{environment_name}`, the name URL-encoded, answers an
    `environment`. Its `protection_rules` hold `wait_timer`, `branch_policy` and
    `required_reviewers` rules; the last has `reviewers`, each a `type` (`User` or `Team`) and a
    `reviewer`. Its `deployment_branch_policy` is `{protected_branches, custom_branch_policies}`,
    two required booleans of which exactly one is true (the description says so of each), or null
    when every branch may deploy. The description documents no field for the administrator
    bypass, but client libraries read `can_admins_bypass` from this answer: google/go-github's
    `Environment` has it, and its test of `GetEnvironment` answers `"can_admins_bypass": false`;
    GitHub's Terraform provider sets its `can_admins_bypass` from that call (both read on
    2026-12-16). The description lists only the answer 200; the check names a 404 as a missing
    environment and fails on every status but 200.
  - `GET /repos/{owner}/{repo}/environments/{environment_name}/deployment-branch-policies`
    answers `{total_count, branch_policies}`, at most 100 per page (`per_page`, `page`); each
    policy has `id`, `node_id`, `name` and `type` (`branch` or `tag`), and the description does
    not mark `type` as required.
  - Both endpoints need the repository permission Actions (read) for a GitHub App's installation
    token, which the job's `GITHUB_TOKEN` is; the description says "Anyone with read access to
    the repository can use this endpoint".
  - The shapes are the description's; the first dry run compares them with a live answer
    ([docs/releasing.md](../releasing.md), Before each release, step 8).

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
2. `environments`, beside it, with `actions: read`: `scripts/check-environments.mjs` stops a tag
   run unless both environments exist and are protected (refinement 20).
3. `ci`: the reusable CI, as above.
4. `publish-marketplace`, in the GitHub environment `release` with `id-token: write`:
   `sha256sum --check`, then
   `vsce publish --packagePath <vsix> --oidc --skip-duplicate --pre-release`.
5. `publish-openvsx`, after it, in the GitHub environment `release-openvsx` with `id-token: write`:
   `sha256sum --check`, then `npx --yes ovsx@1.3.0 publish <vsix> --skip-duplicate`. `OVSX_PAT`
   exists as a secret of `release-openvsx` only for the first Open VSX version; afterwards the
   trusted publisher replaces it.
6. `github-release`, after both, with `contents: write`:
   `gh release create --prerelease --verify-tag` with the VSIX and `SHA256SUMS`.

The publish steps stay in `release.yml` itself, so the OIDC token's `workflow_ref` names it.

A `workflow_dispatch` run is a dry run: it checks, tests and packages, and never publishes.

**The environments `release` and `release-openvsx`** each have the owner as required reviewer,
"prevent self-review" off, no admin bypass and the deployment tag rule `v*` as their only deployment
rule. The Marketplace's trusted publishing policy names `release`, Open VSX's trusted publisher
names `release-openvsx` (owner decision of 2026-12-15, refinement 18). Approving their deployments
is the owner's release decision. Agents never push a `v*` tag, never publish and never change the
environments ([docs/releasing.md](../releasing.md) has the owner's steps).

**Names and pins.** Names come from `package.json` (`node -p "require('./package.json').name"`).
Every action is pinned by commit SHA with its version in a comment, `actions/download-artifact` at
v8.0.2 (`9000827ccba6bdab643e8b6fd33ac0654aef8333`). ovsx is never a dependency (ADR 009); it runs
through `npx` at the exact version 1.3.0 in the Open VSX job only.

**Gates that guard the release (WP27).** `test/repo/workflows.test.ts` checks the SHA pins, minimal
permissions per job, `id-token: write` on the two publish jobs only, their environments, `OVSX_PAT`
only in the Open VSX job, and that no literal token appears; actionlint 1.7.12 lints both workflows
in CI from its checksum-verified release. The package job rejects tests, fixtures, source maps,
bytecode and more than 2,000 files, requires every expected file, checks the VSIX manifest's
Identity and PreRelease property, compares `elk.bundled.js` byte for byte with npm's, and reports
the size against a budget of 12 MB. A CI job checks the subjects of the commits of every push and
pull request against Conventional Commits.

### Refinements of the approved plan (confirmed by the owner on 2026-12-15 and 2026-12-16)

1. **A second SHA-256 channel.** `ci.yml` reports the VSIX's SHA-256 as a workflow output; both
   publish jobs and the GitHub release job compare the downloaded file with it in addition to
   `sha256sum --check SHA256SUMS`, which only proves that the artifact arrived as uploaded.
2. **Permissions.** `release.yml`'s default is `permissions: {}` and every job names its own:
   `contents: read` for `check`, `ci` and both publish jobs (they check out the lockfile and
   `.nvmrc`), `id-token: write` on `publish-marketplace` and `publish-openvsx` only,
   `contents: write` on `github-release` only, and `actions: read` with `contents: read` on
   `environments` only (refinement 20). `ci.yml` keeps `contents: read`.
3. **Tools in the publish jobs.** In `publish-marketplace`, vsce comes from the lockfile
   (`npm ci --ignore-scripts`; publishing needs no install script) and runs as `npx --no -- vsce`,
   which never downloads a package (without `--no`, npx in CI would fetch a missing one, such as the
   old unscoped `vsce`); the package job uses `npx --no --` too. The `--` ends npx's own options:
   npx takes the word after `--no` for the option's value, so `npx --no vsce --version` prints npm's
   version (checked with npm 11.21.3). ovsx runs only in `publish-openvsx`, which installs nothing
   from the lockfile, with `NPM_CONFIG_IGNORE_SCRIPTS=true`. No cache is restored in a job that
   holds the OIDC token, a secret or `contents: write`: no `cache` input, and
   `package-manager-cache: false` on every `setup-node` of `release.yml`, which setup-node 7.2.0
   would otherwise turn on by itself once `package.json` names npm as its `packageManager`. Those
   jobs use only `actions/checkout`, `actions/setup-node` and `actions/download-artifact`. An unset
   `OVSX_PAT` is empty, and ovsx then uses Trusted Publishing; when it is set, the step says so in a
   notice. ovsx ignores `--pre-release` for a packaged VSIX, so it is not passed; the VSIX carries
   the flag.
4. **The dry run** passes its branch as `release-ref`, so it packages like a tag run (README links
   at that branch, artifacts kept 35 days) and its VSIX serves a first look; the manual checklist
   uses the tag run's VSIX, which is the file both registries receive (the dry run's README links
   point at the branch, so its bytes differ). It skips the tag and `main` checks;
   `CHANGELOG.md` must already have the dated section.
5. **Pre-release from the version.** `release-check.mjs` reports `pre-release=true` for versions
   0.x (the CHANGELOG's rule), and the workflow passes it on to packaging, `vsce publish` and
   `gh release create`. The package job checks that the PreRelease property is there exactly for
   a pre-release.
6. **The CHANGELOG rules** of `release-check.mjs`: a section `## [x.y.z] - YYYY-MM-DD` with a real
   date, the newest version section, only Keep a Changelog subsections (Added, Changed, Deprecated,
   Removed, Fixed, Security) in that order and each with entries, a link reference
   `[x.y.z]: …/releases/tag/vx.y.z` or `…/compare/v<previous>...vx.y.z`, a link reference for every
   section heading, `https` links only, and relative links that name files inside the repository.
   Older version sections need a date too. The version is `major.minor.patch` without leading zeros.
   `## [Unreleased]` holds no entries at release time (its heading may stay, empty, and so may
   empty subsection headings and comments): `changelog.test.ts` counts its entries toward the
   commands and settings the sections must name, and they would ship without a section.
7. **The VSIX manifest check** also compares the engine and the extension kind with `package.json`
   and requires the icon it names, `media/icon.png` (approved by the owner on 2026-12-15), in the
   manifest and the VSIX. **The icon is a release gate**, not a gate of every CI run:
   `release-check.mjs` stops a tag run and a dry run unless `package.json` names a PNG in the
   repository of at least 128 by 128 pixels (read from its IHDR chunk). The package job expects
   every file of `media/` and names no icon file itself, so a branch without the icon still
   packages.
8. **The size budget** is 12,000,000 bytes for the VSIX file; above it the job warns (the plan says
   "reported"), and it also reports the unpacked size. 0.0.1 packs to 3.3 MB (11.4 MB unpacked).
9. **GitHub release.** It needs both publish jobs, so a release that is rejected or fails to
   publish at either registry gets none. Its title is the tag; its notes are the CHANGELOG section
   (`scripts/release-notes.mjs`, relative links made absolute at the tag, images through `raw/`,
   wrapped lines joined) with the VSIX's SHA-256 from SHA256SUMS.
10. **One publish at a time.** Both publish jobs are in the concurrency group `hearback-publish`
    without cancelling; within a run the Open VSX job waits for the Marketplace job anyway. The CI's
    group (`<workflow>-<ref>`) differs from it; GitHub compares group names case-insensitively, and
    a caller and its reusable workflow in one group would deadlock.
11. **Commit subjects** (`scripts/check-commits.mjs`): the types of
    `@commitlint/config-conventional` (build, chore, ci, docs, feat, fix, perf, refactor, revert,
    style, test) with an optional lower-case scope and `!`; merge commits with `merge: …` or with
    the subject git or GitHub gives them (`Merge branch …`, `Merge pull request #…`), which also
    lets the history of Phases 0 and 1 pass; git's `Revert "…"` and `Reapply "…"` (git 2.43 and
    newer, when a revert is reverted); root commits are skipped;
    `fixup!`, `squash!` and `amend!` fail. A push checks `before..after`, a new branch the commits
    no other branch has, a pull request `base..head`; release and dry runs check none.
12. **The accessibility job** (D-M4-9) runs `npm run check:a11y` with the runner's Google Chrome
    through `HEARBACK_CHROMIUM`, so the job downloads no browser; the screenshots and `report.txt`
    are uploaded also when the check fails.
13. **More repository tests** of WP27: `purity.test.ts` partitions `src/` exactly into pure modules
    and adapters by following runtime imports (type-only imports do not count); `noNetwork.test.ts`
    also covers the webview, where the page's fetch of its own worker scripts is the one documented
    use (ADR 008, ADR 018), and requires the runtime dependencies to be the ones the ADRs name;
    `bidi.test.ts` rejects raw bidirectional controls in the repository's text files without
    exception (merged with milestone 6's guard, which also requires its set to be the one
    `src/shared/text.ts` escapes; the unit tests write their inputs as escapes). `workflows.test.ts`
    also rejects expressions inside `run:` scripts (they reach scripts only through `env`),
    `continue-on-error`, other actions or a cache in the jobs that can publish or write, each
    registry's tool outside its own job, `OVSX_PAT` outside the Open VSX step, any `npx` but
    `npx --no --` and `npx --yes ovsx@1.3.0`, any install in the release but
    `npm ci --ignore-scripts`, and any change to the tag-on-`main` step; it runs the release steps
    that decide what is published under `bash -e`. `dependabot.test.ts` checks the Dependabot
    configuration of D-M3-6 (npm, pip in `engine/`, the actions; prefixes `build` and `ci` with
    their scope, whose subjects the commit check accepts; the vendored engine packages ignored, and
    `actions/download-artifact`, whose pin the plan approved, as well; and the npm packages that
    move together, Vitest with its coverage provider and React with its types, in groups of their
    own that the group of the other minor and patch updates leaves out). The combined coverage gate
    relies on one coverage data schema: `requirements-dev.txt` pins `coverage` per interpreter
    (owner decision of 2026-12-15), 7.16.2 for Python 3.10 (7.17 and newer need 3.11) and 7.18.0 for
    3.11 and newer, both with data schema 7; the two pins change together, by hand, and Dependabot
    leaves `coverage` alone.
14. **The release notes before the approval.** The `check` job writes the GitHub release's body
    (`scripts/release-notes.mjs`) to its job summary, so the owner reads it before approving the
    deployment; a dry run shows it too.
15. **Steps that fail on their own.** Both workflows run their steps with `shell: bash`
    (`bash -eo pipefail`), but the steps that decide what is published do not rely on it: the
    check step stores `release-check.mjs`'s output before it writes `$GITHUB_OUTPUT` and exits with
    the check's code (piped into `tee` under GitHub's default `bash -e`, a failed check passed with
    empty outputs, and a 0.x version would have been packaged and published as no pre-release), and
    both publish jobs and the GitHub release job start by requiring a pre-release output of exactly
    `true` or `false`.
16. **Release tags and `main`.** The plan makes the tag ruleset optional; the owner made both
    rulesets mandatory on 2026-12-15. The check that the tag is on `main` runs from the tagged
    commit's own `release.yml`, so it does not stop someone with write access who tags a branch
    commit with a changed workflow; only the rulesets and the owner's approval do.
    [docs/releasing.md](../releasing.md) therefore requires, before the first tag, a ruleset for
    `refs/tags/v*` (creation, update and deletion restricted, only the owner may bypass) and one for
    `main` (no force push, no deletion, pull requests required), and asks the owner to check,
    before approving, that the tag is one they pushed and that the check job's tag-on-`main` step
    passed for the expected commit.
17. **ADR 010 amended.** The VSIX that CI builds is named `<name>-<version>.vsix` (plan, WP27), no
    longer `hearback.vsix` as [ADR 010](010-product-name.md) says; ADR 010's status line and a note
    in its text point here.
18. **Open VSX in its own job and environment** (owner decision of 2026-12-15, option (b)). D18's
    single publish job ran ovsx, and the packages npx resolves for it, next to the Marketplace's
    OIDC exchange. The job is split: `publish-marketplace` in the environment `release`, then
    `publish-openvsx` in the environment `release-openvsx`, each with `id-token: write`, the
    pre-release check, both SHA-256 checks, no cache and the concurrency group; the GitHub release
    needs both. The Marketplace's policy keeps the environment `release`, so it refuses a token
    minted in the Open VSX job, and `OVSX_PAT` is read only from `release-openvsx`. A release
    keeps two approvals (owner decision of 2026-12-15, D-M7-a): `publish-openvsx` keeps
    `needs: publish-marketplace`, so its deployment waits only once the Marketplace job has
    published, and Open VSX never receives a version that the Marketplace refused.
19. **The marketplace texts of 0.1.0** (owner decisions of 2026-12-15). The description, in
    English and German, and the keywords name Python only; SQL, dbt and data lineage come with
    Phase 2, and their words with them. The categories stay Visualization, Data Science and Other:
    the owner keeps Data Science for 0.1.0 (D-M7-c). `test/repo/manifest.test.ts` pins the
    description, the keywords and the categories.
20. **A fail-closed check of the environments** (owner decision of 2026-12-15, D-M7-b). The job
    `environments` runs beside `check` in every run of `release.yml`, and both publish jobs need it.
    The owner's answer put the check into the `check` job; a job of its own keeps `actions: read`
    out of `check`, and an environment problem or an API error holds back neither the tests nor the
    packaging: `ci` runs meanwhile, and "Re-run failed jobs" then runs only `environments` and the
    publish jobs, with the VSIX already packaged, where a failed `check` would have skipped the
    whole CI. `scripts/check-environments.mjs` reads `release` and `release-openvsx` through the
    REST API with the job's token and wants each to exist (a 404 fails), to have a
    `required_reviewers` rule with at least one reviewer, and to admit deployments only through
    custom policies (`custom_branch_policies` true and `protected_branches` false), and of those
    only through the policy `v*` of the type `tag`: any other branch or tag policy fails too, since
    it would let other refs request an environment whose OIDC token a registry's trusted publishing
    accepts. Every other answer fails as well: another HTTP status, a network error or timeout, an
    answer of another shape, a missing token. A tag run fails on a problem, so no publish job
    starts; the dry run reports the problems as warnings and passes, and the step's first line says
    which run it checks; any event but `workflow_dispatch` counts as a tag run. Both endpoints need
    `actions: read`, which this job alone has, next to `contents: read` for its checkout; it uses
    only `actions/checkout` and `actions/setup-node`, reads no secret and runs no third-party
    action. `workflows.test.ts` checks the job, its needs, the scoped permission and both modes of
    the step, and `releaseScripts.test.ts` drives the script through a fake API. It also reads
    `can_admins_bypass`: `true` is a problem, since the setup turns the administrator bypass off,
    and an answer without a boolean there gets a warning on every run, which never fails a run and
    leaves the setting to the owner; the first dry run shows which answer GitHub gives. The owner's
    answer stops a tag run unless the reviewer rule and the tag policy `v*` exist. Three departures
    from it were confirmed by the owner on 2026-12-16, who keeps the check as strict as built: the
    check runs in a job of its own, `environments`, rather than in `check` (for the reasons above),
    and it also stops on any other policy and on `can_admins_bypass` `true`, neither of which the
    setup in [docs/releasing.md](../releasing.md) has.

### The performance step after milestone 6

WP27's performance gates that needed the finished views ran in the performance step of milestone 7
(2026-12-16). P1-129, the VS Code part of P1-131 and P1-159 are covered; P1-130's gate is in place,
and after its budget proved tight on Python 3.10, the engine was made faster (below), with which the
gate passes locally on 3.10 and 3.15; its evidence on CI's runners, and P1-002, need the two new
jobs green as well. The step measured on the 4-vCPU development sandbox after a container restart,
with no other test runs on the machine: its measuring runs started at a 1-minute load average under
0.4 and its P1-159 demonstrations under 0.7, and VS Code itself raised the load to 1.5 to 3.4 during
its runs. The review of the step and its fix round measured again while other test runs shared the
machine, at loads of 0.5 to 3.6 and 1.5 to 3.8.

- **Engine** (P1-130): `engine/tests/perf/test_analysis_budget.py` sends the real engine process,
  started as the extension starts it, the class anatomy with its overlays and the edited text as the
  dirty document's overlay, plus `diff/compare` against the base, each request with a comment of its
  own and Jedi off, and checks that the methods carry their metrics, side effects and exceptions.
  After 3 warm-ups it takes the median of 15 runs against the budget of 300 ms, in up to three
  rounds, the first within the budget ending them; the budget gates on Linux and is only reported
  elsewhere. That is the method of the plan's perf job (a gate on ubuntu-latest, a report on
  windows-latest, up to 3 rounds). The step's first version took one round, on Ubuntu only, without
  recording that as a departure from the plan; its fix round brought the gate in line with the plan.
  The runs before the fix round took one round each.

  On Python 3.15 the step's three runs measured 182 to 247 ms (class anatomy 125 to 168 ms,
  `diff/compare` 57 to 83 ms), the review's two 234 ms at a load of 0.75 and 197 ms at 2.9, and the
  fix round's one 193 ms. On 3.10 the step's five runs measured 248, 326, 327, 288 and 290 ms (176
  to 233 and 69 to 97 ms), so the gate failed twice, and its P1-159 run measured 343 ms. The
  review's eight runs measured 301, 328, 321, 319, 316 and 320 ms, which failed, and 264 and 266 ms,
  which passed; three of them in a row measured 319, 316 and 320 ms, so the plan's three rounds
  alone would not have passed there. Without the report-only request below, three runs measured 350,
  297 and 304 ms, so that request does not slow the gated ones. In the fix round, with the rounds
  and at loads of 1.9 to 3.4, four runs passed in their first round (246, 256, 262 and 287 ms) and
  one failed all three (329, 324 and 307 ms). Before the container restart, with other test runs on
  the machine, the step had measured 208 ms on 3.10 at a load of 1.4 (and 238 ms in a run whose log
  is gone) and 150 ms on 3.15. The engine code did not change between these runs, and a plain Python
  loop took 358 to 631 ms from one call to the next, so the sandbox's single-thread speed varies
  more than its load average shows.

  A profile on 3.10 puts 24 % of the time in `changes.own_digest`, which digests the symbols of both
  versions again with every `diff/compare`, 9 % in building both versions' modules again, and 37 %
  in the facts that the class anatomy collects for each method. `release.yml` calls `ci.yml` and its
  publishing jobs need it, so a red 3.10 leg blocks a release. The step left four ways to go on:

  - (a) Leave the budget to CI's runners. That needs a measurement on ubuntu-latest and so a push,
    which is the owner's step.

  - (b) Make the engine faster: cache the base version's module and its `own_digest` results by the
    SHA-256 of the base text, which does not change between requests (about a sixth of the time by
    the profile), and reuse the facts of methods whose text did not change. By the profile's
    estimate, only this option would have passed the review's and the fix round's failing runs here.

  - (c) Sample otherwise. The plan's up to three rounds are implemented since the fix round, and on
    their own they would not have passed those runs: the review's three runs in a row and the fix
    round's three rounds were all over 300 ms.

  - (d) Only report the budget on 3.10 until (a) or (b) settles it, a departure from the plan's
    "median under 300 ms on 3.10 and 3.15" that needs the owner's OK.

  Decided on 2026-12-16 and confirmed by the owner on 2026-12-16:

  - Option (b): the engine is made faster, and the budget and what the gate measures stay as they
    were.
  - `BaseModules` (below) holds at most 1 Mi code points of base text, half of the 2 Mi it was
    written with.
  - Python's garbage collector keeps the settings Python gives it (below).
  - The budget covers what P1-130 names, the class anatomy with its overlays plus `diff/compare`;
    the class anatomy compared with a base stays a report (below).

  Option (b) is implemented without reusing the facts of methods whose text did not change: those
  facts come from the edited text, which P1-130 has the engine analyze anew, and the gate gives
  every request a comment of its own for exactly that. Between requests the engine now also keeps
  what it derives from the base text, which an edit of the working text does not change, as the
  parse cache already did for the base's parse: `diff/compare` keeps the base module with the
  digests and own lines of its symbols (`BaseModules`, [ADR 016](016-change-detection.md)), keyed by
  the folder, the base path, the module name, the SHA-256 of the base text and the engine version,
  at most 32 modules and 1 Mi code points of base text, each entry stored once its module is
  complete. The map was written with 2 Mi and then halved, since a full map of 1 Mi
  already holds about 52 MiB on 3.10 and 64 MiB on 3.15 of code like the perf fixture's and about
  106 and 145 MiB of dense arithmetic code (`tracemalloc`, ADR 016). The edited text misses every
  cache: each request parses, builds, digests and analyzes it anew, and whatever the engine keeps of
  it (its parse, its workspace summary, Jedi's answers for its calls, a compared view's
  `FileRecord`) is keyed by or checked against its SHA-256, which the next edit changes, so the gate
  measures what P1-130 names. The other changes make that work itself cheaper, with the same results
  (the snapshots and shared examples are unchanged): `own_digest` hashes its tokens joined, in one
  pass; a function's code is walked once per request for its facts, calls, side effects and
  exceptions rather than four times, with one map of parents rather than two (`Module.code()`,
  `Module.parents()`); complexity and nesting take one walk; only the nodes that bind names are
  asked for them; a node's children come as a list (`symbols.child_nodes()`); and before Python
  3.12, whose `tokenize` is Python code, the code lines of a text that parses come from a scan of
  its strings and comments, which found the same lines as `tokenize` in 3,139 files of 3.10's
  library, the vendored packages and the engine. A text with a line that holds only a line
  continuation is still tokenized: `tokenize` before 3.12 can stop in it with an `IndentationError`
  although the text parses, and the code lines then come from a line heuristic, which the scan does
  not reproduce. With that, a fuzz of 13,814 texts (3,488 of them with lone continuations, comment
  lines and form feeds inserted at random) found the same lines as e0d4ff1 in each.

  Measured against e0d4ff1 in the sandbox, the old and the new engine interleaved (old, new, old,
  ...), five pairs per Python version, the gate's runs started at a 1-minute load average of 0.88 to
  1.00 and the in-process ones below at 1.00 to 1.08, about one CPU busy with the measured runs
  themselves. The gate's first round, the median of its 15 runs of the two gated requests, and each
  request's median in that round, in ms:

  | Python | Gated, e0d4ff1 → now                              | Ratio per pair (median)             | Class anatomy | `diff/compare` | With a base (report only) |
  | ------ | ------------------------------------------------- | ----------------------------------- | ------------- | -------------- | ------------------------- |
  | 3.10   | 269, 274, 304, 301, 405 → 187, 210, 208, 212, 198 | 0.69, 0.77, 0.68, 0.70, 0.49 (0.69) | 210 → 155     | 88 → 45        | 515 → 332                 |
  | 3.15   | 231, 216, 224, 222, 209 → 153, 141, 152, 135, 125 | 0.67, 0.65, 0.68, 0.61, 0.60 (0.65) | 148 → 107     | 75 → 34        | 342 → 245                 |

  The last three columns give the medians of the five pairs. On 3.10, e0d4ff1 passed in its first
  round twice, needed a second round once and a third once, and failed all three rounds once (405,
  319 and 322 ms); the new engine passed every run in its first round, at 187 to 212 ms. In-process,
  without the sandbox and the pipes (the same requests and checks, five pairs each), the gated
  medians were 259 to 288 ms before and 188 to 234 ms after on 3.10 (median ratio 0.73), 177 to 191
  and 109 to 139 ms on 3.15 (0.65), and the class anatomy with a base 399 to 468 and 269 to 315 ms
  on 3.10, 254 to 305 and 187 to 255 ms on 3.15. A profile of the 15 gated runs on 3.10 counted 29.5
  million function calls before and 13.8 million after. These are A/B numbers of a sandbox whose
  single-thread speed varies.

  The result: option (b) is implemented. The engine keeps each base text's module with the digests
  and own lines of its symbols between requests (`BaseModules`, at most 32 entries and 1 Mi code
  points), so a `diff/compare` while the user edits builds and digests only the working text. Each
  request also does less for the same results: `own_digest` in one pass, one walk per function and
  one for complexity and nesting, names asked only of nodes that bind them, children as lists, and
  code lines without `tokenize` before 3.12. The A/B numbers before the merge are the table above. A
  quiet run after the integration (71e7411, 2026-12-16, no other test run on the machine, each run
  started at a 1-minute load average under 0.5) ran `npm run test:engine:perf` three times per
  version, and every run passed in its first round, with medians of 198.1, 189.1 and 158.0 ms on
  3.10 (load 0.19, 0.37 and 0.22 at the start, 0.23, 0.46 and 0.34 after the round) and 120.7,
  125.2 and 120.9 ms on 3.15 (load 0.45, 0.22 and 0.23; 0.49, 0.34 and 0.29). The class anatomy
  took 119 to 159 ms and `diff/compare` 36 to 43 ms on 3.10, 87 to 93 and 28 to 33 ms on 3.15. So
  the gate passes locally on both versions, on 3.10 at least 100 ms under the budget. On CI's
  runners the `engine-perf` job, which gates on ubuntu-latest with 3.10 and 3.15 and reports the
  budget on windows-latest without gating it, passed in its first round in the first two pushes
  after the integration (95b0ae3 and e79ccb3): medians of 97.9 and 132.9 ms on ubuntu-latest with
  3.10 (load 0.73 and 1.25), 83.7 and 115.2 ms with 3.15 (0.44 and 0.96), and on windows-latest,
  which reports no load average, 89.1 and 121.4 ms with 3.10 and 135.6 and 128.7 ms with 3.15. A
  real engine process (RSS from `/proc/<pid>/status`) held 17 MiB after `engine/initialize` on 3.10
  and 19 MiB on 3.15, and 121 and 152 MiB after the gate's workload run for three rounds (peaks 122
  and 154 MiB), its parse cache then full of the edited texts.

  Full collections of Python's garbage collector remain the largest part of the spread: on 3.10 a
  run of the gate's three requests takes 0.6 of them on average in-process, about 200 ms each,
  before and after. They go through the about 600,000 objects the engine holds, mostly the syntax
  trees of the parse cache's entries (up to 64), which in the gate are the earlier edited texts. The
  collector keeps the settings Python gives it (decided above).

  Beside the gate the test reports the class anatomy compared with the base, as the host asks for it
  for an edited file in a Git repository: 375 to 603 ms on 3.10 and 278 to 377 ms on 3.15 in the
  runs of the step, its review and its fix round since the container restart, the P1-159 runs
  included (336 and 233 ms before it), and 254 to 332 and 191 to 201 ms in the quiet runs after the
  integration, as the base version's anatomy is built and compared again with every request. The
  budget covers what P1-130 names, the class anatomy with its overlays plus `diff/compare`, and this
  request stays a report (decided above). `gen_module.py` writes the committed `perf_1000_lines.py`
  and the 2,000 modules of `test_workspace_cold.py`, which reports in two runs on 3.10 (one on
  3.15): spawn to initialize 50 and 64 ms (59 ms), the `indexFiles` batches of 250 files 6.7 and
  7.3 s cold (4.3 s) and 60 ms cached (35 ms), the module graph 1.5 and 1.6 s (1.3 s), a call graph
  156 and 113 ms without Jedi (89 ms) and 2.1 and 1.9 s with its first import (2.0 s), which ran out
  of Jedi's time budget (`jedi-budget-exceeded`). The quiet runs after the integration, three per
  version, measured on 3.10 (3.15): spawn to initialize 58 to 73 ms (58 to 65 ms), the batches 6.5
  to 7.4 s cold (3.9 to 4.5 s) and 55 to 62 ms cached (34 to 37 ms), the module graph 1.5 to 1.7 s
  (1.2 to 1.7 s), a call graph 106 to 168 ms without Jedi (79 to 127 ms) and 1.7 to 1.9 s with its
  first import, again out of Jedi's time budget (1.2 to 1.6 s, within it); the marker scan passed in
  every run. CI's `engine-perf` job runs every test marked `perf`, the budget, the cold workspace
  report and the linear marker scan of a large broken file in `test_syntax.py`, on ubuntu-latest and
  windows-latest with 3.10 and 3.15 (`npm run test:engine:perf` locally).

- **VS Code** (P1-131): `test/integration/layoutPerf.test.ts`, the label `perf` that runs only when
  named, shows documents in the engine's shape (`webview/test/perf/documents.ts`,
  `webview/test/graph/moduleGraphs.ts`) through `hearback._test.showDocument`, each in a new panel:
  the three views at 300 nodes, the Node gate's hard cases and the module graph within its line
  budget. A gated document passes in the first of up to three rounds within both limits, each in a
  new panel, as in the Node gate; a failure lists every round. The suite measures the production
  bundles only, as the VSIX ships them, and refuses any other build in its setup: the development
  bundles' React checks made tasks of up to 395 ms on a busy machine. All four runs of the step
  passed, three in VS Code 1.151.0 and one in 1.105.1. In the passing rounds the layouts took 124 to
  1,717 ms (`elifChain150` the longest in every run), the longest main-thread task 182 ms and the
  first view 328 to 2,040 ms. Three first rounds were taken again: one with a task of 1,373 ms, the
  first document after VS Code's start while the log reported the extension host unresponsive, and
  two with 217 and 224 ms. 200 modules just below the line budget, reported only, took 2,059 to
  2,536 ms (first view 2,436 to 2,948 ms). CI's `perf-vscode` job runs the gate on ubuntu-latest
  with VS Code stable (`npm run test:perf:vscode`).

  The step's gate had no warm-up, so `classAnatomy300`, the first document after VS Code's start,
  paid for loading the page's code: in 6 of the 11 runs of the step and its review that kept the
  limit of 200 ms for long tasks, two of them with a lowered layout limit, its first round had a
  long task over 200 ms (203 to 1,373 ms), while its later rounds stayed at 95 to 146 ms. In the 9
  runs with the normal limits, only `callerStar600` otherwise needed a second round, once (a task
  of 217 ms), and `elifChain150` missed the layout limit in all three rounds once, at a load of 2.7
  to 3.6. Since the fix round the suite setup shows a small document of each view untimed and closes
  the panel. Both runs with the warm-up passed in VS Code 1.151.0 at loads of 1.5 to 3.8,
  `classAnatomy300` in its first round (longest tasks 133 and 179 ms); `elifChain150` needed three
  rounds in one of them (2,946, 2,361 and 1,809 ms). In the quiet run after the integration
  (71e7411, load 0.24 at the start, 1.5 with VS Code running) the gate passed every gated document
  in its first round in VS Code 1.151.0: layouts of 176 to 1,831 ms (`elifChain150` the longest),
  first views of 410 to 2,110 ms and a longest task of 176 ms (`classAnatomy300`); the 200 modules
  just below the line budget, reported only, took 2,448 ms (first view 2,810 ms).

- **Node layout gate** (P1-131, [ADR 018](018-elk-layout-and-size-policy.md)): in the quiet run
  after the integration, the first `npm run test:perf` failed `elifChain150` in all three rounds,
  with medians of 1,556, 1,432 and 1,526 ms against the gate of 1.3 s, at a load of 0.41 at the
  start that the run itself raised to 1.17. Alone, the corpus passed in its second round (1,328 and
  1,162 ms), and three more full runs passed every corpus in its first round (`elifChain150` 1,207,
  1,255 and 1,154 ms; the other gated corpora 19 to 543 ms, the labels 14.3 to 17.6 ms for the fan
  and 192 to 223 ms for the trunk). ADR 018 measured `elifChain150` at 1.0 to 1.1 s; in this sandbox
  it now takes 1.15 to 1.56 s, so its margin under the gate is small. The gate stays as it is.

- **The control flow at the cap** (D-M4-2): an if chain cut at 3,000 nodes laid out in some runs and
  overflowed ELK's stack in others, in either VS Code version, all with the production bundles: in
  10 of the 14 runs in VS Code 1.151.0 of the step, its review and its fix round it laid out in
  1,627 to 2,373 ms (shown after 2.2 to 3.3 s), in the other 4 and in the one run in 1.105.1 it
  overflowed. As [ADR 018](018-elk-layout-and-size-policy.md) found it in Chromium, how deep ELK
  gets varies with how far the worker's code is optimized. The gate reports either outcome and
  checks that the worker lays out the next document. A chain of 6,000 nodes, beyond the cap,
  overflowed after 1.0 to 1.6 s in every run; the test reads the too-large state with the
  `hearback.graph.maxNodes` remedy through the DevTools endpoint. In the quiet run after the
  integration the chain of 3,000 nodes overflowed after 1,013 ms and that of 6,000 after 1,208 ms.

- **Cold start** (P1-129): `src/engine/realEngine.test.ts` requires the handshake within 2 s from
  spawning the engine, twice: first with an empty bytecode folder, so that the engine compiles
  itself as after installing the VSIX, which ships no bytecode, then with the bytecode that the
  first start wrote. It took 248 and 75 ms on 3.10 and 336 and 60 ms on 3.15, and in three quiet
  runs after the integration each (load 0.18 to 0.31) 277 to 422 and 67 to 70 ms on 3.10 and 313 to
  381 and 57 to 104 ms on 3.15; the package job runs it from the unpacked VSIX. Neither the
  handshake nor a request shows which modules the engine loaded, so the engine's tests keep checking
  that Jedi stays unloaded until the first call graph that uses it (`test_e2e.py`,
  `test_handlers.py`).

- **P1-159:** each gate failed with a lowered threshold; with the thresholds restored, the runs of
  the step passed, apart from the engine budget on 3.10, which passes since the engine was made
  faster (above). With the rounds, the VS Code gate with a layout limit of 100 ms failed each of its
  12 gated documents after three rounds, every message listing all three, and passed the 3 cases
  without a layout limit; the engine budget at 50 ms failed after three rounds with medians of 256,
  256 and 271 ms, its message listing all three (one round of 343 ms before the fix round), and the
  cold start at 20 ms with 260 ms. The earlier measurement of the step lowered the long task limit
  to 10 ms, the Node layout limit to 10 ms and the `python_analysis` coverage to 100 %, each with
  the same result. Started after `npm run build`, the label `perf` fails in its suite setup on the
  development bundles.

`workflows.test.ts` names both jobs, checks their setup and pins, and requires the VS Code gate's
three rounds, warm-up and check of the bundles, and the engine budget's rounds, Linux gate and
Windows report.

## Consequences

- No long-lived Marketplace token exists. The Open VSX token exists for one release and is then
  deleted; until then it is readable only by the Open VSX job in the environment
  `release-openvsx`, after the owner's approval.
- What the owner tests from the release run's artifact is byte for byte what both registries and
  the GitHub release receive.
- The Marketplace policy names the repository, `release.yml` and the environment `release`, which
  its form offers as an optional field (Context); Open VSX's trusted publisher names
  `release-openvsx`.
  Renaming the repository (ADR 010), the workflow file or an environment needs a new policy, at
  both registries.
- A release asks for two approvals: `release`, then `release-openvsx` once the Marketplace job has
  published. GitHub's "Review deployments" approves the environments that wait at that moment, and
  the Open VSX job waits only after the Marketplace job.
- GitHub creates an environment that a job names when it does not exist, without reviewers, tag rule
  or secrets, so a deleted or misspelt environment would let its publish job run unapproved. The
  `environments` job stops such a tag run before any publish job starts, and it fails closed: an API
  error stops the run too, which "Re-run failed jobs" repairs unless the token lacks `actions: read`
  (refinement 20). It reads the environments when the run starts, so a change made while the CI runs
  escapes it, and it sees the administrator bypass only if the answer carries the undocumented
  `can_admins_bypass`; [docs/releasing.md](../releasing.md) therefore still has the owner check both
  environments before every tag and cancel a run whose publish job does not wait. The job token can
  read the repository's Actions data in that one job.
- Re-running a failed publish with "Re-run failed jobs" is safe: `--skip-duplicate` skips a
  version that is already there. "Re-run all jobs" is never used on a release run: it runs
  `ci.yml` again and packages a new VSIX, so a registry that already has the version would keep
  other bytes than the second one gets. A GitHub release job that fails while uploading leaves a
  draft release, which the owner deletes before re-running it ([docs/releasing.md](../releasing.md),
  "Fallbacks").
- ovsx's own dependencies are resolved by npx at run time, unpinned, and run in `publish-openvsx`.
  That job can request OIDC tokens for any audience, but they name the environment
  `release-openvsx`, which the Marketplace's policy refuses, and it holds no secret but `OVSX_PAT`
  (first release only) and no write access to the repository. The risk is now contained to the
  Open VSX token: code that ovsx loads could misuse the job's Open VSX publishing rights, not the
  Marketplace's, and the GitHub release job checks the VSIX against the package job's SHA-256,
  which no publish job can change. The exact ovsx version, disabled install scripts, the
  Marketplace publishing first and the approval gate limit it further; disabled install scripts do
  not stop code that ovsx loads when it runs, and nothing inside one job is isolated (hosted
  runners have passwordless sudo).
- A tag that is not on `main`, a version mismatch, a CHANGELOG without the dated section or with
  entries left under Unreleased, or a missing extension icon stops the release before anything is
  built.
- Every push now also runs actionlint, the commit-subject check, the layout performance gates in
  Node and in VS Code, the engine's analysis budget, the combined coverage gate, the accessibility
  check and Restricted Mode on macOS; the CI run of a release takes about as long as a normal one.

## Alternatives considered

- **`VSCE_PAT` and `OVSX_PAT` as the specification says:** global Azure DevOps tokens end on
  2026-12-01, and both would be long-lived publish secrets.
- **Manual uploads only:** no reproducible link between the tested and the published file; they
  stay the fallback ([docs/releasing.md](../releasing.md)).
- **Packaging again in the publish job:** the published bytes would not be the tested ones.
- **One publish job for both registries** (D18 as first approved): ovsx and the packages npx
  resolves for it would run where a token for the Marketplace's audience names the environment
  that its policy accepts (refinement 18).
- **The Open VSX job without `needs: publish-marketplace`:** both deployments would wait at once
  and could be approved in one review, but Open VSX could then publish a version that the
  Marketplace refuses; the owner kept two approvals and the Marketplace first (refinement 18).
- **ovsx as a devDependency:** EPL-2.0 tooling for one job (ADR 009); `npx` at an exact version is
  enough.
- **Build attestations:** not in 0.1.0 (plan, open question on release mechanics).
- **Publishing from `ci.yml`:** the OIDC token's `workflow_ref` would name `ci.yml`, which every
  push runs.
