#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR"

echo "==> Deploying DistruStream in $APP_DIR"

if [ ! -f ".env" ]; then
  echo "ERROR: .env file not found in $APP_DIR."
  echo "Create it from the template before deploying:"
  echo "  cp .env.example .env"
  echo "  nano .env"
  exit 1
fi

# Preserve and ensure persistent host volume directories exist
mkdir -p ./data/db ./data/uploads ./data/hls

# Ensure host Nginx (typically www-data) can read statically served HLS files
chmod 755 ./data ./data/hls

echo "==> Building and starting containers..."
docker compose up -d --build --remove-orphans

echo "==> Waiting for application healthcheck..."
PORT_VALUE="$(grep -E '^PORT=' .env | tail -n 1 | cut -d '=' -f2- | tr -d '[:space:]' || true)"
PORT_VALUE="${PORT_VALUE:-3000}"

for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${PORT_VALUE}/api/health" >/dev/null 2>&1; then
    echo "==> DistruStream is healthy on 127.0.0.1:${PORT_VALUE}"
    break
  fi
  if [ "$i" -eq 30 ]; then
    echo "WARNING: Healthcheck did not respond within 30s. Check logs with: docker compose logs -f"
  fi
  sleep 1
done

echo "==> Pruning unused Docker images..."
docker image prune -f

echo "==> Deployment complete."
