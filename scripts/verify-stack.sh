#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_LIVE=false
BASE_URL="${OSMOWEB_URL:-http://localhost:4000}"

for arg in "$@"; do
    case "$arg" in
        --live) RUN_LIVE=true ;;
        *) echo "Usage: $0 [--live]" >&2; exit 2 ;;
    esac
done

echo "================================================================"
echo " [1/4] Running websdr full regression suite..."
echo "================================================================"
(cd "$ROOT_DIR" && npm run test:all)

echo "================================================================"
echo " [2/4] Running osmoweb full regression suite..."
echo "================================================================"
(cd "$ROOT_DIR/osmoweb" && npm run test:all)

echo "================================================================"
echo " [3/4] Building & testing osmoweb-app (frontend + backend)..."
echo "================================================================"
(cd "$ROOT_DIR/osmoweb-app" && npm run build && npm test)

echo "================================================================"
echo " [4/4] Running xMASS Hardware Safety Super-Verifier (--shadow)..."
echo "================================================================"
node "$ROOT_DIR/scripts/xmass-super-verifier.mjs" --shadow

if [[ "$RUN_LIVE" == "true" ]]; then
    echo "================================================================"
    echo " [LIVE] Verifying running stack at $BASE_URL (zero-RF safe)..."
    echo "================================================================"
    OSMOWEB_URL="$BASE_URL" node "$ROOT_DIR/osmoweb-app/backend/test/live-smoke.mjs"
fi

echo ""
echo "ALL REGRESSION GUARDS PASSED."
