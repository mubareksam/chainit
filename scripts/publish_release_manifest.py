#!/usr/bin/env python3
"""Regenerate releases/version.txt from the binaries currently in releases/.

ChainIt updates are *in-place*: ChainIt-Windows.exe reads this manifest, compares the
published SHA-256 with the hash of the binary that is running, and only then downloads
and overwrites itself. Android's UpdateManager does the same thing with versionCode.
So the hashes here MUST match the committed binaries — run this script after every
release build (android/build-apk.sh and the Windows zig c++ command) and commit the
result together with the binaries.

It also refuses to publish a manifest for a binary whose compiled VERSIONINFO disagrees with
--version. windows/res/*.rc carry the version twice - numeric FILEVERSION/PRODUCTVERSION fields and
the FileVersion/ProductVersion strings - and a hand bump can easily update one and not the other.
Explorer's Details tab shows the string, so the mistake is invisible in the UI while
GetFileVersionInfo (and anything comparing versions numerically) still reports the old release.
v1.7.0 shipped that way once; this check makes it a build failure instead.

Usage:  python3 scripts/publish_release_manifest.py [--version 1.3.0] [--code 4]
"""

from __future__ import annotations

import argparse
import datetime as _dt
import hashlib
import pathlib
import re
import struct
import sys

REPO = pathlib.Path(__file__).resolve().parent.parent
RELEASES = REPO / "releases"
EXE = RELEASES / "ChainIt-Windows.exe"
APK = RELEASES / "ChainIt-Android.apk"
MANIFEST = RELEASES / "version.txt"


def setup_exe(version: str) -> pathlib.Path:
    """The packed Windows installer for this version, if it has been built."""
    return RELEASES / f"ChainIt-Setup-{version}.exe"


