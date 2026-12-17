# Releasing Hearback

How a version of Hearback (`lldeters.hearback`) reaches the Visual Studio Marketplace, Open VSX and
GitHub. The design and its reasons are in
[ADR 020](adr/020-release-and-publishing.md); the workflow is
[`.github/workflows/release.yml`](../.github/workflows/release.yml).

Only the owner releases. Agents prepare the release commit and the checks, but never push a `v*`
tag, never approve a deployment and never publish (CLAUDE.md, rule 8).

## How a release runs

1. The owner pushes a tag `v<version>` on a commit of `main`.
2. **check** runs `scripts/release-check.mjs --tag v<version>`: the tag matches `package.json`'s
   version, `package.json`, `ENGINE_VERSION` in `engine/hearback_engine/__init__.py` and
   `engine/pyproject.toml` agree, `CHANGELOG.md` has the version's dated section and
   `## [Unreleased]` holds no entries, and `package.json` names the extension icon, a PNG of at
   least 128 by 128 pixels. It writes the release notes, the version's CHANGELOG section, to its job
   summary, and checks that the tagged commit is on `main`.
3. **environments** runs beside **check** and reads both environments, `release` and
   `release-openvsx`, through GitHub's REST API with the run's own token
   (`scripts/check-environments.mjs`). Both publish jobs need it: a tag run stops here, before
   anything is published, unless each environment exists, has a required reviewer and admits
   deployments only through the tag rule `v*`, with no other branch or tag rule beside it. A
   failure means that a publish job would have run without your approval, or that other refs could
   deploy to the environment ("Fallbacks").
4. **ci** calls [`.github/workflows/ci.yml`](../.github/workflows/ci.yml): every test on Linux,
   Windows and macOS, and the package job, which builds the VSIX once (`<name>-<version>.vsix`,
   as a pre-release for versions 0.x), writes `SHA256SUMS`, checks the VSIX and uploads both as the
   artifact `<name>-vsix`, kept for 35 days.
5. **publish-marketplace** waits for the owner's approval in the GitHub environment `release`.
   Then it checks the VSIX against `SHA256SUMS` and the package job's SHA-256 and publishes that
   file to the Visual Studio Marketplace with
   `vsce publish --packagePath <vsix> --oidc --skip-duplicate --pre-release` (Trusted Publishing,
   no token).
6. **publish-openvsx** follows and waits for the owner's approval in the second environment
   `release-openvsx`. It checks the same file again and publishes it to Open VSX with
   `npx --yes ovsx@1.3.0 publish <vsix> --skip-duplicate`, with Trusted Publishing, or for the
   first version with the secret `OVSX_PAT` of `release-openvsx`. ovsx, and what npx downloads for
   it, runs only in this job, whose OIDC token the Marketplace's policy refuses (ADR 020).
7. **github-release** creates the GitHub release `v<version>` (`--prerelease` for 0.x) with the
   VSIX, `SHA256SUMS` and the CHANGELOG section as notes (`scripts/release-notes.mjs`), once both
   publishes succeeded.

A run started by hand (Actions → Release → Run workflow) is a **dry run**: it does steps 2 to 4
(without the tag and `main` checks) and never publishes. Its **environments** job reports the
problems it finds as warnings instead of failing, and the job's first line says whether it checks
a dry run or a tag run.

## One-time setup (owner)

These settings live on GitHub and at the registries; no workflow or agent changes them.

1. **GitHub environment `release`** (Settings → Environments → New environment), for the
   Marketplace:
   - required reviewer: the owner; "Prevent self-review" off, so that the owner can approve their
     own tag;
   - "Allow administrators to bypass configured protection rules" off;
   - deployment branches and tags: selected, with the tag rule `v*` and no other rule.
2. **GitHub environment `release-openvsx`**, for Open VSX, with the same settings: the owner as
   required reviewer, "Prevent self-review" off, no administrator bypass and the tag rule `v*`
   alone. The Open VSX job runs in it, so that the tool it downloads never holds a token that the
   Marketplace's policy accepts.

   Create both environments before the first tag and spell their names exactly. A job that names an
   environment that does not exist makes GitHub create it, without reviewers, tag rule or secrets,
   and that job then runs without asking for approval. The **environments** job stops a tag run
   before that: it fails unless both environments exist, each with a required reviewer and, under
   "Selected branches and tags", the tag rule `v*` and no other rule. GitHub's REST API description
   documents no field for "Allow administrators to bypass configured protection rules", but client
   libraries read `can_admins_bypass` from the same answer: the job stops a tag run when it is
   `true` and warns when the answer lacks it. In that case only you check the setting; the first
   dry run shows which it is (Before each release, step 8).

