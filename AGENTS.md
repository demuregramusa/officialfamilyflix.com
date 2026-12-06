# Production Read-Only Policy (LOCKED)
- **Live Website Files Are Read-Only**: Every file listed in `.production-lock.json` is part of the verified FamilyFlix (`https://familyflix.demuregram.org`) production baseline and is **READ-ONLY**.
- **Do NOT Modify or Delete Locked Files**: Never edit, overwrite, rename, or delete any file listed in `.production-lock.json` unless the user explicitly asks to unlock and modify that specific file.
- **Additive Development Only**: Build new features, pages, APIs, or integrations as **new files on a new feature branch** without altering locked production files, and never push directly to `main`.
- **Enforcement**: `.githooks/pre-commit` blocks edits to locked files, `.githooks/pre-push` blocks direct pushes to protected default branches, and `./scripts/lock-production.sh` enforces `chmod a-w` read-only permissions locally.

