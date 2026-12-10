import argparse
import hashlib
import json
import os
import re
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

import release_check as release


API_ORIGIN = "https://chromewebstore.googleapis.com"
SCOPE = "https://www.googleapis.com/auth/chromewebstore"
CONFIG = Path(__file__).absolute().parents[1] / "references/store.json"
ITEM_STATES = {"PENDING_REVIEW", "STAGED", "PUBLISHED", "PUBLISHED_TO_TESTERS", "REJECTED", "CANCELLED"}
UPLOAD_STATES = {"IN_PROGRESS", "UPLOAD_IN_PROGRESS", "SUCCEEDED", "FAILED", "NOT_FOUND", "UPLOAD_STATE_UNSPECIFIED"}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        return None


def load_config():
    config = json.loads(CONFIG.read_text(), object_pairs_hook=release.unique_object)
    release.require(isinstance(config, dict), "Invalid store configuration")
    release.require(re.fullmatch(r"[a-z0-9-]+", config.get("publisher_id", "")), "Invalid publisher ID")
    release.require(re.fullmatch(r"[a-p]{32}", config.get("item_id", "")), "Invalid item ID")
    return config


def resource_name(config):
    return "publishers/" + config["publisher_id"] + "/items/" + config["item_id"]


class StoreApi:
    def __init__(self, config, service_account):
        release.require(re.fullmatch(r"[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+\.iam\.gserviceaccount\.com", service_account),
                        "Supply a service account email, not a credential or key file")
        self.name = resource_name(config)
        self.item_id = config["item_id"]
        self.service_account = service_account
        self.token = None
        self.opener = build_opener(NoRedirect())

    def access_token(self):
        if self.token is None:
            try:
                result = subprocess.run(
                    ["gcloud", "auth", "print-access-token", "--quiet",
                     "--impersonate-service-account=" + self.service_account, "--scopes=" + SCOPE],
                    capture_output=True, text=True, timeout=60, check=False,
                )
            except (OSError, subprocess.TimeoutExpired):
                raise release.ReleaseError("gcloud unavailable or timed out; complete private authentication setup") from None
            release.require(result.returncode == 0, "gcloud authentication failed; inspect your private gcloud setup")
            token = result.stdout.strip()
            release.require(bool(token) and not re.search(r"\s", token), "gcloud returned an invalid access token")
            self.token = token
        return self.token

    def request(self, method, action, payload=None):
        prefix = "/upload/v2/" if action == "upload" else "/v2/"
        headers = {"Authorization": "Bearer " + self.access_token()}
        if payload is not None:
            headers["Content-Type"] = "application/zip" if action == "upload" else "application/json"
        request = Request(API_ORIGIN + prefix + self.name + ":" + action,
                          data=payload, headers=headers, method=method)
        try:
            with self.opener.open(request, timeout=60) as response:
                body = response.read(1024 * 1024 + 1)
            release.require(len(body) <= 1024 * 1024, "Store response exceeded the size limit")
            result = json.loads(body, object_pairs_hook=release.unique_object)
        except HTTPError as error:
            error.close()
            raise release.ReleaseError("Store HTTP " + str(error.code) + "; inspect the dashboard; no automatic retry") from None
        except (URLError, TimeoutError, OSError):
            raise release.ReleaseError("Store connection failed; a write may have completed; inspect status before retrying") from None
        except (ValueError, UnicodeError):
            raise release.ReleaseError("Invalid store response; inspect status before retrying") from None
        release.require(isinstance(result, dict), "Invalid store response object")
        release.require(result.get("name") == self.name and result.get("itemId") == self.item_id,
                        "Store response identity mismatch; stop and inspect the dashboard")
        return result

    def status(self):
        return self.request("GET", "fetchStatus")


def revision_view(revision):
    release.require(isinstance(revision, dict), "Invalid item revision")
    state = revision.get("state")
    release.require(state in ITEM_STATES, "Unknown item state; inspect the dashboard")
    channels = revision.get("distributionChannels", [])
    release.require(isinstance(channels, list), "Invalid distribution channels")
    versions = []
    for channel in channels:
        release.require(isinstance(channel, dict), "Invalid distribution channel")
        version = channel.get("crxVersion")
        release.version_tuple(version)
        versions.append(version)
    return {"state": state, "versions": versions}


