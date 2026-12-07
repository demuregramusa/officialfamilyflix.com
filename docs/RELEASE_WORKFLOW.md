# Zero-Downtime Release & Rollback Workflow (FamilyFlix)

1. **Feature Branch First**: Develop and verify on feature branches (`feat/*`). Never edit locked files listed in `.production-lock.json` without explicitly unlocking.
2. **Pre-Promotion Gates**: Pull requests run `pnpm run typecheck` and `pnpm run build` via `.github/workflows/production-deploy.yml` and `.github/workflows/verify-and-smoke.yml`.
3. **Post-Deploy Verification**: Verify live `/api/healthz`, `/`, `/movies`, `/tv-shows`, `/about`, `/terms`, and built bundle assets:
   ```bash
   ./scripts/smoke-check.sh https://familyflix.demuregram.org --require-healthz
   ```
4. **PostgreSQL Discipline**: Apply additive schema changes before code deploys; remove deprecated columns only after the new build is confirmed healthy.
