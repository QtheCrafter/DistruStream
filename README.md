# DistruStream

A self-hosted, Owncast-inspired synchronized live video streaming web application. Upload local video files through an admin dashboard, transcode them into adaptive multi-bitrate HLS on your server, and broadcast any processed video as a synchronized live stream to all viewers.

## Features

- **Owncast-Style Viewer UI (`/`):** Clean dark-mode 16:9 HLS player (`hls.js` + Safari/iOS native HLS fallback) with **LIVE / PAUSED** badge, live viewer count, adaptive/manual quality selector (`Auto`, `1080p`, `720p`, `480p`, `360p`), volume controls, fullscreen, Resync to Live button, and graceful autoplay unmute overlay.
- **Real-Time Live Synchronization:** Authoritative server state persisted in SQLite (`offline` | `live` | `paused`), 5-second sync heartbeats over Socket.IO, client-side drift correction (ignores <1.5s jitter, auto-resyncs >2.5s drift), late-join live-edge seeking, and optional video looping.
- **Multi-Bitrate HLS Pipeline:** Streaming disk-buffered uploads (MP4, MKV, MOV, WebM), single-worker persistent SQLite job queue with crash recovery, FFprobe inspection, thumbnail generation, single-pass aligned-keyframe H.264/AAC HLS transcoding (never upscales beyond source height), and live FFmpeg progress (`%`, stage, speed, ETA) over Socket.IO.
- **Admin Dashboard (`/admin`):** Protected by JWT `HttpOnly` `SameSite=Lax` cookie authentication (`/admin/login`), Broadcast Deck (preview player, Go Live / End Stream, Play / Pause, Seek, Restart, Switch Video, Loop toggle, title/description editor), Upload & Pipeline monitor, and Video Library.
- **Production Deployment Ready:** Multi-stage Docker + Docker Compose with persistent host volumes, Ubuntu Nginx site config (10G streaming uploads, WebSockets, direct `/hls/` serving with proper MIME & caching rules, Certbot-ready), `deploy.sh`, and GitHub Actions SSH auto-deploy.

---

## Project Structure

```text
├── .github/workflows/deploy.yml  # GitHub Actions SSH auto-deploy on push to main
├── nginx/site.conf.example       # Ubuntu Nginx site config (proxy, WS, direct /hls/)
├── server/                       # Node.js + TypeScript + Express + Socket.IO + SQLite + FFmpeg
│   └── src/
│       ├── config/env.ts         # Environment & persistent data path config
│       ├── db/database.ts        # better-sqlite3 schema & repositories
│       ├── middleware/auth.ts    # JWT cookie auth & bcrypt/fallback verification
│       ├── routes/               # REST API (/api/auth, /api/stream, /api/videos)
│       ├── services/             # ffprobe, ffmpeg HLS transcoder, jobQueue, streamManager
│       ├── socket/index.ts       # Socket.IO viewer tracking & authenticated admin controls
│       └── scripts/hashPassword.ts
├── client/                       # React + TypeScript + Vite + Tailwind CSS + hls.js
│   └── src/
│       ├── components/           # VideoPlayer, BroadcastDeck, UploadPanel, VideoLibrary
│       ├── context/AuthContext.tsx
│       ├── lib/                  # REST API, XHR upload progress, Socket.IO client
│       └── pages/                # ViewerPage (/), AdminLoginPage (/admin/login), AdminPage (/admin)
├── Dockerfile                    # Multi-stage build (React + Node + FFmpeg)
├── docker-compose.yml            # Single-container deployment with persistent volumes
├── deploy.sh                     # Idempotent VPS production deploy script
└── .env.example                  # Documented environment variables
```

---

## Environment Variables