def status_view(status):
    result = {}
    for field in ("publishedItemRevisionStatus", "submittedItemRevisionStatus"):
        if field in status:
            result[field] = revision_view(status[field])
    for field in ("takenDown", "warned"):
        release.require(isinstance(status.get(field, False), bool), "Invalid policy status")
        result[field] = status.get(field, False)
    if "lastAsyncUploadState" in status:
        state = status["lastAsyncUploadState"]
        release.require(state in UPLOAD_STATES, "Unknown upload state; inspect the dashboard")
        result["lastAsyncUploadState"] = state
    return result


def ensure_available(status, version):
    observed = status_view(status)
    release.require(not observed["takenDown"] and not observed["warned"], "Policy warning/takedown blocks automation")
    submitted = observed.get("submittedItemRevisionStatus")
    release.require(not submitted or submitted["state"] in {"CANCELLED", "REJECTED"},
                    "Existing submission blocks automation; do not cancel or replace it automatically")
    release.require(observed.get("lastAsyncUploadState") not in {"IN_PROGRESS", "UPLOAD_IN_PROGRESS"},
                    "An upload is already in progress")
    published = observed.get("publishedItemRevisionStatus", {})
    release.require(published.get("state") == "PUBLISHED" and published.get("versions"),
                    "Expected an existing publicly published item with a known version")
    release.require(all(release.version_tuple(version) > release.version_tuple(previous)
                        for previous in published["versions"]), "Version must exceed every published version")
    return observed


def git_snapshot(repo):
    def git(*arguments):
        result = subprocess.run(["git", "-C", str(repo), *arguments], capture_output=True, text=True, check=False)
        release.require(result.returncode == 0, "Cannot inspect Git state")
        return result.stdout.strip()
    return {"commit": git("rev-parse", "HEAD"), "branch": git("branch", "--show-current"),
            "worktree_clean": not git("status", "--porcelain", "--untracked-files=normal")}