3. **Rulesets** (Settings → Rules → Rulesets; required before the first tag, ADR 020 refinement
   16): the check that a tag is on `main` runs from the tagged commit's own workflow, so it cannot
   stop a release tag on another branch's commit; only these rules and your approval do. Create
   both, with the enforcement status "Active":
   - a tag ruleset for `refs/tags/v*` that restricts creations, updates and deletions, with only
     the owner (the repository admin role) in the bypass list;
   - a branch ruleset for `main` that blocks force pushes and deletion and requires a pull request.
4. **Visual Studio Marketplace, Trusted Publishing:** at
   <https://marketplace.visualstudio.com/manage>, publisher `lldeters`, add a trusted publishing
   policy with repository owner `lldeters`, repository `Readback`, workflow `release.yml` and
   environment `release` (not `release-openvsx`). The names must match exactly; renaming the
   repository or the workflow file needs a new policy. The form calls the environment optional,
   but this policy needs it: the environment `release` is what ties publishing to your approval,
   and without it a token of any job of `release.yml`, the Open VSX job's included, would be
   accepted. The form's fields are recorded in ADR 020's Context; if they change, update it.
5. **Open VSX:** the namespace `lldeters` exists and is verified. For the first release of
   `lldeters.hearback` either:
   - create an access token at <https://open-vsx.org/user-settings/tokens> and store it as the
     secret `OVSX_PAT` of the environment `release-openvsx`, or
   - upload the first version by hand (see "Fallbacks").

   Make sure that no repository or organization secret named `OVSX_PAT` exists: a leftover one
   would stand in for the environment's while that is unset, and ovsx always prefers a token to
   Trusted Publishing. Store none in the environment `release` either, so that no Open VSX token
   sits where the Marketplace job runs vsce and the lockfile's packages.

   After the first version exists, register the trusted publisher at
   <https://open-vsx.org/user-settings/trusted-publishers> (repository `lldeters/Readback`, workflow
   `release.yml`, environment `release-openvsx`) and delete the secret `OVSX_PAT`. The environment
   is optional at Open VSX but required here, for the same reason as at the Marketplace. An unset
   secret is empty, and ovsx then uses Trusted Publishing.

6. **Private vulnerability reporting:** Settings → Security → enable (SECURITY.md points there).

## Before each release

1. **Setup:** under Settings → Environments, both `release` and `release-openvsx` exist, each with
   the owner as required reviewer and the tag rule `v*` as its only deployment rule, and both
   rulesets of the one-time setup are active; no release tag is pushed without them. GitHub creates
   a missing environment without protection as soon as a job names it, so a deleted or misspelt one
   would let its publish job run without your approval. The release workflow's **environments** job
   checks existence, reviewer, tag rule and, where the API reports it, the administrator bypass
   again in every run (step 8 shows its result).
2. **Name check (P1-169):** search the Visual Studio Marketplace and Open VSX for "Hearback" and
   for the ID `lldeters.hearback`. Only this extension may use them; if another one appeared, stop
   and decide with ADR 010 in mind.
3. **Version:** run `npm run version:set -- x.y.z` (`scripts/set-version.mjs`), which sets the
   version in `package.json`, `package-lock.json`, `ENGINE_VERSION` in
   `engine/hearback_engine/__init__.py`, `engine/pyproject.toml` and the shared examples
   (`test/repo/versions.test.ts` checks that they agree). That test also pins the Phase 1 version
   0.1.0 (P1-166); for any later version, change the pin in its first case, and the version in
   that case's name, to the new version. Then run `npm run snapshots:update`, which writes the
   generated examples from the engine again, and review the diff.
