# Existing-item API automation

Verified against official V2 documentation on 2026-12-04. This is a workflow the skill executes on an authorized release, not an always-running service. Improving the skill does not publish a version, commit, push, change cloud IAM, or configure credentials.

## Item and release contract

`store.json` contains public identifiers only:

- Publisher: `befbba8d-9e83-41ac-a305-d41f70df507a`.
- Item: `egldffkcdehnfkplieacmiipcmhhbimo`.
- Listing: https://chromewebstore.google.com/detail/egldffkcdehnfkplieacmiipcmhhbimo

The owner reported publication on 2026-12-04; the page was not independently readable through the research tool. Always read live API status before a later release. The existing public/all-selectable-region settings and preference for automatic publication are context, not standing authorization for a new upload or submission. Preserve them; require the requested scope for each release. Default to staged if review mode has not been specified.

First-item creation, store descriptions, screenshots, privacy disclosures and distribution changes remain dashboard work. This helper automates updates to the existing item: package upload, bounded upload-processing polling, review submission and status. It cannot bypass review or fix an inaccessible privacy-policy URL. Do not silently cancel reviews, overwrite an existing receipt, change rollout, or retry writes after a timeout.

## One-time owner setup (private)

Use a service account with short-lived impersonated credentials instead of a downloaded JSON key or a refresh token in the repository. No token, private key, client secret, credential file or browser cookie should be sent to the agent or pasted in chat.

1. In a Google Cloud project, enable **Chrome Web Store API**. Create a dedicated service account; its email is non-secret. Enable **IAM Service Account Credentials API** for impersonation if not already enabled.
2. In Chrome Web Store Developer Dashboard → **Account**, add that service-account email. Google currently supports one linked service account per publisher; inspect an existing binding rather than replacing it without authorization. The binding can manage that publisher's items, not just CaptionLens, so use a dedicated account and protect access.
3. Give the human Google identity that will run releases **Service Account Token Creator** (`roles/iam.serviceAccountTokenCreator`) on that service account, not broadly across unrelated resources. This is sensitive IAM configuration; the owner handles it or separately authorizes an administrator.
4. Install Google Cloud CLI locally and privately run `gcloud auth login` for the identity above. Keep the developer account's required 2-step verification enabled. Do not run `gcloud auth print-access-token` in the agent terminal or copy its output anywhere.
5. Tell the agent only the service-account **email**. That is sufficient to construct the helper commands; credentials remain managed by gcloud. No new key files or repository credential storage are needed.

The helper invokes gcloud internally with the service-account email and `https://www.googleapis.com/auth/chromewebstore` scope, keeps the short-lived token in memory, and never prints authentication stdout/stderr, headers, raw HTTP response bodies or tokens. The agent must not separately inspect those credentials. Auth failures stop the phase; do not work around them by reading gcloud files or browser storage. gcloud is not installed/configured by creating this skill.

For future unattended GitHub CI, prefer Workload Identity Federation and a main-only, explicitly gated workflow rather than service-account keys. CI setup is separate; no workflow, cloud IAM changes, trigger or schedule is installed by this implementation.

## Commands

Run from the repository root; the script also accepts global `--repo /absolute/repository` before the command. `plan` is offline and requires an existing current `dist`, store ZIP and SHA-256 sidecar, all checked by the existing verifier. It does not rebuild or authenticate.

```sh
pnpm release:store plan
pnpm release:store status --service-account SERVICE_ACCOUNT_EMAIL
```

For a new release, finish the skill's full gate and authorized commit/push first. Bind the release to the exact full tested commit and ZIP SHA-256 from the recorded build. A clean `main` and matching HEAD are required. The helper does not prove tests ran, builds came from source, or Git was pushed; the skill separately verifies those facts, including `git ls-remote origin refs/heads/main` after an authorized push. Do not copy placeholder values as real release evidence.

```sh
pnpm release:store release --execute \
  --service-account SERVICE_ACCOUNT_EMAIL \
  --commit FULL_TESTED_COMMIT \
  --sha256 VERIFIED_ZIP_SHA256 \
  --mode auto
```

Modes (selection is required):

| Mode | Effect |
| --- | --- |
| `draft` | Upload only; do not submit for review. |
| `staged` | Upload, then submit with `STAGED_PUBLISH`; approval does not automatically publish. |
| `auto` | Upload, then submit with `DEFAULT_PUBLISH`; publish automatically after approval. |

Both submission modes explicitly send `skipReview: false` and `blockOnWarnings: true`; neither changes existing visibility, countries or rollout. Publishing an approved staged revision and submitting a previously uploaded draft are separate operations not implemented by this upload-and-submit command. Do not reupload or infer permission for those actions.

## Safeguards and limitations

- All requests use the official HTTPS V2 origin. Redirects are refused. IDs and response identities are checked; unknown statuses fail closed. Writes are never automatically retried.
- Before upload and submission, stop for a pending/staged/unknown submission, an in-progress upload, a warning/takedown, unknown published version, or a version not greater than every published channel. Never auto-cancel or auto-unpublish.
- The upload sends exactly the verified ZIP bytes. A synchronous success must return the expected version. Asynchronous uploads poll for at most 120 seconds (plus an in-flight HTTP request deadline) and record that the API did not return a draft version; only `SUCCEEDED` allows submission. Unknown/failed/timed-out upload processing stops without submission.
- V2 status does not expose the unsubmitted draft version or an immutable revision token to bind publish to an upload. Avoid concurrent releases or dashboard edits. This helper is not a cross-machine concurrency lock, and version verification is weaker for an asynchronous upload; record the limitation rather than inventing a draft-version proof. If exclusive control is uncertain, use draft mode and inspect the dashboard before a separately authorized manual submission.
- The non-secret journal is reserved exclusively **before** the first API call at `release/captionlens-<version>-cws-api-receipt.json`. Before each write its stage records an unknown outcome, then advances only on a successful response. Existing receipts are never overwritten; `--receipt release/other-name.json` is available only after inspecting a previous failure and getting appropriate retry authorization. A journal is local evidence, not cryptographic store attestation.
- A timeout/interruption can occur after Google accepted a write. Inspect `status`, the receipt, and dashboard before any retry. The command does not cancel, roll back or retry. A publish response can mean only `PENDING_REVIEW`; only a fresh published status with the exact version is recorded as `published`. No long-running review polling or scheduled monitoring is started.
- HTTP errors intentionally omit the raw response body to avoid logging secrets. Inspect detailed errors privately in the dashboard. No full response, tokens, credentials or headers are written to receipts.

## Official sources

- API workflow, prerequisites and scope: https://developer.chrome.com/docs/webstore/using-api/
- Service-account setup and impersonation: https://developer.chrome.com/docs/webstore/service-accounts
- Upload: https://developer.chrome.com/docs/webstore/api/reference/rest/v2/media/upload
- Upload-state enum (some upload prose still says `UPLOAD_IN_PROGRESS`; the helper recognizes both spellings): https://developer.chrome.com/docs/webstore/api/reference/rest/v2/UploadState
- Status and its version/coverage limitations: https://developer.chrome.com/docs/webstore/api/reference/rest/v2/publishers.items/fetchStatus
- Submission modes and warning controls: https://developer.chrome.com/docs/webstore/api/reference/rest/v2/publishers.items/publish