def make_plan(repo, config, archive=None, expected_digest=None):
    verified = release.verify(repo, archive)
    if expected_digest is not None:
        release.require(re.fullmatch(r"[0-9a-f]{64}", expected_digest) and verified["sha256"] == expected_digest,
                        "Expected ZIP SHA-256 mismatch")
    return {**verified, **config, "source": git_snapshot(repo), "remote_status": "not_checked",
            "build_provenance": "not_verified", "listing_sync": "manual_if_changed"}


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def execute_release(api, plan, payload, mode, receipt_path, upload_timeout=120):
    release.require(mode in {"draft", "staged", "auto"}, "Invalid release mode")
    release.require(hashlib.sha256(payload).hexdigest() == plan["sha256"], "ZIP changed after verification")
    receipt = {"schema": 1, "plan": plan, "mode": mode, "stage": "preflight", "started_at": utc_now()}
    with receipt_path.open("x", encoding="utf-8") as journal:
        def save(stage):
            receipt.update(stage=stage, updated_at=utc_now())
            journal.seek(0)
            journal.write(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
            journal.truncate()
            journal.flush()
            os.fsync(journal.fileno())

        save("preflight")
        try:
            receipt["before"] = ensure_available(api.status(), plan["version"])
            save("upload_outcome_unknown")
            upload = api.request("POST", "upload", payload)
            upload_state = upload.get("uploadState")
            if upload_state in {"IN_PROGRESS", "UPLOAD_IN_PROGRESS"}:
                receipt["server_version_confirmation"] = "not_returned_for_async_upload"
                deadline = time.monotonic() + upload_timeout
                while True:
                    remaining = deadline - time.monotonic()
                    release.require(remaining > 0, "Upload polling timed out; do not blindly repeat upload")
                    time.sleep(min(5, remaining))
                    observed = api.status()
                    status_view(observed)
                    upload_state = observed.get("lastAsyncUploadState")
                    if upload_state not in {"IN_PROGRESS", "UPLOAD_IN_PROGRESS"}:
                        break
            else:
                release.require(upload.get("crxVersion") == plan["version"], "Uploaded version mismatch")
                receipt["server_version_confirmation"] = "upload_response"
            release.require(upload_state == "SUCCEEDED", "Upload did not succeed; inspect status")
            save("uploaded")
            if mode == "draft":
                return receipt
            receipt["before_submission"] = ensure_available(api.status(), plan["version"])
            publish_type = "DEFAULT_PUBLISH" if mode == "auto" else "STAGED_PUBLISH"
            receipt["publish_type"] = publish_type
            save("submission_outcome_unknown")
            response = api.request("POST", "publish", json.dumps({
                "publishType": publish_type, "skipReview": False, "blockOnWarnings": True,
            }).encode())
            state = response.get("state")
            release.require(state in {"PENDING_REVIEW", "STAGED", "PUBLISHED"}, "Unexpected publish response; inspect status")
            receipt["submission_state"] = state
            save("submitted")
            release.require(not response.get("warningInfo", {}).get("warnings"), "Submission returned warnings; inspect dashboard")
            receipt["after"] = status_view(api.status())
            release.require(not receipt["after"]["takenDown"] and not receipt["after"]["warned"],
                            "Policy status changed after submission; inspect dashboard")
            current = receipt["after"].get("publishedItemRevisionStatus", {})
            submitted = receipt["after"].get("submittedItemRevisionStatus", {})
            if current.get("state") == "PUBLISHED" and plan["version"] in current.get("versions", []):
                save("published")
            elif submitted.get("state") == "STAGED" and plan["version"] in submitted.get("versions", []):
                save("staged")
            else:
                save("submitted")
            return receipt
        except BaseException:
            receipt["needs_inspection"] = True
            save(receipt["stage"])
            raise


def main():
    parser = argparse.ArgumentParser(description="CaptionLens Web Store V2; plan is offline, writes require release --execute")
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    commands = parser.add_subparsers(dest="command", required=True)
    plan_parser = commands.add_parser("plan", help="Offline verified artifact and identity; no credentials or network")
    plan_parser.add_argument("--zip", type=Path)
    status_parser = commands.add_parser("status", help="Authenticated read-only status; no upload or local receipt")
    status_parser.add_argument("--service-account", required=True)
    publish_parser = commands.add_parser("release", help="Upload once, optionally submit; never cancels review")
    publish_parser.add_argument("--zip", type=Path)
    publish_parser.add_argument("--sha256", required=True)
    publish_parser.add_argument("--commit", required=True)
    publish_parser.add_argument("--service-account", required=True)
    publish_parser.add_argument("--mode", choices=("draft", "staged", "auto"), required=True)
    publish_parser.add_argument("--execute", action="store_true", required=True)
    publish_parser.add_argument("--receipt", type=Path)
    args = parser.parse_args()
    repo = args.repo.resolve()
    try:
        config = load_config()
        if args.command == "status":
            result = {**config, **status_view(StoreApi(config, args.service_account).status())}
        else:
            archive = (repo / args.zip).absolute() if args.zip else None
            plan = make_plan(repo, config, archive, getattr(args, "sha256", None))
            if args.command == "plan":
                result = plan
            else:
                source = plan["source"]
                release.require(re.fullmatch(r"[0-9a-f]{40}", args.commit) and source["commit"] == args.commit,
                                "Release commit does not match HEAD")
                release.require(source["branch"] == "main" and source["worktree_clean"], "Release requires clean main")
                receipt_path = (repo / args.receipt).absolute() if args.receipt else (
                    repo / "release" / ("captionlens-" + plan["version"] + "-cws-api-receipt.json"))
                release.safe_path(repo, receipt_path)
                api = StoreApi(config, args.service_account)
                result = execute_release(api, plan, Path(plan["zip"]).read_bytes(), args.mode, receipt_path)
        print(json.dumps(result, ensure_ascii=False, indent=2))
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        parser.exit(1, "Store operation stopped: " + str(error) + "\n")


if __name__ == "__main__":
    main()
