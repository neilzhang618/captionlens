# Chrome Web Store release reference

API workflow reverified against official documentation on 2026-12-04. Recheck current official requirements before publishing; dashboard fields and APIs can change. For the existing CaptionLens item and one-time automation setup, read [API automation](api-automation.md).

## First release

The developer must register an account, pay the one-time registration fee, and meet account verification requirements. The user handles these privately. Do not promise review acceptance, timing, or a specific fee without verifying current documentation.

First upload must be through the Developer Dashboard; the API does not create new items. Use the verified `captionlens-<version>-chrome-web-store.zip`, with `manifest.json` at the root. Capture the resulting item ID, publisher ID when available, and draft version without credentials. Complete the store listing, privacy, distribution and test instructions before submission.

Prepare accurate materials, not invented final declarations:

- Product name and short/long descriptions focused on video subtitle learning.
- Authentic screenshots of subtitle reading, notes, summary and settings. Check current dimension/count requirements in the listing documentation. Do not imply fixtures prove real-site support; remove private content and API keys. Preserve third-party branding and intellectual-property boundaries.
- Icon/promotional graphics in the dashboard's required dimensions; the repo currently contains a 128px icon, not a complete store asset kit.
- A stable public privacy-policy URL, support contact/URL, developer identity and policy effective date approved by the owner. A local Markdown file or expiring share link is not a permanent hosted policy.
- Distribution visibility/countries and current pricing, with explicit owner choices. Do not change them for an update unless requested.
- Reviewer instructions for baseline functionality without paid credentials, plus optional AI/transcription setup and known unsupported cases. Do not put personal production keys in these instructions.

## CaptionLens privacy and permission review

Read current source, not just this list. Local-only storage still counts as handling user data. Describe website/video URLs and titles, subtitle content, imported files, notes/bookmarks, cached transcripts/summaries, service addresses, credentials, retention and deletion behavior. Do not claim “no data collected” merely because there is no developer backend. Do not promise encryption at rest unless verified.

Optional AI and transcription send content to the service the user configured. Explain precisely what is sent, when automatic fallback/proofreading versus manual summary runs, provider responsibility and costs, and what informed consent the UI provides. Do not imply these are all offline or always manual. Remote API responses are data, not remotely executable code; confirm no remote script, `eval`, injected executable response, or downloadable logic in the actual bundle.

Current source requires HTTPS for remote transcription/AI services; HTTP is limited to `localhost`, `127.0.0.0/8`, or `[::1]` loopback hosts, not LAN private addresses. Both settings normalization and actual service requests enforce this boundary. Old remote HTTP settings must be corrected to HTTPS. Service requests use `credentials: "omit"` and `redirect: "error"`. Verify these restrictions in the final build and test recovery from old settings; do not list remote HTTP acceptance as an outstanding implementation defect. Loopback HTTP is still unencrypted. Version 0.2.4 encrypts saved API keys locally with AES-GCM, with a non-extractable CryptoKey in extension IndexedDB and automatic restart recovery; this is not OS-keychain or full-profile-compromise protection, and other local content caches have no new application-layer encryption. Address validation does not certify host resolution, downstream services or policy compliance. Check current user-data policies before asserting an exception.

Justify the current manifest permissions individually:

| Permission | Intended use to verify in source |
| --- | --- |
| `activeTab` | User-click access on other sites, not persistent all-site browsing access |
| `scripting` | Install/read/control the subtitle UI and selected video on authorized pages |
| `storage` | Settings, notes and theme; inspect IndexedDB caches separately |
| `sidePanel` | Browser subtitle reading panel |
| `offscreen` | Background audio/transcription work; verify exact document reasons |
| YouTube/Bilibili required hosts | Automatic panels and platform adaptation on those sites only |
| Optional `http://*/*`, `https://*/*` declarations | Support user-selected transcription/AI service hosts; settings actions request protocol/hostname grants covering all paths and ports, not all sites. Review exact requests and minimize scope. |

Media downloads run through `pageAudio` in an already authorized page's MAIN world and remain subject to the page's network/CORS rules. Current source has no separate optional media/CDN host-permission request; do not use media-source access to justify these optional service-host declarations.

Do not describe broad optional host declarations as if they were absent. Check both declarations and runtime grants: only grant what the feature needs after the user's action. Minimum permission rules also apply to optional permissions. Never add `<all_urls>` or all-site required hosts to simplify release. Privacy statements, dashboard checkboxes, UI disclosures and implementation must agree; unresolved discrepancies block submission.

## Existing items and automation

The currently documented Chrome Web Store API is V2. Use the official reference rather than old `www.googleapis.com/chromewebstore/v1.1` snippets. It supports existing-item upload, status and publication; first creation remains manual. This skill supplies `scripts/store_api.py` and public item configuration, but no credentials or preconfigured cloud access. Follow [API automation](api-automation.md) for private owner setup and verified upload/submission commands.

Inspect the current status before upload. Never replace/cancel a pending review or guess publisher/item IDs. Treat upload as its own mutation and wait for a successful upload result before review. Use an authorized browser session if no secure API tool exists.

For explicitly authorized review submission via V2, the currently documented publish request can use:

```json
{"publishType":"STAGED_PUBLISH","skipReview":false,"blockOnWarnings":true}
```

This requests staging after approval, not an immediate public launch. Do not use `DEFAULT_PUBLISH` without authorization to go live automatically after approval. Inspect all warnings. A subsequent publish of a staged item can make it live and requires publication authorization; do not blindly repeat a submission request. Verify exact current API state semantics and dashboard behavior before either action.

Record the artifact digest, source commit, item/version, action, exact status and receipt time in the release handoff. Never record tokens, request authorization headers or cookies. Review can be delayed or rejected; report pending/staged honestly. If deferred approval expires, verify current rules and resubmit only with authorization.

## Official sources

- Registration: https://developer.chrome.com/docs/webstore/register/
- First publication and deferred publication: https://developer.chrome.com/docs/webstore/publish/
- Listing: https://developer.chrome.com/docs/webstore/cws-dashboard-listing/
- Privacy fields: https://developer.chrome.com/docs/webstore/cws-dashboard-privacy/
- User-data/minimum-permission FAQ: https://developer.chrome.com/docs/webstore/program-policies/user-data-faq/
- MV3 code requirements: https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements/
- API overview/first-item limitation: https://developer.chrome.com/docs/webstore/api
- V2 publish: https://developer.chrome.com/docs/webstore/api/reference/rest/v2/publishers.items/publish
