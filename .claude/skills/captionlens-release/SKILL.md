---
name: captionlens-release
description: "Prepare and release CaptionLens end to end: synchronize versions, validate tests/builds, package ZIPs, make authorized commits/pushes, and upload/submit updates through Chrome Web Store V2 with safe status receipts. Use for CaptionLens release, 发版, 升级版本, 自动发布, 商店发布, or 上架; not ordinary development or releasing other products."
---

# CaptionLens Release

Use this skill only in a verified CaptionLens repository. Resolve `REPO` from the current project and `SKILL_DIR` from this file's directory; do not hardcode the original machine's paths. Read applicable `AGENTS.md`, `package.json`, `public/manifest.json`, `scripts/build.mjs`, and `scripts/package.py` first. Python helpers require Python 3.9+. `release_check.py` is local-only; `store_api.py plan` is offline, `status` is an authenticated read, and `release --execute` mutates the store. Neither helper commits or pushes.

## Select the requested scope

- Creating or improving this skill is not a request to release the product.
- `检查 / preflight`: read-only readiness and version/permission checks. Do not install dependencies, run builds or browser tests, write notes, produce ZIPs, bump, stage, commit, tag, upload, or publish. Inspect existing results only; `check` and `verify` are read-only, and missing artifacts are findings, not permission to create them.
- `准备 / prepare`: bump the version, draft release notes, run checks and produce ZIPs. Do not commit or mutate remote systems.
- `本地发版 / local release`: prepare and make one local commit if commit is requested. Default to the existing `main` branch; never silently switch branches, create a branch, merge, or reset.
- `上传草稿 / upload draft`: upload the verified ZIP only when explicitly authorized. Upload does not authorize review submission.
- `提交审核 / submit review`: require explicit review authorization and confirm deferred versus automatic publication. Default to deferred publication so approval alone cannot make the item public.
- `正式发布 / publish`: publish an approved staged item only when explicitly authorized for that item and version. Confirm public/unlisted visibility, countries and rollout if not already specified.
- Git pushes, tags and GitHub Releases are separate opt-in actions, never implied by a local commit or store upload. Do not assume an `origin` exists.

A request for the complete release pipeline can authorize its named steps; do not ask for authorization already given. If “发布” leaves draft/review/publication or the destination ambiguous, clarify before external actions, while completing safe local preparation. Never carry a previous turn's commit authorization into a new release request.

Execute only the selected phases below. Stop preflight after inspection, and stop prepare after local validation/package/report; neither reaches the commit section. Upload-only requests verify an existing authorized artifact without bumping or rebuilding. Local preparation is permitted only if requested: an ambiguous publication request does not itself authorize a version bump. Publishing/hosting draft materials, changing services/settings, or creating sessions are separate actions, not release preparation.

## Inspect and plan

```sh
git -C "$REPO" status --short
git -C "$REPO" diff --cached --name-only
git -C "$REPO" branch --show-current
git -C "$REPO" log --oneline -10
python3 "$SKILL_DIR/scripts/release_check.py" --repo "$REPO" check
```

Review staged, unstaged and untracked changes without reading secret files. Do not discard user work. With unrelated or ambiguous changes, ask what belongs in the release; if the user explicitly wants everything in one commit, include all non-secret source changes. Keep `dist`, `release`, test results, credentials and browser profiles out of Git.

Record existing staged paths before preparation; do not stage or unstage during prepare. If a planned version/note edit overlaps pre-staged user work, ask before editing that path, rather than silently making their index stale. Explicit commit authorization does not automatically include existing staged changes outside its scope.

Read [Chrome Web Store workflow](references/chrome-web-store.md) for store-bound releases, and `docs/RELEASING.md` for this repository's readiness checklist. Read [API automation](references/api-automation.md) when setting up or using automation. The existing item and publisher IDs are in `references/store.json`; never confuse them or create a duplicate listing. The owner reported the item live on 2026-12-04; that is not a fresh API status receipt. Check published/pending versions using the API when authorized, and inspect any existing draft in the dashboard. The API does not expose a draft version. If remote state cannot be read, report that monotonicity/readiness is unverified. Stop if another release is under review rather than canceling or replacing it without permission.

