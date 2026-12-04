# Deploying the Remote WebTorrent Media Gateway (`WEBTORRENT_GATEWAY_URL`)

Shared cPanel hosting (`cloud.mysrver.top` / `51.79.176.96`) blocks outbound UDP and non-80/443 TCP ports, so server-side BitTorrent peers time out when run directly on cPanel.

Running the standalone stateless WebTorrent Gateway (`scripts/webtorrent-gateway.mjs`) on an unfirewalled VPS, Railway service, Fly.io machine, or Docker host unlocks all **23,272** torrent-backed titles over standard HTTPS (`443`).

## 1. Quick Start on Any Ubuntu/Debian VPS or Container Host

### Option 1: Docker
```bash
docker build -f Dockerfile.gateway -t familyflix-gateway .
docker run -d --name familyflix-gateway --restart always \
  -p 8080:8080 \
  -e PORT=8080 \
  familyflix-gateway
```

### Option 2: Direct Node.js (`>= 20`)
```bash
npm install webtorrent@3.0.21
PORT=8080 node scripts/webtorrent-gateway.mjs
```

### Expose via Cloudflare Tunnel (`familyflix-origin.demuregram.com`)
```bash
cloudflared tunnel run --url http://localhost:8080 familyflix-origin
```
Verify health:
```bash
curl https://familyflix-origin.demuregram.com/health
# {"ok":true,"service":"familyflix-webtorrent-gateway",...}
```

## 2. Connect to FamilyFlix (No SSH Needed)
1. Open **Admin Studio → Site Settings** (`https://familyflix.demuregram.org/admin/settings`).
2. Paste `https://familyflix-origin.demuregram.com` into **WebTorrent Media Gateway URL**.
3. Click **Test Connection** to confirm `/health` responds, then click **Save Gateway**.

*(Alternatively set `WEBTORRENT_GATEWAY_URL=https://familyflix-origin.demuregram.com` in `~/apps/familyflix/.env` and restart the Node app.)*
