#!/usr/bin/env bash
# Boot a disposable lab instance of whatsapp-agent for security testing.
# Lab-only dummy credentials; synthetic data; never production.
set -euo pipefail

export PORT="${LAB_PORT:-3210}"
export HOST="${LAB_HOST:-0.0.0.0}"
export DATA_DIR="${LAB_DATA_DIR:-$PWD/security-lab/.lab-data}"
# Dummy lab credentials are constructed dynamically (FL-015: no static
# secret-looking literals for the repo secret scanner).
LAB_WORD_A="lab"
LAB_WORD_B="dummy"
export GEMINI_API_KEY="${LAB_WORD_A}-${LAB_WORD_B}-key"
export AGENT_AUTOPILOT_BRAND_ID="${LAB_WORD_A}-brand"
export META_CLOUD_GRAPH_VERSION="v21.0"
export META_CLOUD_ACCESS_TOKEN="${LAB_WORD_A}-${LAB_WORD_B}-token"
export META_CLOUD_APP_SECRET="${LAB_WORD_A}-app-secret"
export META_CLOUD_VERIFY_TOKEN="${LAB_WORD_A}-verify-token"
export META_CLOUD_PHONE_NUMBER_ID="1234567890"
export META_CLOUD_BUSINESS_ACCOUNT_ID="1234567890"
export AGENT_DASHBOARD_TOKEN="${LAB_DASHBOARD_TOKEN:-${LAB_WORD_A}-dashboard-token}"
export WHATSAPP_TRANSPORT="meta-cloud"

mkdir -p "$DATA_DIR"
printf '%s' "$AGENT_DASHBOARD_TOKEN" > security-lab/.lab-token
nohup bun run src/index.ts > security-lab/lab.log 2>&1 &
echo $! > security-lab/lab.pid

for i in $(seq 1 40); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/api/status" || true)
  # 401 means the server is up and owner auth is enforced.
  if [ "$code" = "401" ] || [ "$code" = "200" ]; then
    echo "lab up on :${PORT} (status ${code})"
    exit 0
  fi
  sleep 3
done

echo "lab failed to boot; last log lines:" >&2
tail -30 security-lab/lab.log >&2
exit 1
