# DistruStream

A self-hosted, Owncast-inspired synchronized live video streaming web application. Upload local video files through an admin dashboard, transcode them into adaptive multi-bitrate HLS on your server, and broadcast any processed video as a synchronized live stream to all viewers.

## Features

- **Minimal Viewer UI (`/`):** Flat dark monochrome 16:9 HLS player (`hls.js` + Safari/iOS native HLS fallback) with **LIVE / PAUSED** badge, live viewer count, adaptive/manual quality selector (`Auto`, `1080p`, `720p`, `480p`, `360p`), volume controls, fullscreen, Resync to Live button, and autoplay unmute overlay.
- **Real-Time Live Synchronization:** Authoritative server state persisted in SQLite (`offline` | `live` | `paused`), 5-second sync heartbeats over Socket.IO, client-side drift correction, late-join live-edge seeking, and optional video looping.
- **Multi-Bitrate HLS Pipeline:** Streaming disk-buffered uploads (MP4, MKV, MOV, WebM), container format & protocol-whitelisted FFprobe/FFmpeg execution, single-worker persistent SQLite job queue with crash recovery, thumbnail generation, single-pass aligned-keyframe H.264/AAC HLS transcoding (never upscales beyond source height), and live FFmpeg progress (`%`, stage, speed, ETA) over Socket.IO.
- **Admin Dashboard (`/admin`):** Protected by JWT `HttpOnly` `SameSite=Strict` cookie authentication (`__Host-distrustream_token` when `COOKIE_SECURE=true`), server-side session revocation on logout, CSRF/Origin checks, Broadcast Deck (preview player, Go Live / End Stream, Play / Pause, Seek, Restart, Switch Video, Loop toggle, title/description editor), Upload & Pipeline monitor, and Video Library.
- **Hardened Production Deployment:** Multi-stage pinned-digest Docker image running as non-root `node` (UID `1000`), hardened Compose runtime (`init`, `read_only`, `tmpfs`, `cap_drop: [ALL]`, `no-new-privileges`, resource limits), TLS 1.2/1.3 Nginx config (shared security headers snippet, rate/connection limits, direct `/hls/` extension-allowlisted serving, keepalive upstream, gzip, scoped 10G streaming uploads), fail-fast `deploy.sh`, and SHA-pinned GitHub Actions CI + SSH auto-deploy.

---

## Project Structure

```text
├── .github/workflows/deploy.yml      # CI gate (typecheck/build/test/audit) + SSH deploy on main
├── nginx/
│   ├── security-headers.conf.example # Shared HTTPS security headers + HSTS snippet
│   └── site.conf.example             # Ubuntu Nginx site config (TLS, proxy, WS, direct /hls/)
├── server/                           # Node.js + TypeScript + Express + Socket.IO + SQLite + FFmpeg
│   └── src/
│       ├── config/env.ts             # Environment & persistent data path validation
│       ├── db/database.ts            # better-sqlite3 schema, sessions & repositories
│       ├── middleware/auth.ts        # JWT cookie auth, revocation & bcrypt verification
│       ├── routes/                   # REST API (/api/auth, /api/stream, /api/videos)
│       ├── services/                 # ffprobe, ffmpeg HLS transcoder, jobQueue, streamManager
│       ├── socket/index.ts           # Socket.IO origin checks, viewer tracking & admin controls
│       └── scripts/hashPassword.ts   # Interactive/stdin bcrypt hash generator
├── client/                           # React + TypeScript + Vite + Tailwind CSS + hls.js
├── Dockerfile                        # Multi-stage digest-pinned non-root build (React + Node + FFmpeg)
├── docker-compose.yml                # Hardened single-container deployment with persistent volumes
├── deploy.sh                         # Idempotent fail-fast VPS production deploy script
└── .env.example                      # Documented environment variables & optional overrides
```

---

## Environment Variables

