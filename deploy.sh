#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR"

echo "==> Deploying DistruStream in $APP_DIR"

if [ -L ".env" ]; then
  echo "ERROR: .env must not be a symlink." >&2
  exit 1
fi

if [ ! -f ".env" ]; then
  echo "ERROR: .env file not found in $APP_DIR." >&2
  echo "Create it from the template before deploying:" >&2
  echo "  cp .env.example .env" >&2
  echo "  chmod 600 .env" >&2
  echo "  nano .env" >&2
  exit 1
fi

# Restrict .env readability to owner only
chmod 600 .env

validate_port() {
  local raw="$1"
  local source_label="$2"
  local LC_ALL=C
  export LC_ALL

  if [[ ! "$raw" =~ ^[0-9]+$ ]]; then
    echo "ERROR: Invalid PORT value in $source_label: '$raw' (must be an integer between 1 and 65535)." >&2
    return 1
  fi

  # Strip leading zeros before arithmetic to prevent 64-bit integer overflow
  # and octal parsing (e.g., 18446744073709554616 or 08080).
  local norm="${raw#"${raw%%[!0]*}"}"
  if [ -z "$norm" ] || [ "${#norm}" -gt 5 ]; then
    echo "ERROR: PORT value out of range in $source_label: '$raw' (must be between 1 and 65535)." >&2
    return 1
  fi

  local port_num=$((10#$norm))
  if [ "$port_num" -lt 1 ] || [ "$port_num" -gt 65535 ]; then
    echo "ERROR: PORT value out of range in $source_label: '$raw' (must be between 1 and 65535)." >&2
    return 1
  fi

  printf '%d' "$port_num"
}

parse_env_port() {
  local env_file="$1"
  local LC_ALL=C
  export LC_ALL

  local line_no=0
  local raw_line=""
  local in_quote=""
  local line
  # Translate NUL to SOH (0x01) so embedded NUL inside PORT= fails validation instead of disappearing
  while IFS= read -r line || [ -n "$line" ]; do
    line_no=$((line_no + 1))
    # Strip optional UTF-8 BOM on line 1 (matching Docker Compose)
    if [ "$line_no" -eq 1 ]; then
      line="${line#$'\xef\xbb\xbf'}"
    fi
    # Strip only trailing CR (CRLF line endings) so embedded CR fails validation
    line="${line%$'\r'}"

    if [ -n "$in_quote" ]; then
      local idx=0
      local len=${#line}
      while [ "$idx" -lt "$len" ]; do
        local ch="${line:idx:1}"
        if [ "$in_quote" = '"' ] && [ "$ch" = '\' ]; then
          idx=$((idx + 2))
          continue
        fi
        if [ "$ch" = "$in_quote" ]; then
          in_quote=""
          idx=$((idx + 1))
          break
        fi
        idx=$((idx + 1))
      done
      continue
    fi

    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?PORT[[:space:]]*= ]]; then
      raw_line="$line"
      continue
    fi

    # Track multiline single- or double-quoted values on non-PORT assignments
    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*[[:space:]]*=(.*)$ ]]; then
      local rhs="${BASH_REMATCH[2]}"
      rhs="${rhs#"${rhs%%[![:space:]]*}"}"
      local first="${rhs:0:1}"
      if [ "$first" = "'" ] || [ "$first" = '"' ]; then
        local q="$first"
        local closed=0
        local idx=1
        local len=${#rhs}
        while [ "$idx" -lt "$len" ]; do
          local ch="${rhs:idx:1}"
          if [ "$q" = '"' ] && [ "$ch" = '\' ]; then
            idx=$((idx + 2))
            continue
          fi
          if [ "$ch" = "$q" ]; then
            closed=1
            break
          fi
          idx=$((idx + 1))
        done
        if [ "$closed" -eq 0 ]; then
          in_quote="$q"
        fi
      fi
    fi
  done < <(LC_ALL=C tr '\000' '\001' < "$env_file")

  if [ -z "$raw_line" ]; then
    printf '3000'
    return 0
  fi

  local val="${raw_line#*=}"
  val="${val#"${val%%[![:space:]]*}"}"

  if [[ "$val" =~ ^\"([^\"]*)\"[[:space:]]*(#.*)?$ ]]; then
    val="${BASH_REMATCH[1]}"
  elif [[ "$val" =~ ^\'([^\']*)\'[[:space:]]*(#.*)?$ ]]; then
    val="${BASH_REMATCH[1]}"
  elif [[ "$val" == \"* || "$val" == \'* ]]; then
    echo "ERROR: Malformed quoted PORT value in $env_file." >&2
    return 1
  else
    # Only strip unquoted inline '#' comments preceded by whitespace (matching Docker Compose)
    if [[ "$val" =~ ^([^#]*[^[:space:]#])[[:space:]]+#.*$ ]]; then
      val="${BASH_REMATCH[1]}"
    elif [[ "$val" =~ ^#.*$ ]]; then
      val=""
    fi
    val="${val%"${val##*[![:space:]]}"}"
  fi

  if [ -z "$val" ]; then
    printf '3000'
    return 0
  fi

  validate_port "$val" "$env_file"
}

if [ -n "${PORT+x}" ] && [ -n "${PORT}" ]; then
  PORT_VALUE="$(validate_port "$PORT" "environment")"
else
  PORT_VALUE="$(parse_env_port ".env")"
fi

HLS_GROUP="${HLS_GROUP:-}"
HLS_GID=""
if [ -n "$HLS_GROUP" ]; then
  if ! (export LC_ALL=C; [[ "$HLS_GROUP" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]]); then
    echo "ERROR: Invalid HLS_GROUP value: '$HLS_GROUP'." >&2
    exit 1
  fi
  HLS_GROUP_ENTRY="$(getent group -- "$HLS_GROUP" 2>/dev/null || true)"
  if [ -z "$HLS_GROUP_ENTRY" ]; then
    echo "ERROR: HLS_GROUP '$HLS_GROUP' does not exist on this host." >&2
    exit 1
  fi
  HLS_GID="$(printf '%s' "$HLS_GROUP_ENTRY" | cut -d: -f3)"
  if [ -z "$HLS_GID" ]; then
    echo "ERROR: Could not resolve GID for HLS_GROUP '$HLS_GROUP'." >&2
    exit 1
  fi
fi

# Reject symlinks on persistent data directories before creating or changing permissions
for d in ./data ./data/db ./data/uploads ./data/hls; do
  if [ -L "$d" ]; then
    echo "ERROR: $d must not be a symlink." >&2
    exit 1
  fi
done

# Preserve and ensure persistent host volume directories exist
mkdir -p ./data/db ./data/uploads ./data/hls

# Ensure private DB/uploads directories are owned by container UID:GID 1000:1000 and mode 700
if [ "$(id -u)" -eq 0 ]; then
  chown -R 1000:1000 ./data/db ./data/uploads
else
  private_need_chown=()
  for private_dir in ./data/db ./data/uploads; do
    if [ -n "$(find "$private_dir" ! \( -uid 1000 -a -gid 1000 \) -print -quit 2>/dev/null)" ]; then
      private_need_chown+=("$private_dir")
    fi
  done
  if [ "${#private_need_chown[@]}" -gt 0 ]; then
    if ! chown -R 1000:1000 "${private_need_chown[@]}" 2>/dev/null; then
      echo "WARNING: Could not chown ${private_need_chown[*]} to 1000:1000 as non-root user $(id -un) (UID $(id -u))." >&2
      echo "         Setting chmod 700 will PREVENT container UID 1000 from accessing ${private_need_chown[*]} until you run:" >&2
      echo "           sudo chown -R 1000:1000 \"$APP_DIR/data/db\" \"$APP_DIR/data/uploads\"" >&2
    fi
  fi
fi

for private_dir in ./data/db ./data/uploads; do
  current_mode="$(stat -c '%a' "$private_dir" 2>/dev/null || echo '')"
  if [ "$current_mode" != "700" ]; then
    if ! chmod 700 "$private_dir" 2>/dev/null; then
      echo "WARNING: Could not set mode 700 on $private_dir (current: $(stat -c '%u:%g %a' "$private_dir" 2>/dev/null || echo unknown))." >&2
      echo "         Run: sudo chmod 700 \"$APP_DIR/${private_dir#./}\"" >&2
    fi
  fi
done

# Manage ./data and ./data/hls permissions without clobbering custom 750/2750 group hardening
set_dir_mode() {
  local dir="$1"
  local target_mode="$2"
  local current_mode
  current_mode="$(stat -c '%a' "$dir" 2>/dev/null || echo '')"
  if [ "$current_mode" != "$target_mode" ]; then
    if ! chmod "$target_mode" "$dir" 2>/dev/null; then
      echo "WARNING: Could not set mode $target_mode on $dir (current: $(stat -c '%u:%g %a' "$dir" 2>/dev/null || echo unknown))." >&2
      echo "         Run: sudo chmod $target_mode \"$APP_DIR/${dir#./}\"" >&2
    fi
  fi
}

is_group_hardened_mode() {
  [ "$1" = "750" ] || [ "$1" = "2750" ]
}

if [ -n "$HLS_GROUP" ]; then
  if [ "$(id -u)" -eq 0 ]; then
    chgrp -- "$HLS_GROUP" ./data
    chown -R "1000:${HLS_GID}" ./data/hls
  else
    data_gid="$(stat -c '%g' ./data 2>/dev/null || echo '')"
    if [ "$data_gid" != "$HLS_GID" ]; then
      if ! chgrp -- "$HLS_GROUP" ./data 2>/dev/null; then
        echo "WARNING: Could not chgrp ./data to $HLS_GROUP as non-root user $(id -un) (UID $(id -u))." >&2
        echo "         Setting chmod 750 on ./data may block Nginx from traversing /hls/ until you run:" >&2
        echo "           sudo chgrp -- \"$HLS_GROUP\" \"$APP_DIR/data\"" >&2
      fi
    fi
    if [ -n "$(find ./data/hls ! \( -uid 1000 -a -gid "$HLS_GID" \) -print -quit 2>/dev/null)" ]; then
      if ! chown -R "1000:${HLS_GID}" ./data/hls 2>/dev/null; then
        echo "WARNING: Could not chown ./data/hls to 1000:$HLS_GROUP as non-root user $(id -un) (UID $(id -u))." >&2
        echo "         Setting chmod 750 may block container UID 1000 or Nginx until you run:" >&2
        echo "           sudo chown -R \"1000:${HLS_GID}\" \"$APP_DIR/data/hls\"" >&2
      fi
    fi
  fi
  set_dir_mode ./data 750
  set_dir_mode ./data/hls 750
else
  data_mode="$(stat -c '%a' ./data 2>/dev/null || echo '')"
  data_gid="$(stat -c '%g' ./data 2>/dev/null || echo '')"
  if is_group_hardened_mode "$data_mode" && [ -n "$data_gid" ] && [ "$data_gid" != "1000" ]; then
    echo "==> Preserving existing mode $data_mode and group (gid $data_gid) on ./data."
  else
    set_dir_mode ./data 755
  fi

  hls_mode="$(stat -c '%a' ./data/hls 2>/dev/null || echo '')"
  hls_gid="$(stat -c '%g' ./data/hls 2>/dev/null || echo '')"
  if is_group_hardened_mode "$hls_mode" && [ -n "$hls_gid" ] && [ "$hls_gid" != "1000" ]; then
    echo "==> Preserving existing mode $hls_mode and group (gid $hls_gid) on ./data/hls."
    if [ "$(id -u)" -eq 0 ]; then
      chown -R "1000:${hls_gid}" ./data/hls
    elif [ -n "$(find ./data/hls ! \( -uid 1000 -a -gid "$hls_gid" \) -print -quit 2>/dev/null)" ]; then
      if ! chown -R "1000:${hls_gid}" ./data/hls 2>/dev/null; then
        echo "WARNING: Could not chown ./data/hls to 1000:${hls_gid} as non-root user $(id -un) (UID $(id -u))." >&2
        echo "         Run once on the host: sudo chown -R \"1000:${hls_gid}\" \"$APP_DIR/data/hls\"" >&2
      fi
    fi
  else
    if [ "$(id -u)" -eq 0 ]; then
      chown -R 1000:1000 ./data/hls
    elif [ -n "$(find ./data/hls ! \( -uid 1000 -a -gid 1000 \) -print -quit 2>/dev/null)" ]; then
      if ! chown -R 1000:1000 ./data/hls 2>/dev/null; then
        echo "WARNING: Could not chown ./data/hls to 1000:1000 as non-root user $(id -un) (UID $(id -u))." >&2
        echo "         If the container cannot write HLS output, run once on the host:" >&2
        echo "           sudo chown -R 1000:1000 \"$APP_DIR/data/hls\"" >&2
      fi
    fi
    set_dir_mode ./data/hls 755
  fi
fi

echo "==> Building and starting containers..."
docker compose up -d --build --remove-orphans

echo "==> Waiting for application healthcheck..."
HEALTHY=0
for i in $(seq 1 30); do
  if curl -fsS --max-time 2 "http://127.0.0.1:${PORT_VALUE}/api/health" >/dev/null 2>&1; then
    echo "==> DistruStream is healthy on 127.0.0.1:${PORT_VALUE}"
    HEALTHY=1
    break
  fi
  if [ "$i" -lt 30 ]; then
    sleep 1
  fi
done

if [ "$HEALTHY" -ne 1 ]; then
  echo "ERROR: Healthcheck did not respond within 30s on 127.0.0.1:${PORT_VALUE}/api/health" >&2
  echo "==> Recent container logs:" >&2
  docker compose logs --tail=50 >&2 || true
  exit 1
fi

echo "==> Pruning unused Docker images and stale build cache..."
docker image prune -f || echo "WARNING: docker image prune failed (continuing)." >&2
docker builder prune --filter until=168h -f || echo "WARNING: docker builder prune failed (continuing)." >&2

echo "==> Deployment complete."