4. **CHANGELOG:** turn the changes into a section `## [x.y.z] - YYYY-MM-DD` above the older ones,
   with the subsections Added, Changed, Deprecated, Removed, Fixed and Security as needed (in that
   order, at least one, each with an entry), and add the link references at the end. A command or
   setting the release adds or renames is named in its section, by its title (`Hearback: …`) or
   its key in backticks: `test/repo/changelog.test.ts` checks that the sections together name
   every contributed command and setting, and that the section of 0.1.0 keeps its Added, Changed
   and Security subsections (P1-003). Move every entry out of `## [Unreleased]`; its heading may
   stay, empty. `npm run release:check`, the dry run and the tag run fail while it holds entries,
   which would ship without a section of their own and still count toward that test's names.

   ```markdown
   [Unreleased]: https://github.com/lldeters/Readback/compare/vx.y.z...HEAD
   [x.y.z]: https://github.com/lldeters/Readback/releases/tag/vx.y.z
   ```

   From the second release on, `[x.y.z]` may compare with the previous tag instead
   (`…/compare/v<previous>...vx.y.z`). Use the planned release date.

5. **ADRs:** no block is marked "to be reported to the owner for confirmation" any more: each says
   "confirmed by the owner on <date>", or "decided by the owner on <date>" where it asked the owner
   to choose. `git grep -n 'to be reported'` finds only the texts that explain this rule.
6. **Checks:** `npm run release:check` passes, and so do the local checks of CLAUDE.md and the CI
   run of the release commit.
7. **Merge** the release commit into `main` and wait for CI on `main`.
8. **Dry run:** Actions → Release → Run workflow on `main`. It must be green through packaging, and
   its **environments** job must print
   `each exists, requires a reviewer and admits deployments only through the tag rule v*`. Each
   warning names what would stop the tag run, except the one saying that the API's answer does not
   report the administrator bypass: a tag run shows it too, and it means that you check "Allow
   administrators to bypass configured protection rules" yourself (setup, steps 1 and 2) before
   every tag. Its VSIX can be installed for a first look; part 1 of the manual test checklist
   (Release, step 3) uses the tag run's VSIX.

## Release

1. Tag the release commit on `main` and push the tag (owner only):

   ```sh
   git switch main && git pull --ff-only
   git tag -a vx.y.z -m "Hearback x.y.z"
   git push origin vx.y.z
   ```

2. Wait until **check**, **environments** and **ci** are green; **publish-marketplace** then waits
   for approval. If **environments** failed, nothing is published: see "Fallbacks".
3. Download the artifact `<name>-vsix` of the run and check it:

   ```sh
   sha256sum --check SHA256SUMS
   ```

   Install the VSIX and fill in part 1 of [the manual test checklist](manual-test-checklist.md) on
   it before approving (VS Code, Cursor and VSCodium; Windows and a remote workspace; Windsurf and
   Kiro best effort). The artifact stays for 35 days; GitHub lets a deployment wait for at most 30.