Copy `.env.example` to `.env`, run `chmod 600 .env`, and configure:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Loopback port exposed on the VPS host (`127.0.0.1:PORT`) for Nginx. |
| `NODE_ENV` | `production` | Runtime mode (`development` or `production`). |
| `JWT_SECRET` | *(required in prod)* | Secret used to sign admin JWT cookies (`openssl rand -hex 32`; min 32 chars, no placeholders in prod). |
| `JWT_EXPIRES_IN` | `7d` | Admin session & cookie lifetime. |
| `COOKIE_SECURE` | `true` (prod) | Set `true` behind HTTPS/Certbot (enables `__Host-` cookie prefix); `false` only for local HTTP dev. |
| `ADMIN_USERNAME` | `admin` | Admin login username. |
| `ADMIN_PASSWORD_HASH` | *(strongly recommended)* | Bcrypt hash generated via `npm run hash-password` (stdin/TTY prompt). Wrap in single quotes in `.env`. |
| `ADMIN_PASSWORD` | *(dev fallback)* | Plaintext fallback if `ADMIN_PASSWORD_HASH` is blank. Strongly discouraged in production (must be ≥12 chars and non-placeholder). |
| `FFMPEG_THREADS` | `2` | Max FFmpeg CPU threads (`0` = auto). |
| `DELETE_RAW_AFTER_TRANSCODE` | `false` | Delete raw uploaded file after HLS transcoding succeeds. Recommend `true` on disk-constrained VPSes. |
| `MAX_UPLOAD_SIZE_MB` | `10240` | Max upload size in MB (`10240` = 10 GB). |
| `CORS_ORIGIN` | *(empty)* | Optional comma-separated allowed origins (leave empty behind same-origin Nginx). |

### Optional Overrides

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` *(host)* / `0.0.0.0` *(Docker)* | Bind address. Keep `127.0.0.1` when running outside Docker behind Nginx. |
| `DATA_DIR` | `./data` (`/app/data` in Docker) | Base persistent data directory. |
| `DB_DIR` | `$DATA_DIR/db` | SQLite database directory. |
| `UPLOADS_DIR` | `$DATA_DIR/uploads` | Raw upload staging directory. |
| `HLS_DIR` | `$DATA_DIR/hls` | Transcoded HLS playlists, segments, and thumbnails directory. |
| `CLIENT_DIST_DIR` | `./client/dist` | Built React SPA directory served by Express. |
| `FFMPEG_PATH` | `ffmpeg` | Custom FFmpeg executable path. |
| `FFPROBE_PATH` | `ffprobe` | Custom FFprobe executable path. |
| `MAX_VIDEO_DURATION_SECONDS` | `21600` | Maximum allowed uploaded video duration in seconds (6 hours). |
| `MAX_TRANSCODE_TIMEOUT_SECONDS` | `7200` | Maximum allowed FFmpeg transcode runtime per job in seconds (`60..86400`). |
| `HLS_GROUP` | *(empty)* | Optional host Nginx group (e.g., `www-data`) for `deploy.sh` to apply mode `750` on `./data` and `./data/hls` instead of `755`. |
| `TMPFS_SIZE` | `64m` | Docker Compose `/tmp` tmpfs size limit (`mode=1777,noexec,nosuid,nodev`). |
| `DOCKER_MEM_LIMIT` | `2g` | Docker Compose container memory limit. |
| `DOCKER_CPUS` | `2.0` | Docker Compose container CPU limit. |
| `DOCKER_PIDS_LIMIT` | `256` | Docker Compose container PID limit. |

> **Password length note:** `bcryptjs` silently truncates passwords after **72 UTF-8 bytes**. Keep admin passwords/passphrases at or under 72 UTF-8 bytes so every character contributes to entropy.

---

## Local Development

Requires **Node.js >=20** (Node 22 recommended) and **FFmpeg / FFprobe** in your `PATH`.

```bash
# 1. Install dependencies reproducibly from lockfiles (or use `npm run install:all`)
npm run ci:all

# 2. Configure local environment
cp .env.example .env
chmod 600 .env
# Edit .env: set NODE_ENV=development, COOKIE_SECURE=false, and ADMIN_PASSWORD (or ADMIN_PASSWORD_HASH)

# 3. Start backend (port 3000) and Vite dev server (port 5173) in separate terminals
npm run dev:server
npm run dev:client

# 4. Run typecheck, tests, and production build
npm run typecheck
npm test
npm run build
```

Open `http://localhost:5173` for the public viewer page and `http://localhost:5173/admin` for the admin dashboard.

---

## First-Time Ubuntu VPS Setup Checklist

