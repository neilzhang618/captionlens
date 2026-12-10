import hashlib
import io
import json
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch
from urllib.error import HTTPError, URLError

import store_api as store
import test_release_check as fixture_checks


CONFIG = {"publisher_id": "befbba8d-9e83-41ac-a305-d41f70df507a",
          "item_id": "egldffkcdehnfkplieacmiipcmhhbimo"}
ACCOUNT = "release@example-project.iam.gserviceaccount.com"
IDENTITY = {"name": store.resource_name(CONFIG), "itemId": CONFIG["item_id"]}


def published(version="0.2.1"):
    return {**IDENTITY, "publishedItemRevisionStatus": {
        "state": "PUBLISHED", "distributionChannels": [{"crxVersion": version, "deployPercentage": 100}]}}


class StoreApiTests(unittest.TestCase):
    def setUp(self):
        self.workspace = tempfile.TemporaryDirectory()
        self.addCleanup(self.workspace.cleanup)
        self.root = Path(self.workspace.name)
        self.receipt = self.root / "receipt.json"
        self.payload = b"verified test package"
        self.plan = {**CONFIG, "version": "0.2.2", "sha256": hashlib.sha256(self.payload).hexdigest()}

    def api(self, upload=None, submission=None):
        api = Mock()
        api.status.return_value = published()
        upload = upload if upload is not None else {**IDENTITY, "uploadState": "SUCCEEDED", "crxVersion": "0.2.2"}
        submission = submission if submission is not None else {**IDENTITY, "state": "PENDING_REVIEW"}
        api.request.side_effect = lambda method, action, payload: upload if action == "upload" else submission
        return api

    def run_release(self, api=None, mode="auto"):
        return store.execute_release(api if api is not None else self.api(), self.plan, self.payload, mode, self.receipt)

    def test_public_config_identity(self):
        self.assertEqual(store.load_config(), CONFIG)

    def test_draft_only_uploads(self):
        api = self.api()
        receipt = self.run_release(api, "draft")
        self.assertEqual(receipt["stage"], "uploaded")
        self.assertEqual(api.request.call_count, 1)
        self.assertEqual(api.request.call_args.args, ("POST", "upload", self.payload))

    def test_submission_modes_and_review_safeguards(self):
        for mode, expected in (("auto", "DEFAULT_PUBLISH"), ("staged", "STAGED_PUBLISH")):
            with self.subTest(mode=mode):
                path = self.root / (mode + ".json")
                api = self.api()
                result = store.execute_release(api, self.plan, self.payload, mode, path)
                body = json.loads(api.request.call_args.args[2])
                self.assertEqual(body, {"publishType": expected, "skipReview": False, "blockOnWarnings": True})
                self.assertEqual(result["stage"], "submitted")

    def test_preexisting_submission_blocks_writes(self):
        for state in ("PENDING_REVIEW", "STAGED", "PUBLISHED", "PUBLISHED_TO_TESTERS", "UNRECOGNIZED"):
            with self.subTest(state=state):
                status = published()
                status["submittedItemRevisionStatus"] = {"state": state}
                with self.assertRaises((store.release.ReleaseError, TypeError)):
                    store.ensure_available(status, "0.2.2")

    def test_cancelled_or_rejected_revision_is_not_active(self):
        for state in ("CANCELLED", "REJECTED"):
            status = published()
            status["submittedItemRevisionStatus"] = {"state": state}
            store.ensure_available(status, "0.2.2")

    def test_policy_upload_and_unknown_status_guards(self):
        for changes in ({"takenDown": True}, {"warned": True}, {"takenDown": "false"},
                        {"lastAsyncUploadState": "IN_PROGRESS"}, {"lastAsyncUploadState": "UPLOAD_IN_PROGRESS"},
                        {"lastAsyncUploadState": "UNKNOWN"}):
            with self.subTest(changes=changes), self.assertRaises(store.release.ReleaseError):
                store.ensure_available({**published(), **changes}, "0.2.2")

    def test_version_must_exceed_all_channels(self):
        for version in ("0.2.2", "0.2.3"):
            with self.subTest(version=version), self.assertRaises(store.release.ReleaseError):
                store.ensure_available(published(version), "0.2.2")
        status = published()
        status["publishedItemRevisionStatus"]["distributionChannels"].append({"crxVersion": "0.3.0"})
        with self.assertRaises(store.release.ReleaseError):
            store.ensure_available(status, "0.2.2")

    def test_missing_published_version_blocks(self):
        for status in ({**IDENTITY}, {**IDENTITY, "publishedItemRevisionStatus": {"state": "PUBLISHED"}}):
            with self.assertRaises(store.release.ReleaseError):
                store.ensure_available(status, "0.2.2")

    def test_digest_mismatch_and_existing_receipt_never_contact_store(self):
        api = self.api()
        with self.assertRaises(store.release.ReleaseError):
            store.execute_release(api, self.plan, b"changed", "auto", self.receipt)
        api.status.assert_not_called()
        self.receipt.write_text("existing evidence")
        with self.assertRaises(FileExistsError):
            self.run_release(api)
        api.status.assert_not_called()
        self.assertEqual(self.receipt.read_text(), "existing evidence")

    def test_blocked_preflight_journal_has_no_upload(self):
        api = self.api()
        api.status.return_value = {**published(), "warned": True}
        with self.assertRaises(store.release.ReleaseError):
            self.run_release(api)
        api.request.assert_not_called()
        self.assertEqual(json.loads(self.receipt.read_text())["stage"], "preflight")

    def test_upload_version_or_state_failure_never_submits(self):
        for upload in ({"uploadState": "SUCCEEDED", "crxVersion": "9.0.0"},
                       {"uploadState": "FAILED", "crxVersion": "0.2.2"},
                       {"uploadState": "UNKNOWN", "crxVersion": "0.2.2"}):
            with self.subTest(upload=upload):
                api = self.api(upload=upload)
                path = self.root / (str(len(list(self.root.iterdir()))) + ".json")
                with self.assertRaises(store.release.ReleaseError):
                    store.execute_release(api, self.plan, self.payload, "auto", path)
                self.assertEqual(api.request.call_count, 1)

    @patch.object(store.time, "sleep")
    def test_async_upload_polls_before_submission(self, sleep):
        for spelling in ("IN_PROGRESS", "UPLOAD_IN_PROGRESS"):
            with self.subTest(spelling=spelling):
                api = self.api(upload={"uploadState": spelling})
                api.status.side_effect = [published(), {**published(), "lastAsyncUploadState": spelling},
                                          {**published(), "lastAsyncUploadState": "SUCCEEDED"}, published(), published()]
                result = store.execute_release(api, self.plan, self.payload, "auto", self.root / (spelling + ".json"))
                self.assertEqual(result["stage"], "submitted")
                self.assertEqual(result["server_version_confirmation"], "not_returned_for_async_upload")
                self.assertEqual(api.request.call_count, 2)
        self.assertEqual(sleep.call_count, 4)

    @patch.object(store.time, "sleep")
    def test_async_failure_and_unknown_state_never_submit(self, sleep):
        for state in ("FAILED", "NOT_FOUND", "UNKNOWN", None):
            with self.subTest(state=state):
                api = self.api(upload={"uploadState": "IN_PROGRESS"})
                api.status.side_effect = [published(), {**published(), "lastAsyncUploadState": state}]
                with self.assertRaises(store.release.ReleaseError):
                    store.execute_release(api, self.plan, self.payload, "auto", self.root / (str(state) + ".json"))
                self.assertEqual(api.request.call_count, 1)

    @patch.object(store.time, "monotonic", side_effect=[0, 121])
    def test_async_timeout_never_submits_or_retries_upload(self, monotonic):
        api = self.api(upload={"uploadState": "IN_PROGRESS"})
        with self.assertRaisesRegex(store.release.ReleaseError, "timed out"):
            self.run_release(api)
        self.assertEqual(api.request.call_count, 1)

    def test_pending_revision_after_upload_blocks_submission(self):
        api = self.api()
        api.status.side_effect = [published(), {**published(), "submittedItemRevisionStatus": {"state": "PENDING_REVIEW"}}]
        with self.assertRaises(store.release.ReleaseError):
            self.run_release(api)
        self.assertEqual(api.request.call_count, 1)
        self.assertEqual(json.loads(self.receipt.read_text())["stage"], "uploaded")

    def test_upload_interruption_is_unknown_and_never_retried(self):
        api = self.api()
        api.request.side_effect = KeyboardInterrupt()
        with self.assertRaises(KeyboardInterrupt):
            self.run_release(api)
        self.assertEqual(api.request.call_count, 1)
        receipt = json.loads(self.receipt.read_text())
        self.assertEqual(receipt["stage"], "upload_outcome_unknown")
        self.assertTrue(receipt["needs_inspection"])

    def test_submission_network_failure_retains_unknown_outcome(self):
        api = self.api()
        api.request.side_effect = [{"uploadState": "SUCCEEDED", "crxVersion": "0.2.2"}, store.release.ReleaseError("network")]
        with self.assertRaises(store.release.ReleaseError):
            self.run_release(api)
        self.assertEqual(api.request.call_count, 2)
        self.assertEqual(json.loads(self.receipt.read_text())["stage"], "submission_outcome_unknown")

    def test_published_requires_fresh_status_of_exact_version(self):
        for observed_version, expected in (("0.2.1", "submitted"), ("0.2.2", "published")):
            api = self.api(submission={"state": "PUBLISHED"})
            api.status.side_effect = [published(), published(), published(observed_version)]
            result = store.execute_release(api, self.plan, self.payload, "auto", self.root / (observed_version + ".json"))
            self.assertEqual(result["stage"], expected)

    def test_warnings_do_not_claim_success(self):
        api = self.api(submission={"state": "PENDING_REVIEW", "warningInfo": {"warnings": [{"description": "private detail"}]}})
        with self.assertRaises(store.release.ReleaseError):
            self.run_release(api)
        self.assertNotIn("private detail", self.receipt.read_text())
        self.assertTrue(json.loads(self.receipt.read_text())["needs_inspection"])

    def test_fresh_staged_status_is_reported_without_publishing(self):
        api = self.api(submission={"state": "STAGED"})
        staged = {**published(), "submittedItemRevisionStatus": {
            "state": "STAGED", "distributionChannels": [{"crxVersion": "0.2.2"}]}}
        api.status.side_effect = [published(), published(), staged]
        result = self.run_release(api, "staged")
        self.assertEqual(result["stage"], "staged")
        self.assertEqual(api.request.call_count, 2)

    def test_policy_change_after_submission_never_claims_publication(self):
        api = self.api(submission={"state": "PUBLISHED"})
        api.status.side_effect = [published(), published(), {**published("0.2.2"), "takenDown": True}]
        with self.assertRaises(store.release.ReleaseError):
            self.run_release(api)
        receipt = json.loads(self.receipt.read_text())
        self.assertEqual(receipt["stage"], "submitted")
        self.assertTrue(receipt["needs_inspection"])

    @patch.object(store.subprocess, "run")
    def test_gcloud_uses_scoped_impersonation_without_token_logs(self, run):
        run.return_value = subprocess.CompletedProcess([], 0, stdout="test-token\n", stderr="private diagnostic")
        api = store.StoreApi(CONFIG, ACCOUNT)
        api.opener = MagicMock()
        response = api.opener.open.return_value.__enter__.return_value
        response.read.return_value = json.dumps(published()).encode()
        output = io.StringIO()
        with redirect_stdout(output), redirect_stderr(output):
            api.status()
            api.status()
        self.assertEqual(output.getvalue(), "")
        self.assertEqual(run.call_count, 1)
        self.assertIn("--impersonate-service-account=" + ACCOUNT, run.call_args.args[0])
        self.assertIn("--scopes=" + store.SCOPE, run.call_args.args[0])
        request = api.opener.open.call_args.args[0]
        self.assertEqual(request.full_url, store.API_ORIGIN + "/v2/" + IDENTITY["name"] + ":fetchStatus")
        self.assertEqual(request.get_header("Authorization"), "Bearer test-token")

    @patch.object(store.subprocess, "run")
    def test_auth_failure_does_not_expose_stdout_or_stderr(self, run):
        run.return_value = subprocess.CompletedProcess([], 1, stdout="sensitive-value", stderr="private-error")
        with self.assertRaises(store.release.ReleaseError) as raised:
            store.StoreApi(CONFIG, ACCOUNT).status()
        self.assertNotIn("sensitive-value", str(raised.exception))
        self.assertNotIn("private-error", str(raised.exception))

    def test_http_and_identity_failures_are_closed_and_redacted(self):
        for error in (HTTPError("https://example.invalid", 403, "secret detail", {}, io.BytesIO(b"token")),
                      URLError("private diagnostic")):
            api = store.StoreApi(CONFIG, ACCOUNT)
            api.token = "test-token"
            api.opener = MagicMock()
            api.opener.open.side_effect = error
            with self.assertRaises(store.release.ReleaseError) as raised:
                api.status()
            self.assertNotIn("secret detail", str(raised.exception))
            self.assertNotIn("private diagnostic", str(raised.exception))
        api.opener.open.side_effect = None
        api.opener.open.return_value.__enter__.return_value.read.return_value = b'{"itemId":"wrong"}'
        with self.assertRaisesRegex(store.release.ReleaseError, "identity"):
            api.status()

    def test_upload_uses_media_endpoint_and_redirects_are_refused(self):
        api = store.StoreApi(CONFIG, ACCOUNT)
        api.token = "test-token"
        api.opener = MagicMock()
        api.opener.open.return_value.__enter__.return_value.read.return_value = json.dumps(IDENTITY).encode()
        api.request("POST", "upload", self.payload)
        request = api.opener.open.call_args.args[0]
        self.assertIn("/upload/v2/", request.full_url)
        self.assertEqual(request.get_header("Content-type"), "application/zip")
        self.assertIsNone(store.NoRedirect().redirect_request(None, None, 302, "redirect", {}, "https://elsewhere.invalid"))

    def test_status_projection_excludes_unexpected_fields(self):
        projected = store.status_view({**published(), "access_token": "secret", "publicKey": "unused"})
        self.assertNotIn("secret", json.dumps(projected))
        self.assertNotIn("publicKey", projected)

    def test_offline_plan_reuses_real_package_verifier_without_authentication(self):
        fixture = fixture_checks.ReleaseCheckTests("test_version_checks")
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        packed = fixture_checks.release.pack(fixture.repo)
        source = {"commit": "a" * 40, "branch": "main", "worktree_clean": False}
        with patch.object(store, "git_snapshot", return_value=source), patch.object(store, "StoreApi") as api:
            result = store.make_plan(fixture.repo, CONFIG, expected_digest=packed["sha256"])
            self.assertEqual(result["remote_status"], "not_checked")
            self.assertFalse(result["source"]["worktree_clean"])
            with self.assertRaises(store.release.ReleaseError):
                store.make_plan(fixture.repo, CONFIG, expected_digest="b" * 64)
            api.assert_not_called()

    def test_cli_writes_require_execution_scope_and_matching_clean_commit(self):
        script = str(Path(store.__file__))
        result = subprocess.run(["python3", script, "release"], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("--execute", result.stderr)
        args = [script, "release", "--execute", "--sha256", "a" * 64,
                "--commit", "b" * 40, "--service-account", ACCOUNT, "--mode", "auto"]
        for source in ({"commit": "a" * 40, "branch": "main", "worktree_clean": True},
                       {"commit": "b" * 40, "branch": "feature", "worktree_clean": True},
                       {"commit": "b" * 40, "branch": "main", "worktree_clean": False}):
            with patch("sys.argv", args), patch.object(store, "make_plan", return_value={"source": source}), \
                    patch.object(store, "StoreApi") as api, redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                store.main()
            api.assert_not_called()


if __name__ == "__main__":
    unittest.main()
