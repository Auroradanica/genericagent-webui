#!/usr/bin/env python3
"""Check whether the current directory can run GenericAgent Web UI."""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

REQUIRED_ROOT_FILES = ["agentmain.py", "frontends/chatapp_common.py", "frontends/continue_cmd.py", "launch_web.pyw", "frontends/webapp.py"]
REQUIRED_PACKAGES = ["flask", "flask_socketio", "webview"]


def main() -> int:
    root = Path.cwd().resolve()
    ok = True
    print(f"Checking GenericAgent Web UI environment at: {root}")
    print(f"Python: {sys.version.split()[0]}")

    for rel in REQUIRED_ROOT_FILES:
        exists = (root / rel).exists()
        print(f"{'OK' if exists else 'MISSING'} file: {rel}")
        ok = ok and exists

    for pkg in REQUIRED_PACKAGES:
        exists = importlib.util.find_spec(pkg) is not None
        print(f"{'OK' if exists else 'MISSING'} package: {pkg}")
        ok = ok and exists

    if not (root / "mykey.py").exists():
        print("WARN: mykey.py not found. Configure GenericAgent API keys before real use.")

    print("\nResult:", "OK" if ok else "NOT READY")
    if not ok:
        print("Install missing dependencies with:")
        print("  pip install flask flask-socketio pywebview")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