### 1. Install Docker, Nginx, Certbot & Configure Firewall (`ufw`)
```bash
sudo apt update && sudo apt install -y git nginx certbot python3-certbot-nginx curl ufw
# Install Docker Engine + Compose plugin (recommended for production: Docker's official signed apt repository,
# https://docs.docker.com/engine/install/ubuntu/ ; quick convenience alternative below):
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
# Log out and back in so docker group permissions apply

# Firewall checklist: allow only SSH and HTTP/HTTPS (never expose port 3000 publicly)
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw allow 'Nginx Full'
sudo ufw enable
sudo ufw status verbose
```

### 2. Clone the Repository & Configure `.env`
```bash
sudo mkdir -p /var/www/live-stream
sudo chown -R "$USER:$USER" /var/www/live-stream
git clone <YOUR_GITHUB_REPO_URL> /var/www/live-stream
cd /var/www/live-stream

cp .env.example .env
chmod 600 .env
# Generate a strong JWT secret (64 hex chars):
openssl rand -hex 32
# Edit .env with JWT_SECRET, ADMIN_USERNAME, ADMIN_PASSWORD_HASH, and DELETE_RAW_AFTER_TRANSCODE=true (recommended on smaller disks):
nano .env
```

Generate `ADMIN_PASSWORD_HASH` without putting your password on the command line or shell history (no unpinned `npx -y`):

- **Option A — Machine with Node.js >=20 (recommended):**
  ```bash
  # Interactive hidden TTY prompt (or pipe via stdin); prints only the raw $2b$12$... hash:
  npm run hash-password
  ```
  Wrap the printed hash in single quotes in `.env`: `ADMIN_PASSWORD_HASH='<paste-hash-here>'`.
- **Option B — On the VPS using the built DistruStream image (installed `bcryptjs`, stdin only):**
  ```bash
  docker compose build
  IFS= read -r -s -p "Admin password (12-72 UTF-8 bytes): " PW && echo
  printf '%s' "$PW" | docker compose run --rm -T --no-deps --workdir /app/server app \
    node --input-type=module -e "import fs from 'node:fs'; import bcrypt from 'bcryptjs'; const pw = fs.readFileSync(0, 'utf8'); if (pw.length < 12) { console.error('ERROR: Password must be at least 12 characters.'); process.exit(1); } if (Buffer.byteLength(pw, 'utf8') > 72) { console.error('ERROR: Password must not exceed 72 UTF-8 bytes.'); process.exit(1); } console.log(\"ADMIN_PASSWORD_HASH='\" + bcrypt.hashSync(pw, 12) + \"'\");"
  unset PW
  ```
  This prints the full single-quoted `ADMIN_PASSWORD_HASH='...'` line ready to paste into `.env`.

Clear/remove `ADMIN_PASSWORD` in `.env` and confirm `chmod 600 .env`.

### 3. Persistent Data Permissions & Initial Deploy
The Docker container runs as the non-root `node` user (`UID:GID 1000:1000`). `deploy.sh` creates `./data/{db,uploads,hls}`, enforces `chmod 600 .env`, attempts `chown -R 1000:1000 ./data/db ./data/uploads ./data/hls`, sets `chmod 700` on `./data/db` and `./data/uploads`, and sets `chmod 755` on `./data` and `./data/hls` so host Nginx (`www-data`) can read `/hls/`.

If your SSH deploy user is non-root and not UID `1000` (so `deploy.sh` prints a `chown` warning), run once on the host:
```bash
sudo chown -R 1000:1000 /var/www/live-stream/data/db /var/www/live-stream/data/uploads /var/www/live-stream/data/hls
sudo chmod 700 /var/www/live-stream/data/db /var/www/live-stream/data/uploads
sudo chmod 755 /var/www/live-stream/data /var/www/live-stream/data/hls
```
*(Optional tighter HLS permissions: assign group `www-data` to both `./data` and `./data/hls` so Nginx can traverse `./data` and read `/hls/` while UID `1000` retains write access:)*
```bash
sudo chgrp www-data /var/www/live-stream/data /var/www/live-stream/data/hls
sudo chown -R 1000:www-data /var/www/live-stream/data/hls
sudo chmod 750 /var/www/live-stream/data /var/www/live-stream/data/hls
# Deploy with HLS_GROUP=www-data (subsequent ./deploy.sh runs also preserve existing 750 + non-1000 group):
HLS_GROUP=www-data ./deploy.sh
```