Copy `.env.example` to `.env` and configure:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Loopback port exposed on the VPS host (`127.0.0.1:PORT`) for Nginx. |
| `NODE_ENV` | `production` | Runtime mode (`development` or `production`). |
| `JWT_SECRET` | *(required in prod)* | Secret used to sign admin JWT cookies (`openssl rand -hex 32`). |
| `JWT_EXPIRES_IN` | `7d` | Admin session cookie lifetime. |
| `COOKIE_SECURE` | `true` (prod) | Set `true` behind HTTPS/Certbot; `false` for local HTTP dev. |
| `ADMIN_USERNAME` | `admin` | Admin login username. |
| `ADMIN_PASSWORD_HASH` | *(recommended)* | Bcrypt hash generated via `npm run hash-password -- "<password>"`. Wrap in single quotes in `.env`. |
| `ADMIN_PASSWORD` | *(fallback)* | Plaintext fallback password if `ADMIN_PASSWORD_HASH` is blank. |
| `FFMPEG_THREADS` | `2` | Max FFmpeg CPU threads (`0` = auto). |
| `DELETE_RAW_AFTER_TRANSCODE` | `false` | Delete raw uploaded file automatically once HLS conversion succeeds. |
| `MAX_UPLOAD_SIZE_MB` | `10240` | Max upload size in MB (`10240` = 10 GB). |
| `CORS_ORIGIN` | *(empty)* | Optional comma-separated origins (not needed behind same-origin Nginx). |

---

## Local Development

Requires **Node.js 20+** and **FFmpeg / FFprobe** in your `PATH`.

```bash
# 1. Install dependencies
npm run install:all

# 2. Configure local environment
cp .env.example .env
# Edit .env: set NODE_ENV=development, COOKIE_SECURE=false, and ADMIN_PASSWORD

# 3. Start backend (port 3000) and Vite dev server (port 5173) in separate terminals
npm run dev:server
npm run dev:client
```

Open `http://localhost:5173` for the public viewer page and `http://localhost:5173/admin` for the admin dashboard.

---

## First-Time Ubuntu VPS Setup Checklist

### 1. Install Docker, Nginx, and Certbot on the VPS
```bash
sudo apt update && sudo apt install -y git nginx certbot python3-certbot-nginx curl
# Install Docker Engine + Compose plugin (if not already installed):
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
# Log out and back in so docker group permissions apply
```

### 2. Clone the Repository & Configure `.env`
```bash
sudo mkdir -p /var/www/live-stream
sudo chown -R "$USER:$USER" /var/www/live-stream
git clone <YOUR_GITHUB_REPO_URL> /var/www/live-stream
cd /var/www/live-stream

cp .env.example .env
# Generate a strong JWT secret:
openssl rand -hex 32
# Edit .env with JWT_SECRET, ADMIN_USERNAME, and ADMIN_PASSWORD_HASH (or ADMIN_PASSWORD):
nano .env
```

*(Optional)* Generate a bcrypt hash for `ADMIN_PASSWORD_HASH` using Docker (no local Node required):
```bash
docker run --rm node:22-slim npx -y bcryptjs hash "your-strong-password" 12
```

### 3. Run Initial Deploy
```bash
chmod +x deploy.sh
./deploy.sh
```

### 4. Configure Nginx & Enable HTTPS with Certbot
```bash
sudo cp /var/www/live-stream/nginx/site.conf.example /etc/nginx/sites-available/live-stream
sudo nano /etc/nginx/sites-available/live-stream   # Set your domain in server_name
sudo ln -s /etc/nginx/sites-available/live-stream /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx

# Provision free Let's Encrypt SSL certificate
sudo certbot --nginx -d stream.example.com
```

### 5. Configure GitHub Actions Auto-Deploy Secrets
In your GitHub repository go to **Settings → Secrets and variables → Actions** and add:

- `VPS_HOST` — Your VPS IP address or domain
- `VPS_USERNAME` — SSH username with access to `/var/www/live-stream` and Docker
- `VPS_SSH_KEY` — Private SSH key matching the VPS `~/.ssh/authorized_keys`
- `VPS_PORT` *(optional)* — SSH port (defaults to `22`)
- `VPS_DEPLOY_PATH` *(optional)* — Deployment directory on VPS (defaults to `/var/www/live-stream`)

Every push to `main` (or manual **Actions → Deploy to Production VPS → Run workflow**) will automatically pull, rebuild, and restart the container while preserving `./data/db`, `./data/uploads`, and `./data/hls`.
