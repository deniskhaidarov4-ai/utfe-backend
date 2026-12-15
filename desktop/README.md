# Desktop setup (local-a and local-b)

Each desktop runs the same stateless backend image and its own Caddy reverse
proxy. Each desktop has its own Tailscale Funnel URL. Do not expect one Funnel
URL to move between machines.

## Files

- `docker-compose.yml`: backend (127.0.0.1:7860), Caddy (host network, :8443),
  Watchtower (auto-updates backend and caddy every 5 minutes).
- `Caddyfile`: prefers local backend `127.0.0.1:7860`, falls back to
  `OTHER_DESKTOP_IP:7860` with health checks and `lb_policy first`.
- `env.example`: copy to `.env` per desktop.

## Prerequisites on both desktops

1. Docker Engine + Compose v2.
2. Tailscale installed, logged in to the same tailnet, with Funnel enabled for
   the tailnet in the Tailscale admin console. MagicDNS is NOT required.
3. Note each desktop's tailnet IP: `tailscale ip -4`.

## Steps on local-a

```bash
cd desktop
cp env.example .env
# edit .env: OTHER_DESKTOP_IP = local-b tailnet IP, CORS_ORIGINS = dev+prod HF origins

# Option A: build the image locally from this repo
docker compose build backend

# Option B: pull the image published by GitHub Actions (tag from the workflow)
docker compose pull backend

docker compose up -d

# Verify local backend and Caddy
curl -s http://127.0.0.1:7860/
curl -s http://127.0.0.1:8443/healthz

# Expose Caddy through Tailscale Funnel on public HTTPS port 8443
sudo tailscale funnel --bg --https=8443 http://127.0.0.1:8443
# Check the printed Funnel URL: https://local-a.<tailnet>.ts.net:8443
```

Run the same steps on local-b, with `OTHER_DESKTOP_IP` set to local-a's
tailnet IP. Both desktops should expose Funnel port 8443.

Tailscale Funnel only exposes ports **443, 8443 and 10000**. Do not try to
publish port 7860 through Funnel.

## Point the frontend at the Funnel URLs

`frontend/metroConfig.js` has placeholder hostnames
(`https://local-a.tailnet.ts.net`, `https://local-b.tailnet.ts.net`). Replace
them with the two real Funnel base URLs (no trailing slash). You can also
override at runtime without editing files:

```js
window.METRO_BACKENDS = [
  { id: 'local-a', url: 'https://YOUR-LOCAL-A.ts.net:8443', kind: 'local' },
  { id: 'local-b', url: 'https://YOUR-LOCAL-B.ts.net:8443', kind: 'local' },
  { id: 'cloud', url: 'https://utfe-backend.onrender.com', kind: 'cloud' }
];
// or persist:
localStorage.setItem('metroBackends', JSON.stringify(window.METRO_BACKENDS));
```

## Updates

- Watchtower in the Compose stack polls `ghcr.io/deniskhaidarov4-ai/utfe-backend:latest`
  every 300 seconds and recreates the backend when the tag changes. Point
  `image:` at a concrete digest/tag or retag `:latest` in CI if you want strict
  pinning.
- Alternative: a systemd timer or cron running
  `cd /path/to/desktop && docker compose pull backend && docker compose up -d backend`
  every 15 minutes. Example crontab:
  `*/15 * * * * cd /home/USER/utfe-backend/desktop && docker compose pull backend >/dev/null 2>&1 && docker compose up -d backend >/dev/null 2>&1`

## Notes

- Caddy runs with `network_mode: host` on Linux. If host networking is not
  available (Docker Desktop on macOS/Windows), run Caddy directly on the host
  (`caddy run --config Caddyfile`) or use the other desktop's tailnet IP
  explicitly; do not rely on MagicDNS inside Docker.
- `CORS_ORIGINS` is an exact allow-list. Keep the dev and prod HF origins only.
- Do not print or commit any secrets. The backend has no secrets; Render's
  deploy hook stays in GitHub Secrets.
- Healthcheck: `GET /` returns `{"status":"ok","tier":"local-pc"}` on desktops
  and `cloud-free` on Render.
- To restart Funnel on boot: `sudo tailscale funnel --bg --https=8443 http://127.0.0.1:8443`
  is persistent in Tailscale's state after the first run; verify with
  `tailscale funnel status`.