def sha256(path: pathlib.Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


# VS_FIXEDFILEINFO starts with this signature; the next four dwords are the numeric
# file and product versions. The packed installer contains two of them (its own stub
# resource plus the appended payload's), so every occurrence has to agree.
_VS_FIXEDFILEINFO_SIG = b"\xbd\x04\xef\xfe"


def _dword_version(ms: int, ls: int) -> str:
    return f"{ms >> 16}.{ms & 0xFFFF}.{ls >> 16}.{ls & 0xFFFF}"


def pe_versions(path: pathlib.Path) -> list[str]:
    """Every numeric file:product version compiled into a PE's VERSIONINFO resource."""
    data = path.read_bytes()
    found: list[str] = []
    idx = data.find(_VS_FIXEDFILEINFO_SIG)
    while idx != -1 and idx + 24 <= len(data):
        file_ms, file_ls, prod_ms, prod_ls = struct.unpack_from("<IIII", data, idx + 8)
        found.append(f"{_dword_version(file_ms, file_ls)}:{_dword_version(prod_ms, prod_ls)}")
        idx = data.find(_VS_FIXEDFILEINFO_SIG, idx + 1)
    return found


def check_pe_version(path: pathlib.Path, version: str) -> list[str]:
    """Fail the release if a binary's compiled version is not `version`.

    Returns the human-readable lines to print. Raises SystemExit on any disagreement,
    naming both the field and the value found, because "the manifest is wrong" is a
    much worse thing to discover on a user's machine than here.
    """
    label = path.name
    if not path.exists():
        return []
    want = f"{version}.0"
    found = pe_versions(path)
    if not found:
        print(f"ERROR: {label} has no VERSIONINFO resource at all", file=sys.stderr)
        raise SystemExit(1)
    bad = [f for f in found if f != f"{want}:{want}"]
    if bad:
        print(
            f"ERROR: {label} was compiled with the wrong version resource:\n"
            f"         expected FILEVERSION/PRODUCTVERSION {want} ({version}), found {', '.join(sorted(set(bad)))}\n"
            f"         bump the numeric FILEVERSION and PRODUCTVERSION fields in windows/res/*.rc -\n"
            f"         updating only the FileVersion/ProductVersion strings is not enough.",
            file=sys.stderr,
        )
        raise SystemExit(1)
    # The string half of the resource lives in StringFileInfo as UTF-16; a numeric-only
    # bump would leave Explorer's Details tab showing the previous release.
    data = path.read_bytes()
    if version.encode("utf-16-le") not in data:
        print(
            f"ERROR: {label} carries numeric version {want} but no \"{version}\" version string -\n"
            f"         the FileVersion/ProductVersion strings in windows/res/*.rc are stale.",
            file=sys.stderr,
        )
        raise SystemExit(1)
    return [f"  {label:<28} VERSIONINFO {want} ({len(found)} resource{'s' if len(found) > 1 else ''})"]


# The version is not an argument to be remembered, it is a fact already written down twice in the
# tree: the Windows binary reports kChainItAppVersion and the APK reports android:versionCode. Both
# used to have to be repeated on this command line, and both had a hardcoded default that went stale
# the moment the first release after it shipped - so ./windows/build.sh, which calls this script with
# no arguments, printed "compiled with the wrong version resource: expected 1.3.0.0" against a correct
# 3.0.1 binary. A false error in the documented build path is worse than no check at all: it trains
# everyone to ignore the line, including when it is right. Deriving the defaults makes the check fire
# only on a real disagreement.
_CPP = REPO / "windows" / "src" / "chainit_win_main.cpp"
_MANIFEST_XML = REPO / "android" / "app" / "src" / "main" / "AndroidManifest.xml"


def source_version() -> str | None:
    """The version label the Windows binary is compiled to report, or None if unreadable."""
    try:
        text = _CPP.read_text(encoding="utf-8")
    except OSError:
        return None
    hit = re.search(r'kChainItAppVersion\s*=\s*"([0-9]+\.[0-9]+\.[0-9]+)"', text)
    return hit.group(1) if hit else None


def source_version_code() -> int | None:
    """The versionCode the APK is built with, or None if unreadable."""
    try:
        text = _MANIFEST_XML.read_text(encoding="utf-8")
    except OSError:
        return None
    hit = re.search(r'android:versionCode="([0-9]+)"', text)
    return int(hit.group(1)) if hit else None


def main() -> int:
    derived_version = source_version()
    derived_code = source_version_code()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--version",
        default=derived_version,
        help="human version label (versionName); defaults to kChainItAppVersion in the Windows source",
    )
    parser.add_argument(
        "--code",
        type=int,
        default=derived_code,
        help="Android versionCode; defaults to android:versionCode in AndroidManifest.xml",
    )
    parser.add_argument("--channel", default="stable")
    args = parser.parse_args()

    if not args.version or args.code is None:
        print(
            "ERROR: could not derive the release version from the sources\n"
            f"         looked for kChainItAppVersion in {_CPP.relative_to(REPO)}\n"
            f"         and android:versionCode in {_MANIFEST_XML.relative_to(REPO)}\n"
            "         pass --version and --code explicitly",
            file=sys.stderr,
        )
        return 1

    missing = [p for p in (EXE, APK) if not p.exists()]
    if missing:
        print("ERROR: missing release binaries:", ", ".join(str(p) for p in missing), file=sys.stderr)
        return 1

    exe_hash, apk_hash = sha256(EXE), sha256(APK)
    today = _dt.date.today().isoformat()

    # Refuse to publish a manifest whose binaries disagree with the version being published.
    pe_lines = check_pe_version(EXE, args.version)
    pe_lines += check_pe_version(setup_exe(args.version), args.version)

    # The setup package is optional but published when present: it carries the very
    # same ChainIt-Windows.exe payload, so its hash is recorded for completeness.
    setup = setup_exe(args.version)
    setup_lines: list[str] = []
    if setup.exists():
        setup_lines = [
            f"setup={setup.name}",
            f"setup_sha256={sha256(setup)}",
            f"setup_bytes={setup.stat().st_size}",
            "setup_silent_flag=/S",
            "setup_uninstall_flag=/uninstall",
        ]
    else:
        print(
            f"note: {setup.name} not found - run ./installer/build-installer.sh to publish the installer",
            file=sys.stderr,
        )

    MANIFEST.write_text(
        "\n".join(
            [
                "# ChainIt release manifest - consumed by the in-place updaters:",
                "#   windows/src/chainit_win_main.cpp  (performAppUpdate: version + exe_sha256)",
                "#   android/.../update/UpdateManager.kt (versionCode inside the APK itself)",
                "# Regenerate with: python3 scripts/publish_release_manifest.py",
                f"version={args.version}",
                f"channel={args.channel}",
                f"released={today}",
                "",
                "exe=ChainIt-Windows.exe",
                f"exe_sha256={exe_hash}",
                f"exe_bytes={EXE.stat().st_size}",
                "",
                "apk=ChainIt-Android.apk",
                f"apk_sha256={apk_hash}",
                f"apk_bytes={APK.stat().st_size}",
                f"apk_version_code={args.code}",
                "",
            ]
            + setup_lines
            + [""]
        ),
        encoding="utf-8",
    )

    print(f"Wrote {MANIFEST.relative_to(REPO)}")
    print(f"  version={args.version}  apk_version_code={args.code}  (derived from the sources)")
    print(f"  version   {args.version} (code {args.code})")
    print(f"  exe       {EXE.stat().st_size} bytes  {exe_hash}")
    print(f"  apk       {APK.stat().st_size} bytes  {apk_hash}")
    for line in pe_lines:
        print(line)
    if setup_lines:
        print(f"  setup     {setup.stat().st_size} bytes  {setup_lines[1].split('=', 1)[1]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
