#!/usr/bin/env python3
"""Limit new Git content across the commits a push or PR introduces."""
import argparse
from fnmatch import fnmatchcase
import json
from pathlib import Path
import subprocess
import sys

MIB = 1024 * 1024
CACHE_DIRS = {"node_modules", ".next", ".nuxt", ".gradle", "DerivedData", "__pycache__", ".dart_tool"}
BUILD_EXTENSIONS = {".aab", ".apk", ".ipa", ".xcarchive", ".dmg", ".msi"}
MEDIA_EXTENSIONS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".tiff", ".mp4", ".mov", ".webm", ".zip", ".tar", ".zst"}


def git(*args, data=None):
    return subprocess.check_output(["git", *args], input=data)


def changes(base, head):
    """Yield file modes, new blob IDs, and paths from each newly introduced commit."""
    commits = git("rev-list", f"{base}..{head}")
    if not commits:
        return
    # A merge is compared with its first parent. Commits on its other parents
    # are also inspected when the base does not already contain them.
    raw = git("diff-tree", "--stdin", "--root", "-r", "-m", "--first-parent", "-z",
              "--no-commit-id", "--no-abbrev", "--no-renames", "--diff-filter=AMT",
              data=commits)
    entries = iter(raw.split(b"\0"))
    for entry in entries:
        fields = entry.lstrip(b"\n").split()
        if len(fields) == 5 and fields[0].startswith(b":"):
            yield fields[1], fields[3].decode(), next(entries).decode(errors="surrogateescape")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base")
    parser.add_argument("head")
    args = parser.parse_args()
    path = Path(__file__).with_name("policy.json")
    policy = json.loads(path.read_text())
    changeset = {(oid, name) for mode, oid, name in changes(args.base, args.head) if mode != b"160000"}
    objects = sorted({oid for oid, _ in changeset})
    stats = git("cat-file", "--batch-check=%(objecttype) %(objectsize)",
                data=("".join(oid+"\n" for oid in objects)).encode()).decode().splitlines()
    sizes = {}
    for oid, line in zip(objects, stats, strict=True):
        kind, length = line.split()
        if kind != "blob":
            raise ValueError(f"Unable to read Git blob {oid}")
        sizes[oid] = int(length)
    problems = set()
    for oid, name in sorted(changeset, key=lambda change: change[1]):
        if any(fnmatchcase(name, p) for p in policy["allowed_paths"]):
            continue
        ext = Path(name).suffix.casefold()
        is_cache = any(p in CACHE_DIRS for p in name.split("/")[:-1])
        is_output = ext in MEDIA_EXTENSIONS and any(fnmatchcase(name, p) for p in policy["generated_media"])
        if is_cache or is_output or ext in BUILD_EXTENSIONS:
            problems.add((name, "generated media, dependency cache, or build output"))
        if sizes[oid] > policy["max_file_mib"] * MIB:
            problems.add((name, f"{sizes[oid]/MIB:.1f} MiB file exceeds {policy['max_file_mib']} MiB"))
    total = sum(sizes.values())
    if total > policy["max_change_mib"] * MIB:
        problems.add(("change set", f"{total/MIB:.1f} MiB across unique changed blobs exceeds {policy['max_change_mib']} MiB"))
    if problems:
        for name, problem in sorted(problems):
            print(f"{name!r} — {problem}")
        print("Use private release storage for generated artifacts or Git LFS for approved runtime assets.")
        return 1
    print(f"Checked {len(changeset)} file changes and {total/MIB:.2f} MiB of unique Git blobs.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
