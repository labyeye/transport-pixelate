# Deployment

## What you need
| Component | Notes |
|---|---|
| MongoDB 6+ | Use a managed cluster or a replica set; **take backups** (see below). |
| Node.js 22 | API (`backend/`). |
| Static hosting / nginx | Serves `frontend/dist` and proxies `/api` and `/socket.io` to the API. |
| HTTPS | Terminate TLS in front (Caddy, Traefik, cloud load balancer). Required for the mobile app on Android release builds and for browser geolocation/secure cookies. |
| Persistent disk | `UPLOAD_DIR` holds uploaded documents; back it up with the database. |

## Configuration (`backend/.env`)
| Variable | Required | Purpose |
|---|---|---|
| `MONGO_URI` | yes | Database connection string |
| `JWT_SECRET`, `JWT_REFRESH_SECRET` | yes | Different, random, ≥ 32 characters (`openssl rand -hex 32`). **The API refuses to start in production with weak, placeholder or identical values.** |
| `ALLOWED_ORIGINS` | production | Comma-separated web origins allowed by CORS/Socket.IO |
| `APP_URL` | recommended | Public web URL used in invitation/reset links |
| `NODE_ENV=production`, `PORT` | yes / optional | |
| `UPLOAD_DIR` | recommended | Absolute path on a persistent volume |
| `SMTP_*` | optional | Email (security mail and notifications) |
| `TWILIO_*`, `WHATSAPP_*` | optional | SMS / WhatsApp |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | optional | Online fee payment |

Secrets never go in the web build or the mobile app. Do not commit `.env`.

## Option A — Docker Compose (single host)
```bash
cp backend/.env.example .env      # fill in secrets; set ALLOWED_ORIGINS and APP_URL to your public https URL
docker compose up -d --build  # web on :8080, API and MongoDB internal
curl http://localhost:8080/api/v1/health   # {"success":true,"db":"up",...}
```
**Status: the compose file passes `docker compose config`; the images have not been built or run in this repository's
environment (the Docker daemon was not running).** Build and smoke-test before relying on them.

## Option B — without containers
```bash
# API
cd backend && npm ci --omit=dev
NODE_ENV=production node src/server.js     # run under systemd/pm2; one instance per database is fine
# Web
cd frontend && npm ci && npx vite build         # publish frontend/dist; use frontend/nginx.conf as the server block
```

## Local development
```bash
cd backend && cp .env.example .env && npm install && npm run dev           # needs a MongoDB
# or, with no MongoDB installed:
cd backend && npm install && npm run dev:memory                            # in-memory, data lost on exit
cd frontend && npm install && npm run dev                                   # http://localhost:5175
```
Tests: `cd backend && npm test` (143, uses an in-memory MongoDB), `cd frontend && npm test`, `cd NestTransport && npx jest`.
Lint: `npm run lint` in each project.

## Operations
- **Health**: `GET /api/v1/health` → 200 `{db:"up"}` or 503 `{db:"down"}` (use for load balancer checks).
- **Backups & Restore (OPS-01)**:
  - Run `./scripts/backup.sh` via cron (e.g. `0 2 * * * BACKUP_DIR=/var/backups/nest-transport /opt/nest-transport/scripts/backup.sh` followed by off-host sync `rclone`/`aws s3 sync`). It captures both `mongo.archive.gz` (from the authenticated replica set) and `uploads.tar.gz` at the same point in time.
  - Restore drill: run `./scripts/restore.sh /var/backups/nest-transport/<timestamp>` against a staging container and verify login + a sample document download before touching production.
- **Rollback**: Stop `api`, restore the snapshot taken prior to deployment (`./scripts/restore.sh <pre-deploy-backup>`), checkout the previous release image/commit tag, and `docker compose up -d --build` (or `pm2 reload ecosystem.config.js`).
- **Retention**: GPS history is purged hourly per organization (`gpsRetentionDays`, default 90, set under Settings). Audit logs
  are kept indefinitely; archive them to cold storage if volume becomes a concern.
- **Scaling**: the API is stateless apart from Socket.IO connections; background notification jobs claim delivery rows atomically and skip expired organizations. Running multiple API instances requires a Socket.IO Redis adapter if realtime updates span nodes.
- **Razorpay**: register `https://<host>/api/v1/billing/razorpay/webhook` for `payment.captured` with the same secret as
  `RAZORPAY_WEBHOOK_SECRET`.
- **Logs**: request logs go to stdout (`morgan`) and unhandled errors log structured `requestId` + `stack`; passwords, tokens and keys are never logged.

## Production checklist
- [ ] Strong, distinct JWT secrets; `NODE_ENV=production`; `ALLOWED_ORIGINS` and `APP_URL` set to the https origin
- [ ] TLS in front; HSTS at the proxy
- [ ] MongoDB not exposed publicly; authentication enabled; backups scheduled and restore tested
- [ ] Uploads volume persistent and backed up
- [ ] SMTP configured (needed for emailed invitations/resets) or admins know to share links by hand
- [ ] Razorpay tested in **test mode** end to end before live keys
- [ ] Mobile app built against the https API URL; background-location behaviour tested on real devices
