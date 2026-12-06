#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

git config core.hooksPath .githooks
chmod +x .githooks/pre-commit .githooks/pre-push scripts/lock-production.sh scripts/unlock-production.sh

python3 - <<'PY'
import json, os, stat

with open(".production-lock.json", "r", encoding="utf-8") as f:
    locked = json.load(f).get("lockedFiles", [])

count = 0
for path in locked:
    if os.path.isfile(path):
        mode = os.stat(path).st_mode
        os.chmod(path, mode & ~(stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH))
        count += 1

print(f"Locked {count} production files as read-only (chmod a-w) and enabled .githooks.")
PY