4. Before approving, check that the run tests the tag you pushed. The tag is annotated, so the
   remote's commit is on its peeled line:

   ```sh
   git ls-remote origin 'refs/tags/vx.y.z^{}'
   git rev-parse 'vx.y.z^{commit}'
   ```

   Both print the same SHA, and it is the commit that the run's summary page names (the run's
   `GITHUB_SHA`); `git ls-remote origin vx.y.z` without `^{}` prints the tag object's SHA, which
   never equals it. Check that the **check** job's step "Check that the tag is on main" passed for
   that commit. Read the release notes in the **check** job's summary, then approve the deployment
   `release` (the run's "Review deployments"): the Marketplace job publishes the file. Then the
   Open VSX job waits for `release-openvsx`; approve it the same way. "Review deployments" approves
   every environment that waits at that moment, and `release-openvsx` waits only once the
   Marketplace job has published, so a release takes two reviews. After both publishes the GitHub
   release is created. If a publish job starts without waiting for your approval, its environment
   lacks its protection (Before each release, step 1): cancel the run at once. The
   **environments** job read the environments when the run started; a change made since then
   escapes it, and so does the administrator bypass when its warning says that the answer does not
   report it.

5. Fill in part 2 of [the manual test checklist](manual-test-checklist.md) (the smoke test of the
   published extension): the Marketplace and Open VSX show the version as a pre-release, "Install
   Pre-Release Version" installs it, and the installed extension opens a view. Check that the
   GitHub release has the VSIX and `SHA256SUMS`.
6. After the first Open VSX release: register the trusted publisher, delete `OVSX_PAT` from the
   environment `release-openvsx` and make sure that no repository or organization secret of that
   name is left (setup, step 5). From the next release on, the Open VSX step shows no notice that it
   publishes with `OVSX_PAT`.

## Fallbacks

- **The environment check failed:** the **environments** job of a tag run names the environment and
  what is wrong: it does not exist (HTTP 404), it has no required reviewer, its deployments are not
  limited to selected branches and tags, it has no tag rule `v*`, it has other rules beside it, or
  administrators may bypass its protection rules. No publish job ran. Fix the environment (setup,
  steps 1 and 2), then use "Re-run failed jobs": it runs the check again and then the publish jobs
  with the VSIX the run already packaged. The check fails closed, so any other HTTP error or a
  network failure stops the run too. Most of them pass on a re-run: a server error, a network
  failure, an HTTP 401 (the API refused the job's token; a re-run gets a new one) and a rate limit
  (an HTTP 429, or a 403 whose message names a rate limit; wait a few minutes first). An HTTP 403
  "Resource not accessible by integration" does not: the job's token lacks `actions: read`, and a
  tag run takes `release.yml` from the tagged commit. Fix it on `main`, then either release the
  next patch version, or, since nothing was published, move the tag to the fixed commit, an update
  that only your bypass of the tag ruleset allows (setup, step 3); the moved tag starts a new run.
- **A publish failed:** fix the cause and use "Re-run failed jobs", which runs the failed job and
  the jobs after it again and asks for their approvals again; a publish job that succeeded keeps
  its result, so when only Open VSX failed, the Marketplace is not asked again. Never use "Re-run
  all jobs" on a release run: it runs the CI again and packages a new VSIX, so the registries would
  get different bytes. `--skip-duplicate` skips a registry that already has the version, and the
  GitHub release is created only after both publishes. `vsce --oidc` never falls back to a token:
  if the Marketplace refuses the exchange, compare its trusted publishing policy with the run
  (repository owner, repository, `release.yml`, environment `release`). ovsx names the trusted
  publishers page of `lldeters.hearback` when Open VSX refuses; its trusted publisher names the
  environment `release-openvsx`.
- **The GitHub release job failed:** with files to attach, `gh release create` first creates a
  draft, so a failed upload leaves one. Delete that draft on the repository's Releases page, then
  re-run the job.
- **Marketplace by hand:** download the run's artifact, check it with
  `sha256sum --check SHA256SUMS`, and upload the same VSIX at
  <https://marketplace.visualstudio.com/manage> (publisher `lldeters`, the extension's "Update").
  Never package again for a manual upload.
- **Open VSX by hand:** upload the same VSIX at <https://open-vsx.org/user-settings/extensions>, or
  run `npx --yes ovsx@1.3.0 publish <vsix> --skip-duplicate` on your machine with `OVSX_PAT` set
  in the environment for that command only.
- **GitHub release by hand:**
  `gh release create vx.y.z --verify-tag --prerelease --notes-file <notes> <vsix> SHA256SUMS`, with
  notes from `node scripts/release-notes.mjs --checksums SHA256SUMS`.
- **A bad release:** a published version number cannot be reused. Fix the problem and release the
  next patch version.

## What CI checks in the VSIX

The package job of `ci.yml`, in every push and pull request and in the release run:

- no tests, fixtures, source maps or Python bytecode, and at most 2,000 files;
- every expected file: engine and vendored files, bundles, every file of `media/` (the activity bar
  icon and the extension icon `media/icon.png`), `dist/webview/elkjs/`, the rules schema, manifest
  translations, l10n bundles, license, notices, readme and changelog;
- the manifest's Identity (publisher, name, version), engine, extension kind and icon match
  `package.json`, and the PreRelease property is set exactly for pre-releases;
- `elk.bundled.js` and its license are the npm files byte for byte;
- the vendored packages match their lock, and the packaged engine starts with jedi, parso and
  sqlglot;
- the size is reported against the budget of 12 MB.