For authorized preparation, use an explicit user version. Otherwise propose patch for fixes, minor for backward-compatible features, major for breaking changes, and confirm when the choice materially affects compatibility. This repo uses plain three-component numeric versions; no prerelease suffixes. A new candidate must exceed local and known store versions. Resuming an already prepared version does not authorize another bump; inspect it and its recorded artifacts. Keep `package.json` and `public/manifest.json` synchronized; never hand-edit `dist` or blindly replace version strings throughout the repo.

```sh
python3 "$SKILL_DIR/scripts/release_check.py" --repo "$REPO" bump --version "$VERSION"
```

Draft `docs/releases/<version>.md` from actual diffs and tests: changes, fixes, permission/data-flow changes, limitations, migration/backup needs, and verification. Do not invent a previous released version or declare the candidate live. Preserve a verified previous release ZIP and its digest for recovery when available.

## Validate and package

Run from `REPO`. Verify the pnpm lockfile is present; use `pnpm install --frozen-lockfile` only when dependencies need installing. Do not update dependencies merely to release.

```sh
(
set -eu
cd "$REPO"
VERSION=$(python3 -c 'import json; print(json.load(open("package.json"))["version"])')
test ! -L release
test ! -e "release/captionlens-$VERSION.zip"
test ! -L "release/captionlens-$VERSION.zip"
pnpm build
pnpm test
pnpm test:e2e
pnpm test:transcribe
pnpm test:proofreading
pnpm test:summary
pnpm test:a11y
PYTHONDONTWRITEBYTECODE=1 python3 "$SKILL_DIR/scripts/test_release_check.py"
PYTHONDONTWRITEBYTECODE=1 python3 "$SKILL_DIR/scripts/test_store_api.py"
pnpm package
python3 "$SKILL_DIR/scripts/release_check.py" --repo "$REPO" pack
python3 "$SKILL_DIR/scripts/release_check.py" --repo "$REPO" verify
git diff --check
)
```

The gate runs in a fail-fast subshell: any failing command stops before later packaging. Its offline-output guards intentionally stop if an existing file or symlink is present. If replacement is explicitly authorized, handle that recorded artifact separately before rerunning; do not remove the guards or delete artifacts silently. Do not paste the gate into a conditional that suppresses shell `errexit`.

For a full release run the full gate, not just selected tests. Browser tests use their existing isolated test profiles; do not modify the user's Chrome profile or install the extension there. A missing Playwright executable is an environment failure: install the project's matching test browser if authorized, then rerun the failed gate. Skipped, failed or unavailable tests mean not release-ready; do not silently omit them. Fix only release-related defects; stop and report unrelated blockers. If a preview server is necessary, use host App management tools and their skills.

`pnpm package` rebuilds and overwrites the existing offline ZIP; inspect its versioned output first and do not run it if that output already exists without explicit replacement authorization. This legacy packager includes `INSTALL.md` and all assets; its output is not verified by the store helper. `pack` produces `release/captionlens-<version>-chrome-web-store.zip` without demo roots, installation instructions, source, tests or skill files, plus its SHA-256 sidecar. It captures runtime bytes once and verifies against that same snapshot, without rereading the build or relying on a previous helper invocation. `verify` independently captures the current runtime bytes, requires the sidecar, and compares the archive-byte snapshot against that runtime snapshot, checking version, declared required/optional permission boundaries, ZIP paths, required files and HTML/manifest entry references. It is not an archival verification mode for old builds no longer present in `dist`. An explicit `--zip` must stay inside `REPO`; symlinked inputs/outputs are rejected. Packaging errors and interrupts attempt to clean all outputs created by that invocation; cleanup failures identify leftovers and block success. The helper assumes a quiescent local workspace, not a sandbox against concurrent hostile filesystem mutation.

Byte equality and SHA-256 are not proof that the build came from current source or a specific commit: the helper reports `build_provenance: not_verified`. A changed source with stale bundles and an unchanged manifest can still pass. Record build/test commands and outcomes, source HEAD plus reviewed dirty paths, version, final ZIP path/digest and validation time in the release notes/handoff; do not claim a dirty build was produced by HEAD alone. All gates that rebuild (including `pnpm package` and `pnpm test:a11y`) must finish before final store packaging and verification. If source/lockfile/build configuration or runtime bytes change, invalidate the prior evidence and rerun the gates. The helper is not proof of store-policy compliance, absence of secrets, or complete dynamic dependency reachability. Review network endpoints and bundle provenance separately. Never upload the repository or a ZIP with a containing directory above `manifest.json`.

