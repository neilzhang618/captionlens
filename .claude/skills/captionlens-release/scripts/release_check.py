import argparse
import hashlib
import json
import re
import stat
from html.parser import HTMLParser
from io import BytesIO
from pathlib import Path, PurePosixPath
from urllib.parse import unquote, urlsplit
from zipfile import BadZipFile, ZIP_DEFLATED, ZipFile


HOSTS = {
    "https://www.bilibili.com/*", "https://bilibili.com/*",
    "https://www.youtube.com/*", "https://m.youtube.com/*", "https://youtube.com/*",
}
PERMISSIONS = {"activeTab", "scripting", "storage", "sidePanel", "offscreen"}
REQUIRED = {
    "manifest.json", "sidepanel.html", "options.html", "offscreen.html",
    "background.js", "auto.js", "embedded.js", "icon128.png", "THIRD_PARTY_NOTICES.md",
}
ASSET_SUFFIXES = {".js", ".css", ".png", ".svg", ".jpg", ".webp", ".woff", ".woff2", ".ttf", ".wasm"}


class ReleaseError(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise ReleaseError(message)


def safe_path(repo, path):
    require(path.is_relative_to(repo) and ".." not in path.relative_to(repo).parts,
            "Path escapes repository: " + str(path))
    require(not any(parent.is_symlink() for parent in (path, *path.parents) if parent.is_relative_to(repo)),
            "Symlink in repository path: " + str(path))


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "Duplicate JSON field: " + key)
        result[key] = value
    return result


def read_json(repo, path):
    safe_path(repo, path)
    require(path.is_file(), "Missing repository file: " + str(path))
    value = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_object)
    require(isinstance(value, dict), "Expected JSON object: " + str(path))
    return value


def string_list(value, label):
    require(isinstance(value, list) and all(isinstance(item, str) for item in value), "Expected string list: " + label)
    require(len(value) == len(set(value)), "Duplicate declaration: " + label)
    return set(value)


def version_tuple(value):
    require(isinstance(value, str) and re.fullmatch(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)", value),
            "Version must contain three numeric components without leading zeroes or prerelease suffixes")
    components = tuple(map(int, value.split(".")))
    require(all(component <= 65535 for component in components) and any(components), "Invalid Chrome extension version")
    return components


def check(repo):
    package = read_json(repo, repo / "package.json")
    manifest = read_json(repo, repo / "public/manifest.json")
    require(package.get("name") == "captionlens", "Not a CaptionLens repository")
    version_tuple(package.get("version"))
    require(package["version"] == manifest.get("version"), "Package and source manifest versions differ")
    require(type(manifest.get("manifest_version")) is int and manifest["manifest_version"] == 3
            and manifest.get("name") in {"CaptionLens", "CaptionLens · 字幕学习助手"}, "Wrong extension identity")
    permissions = string_list(manifest.get("permissions", []), "permissions")
    require(permissions <= PERMISSIONS and "activeTab" in permissions, "Unexpected or missing required permission; review before release")
    require(string_list(manifest.get("optional_permissions", []), "optional_permissions") <= PERMISSIONS,
            "Unexpected optional permission; review before release")
    require(string_list(manifest.get("host_permissions", []), "host_permissions") <= HOSTS, "Required hosts exceed YouTube/Bilibili boundaries")
    require(string_list(manifest.get("optional_host_permissions", []), "optional_host_permissions") <= {"http://*/*", "https://*/*"}, "Unexpected optional host declaration")
    contents = manifest.get("content_scripts", [])
    require(isinstance(contents, list) and all(isinstance(content, dict) for content in contents), "Invalid content scripts")
    for content in contents:
        require(string_list(content.get("matches", []), "content_scripts.matches") <= HOSTS, "Automatic content scripts exceed approved site boundaries")
    return package, manifest


