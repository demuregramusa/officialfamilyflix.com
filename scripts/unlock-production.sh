#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

python3 - <<'PY'
import json, os, stat

with open(".production-lock.json", "r", encoding="utf-8") as f:
    locked = json.load(f).get("lockedFiles", [])

count = 0
for path in locked:
    if os.path.isfile(path):
        mode = os.stat(path).st_mode
        os.chmod(path, mode | stat.S_IWUSR)
        count += 1

print(f"Unlocked {count} production files (owner write restored). Remember to re-run ./scripts/lock-production.sh when done.")
PY
