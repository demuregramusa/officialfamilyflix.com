#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${1:-https://familyflix.demuregram.org}"
BASE_URL="${BASE_URL%/}"
REQUIRE_HEALTHZ=0

for arg in "$@"; do
  if [ "$arg" = "--require-healthz" ]; then
    REQUIRE_HEALTHZ=1
  fi
done

ROUTES=("/" "/movies" "/tv-shows" "/about" "/terms")
FAILURES=0

echo "==> Running FamilyFlix smoke checks against ${BASE_URL}"

TMP_BODY="$(mktemp)"
trap 'rm -f "$TMP_BODY"' EXIT

HCODE="$(curl -sS -o "$TMP_BODY" -w "%{http_code}" --max-time 15 "${BASE_URL}/api/healthz" || echo "000")"
if [ "$HCODE" = "200" ]; then
  echo "  [OK]   GET /api/healthz -> HTTP 200 ($(tr -d '\n' < "$TMP_BODY" | head -c 120))"
elif [ "$REQUIRE_HEALTHZ" = "1" ]; then
  echo "  [FAIL] GET /api/healthz -> HTTP ${HCODE}"
  FAILURES=$((FAILURES + 1))
else
  echo "  [WARN] GET /api/healthz -> HTTP ${HCODE}"
fi

SAMPLE_ASSET=""
for route in "${ROUTES[@]}"; do
  CODE="$(curl -sS -L -o "$TMP_BODY" -w "%{http_code}" --max-time 20 "${BASE_URL}${route}" || echo "000")"
  if [ "$CODE" -lt 200 ] || [ "$CODE" -ge 400 ]; then
    echo "  [FAIL] GET ${route} -> HTTP ${CODE}"
    FAILURES=$((FAILURES + 1))
    continue
  fi
  if [ -z "$SAMPLE_ASSET" ]; then
    SAMPLE_ASSET="$(grep -oE '/assets/[^"'\'' <>]+\.(css|js)' "$TMP_BODY" | head -n 1 || true)"
  fi
  echo "  [OK]   GET ${route} -> HTTP ${CODE}"
done

if [ -n "$SAMPLE_ASSET" ]; then
  ACODE="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 15 "${BASE_URL}${SAMPLE_ASSET}" || echo "000")"
  if [ "$ACODE" = "200" ]; then
    echo "  [OK]   GET ${SAMPLE_ASSET} -> HTTP 200"
  else
    echo "  [FAIL] GET ${SAMPLE_ASSET} -> HTTP ${ACODE}"
    FAILURES=$((FAILURES + 1))
  fi
fi

if [ "$FAILURES" -gt 0 ]; then
  echo "==> Smoke check FAILED (${FAILURES} issue(s))"
  exit 1
fi

echo "==> Smoke check PASSED"
