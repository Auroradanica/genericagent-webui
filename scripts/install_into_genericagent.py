#!/usr/bin/env python3
"""Install GenericAgent Web UI overlay files into a GenericAgent checkout."""
from __future__ import annotations

import shutil
import sys
from datetime import datetime
from pathlib import Path

REQUIRED_ROOT_FILES = ["agentmain.py", "frontends/chatapp_common.py", "frontends/continue_cmd.py", "launch.pyw"]
FILES = [
    "launch_web.pyw",
    "frontends/webapp.py",
    "frontends/web/index.html",
    "frontends/web/app.js",
    "frontends/web/style.css",
]


def find_overlay_root() -> Path:
    return Path(__file__).resolve().parents[1]


def is_genericagent_root(path: Path) -> bool:
    return all((path / name).exists() for name in REQUIRED_ROOT_FILES)


def backup_existing(path: Path) -> None:
    if not path.exists():
        return
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    backup = path.with_name(path.name + f".bak-{stamp}")
    shutil.copy2(path, backup)
    print(f"backup: {path} -> {backup}")


def main() -> int:
    overlay = find_overlay_root()
    # Normal usage: python .webui/scripts/install_into_genericagent.py from GenericAgent root.
    target = Path.cwd().resolve()
    if not is_genericagent_root(target):
        print("ERROR: current directory does not look like a GenericAgent root.", file=sys.stderr)
        print("Run this from your GenericAgent checkout, for example:", file=sys.stderr)
        print("  cd GenericAgent", file=sys.stderr)
        print("  python .webui/scripts/install_into_genericagent.py", file=sys.stderr)
        print("Required files:", ", ".join(REQUIRED_ROOT_FILES), file=sys.stderr)
        return 2

    print(f"GenericAgent root detected: {target}")
    print(f"Overlay source: {overlay}")

    for rel in FILES:
        src = overlay / rel
        dst = target / rel
        if not src.exists():
            print(f"ERROR: missing overlay file: {src}", file=sys.stderr)
            return 3
        dst.parent.mkdir(parents=True, exist_ok=True)
        backup_existing(dst)
        shutil.copy2(src, dst)
        print(f"copied: {rel}")

    print("\nDone. Next steps:")
    print("  pip install flask flask-socketio pywebview")
    print("  python launch_web.pyw")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