Before lengthy validation, send a host progress milestone when available: what is prepared, checks not yet run, and next step. Never mark preparation as passed before checks finish.

## Commit and optional remote Git release

Enter this section only with explicit commit authorization for this release; passing prepare gates does not grant it. Only after all gates pass, review the complete diff and release files. Stage explicit reviewed paths, including version files and release notes. Use `git add -A` only when the user explicitly includes all changes and the review confirms no secrets or generated files. Inspect the staged diff and run `git diff --cached --check` before committing. Make exactly one release commit, for example `Release CaptionLens <version>`, matching repository history style. Do not amend an existing commit without permission. Preserve unrelated pre-staged user changes; if the index includes paths outside the authorized commit, stop and ask rather than include or unstage them silently.

Verify the branch again before committing. On a branch other than `main`, ask rather than silently committing there or switching to `main`. Never force-push. If push/tag/GitHub Release were requested, inspect the remote and upstream, use a version tag such as `v<version>` only if not already taken, and push only the intended branch/tag. A release tag points to the tested commit. GitHub assets and visibility also require a specified destination. Without a remote, stop only that phase and report the local deliverable.

If any product/source change occurs after validation, rerun affected checks plus build/package/ZIP verification. Do not rewrite an already recorded/uploaded ZIP in place: rebuild through an explicitly authorized replacement or new version. If HEAD changes before upload, verify that the recorded release commit and artifact still correspond; do not silently publish a later untested commit.

## Upload, review and publication

Follow the reference for first-upload versus existing-item workflows. Prefer the bundled V2 helper for updates, not dashboard browser automation. Before a web action read the website-knowledge skill for that origin, then the available browser skill. Let the user complete account registration, payment, login, 2FA and credential setup privately. Never extract cookies/tokens, request personal API keys in chat, or read credential files. The helper uses configured gcloud service-account impersonation internally; never run token-print commands yourself or display their output. If authentication is unavailable, stop that phase and give the one-time setup instructions; do not imply setup or publishing succeeded.

For an authorized complete release: inspect changes and remote state → choose/bump version → update notes and review listing/privacy deltas → full gate → one authorized commit on existing main → authorized push and verify remote commit → offline API plan → verified ZIP upload → optional review submission → receipt and one status read. Do not trigger publishing on every push or add a background schedule. A skill improvement request does not authorize running this pipeline against the store.

Use `store_api.py plan` to preview the current item, version, ZIP digest and local commit without authentication. For explicitly authorized upload plus submission, use `release --execute` with the exact tested commit, SHA-256, service-account email and selected mode from the API reference. `draft` uploads only, `staged` submits for deferred publication, and `auto` submits for automatic publication after approval. No mode skips review or overrides warnings. This helper uploads a new package; it does not submit an unrelated existing draft or publish an already staged revision. Use the dashboard with separate explicit authorization for those cases. A requested submit-only operation must not reupload implicitly.

Review changes to the store description, privacy disclosures, permissions, screenshots and reviewer instructions against the last release. The API helper does not edit these fields. When changes are needed, give the user exact ready-to-paste wording and field locations, not just repository paths; wait for confirmation they have been saved before submission. Preserve existing public/all-region distribution settings unless the user requests changes. Do not claim API status proves visibility, countries, listing accuracy or privacy-link accessibility.

Before each external mutation bind it to the authorized publisher/item, version, ZIP SHA-256 and requested phase. Do not create a second listing for an update. Recheck the existing item identity and pending review state. Upload acceptance is not submission; submission is not approval; approval/staging is not public availability. Record non-secret receipts and exact status, and stop at the authorized boundary. Do not poll with long sleeps or create schedules unless the user requests ongoing monitoring.

## Recovery and final report

On rejection preserve the submitted artifact and receipt, diagnose the actual reason, and prepare a corrected higher version as required. To revert behavior for existing installations, restore the desired old code in a new release with a higher version; never decrease the manifest version or overwrite a tag. Canceling review, unpublishing, deleting listings, or changing rollout needs explicit authorization.

Report version, branch/commit/tag (only if created), tests with skipped/failing cases, ZIP path and SHA-256, permission/privacy findings, store item/status and what remains manual. Clearly distinguish `prepared`, `committed`, `uploaded`, `submitted`, `staged` and `published`. Never claim successful publication without a live status receipt. Do not automatically save non-image deliverables to the artifact library.
