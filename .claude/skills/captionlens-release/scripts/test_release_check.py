import importlib.util
import json
import tempfile
import unittest
import subprocess
import sys
import warnings
from unittest.mock import patch
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile


spec = importlib.util.spec_from_file_location("release_check", Path(__file__).with_name("release_check.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ReleaseCheckTests(unittest.TestCase):
    def setUp(self):
        self.workspace = tempfile.TemporaryDirectory()
        self.addCleanup(self.workspace.cleanup)
        self.repo = Path(self.workspace.name)
        (self.repo / "public").mkdir()
        (self.repo / "dist/assets").mkdir(parents=True)
        self.manifest = {
            "manifest_version": 3, "name": "CaptionLens", "version": "0.2.2",
            "permissions": sorted(release.PERMISSIONS), "host_permissions": sorted(release.HOSTS),
            "optional_host_permissions": ["http://*/*", "https://*/*"],
            "background": {"service_worker": "background.js"},
            "side_panel": {"default_path": "sidepanel.html"}, "options_ui": {"page": "options.html"},
            "icons": {"128": "icon128.png"}, "content_scripts": [{"matches": sorted(release.HOSTS), "js": ["auto.js"]}],
        }
        (self.repo / "package.json").write_text(json.dumps({"name": "captionlens", "version": "0.2.2"}) + "\n")
        self.save_manifest()
        for name in release.REQUIRED - {"manifest.json"}:
            (self.repo / "dist" / name).write_text('<script type="module" src="/assets/runtime.js"></script>' if name.endswith(".html") else "fixture")
        (self.repo / "dist/assets/runtime.js").write_text("export const fixture = true;")
        (self.repo / "dist/INSTALL.md").write_text("offline instructions")
        (self.repo / "dist/demo.mp4").write_text("demo fixture")

    def save_manifest(self, built=True):
        text = json.dumps(self.manifest) + "\n"
        (self.repo / "public/manifest.json").write_text(text)
        if built:
            (self.repo / "dist/manifest.json").write_text(text)

    def test_version_checks(self):
        self.assertEqual(release.check(self.repo)[0]["version"], "0.2.2")
        for value in ("0.0.0", "01.2.3", "1.2.3-beta", "1.2", "65536.0.0"):
            with self.subTest(value=value), self.assertRaises(release.ReleaseError):
                release.version_tuple(value)

    def test_bump_preserves_newline_and_requires_rebuild(self):
        release.bump(self.repo, "0.2.3")
        self.assertEqual(release.check(self.repo)[0]["version"], "0.2.3")
        self.assertTrue((self.repo / "package.json").read_text().endswith("\n"))
        with self.assertRaisesRegex(release.ReleaseError, "Stale"):
            release.pack(self.repo)
        for value in ("0.2.3", "0.2.1"):
            with self.subTest(value=value), self.assertRaises(release.ReleaseError):
                release.bump(self.repo, value)

    def test_mismatched_versions_do_not_modify_files(self):
        self.manifest["version"] = "0.2.1"
        self.save_manifest()
        original = (self.repo / "package.json").read_bytes()
        with self.assertRaises(release.ReleaseError):
            release.bump(self.repo, "0.2.3")
        self.assertEqual((self.repo / "package.json").read_bytes(), original)

    def test_permission_boundary(self):
        for field, value in (("host_permissions", ["<all_urls>"]), ("permissions", ["debugger"]), ("optional_host_permissions", ["<all_urls>"])):
            with self.subTest(field=field):
                original = self.manifest[field]
                self.manifest[field] = value
                self.save_manifest()
                with self.assertRaises(release.ReleaseError):
                    release.check(self.repo)
                self.manifest[field] = original

    def test_pack_excludes_nonruntime_and_refuses_overwrite(self):
        result = release.pack(self.repo)
        path = Path(result["zip"])
        with ZipFile(path) as archive:
            self.assertNotIn("INSTALL.md", archive.namelist())
            self.assertNotIn("demo.mp4", archive.namelist())
            self.assertIn("THIRD_PARTY_NOTICES.md", archive.namelist())
        self.assertEqual(release.verify(self.repo)["sha256"], result["sha256"])
        with self.assertRaises(release.ReleaseError):
            release.pack(self.repo)

    def test_modified_build_invalidates_archive(self):
        release.pack(self.repo)
        (self.repo / "dist/assets/runtime.js").write_text("changed")
        with self.assertRaisesRegex(release.ReleaseError, "differs"):
            release.verify(self.repo)

    def test_tampered_digest_is_rejected(self):
        result = release.pack(self.repo)
        Path(result["zip"] + ".sha256").write_text("wrong digest")
        with self.assertRaisesRegex(release.ReleaseError, "sidecar"):
            release.verify(self.repo)

    def test_unsafe_zip_path_is_rejected(self):
        result = release.pack(self.repo)
        with ZipFile(result["zip"], "a", ZIP_DEFLATED) as archive:
            archive.writestr("../secret", "unsafe")
        with self.assertRaisesRegex(release.ReleaseError, "Unsafe ZIP"):
            release.verify(self.repo)

    def test_missing_entry_cleans_failed_package(self):
        (self.repo / "dist/sidepanel.html").write_text('<script src="assets/missing.js"></script>')
        with self.assertRaisesRegex(release.ReleaseError, "entry reference"):
            release.pack(self.repo)
        self.assertFalse(release.archive_path(self.repo, "0.2.2").exists())

    def test_symlinked_asset_is_rejected(self):
        (self.repo / "dist/assets/link.js").symlink_to(self.repo / "package.json")
        with self.assertRaisesRegex(release.ReleaseError, "Symlink"):
            release.pack(self.repo)

    def test_remote_html_script_is_rejected(self):
        (self.repo / "dist/sidepanel.html").write_text('<script src="https://example.com/runtime.js"></script>')
        with self.assertRaisesRegex(release.ReleaseError, "entry reference"):
            release.pack(self.repo)

    def test_partial_zip_write_is_cleaned(self):
        with patch.object(ZipFile, "writestr", side_effect=OSError("disk full")):
            with self.assertRaisesRegex(OSError, "disk full"):
                release.pack(self.repo)
        self.assertFalse(release.archive_path(self.repo, "0.2.2").exists())

    def test_optional_permissions_are_checked(self):
        self.manifest["optional_permissions"] = ["debugger"]
        self.save_manifest()
        with self.assertRaisesRegex(release.ReleaseError, "optional permission"):
            release.check(self.repo)

    def test_permission_declarations_are_typed(self):
        for value in ({"activeTab": True}, "activeTab", ["activeTab", "activeTab"], [7]):
            with self.subTest(value=value):
                self.manifest["permissions"] = value
                self.save_manifest()
                with self.assertRaises(release.ReleaseError):
                    release.check(self.repo)

    def test_active_tab_cannot_be_removed(self):
        self.manifest["permissions"].remove("activeTab")
        self.save_manifest()
        with self.assertRaises(release.ReleaseError):
            release.check(self.repo)

    def test_prefix_only_product_identity_is_rejected(self):
        self.manifest["name"] = "CaptionLens Impostor"
        self.save_manifest()
        with self.assertRaisesRegex(release.ReleaseError, "identity"):
            release.check(self.repo)

    def test_duplicate_json_is_rejected_without_mutation(self):
        path = self.repo / "package.json"
        path.write_text('{"name":"other","name":"captionlens","version":"0.2.2"}')
        original = path.read_bytes()
        with self.assertRaisesRegex(release.ReleaseError, "Duplicate JSON"):
            release.bump(self.repo, "0.2.3")
        self.assertEqual(path.read_bytes(), original)

    def test_symlinked_source_is_not_read_or_bumped(self):
        path = self.repo / "package.json"
        external = self.repo / "external.json"
        path.rename(external)
        original = external.read_bytes()
        path.symlink_to(external)
        with self.assertRaisesRegex(release.ReleaseError, "Symlink"):
            release.bump(self.repo, "0.2.3")
        self.assertEqual(external.read_bytes(), original)

    def test_symlinked_release_directory_is_not_written(self):
        external = self.repo / "external"
        external.mkdir()
        (self.repo / "release").symlink_to(external, target_is_directory=True)
        with self.assertRaisesRegex(release.ReleaseError, "Symlink"):
            release.pack(self.repo)
        self.assertEqual(list(external.iterdir()), [])

    def test_symlinked_asset_directory_is_not_traversed(self):
        assets = self.repo / "dist/assets"
        external = self.repo / "external-assets"
        assets.rename(external)
        assets.symlink_to(external, target_is_directory=True)
        with self.assertRaisesRegex(release.ReleaseError, "Symlink"):
            release.pack(self.repo)

    def test_missing_digest_is_rejected(self):
        result = release.pack(self.repo)
        Path(result["zip"] + ".sha256").unlink()
        with self.assertRaisesRegex(release.ReleaseError, "Missing SHA-256"):
            release.verify(self.repo)

    def test_symlinked_zip_cli_is_rejected(self):
        result = release.pack(self.repo)
        alias = self.repo / "alias.zip"
        alias.symlink_to(result["zip"])
        completed = subprocess.run([sys.executable, str(Path(release.__file__)), "--repo", str(self.repo),
                                    "verify", "--zip", str(alias)], capture_output=True, text=True)
        self.assertEqual(completed.returncode, 1)
        self.assertIn("Symlink", completed.stderr)

    def test_missing_relative_html_reference_is_rejected(self):
        path = self.repo / "nested.zip"
        with ZipFile(path, "w") as archive:
            archive.writestr("assets/nested.html", '<script src="assets/runtime.js"></script>')
            archive.writestr("assets/runtime.js", "fixture")
        with ZipFile(path) as archive:
            names = set(release.REQUIRED) | set(archive.namelist())
            names.remove("sidepanel.html")
            names.remove("options.html")
            names.remove("offscreen.html")
            manifest = json.loads(json.dumps(self.manifest))
            manifest["side_panel"]["default_path"] = "assets/nested.html"
            manifest["options_ui"]["page"] = "assets/nested.html"
            with self.assertRaisesRegex(release.ReleaseError, "entry reference"):
                release.verify_entries(archive, manifest, names)

    def test_duplicate_zip_entry_is_rejected(self):
        result = release.pack(self.repo)
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            with ZipFile(result["zip"], "a") as archive:
                archive.writestr("background.js", "fixture")
        with self.assertRaisesRegex(release.ReleaseError, "Duplicate ZIP"):
            release.verify(self.repo)

    def test_parent_path_escape_is_rejected(self):
        with self.assertRaisesRegex(release.ReleaseError, "escapes repository"):
            release.verify(self.repo, self.repo / "../outside.zip")

    def test_symlinked_digest_is_rejected(self):
        result = release.pack(self.repo)
        path = Path(result["zip"] + ".sha256")
        target = self.repo / "external.sha256"
        path.rename(target)
        path.symlink_to(target)
        with self.assertRaisesRegex(release.ReleaseError, "Symlink"):
            release.verify(self.repo)

    def test_malformed_manifest_does_not_leave_zip(self):
        for field, value, error in (("background", {}, KeyError), ("icons", [], AttributeError)):
            with self.subTest(field=field):
                original = self.manifest.get(field)
                self.manifest[field] = value
                self.save_manifest()
                with self.assertRaises(error):
                    release.pack(self.repo)
                self.assertFalse(release.archive_path(self.repo, "0.2.2").exists())
                self.manifest[field] = original

    def test_html_base_and_encoded_backslash_are_rejected(self):
        for html in ('<base href="https://example.com/"><script src="assets/runtime.js"></script>',
                     '<script src="assets%5Cruntime.js"></script>'):
            with self.subTest(html=html):
                (self.repo / "dist/sidepanel.html").write_text(html)
                with self.assertRaisesRegex(release.ReleaseError, "entry reference"):
                    release.pack(self.repo)

    def test_read_only_commands_leave_repository_unchanged(self):
        release.pack(self.repo)
        before = {path.relative_to(self.repo): path.read_bytes() for path in self.repo.rglob("*") if path.is_file()}
        release.check(self.repo)
        release.verify(self.repo)
        after = {path.relative_to(self.repo): path.read_bytes() for path in self.repo.rglob("*") if path.is_file()}
        self.assertEqual(before, after)

    def test_equal_zip_and_build_do_not_prove_source_provenance(self):
        result = release.pack(self.repo)
        (self.repo / "source.ts").write_text("untested source change")
        self.assertEqual(release.verify(self.repo)["build_provenance"], "not_verified")
        self.assertEqual(release.verify(self.repo)["sha256"], result["sha256"])

    def test_partial_sidecar_write_is_cleaned(self):
        original_open = Path.open

        class FailedWriter:
            def __init__(self, output):
                self.output = output

            def __enter__(self):
                return self

            def write(self, value):
                self.output.write(value[:5])
                raise OSError("sidecar disk full")

            def __exit__(self, *args):
                self.output.close()

        def failing_open(path, *args, **kwargs):
            output = original_open(path, *args, **kwargs)
            return FailedWriter(output) if path.name.endswith(".sha256") and args == ("x",) else output

        with patch.object(Path, "open", failing_open):
            with self.assertRaisesRegex(OSError, "sidecar disk full"):
                release.pack(self.repo)
        path = release.archive_path(self.repo, "0.2.2")
        self.assertFalse(path.exists())
        self.assertFalse(path.with_name(path.name + ".sha256").exists())

    def test_bump_rolls_back_second_write_failure(self):
        original_write = Path.write_text
        originals = {path: path.read_bytes() for path in (self.repo / "package.json", self.repo / "public/manifest.json")}
        failed = False

        def failing_write(path, text, *args, **kwargs):
            nonlocal failed
            if path.name == "manifest.json" and not failed:
                failed = True
                raise OSError("manifest disk full")
            return original_write(path, text, *args, **kwargs)

        with patch.object(Path, "write_text", failing_write):
            with self.assertRaisesRegex(OSError, "manifest disk full"):
                release.bump(self.repo, "0.2.3")
        for path, original in originals.items():
            self.assertEqual(path.read_bytes(), original)

    def test_snapshot_verification_has_no_filesystem_dependency(self):
        result = release.pack(self.repo)
        unused_package, manifest, snapshot = release.runtime_files(self.repo)
        archive_bytes = Path(result["zip"]).read_bytes()
        with patch.object(Path, "read_bytes", side_effect=AssertionError("unexpected filesystem read")):
            self.assertEqual(release.verify_snapshot(archive_bytes, manifest, snapshot), result["sha256"])
        changed = dict(snapshot)
        changed["background.js"] = b"changed"
        with self.assertRaisesRegex(release.ReleaseError, "differs"):
            release.verify_snapshot(archive_bytes, manifest, changed)

    def test_pack_uses_one_runtime_snapshot(self):
        original_writestr = ZipFile.writestr
        runtime_file = self.repo / "dist/assets/runtime.js"
        original_bytes = runtime_file.read_bytes()

        def changing_writestr(archive, *args, **kwargs):
            runtime_file.write_bytes(b"changed after snapshot")
            return original_writestr(archive, *args, **kwargs)

        with patch.object(ZipFile, "writestr", changing_writestr):
            result = release.pack(self.repo)
        with ZipFile(result["zip"]) as archive:
            self.assertEqual(archive.read("assets/runtime.js"), original_bytes)
        with self.assertRaisesRegex(release.ReleaseError, "differs"):
            release.verify(self.repo)

    def test_source_manifest_change_during_snapshot_is_rejected(self):
        original_read = Path.read_bytes
        changed = dict(self.manifest, version="0.2.3")

        def changing_read(path):
            if path.name == "manifest.json":
                return (json.dumps(changed) + "\n").encode()
            return original_read(path)

        with patch.object(Path, "read_bytes", changing_read):
            with self.assertRaisesRegex(release.ReleaseError, "changed during snapshot"):
                release.pack(self.repo)
        self.assertFalse((self.repo / "release").exists())

    def test_keyboard_interrupt_cleans_owned_zip(self):
        with patch.object(ZipFile, "writestr", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                release.pack(self.repo)
        self.assertFalse(release.archive_path(self.repo, "0.2.2").exists())

    def test_cleanup_attempts_all_owned_outputs_and_reports_failure(self):
        original_unlink = Path.unlink
        original_open = Path.open
        attempted = []

        class FailedWriter:
            def __init__(self, output):
                self.output = output

            def __enter__(self):
                return self

            def write(self, value):
                self.output.write(value[:5])
                raise OSError("sidecar disk full")

            def __exit__(self, *args):
                self.output.close()

        def failing_open(path, *args, **kwargs):
            output = original_open(path, *args, **kwargs)
            return FailedWriter(output) if path.name.endswith(".sha256") and args == ("x",) else output

        def failing_unlink(path, *args, **kwargs):
            attempted.append(path.name)
            if path.name.endswith(".zip"):
                raise OSError("ZIP locked")
            return original_unlink(path, *args, **kwargs)

        with patch.object(Path, "open", failing_open), patch.object(Path, "unlink", failing_unlink):
            with self.assertRaisesRegex(release.ReleaseError, "sidecar disk full.*cleanup failed.*ZIP locked"):
                release.pack(self.repo)
        path = release.archive_path(self.repo, "0.2.2")
        self.assertEqual(attempted, [path.name, path.name + ".sha256"])
        self.assertTrue(path.exists())
        self.assertFalse(path.with_name(path.name + ".sha256").exists())

    def test_verify_cli_is_stateless_in_a_new_process(self):
        result = release.pack(self.repo)
        completed = subprocess.run([sys.executable, str(Path(release.__file__)), "--repo", str(self.repo), "verify"],
                                   capture_output=True, text=True)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(json.loads(completed.stdout)["sha256"], result["sha256"])

    def test_skill_gate_stops_on_failed_build_and_existing_offline_zip(self):
        skill_text = Path(release.__file__).parents[1].joinpath("SKILL.md").read_text()
        gate = next(block.split("```", 1)[0] for block in skill_text.split("```sh\n") if block.startswith("(\nset -eu\n"))
        prefix = '''
REPO="$1"
SKILL_DIR="$2"
pnpm() { printf 'pnpm:%s\\n' "$*"; return 1; }
python3() {
  if [ "$1" = "-c" ]; then printf '0.2.2\\n'; else printf 'unexpected-helper\\n'; return 1; fi
}
git() { printf 'unexpected-git\\n'; return 1; }
'''
        args = ["bash", "-c", prefix + gate, "release-gate-test", str(self.repo), str(Path(release.__file__).parents[1])]
        completed = subprocess.run(args, capture_output=True, text=True)
        self.assertEqual(completed.returncode, 1)
        self.assertEqual(completed.stdout, "pnpm:build\n")
        (self.repo / "release").mkdir()
        offline = self.repo / "release/captionlens-0.2.2.zip"
        offline.write_bytes(b"recorded offline archive")
        completed = subprocess.run(args, capture_output=True, text=True)
        self.assertEqual(completed.returncode, 1)
        self.assertEqual(completed.stdout, "")
        self.assertEqual(offline.read_bytes(), b"recorded offline archive")

    def test_sidecar_creation_failure_preserves_unowned_file(self):
        original_open = Path.open
        path = release.archive_path(self.repo, "0.2.2")
        sidecar = path.with_name(path.name + ".sha256")

        def competing_open(target, *args, **kwargs):
            if target == sidecar and args == ("x",):
                sidecar.write_text("owned by another process")
            return original_open(target, *args, **kwargs)

        with patch.object(Path, "open", competing_open):
            with self.assertRaises(FileExistsError):
                release.pack(self.repo)
        self.assertFalse(path.exists())
        self.assertEqual(sidecar.read_text(), "owned by another process")


if __name__ == "__main__":
    unittest.main()
