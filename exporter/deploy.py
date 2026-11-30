#!/usr/bin/env python3
"""Deploy the Civ IV info bar exporter into the AND2 BUG Mod installation.

Runs on WSL (Python 3). Reads .env from the repository root, copies the
Python 2.4 plugin into <AND2_MOD_DIR>/Assets/Python/, renders the generated
config with the Windows bridge path, and registers the module in BUG's
Assets/Config/init.xml with an idempotent, reversible, commented patch.

No AND2 game logic file is touched: the only existing file modified is BUG's
module registry (init.xml), via a single marked <init module="..."/> line.
"""

from __future__ import annotations

import argparse
import os
import shutil
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
ENV_FILE = REPO_ROOT / ".env"
PLUGIN_NAME = "Civ4InfoBarExporter"
PLUGIN_SOURCE = REPO_ROOT / "exporter" / (PLUGIN_NAME + ".py")
CONFIG_TEMPLATE = REPO_ROOT / "exporter" / (PLUGIN_NAME + "Config.py.in")

MARKER_START = "<!-- civ4-info-bar:exporter START -->"
MARKER_END = "<!-- civ4-info-bar:exporter END -->"
REGISTRATION = (
    MARKER_START
    + '\n\t<init module="Civ4InfoBarExporter"/>'
    + "\n\t"
    + MARKER_END
)


class DeployError(Exception):
    pass


def read_env(path: Path) -> dict:
    values = {}
    if not path.is_file():
        raise DeployError("Missing .env at %s" % path)
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        values[key.strip()] = value
    return values


def required(env: dict, key: str) -> str:
    value = env.get(key, "").strip()
    if not value:
        raise DeployError(".env is missing or empty for %s" % key)
    return value


def patch_registration(xml: str, enabled: bool) -> str:
    if MARKER_START in xml:
        start = xml.index(MARKER_START)
        end_marker = xml.find(MARKER_END, start)
        if end_marker == -1:
            raise DeployError("Corrupt init.xml: start marker without end marker")
        end = end_marker + len(MARKER_END)
        if enabled:
            return xml[:start] + REGISTRATION + xml[end:]
        return xml[:start].rstrip() + "\n" + xml[end:].lstrip("\n\t")

    if not enabled:
        return xml
    closing = xml.rfind("</bug>")
    if closing == -1:
        raise DeployError("init.xml has no </bug> closing tag")
    before = xml[:closing].rstrip()
    after = xml[closing:]
    return before + "\n\n\t" + REGISTRATION + "\n" + after


def write_text(path: Path, text: str, dry_run: bool, label: str) -> None:
    if dry_run:
        print("  [dry-run] would write %s" % path)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    print("  wrote %s" % label)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true", help="print actions, write nothing")
    parser.add_argument("--uninstall", action="store_true", help="remove deployed files and registry entry")
    parser.add_argument("--verify", action="store_true", help="only check the deployed state")
    parser.add_argument("--env", type=Path, default=ENV_FILE, help="path to .env")
    args = parser.parse_args()

    env = read_env(args.env)
    mod_dir = Path(required(env, "AND2_MOD_DIR"))
    win_path = required(env, "LIVE_DATA_WIN_PATH")

    python_dir = mod_dir / "Assets" / "Python"
    config_dir = mod_dir / "Assets" / "Config"
    plugin_target = python_dir / (PLUGIN_NAME + ".py")
    config_target = python_dir / (PLUGIN_NAME + "Config.py")
    init_xml = config_dir / "init.xml"
    backup = config_dir / "init.xml.civ4-info-bar.bak"

    print("AND2 mod dir : %s" % mod_dir)
    print("Bridge path  : %s" % win_path)
    print("Registry     : %s" % init_xml)

    if not mod_dir.is_dir() and not args.dry_run:
        raise DeployError("AND2_MOD_DIR does not exist (is the Windows drive mounted?)")

    if args.verify:
        problems = []
        for target in (plugin_target, config_target):
            if not target.is_file():
                problems.append("missing %s" % target)
        if not init_xml.is_file() or REGISTRATION not in init_xml.read_text(encoding="utf-8"):
            problems.append("init.xml is not registered")
        if problems:
            for problem in problems:
                print("  FAIL: %s" % problem)
            return 1
        print("  OK: exporter deployed and registered")
        return 0

    if args.uninstall:
        print("Uninstalling the info bar exporter...")
        if init_xml.is_file():
            patched = patch_registration(init_xml.read_text(encoding="utf-8"), False)
            write_text(init_xml, patched, args.dry_run, "restored init.xml registry")
        for target in (plugin_target, config_target):
            if target.is_file() and not args.dry_run:
                target.unlink()
                print("  removed %s" % target)
        print("Backup kept at %s (delete manually if desired)." % backup)
        return 0

    if not PLUGIN_SOURCE.is_file() or not CONFIG_TEMPLATE.is_file():
        raise DeployError("Exporter source files are missing from %s" % PLUGIN_SOURCE.parent)

    print("Deploying the info bar exporter...")
    if not args.dry_run:
        python_dir.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(PLUGIN_SOURCE, plugin_target)
    print("  copied %s" % plugin_target)

    config_text = CONFIG_TEMPLATE.read_text(encoding="utf-8").replace(
        "@@LIVE_DATA_WIN_PATH@@", repr(win_path)
    )
    write_text(config_target, config_text, args.dry_run, "generated config")

    if not init_xml.is_file():
        raise DeployError("Cannot find BUG registry %s" % init_xml)
    original = init_xml.read_text(encoding="utf-8")
    if REGISTRATION not in original and not backup.is_file() and not args.dry_run:
        shutil.copyfile(init_xml, backup)
        print("  backed up original init.xml to %s" % backup)

    patched = patch_registration(original, True)
    if patched != original:
        write_text(init_xml, patched, args.dry_run, "registered module in init.xml")
    else:
        print("  init.xml already registered (idempotent)")

    print("\nDone. In Civ IV: restart the game (or load a save).")
    print("A snapshot is written on each active-player turn boundary, or with Ctrl+Shift+I.")
    print("Expected output: %s\\gamestate.json" % win_path)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except DeployError as error:
        print("ERROR: %s" % error, file=sys.stderr)
        sys.exit(2)