Run the deploy:
```bash
chmod +x deploy.sh
./deploy.sh
```

`deploy.sh` fails non-zero and prints the last 50 container log lines if `/api/health` does not respond within 30 seconds, then prunes unused images and build cache older than 168h.

### 4. Configure Nginx & Enable HTTPS
```bash
# 1. Install the shared HTTPS security headers snippet (includes HSTS — HTTPS only!)
sudo cp /var/www/live-stream/nginx/security-headers.conf.example /etc/nginx/snippets/distrustream-security-headers.conf

# 2. Provision Let's Encrypt certificate before enabling the 443 ssl block
#    `apt install nginx` auto-starts Nginx on port 80, so stop it before `--standalone`
#    (or keep Nginx running and use `--webroot -w /var/www/certbot` or `--nginx`).
sudo mkdir -p /var/www/certbot
sudo systemctl stop nginx
sudo certbot certonly --standalone -d stream.example.com

# 3. Install site config and set your domain in server_name / ssl_certificate paths
sudo cp /var/www/live-stream/nginx/site.conf.example /etc/nginx/sites-available/live-stream
sudo nano /etc/nginx/sites-available/live-stream
sudo ln -s /etc/nginx/sites-available/live-stream /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl start nginx
```

> **Nginx & TLS notes:**
> - **Never** run production admin login over plain HTTP or leave `COOKIE_SECURE=false` after enabling TLS.
> - Only include `distrustream-security-headers.conf` on HTTPS (`443 ssl`) server/location blocks because it emits `Strict-Transport-Security` (HSTS).
> - On **Nginx < 1.25.1 (including Ubuntu 22.04 / Nginx 1.18 and Ubuntu 24.04 / Nginx 1.24)**, remove `http2 on;` in `site.conf.example` and use `listen 443 ssl http2;` / `listen [::]:443 ssl http2;`.
> - **Cloudflare / extra reverse proxy:** If traffic traverses an additional proxy before Nginx, configure Nginx `set_real_ip_from` + `real_ip_header` and increase Express `trust proxy` accordingly so login rate limits and Nginx `limit_req`/`limit_conn` track real client IPs rather than the proxy IP.

### 5. Configure GitHub Actions CI & Auto-Deploy Secrets
In your GitHub repository go to **Settings → Secrets and variables → Actions** (or the `production` Environment) and add:

- `VPS_HOST` — Your VPS IP address or domain
- `VPS_USERNAME` — SSH username with access to `/var/www/live-stream` and Docker
- `VPS_SSH_KEY` — Private SSH key matching the VPS `~/.ssh/authorized_keys`
- `VPS_PORT` *(optional)* — SSH port (defaults to `22`)
- `VPS_DEPLOY_PATH` *(optional)* — Non-root absolute deployment path without `..` or metacharacters (defaults to `/var/www/live-stream`)
- `VPS_HOST_FINGERPRINT` *(optional, strongly recommended)* — VPS SSH host key SHA256 fingerprint to prevent MITM attacks. Obtain it with:
  ```bash
  ssh your-vps ssh-keygen -l -f /etc/ssh/ssh_host_ed25519_key.pub | cut -d ' ' -f2
  ```
  If omitted, deployment still runs and emits a GitHub Actions warning annotation.

Every push to `main` (or manual **Actions → Deploy to Production VPS → Run workflow**) runs the `ci` job (`npm ci`, `typecheck`, `build`, `test`, `npm audit --audit-level=high`) and only triggers SSH deployment when `ci` succeeds.

---

## Architecture Notes & Caveats

- **VOD-as-Live HLS Design:** Transcoded videos are emitted as VOD HLS playlists (`#EXT-X-ENDLIST`) under `/hls/<videoId>/`. While offline, unauthenticated `/api/stream` and Socket.IO sync payloads omit `activeVideoId` and `video`; however, once a video is live or if its UUID URL is known, its segments are served statically without per-viewer authentication and clients can technically seek ahead of the synchronized cursor. If strict spoiler/download prevention or private broadcasts are required, add signed expiring URLs (`secure_link` / `auth_request`) or dynamic sliding-window manifests.
- **Disk Usage:** Raw uploads and multi-bitrate HLS renditions coexist on disk unless `DELETE_RAW_AFTER_TRANSCODE=true` is set. Monitor VPS free disk space regularly when uploading large files.