def bump(repo, version):
    package, unused_manifest = check(repo)
    require(version_tuple(version) > version_tuple(package["version"]), "New version must exceed the current version")
    changes = []
    for path in (repo / "package.json", repo / "public/manifest.json"):
        safe_path(repo, path)
        original = path.read_text()
        replacement, count = re.subn(r'("version"\s*:\s*")[^"]+(\")', lambda match: match[1] + version + match[2], original)
        require(count == 1, "Expected exactly one version field in " + str(path))
        changes.append((path, original, replacement))
    written = []
    try:
        for path, original, replacement in changes:
            written.append((path, original))
            path.write_text(replacement)
    except OSError:
        for path, original in written:
            path.write_text(original)
        raise
    return {"previous_version": package["version"], "version": version, "rebuild_required": True}


def runtime_files(repo):
    package, manifest = check(repo)
    dist = repo / "dist"
    safe_path(repo, dist / "manifest.json")
    safe_path(repo, dist / "assets")
    require((dist / "manifest.json").is_file(), "Missing build; run pnpm build first")
    selected = {name: dist / name for name in REQUIRED}
    for path in (dist / "assets").rglob("*"):
        require(not path.is_symlink(), "Symlink in build assets")
        if path.is_file():
            require(path.suffix in ASSET_SUFFIXES, "Unexpected runtime asset: " + str(path))
            selected[path.relative_to(dist).as_posix()] = path
    for name, path in selected.items():
        safe_path(repo, path)
        require(path.is_file() and not path.is_symlink(), "Missing or symlinked runtime file: " + name)
    snapshot = {name: path.read_bytes() for name, path in selected.items()}
    require(snapshot["manifest.json"] == (repo / "public/manifest.json").read_bytes(), "Stale built manifest; rebuild before packaging")
    require(json.loads(snapshot["manifest.json"], object_pairs_hook=unique_object) == manifest,
            "Source manifest changed during snapshot; retry in a stable workspace")
    return package, manifest, snapshot


class EntryReferences(HTMLParser):
    def __init__(self):
        super().__init__()
        self.paths = []

    def handle_starttag(self, tag, attrs):
        require(tag != "base", "Unsafe HTML base entry reference")
        values = dict(attrs)
        value = values.get("src") if tag == "script" else values.get("href") if tag == "link" else None
        if value:
            self.paths.append(value)


def verify_entries(archive, manifest, names):
    root_paths = [manifest["background"]["service_worker"], manifest["side_panel"]["default_path"], manifest["options_ui"]["page"]]
    root_paths.extend(manifest.get("icons", {}).values())
    icon = manifest.get("action", {}).get("default_icon")
    if icon:
        root_paths.extend(icon.values() if isinstance(icon, dict) else [icon])
    for content in manifest.get("content_scripts", []):
        root_paths.extend(content.get("js", []))
        root_paths.extend(content.get("css", []))
    paths = [(value, PurePosixPath(".")) for value in root_paths]
    for name in names:
        if name.endswith(".html"):
            parser = EntryReferences()
            parser.feed(archive.read(name).decode("utf-8"))
            paths.extend((value, PurePosixPath(name).parent) for value in parser.paths)
    for value, base in paths:
        require(isinstance(value, str) and "\\" not in value, "Unsafe entry reference")
        parsed = urlsplit(value)
        decoded = unquote(parsed.path)
        require("\\" not in decoded, "Unsafe entry reference: " + value)
        path = PurePosixPath(decoded.removeprefix("/"))
        if not decoded.startswith("/"):
            path = base / path
        require(not parsed.scheme and not parsed.netloc and ".." not in path.parts and path.as_posix() in names,
                "Missing, remote or unsafe entry reference: " + value)


def archive_path(repo, version):
    return repo / "release" / ("captionlens-" + version + "-chrome-web-store.zip")


def verify_snapshot(archive_bytes, manifest, selected):
    with ZipFile(BytesIO(archive_bytes)) as archive:
        entries = archive.infolist()
        names = [entry.filename for entry in entries]
        require(len(names) == len(set(names)), "Duplicate ZIP entries")
        for entry in entries:
            parsed = PurePosixPath(entry.filename)
            require(not parsed.is_absolute() and ".." not in parsed.parts and "\\" not in entry.filename, "Unsafe ZIP path")
            require(not stat.S_ISLNK(entry.external_attr >> 16), "ZIP contains symlink")
        require(set(names) == set(selected), "ZIP inventory differs from allowed runtime files")
        require(archive.testzip() is None, "Corrupt ZIP")
        for name, source_bytes in selected.items():
            require(archive.read(name) == source_bytes, "ZIP differs from current build: " + name)
        verify_entries(archive, manifest, set(names))
    return hashlib.sha256(archive_bytes).hexdigest()


def verify(repo, path=None):
    package, manifest, selected = runtime_files(repo)
    path = path or archive_path(repo, package["version"])
    safe_path(repo, path)
    require(path.is_file(), "Missing release ZIP")
    digest = verify_snapshot(path.read_bytes(), manifest, selected)
    sidecar = path.with_name(path.name + ".sha256")
    safe_path(repo, sidecar)
    require(sidecar.is_file(), "Missing SHA-256 sidecar")
    require(sidecar.read_text() == digest + "  " + path.name + "\n", "SHA-256 sidecar mismatch")
    return {"version": package["version"], "zip": str(path), "sha256": digest, "files": len(selected),
            "build_provenance": "not_verified", "store_compliance": "not_verified"}


def pack(repo):
    package, manifest, selected = runtime_files(repo)
    path = archive_path(repo, package["version"])
    sidecar = path.with_name(path.name + ".sha256")
    safe_path(repo, path)
    safe_path(repo, sidecar)
    require(not path.exists() and not sidecar.exists(), "Release output already exists; do not overwrite recorded artifacts")
    path.parent.mkdir(parents=True, exist_ok=True)
    created = False
    sidecar_created = False
    try:
        with path.open("xb") as destination:
            created = True
            with ZipFile(destination, "w", ZIP_DEFLATED) as archive:
                for name, source_bytes in sorted(selected.items()):
                    archive.writestr(name, source_bytes)
        digest = verify_snapshot(path.read_bytes(), manifest, selected)
        with sidecar.open("x") as output:
            sidecar_created = True
            output.write(digest + "  " + path.name + "\n")
    except BaseException as error:
        cleanup_errors = []
        for output_path, owned in ((path, created), (sidecar, sidecar_created)):
            if owned:
                try:
                    output_path.unlink(missing_ok=True)
                except OSError as cleanup_error:
                    cleanup_errors.append(str(output_path) + ": " + str(cleanup_error))
        if cleanup_errors:
            raise ReleaseError("Packaging failed (" + repr(error) + "); cleanup failed: " + "; ".join(cleanup_errors)) from error
        raise
    return {"version": package["version"], "zip": str(path), "sha256": digest, "files": len(selected),
            "build_provenance": "not_verified", "store_compliance": "not_verified"}


def main():
    parser = argparse.ArgumentParser(description="Local CaptionLens release checks; no Git or network operations")
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("check")
    commands.add_parser("bump").add_argument("--version", required=True)
    commands.add_parser("pack")
    commands.add_parser("verify").add_argument("--zip", type=Path)
    args = parser.parse_args()
    repo = args.repo.resolve()
    try:
        if args.command == "check":
            package, manifest = check(repo)
            result = {"version": package["version"], "required_hosts": manifest.get("host_permissions", []),
                      "optional_hosts": manifest.get("optional_host_permissions", []),
                      "optional_permissions": manifest.get("optional_permissions", []), "store_compliance": "not_verified"}
        elif args.command == "bump":
            result = bump(repo, args.version)
        elif args.command == "pack":
            result = pack(repo)
        else:
            result = verify(repo, args.zip.absolute() if args.zip else None)
        print(json.dumps(result, ensure_ascii=False, indent=2))
    except (OSError, ValueError, BadZipFile, KeyError, TypeError, AttributeError) as error:
        parser.exit(1, "Release check failed: " + str(error) + "\n")


if __name__ == "__main__":
    main()
