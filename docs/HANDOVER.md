# Handover — Metro view, LOOM backend, desktop failover

Date: 2026-12-15. Backend repo: `utfe-backend` (this working copy). Frontend files: `frontend/`.

## What changed

### Backend (repo root)

- `server.js` — real gateway/dispatcher replacing the stub:
  - exact CORS allow-list from `CORS_ORIGINS`, 50 MB JSON limit, structured errors.
  - `GET /` returns `{"status":"ok","tier":"<nodeTier>","contractVersion":1}`.
    The wire contract is in `docs/CONTRACT.md`; `fixtures/` holds a sample
    request and response pair.
  - `GET /health` adds tier, version, handler status, queue and cache stats.
  - `GET /api/handlers` lists registered handlers.
  - `POST /api/octilinearize` keeps the `{ geojson, tier }` contract, clamps tier,
    validates, rate limits, caches, queues and calls the LOOM handler.
  - `POST /api/dispatch/:name` is the generic dispatcher entry for future
    handlers (NumPy/SciPy ridership, OR-Tools scheduling).
- `src/tiers.js` — `cloud-free` vs `local-pc` limits and tier clamp.
- `src/dispatcher.js` — FIFO queue, bounded concurrency, per-job timeout,
  abort signals, queue timeout, stats; rejects timeouts even if a handler
  ignores the abort signal.
- `src/handlers/loom.js` — `topo | loom | octi` pipeline with child-process
  hygiene (`EPIPE` ignored, stderr tail captured, `SIGKILL` on timeout/abort),
  no Gurobi, metadata reattachment by stable `station_id`, pointer-id remap.
- `src/cache.js`, `src/rateLimiter.js`.
- `Dockerfile` — multi-stage Debian bookworm build. Builder installs LOOM deps
  and builds `topo`, `loom`, `octi` at pinned commit
  `1e4757838104d1e4d22186c9b77d5fc4b98681a0` without Gurobi. Runtime has Node 20,
  LOOM binaries, runtime libs, `python3`, `python3-numpy`, `python3-scipy`.
  BuildKit cache mounts for apt and build. Non-root user, healthcheck.
- `dockerfile` (lowercase) removed; `Dockerfile` is used.
- `.github/workflows/docker-publish.yml` — same GHCR tag and Render deploy hook
  logic, plus Buildx GHA cache and explicit `file: ./Dockerfile`. No secrets
  printed or added.
- `tests/gateway.test.mjs` — gateway tests, tier clamp, CORS, rate limit,
  dispatcher timeout/queue, cache, real LOOM pipeline (when binaries exist).
- `scripts/verify-live.mjs` — live checks for GET /, adapter -> POST from dev
  origin, tier clamp, CORS allow/block.
- Docs: `PLAN.md`, `docs/LOOM_SPIKE.md`, this file.

### Frontend (`frontend/`)

Source was fetched from the live dev Space
`https://dhyder-ufa-transit-flow-estimation-dev.static.hf.space` and is included
here so the changes are reviewable and testable. Copy changed/new files to the
Space to deploy.

New modules:
- `metroAdapter.js` — canonical stops (explicit groups, unmerged, waypoints,
  name normalization, 200 m/250 m guarded auto-clustering, stable IDs from
  sorted member IDs, bidirectional metadata), dry-run inspect,
  `workspaceToLoomGeoJSON` (GeoJSON `[lon, lat]`, segment dedupe, override >
  cache priority, longest conflict, 30 m splitting), defensive metadata
  reattachment, canonical hash.
- `octilinearSnap.js` — client-side quantize-to-45° + re-intersect reference
  implementation in the conformal planar frame, plus max-deviation helper.
- `metroConfig.js` — backend candidates (`local-a`, `local-b`, cloud default
  `https://utfe-backend.onrender.com`), timeouts, localStorage/window overrides.
- `metroBackend.js` — failover router: parallel local probes (2.5 s), cloud
  probe with 45 s wake timeout, healthy/cold/down states, local-a -> local-b ->
  cloud -> client-snap, memory LRU keyed by canonical hash + tier + options.
- `metroView.js` — SVG Metro renderer using app visual tokens, route colors,
  hover tooltip, click pin/highlight, waypoint/label styling, resize support.
- `metroInit.js` — view toggle, status line, refresh, wraps `drawAllRoutes` to
  refresh Metro when active, does not alter map behavior.
- `tests/metro.test.mjs` — adapter, clustering guards, stable IDs,
  bidirectional metadata, segment priority, 30 m split, coordinate flip,
  octilinear snap, failover, cache (17 tests).

Modified:
- `app.js` imports `metroInit.js`.
- `index.html` adds Geographic/Metro toggle, refresh button, status, overlay.
- `styles.css` adds Metro view styles at the end.
- `state.js` schema 29 -> 30, adds optional `stationGroups`, `unmergedStops`.
- `workspace.js`, `workspacePayload.js`, `hydration.js`,
  `workspaceMigrations.js` persist/read/normalize the optional fields.
- No existing map, route, stop, tab, or model code was changed.

Note: the fetched frontend has the Geographic Leaflet map. It has no
Thermometer view in this snapshot. The Metro toggle sits inside the Map tab,
so nothing existing was removed or restructured.

### Desktop (`desktop/`)

- `docker-compose.yml` — backend (`NODE_TIER=local-pc`, `MAX_CONCURRENCY=2`,
  127.0.0.1:7860, healthcheck, 4 GB cap), Caddy (host network, :8443,
  healthcheck), Watchtower.
- `Caddyfile` — prefers `127.0.0.1:7860`, falls back to `$OTHER_DESKTOP_IP:7860`,
  `lb_policy first`, health checks.
- `env.example`, `README.md` — two-desktop setup, Tailscale Funnel commands,
  ports (443/8443/10000 only), update options.

## Verification performed in this VM

- `node --test frontend/tests/*.test.mjs`: 17 pass, 0 fail.
- `LOOM_BIN_DIR=<spike build> node --test tests/*.test.mjs`: 10 pass, 0 fail,
  including real LOOM pipeline (labels restored, octilinear output in planar
  frame, tier clamped) and dispatcher timeout/queue behavior.
- `node scripts/verify-live.mjs` against the current Render stub:
  - `GET https://utfe-backend.onrender.com/` -> 200, `tier=cloud-free`
    (cold start took ~12 s in this run).
  - POST from dev Space origin with `tier: "local-pc"` -> 200, ACAO present,
    `requestedTier=local-pc`, `tier=cloud-free`, response GeoJSON.
  - POST from `https://huggingface.co` -> no ACAO; `https://example.com` -> no
    ACAO.
  - Prod Space origin `https://dhyder-ufa-transit-flow-estimation.static.hf.space`
    already receives ACAO, so both dev and prod origins are in Render
    `CORS_ORIGINS`.
  - Note: the live endpoint is still the old echo stub until the new image is
    deployed; `engine` was absent/echo. `engine=loom` is expected after deploy.
- Local integrated check: new `server.js` with real LOOM binaries served the
  verify script with `engine=loom` (see command in final report).
- Could not check: Docker image build (no Docker daemon here), Tailscale Funnel
  on real desktops, and the Metro UI in a browser (not visually viewed).

## Decisions and reasons

- LOOM native format is GeoJSON FeatureCollections; point `id` is unstable,
  `station_id`/`station_label` survive, custom metadata does not. Reattach by
  `station_id`.
- `octi -m ilp --ilp-solver glpk` segfaults on a toy network. Use heuristic mode
  (`-m heur --ilp-solver glpk --retry-on-error`). `loom` uses `comb-no-ilp`.
- LOOM snaps in projected/Mercator space. The SVG renderer projects longitude by
  `cos(meanLat)` and latitude directly; the client snap works in the same
  conformal planar frame, so LOOM and fallback agree visually.
- Waypoints are LOOM nodes with empty `station_label`; they are never merged.
- Cloud limits: 1500 nodes / 4000 segments, 1 concurrent job, 45 s timeout,
  12 queued max, 30 req/min/IP, cache 24. `local-pc`: 20000 nodes, 2 concurrent,
  120 s, 60 queued, 120 req/min, cache 64. Env overrides exist
  (`MAX_CONCURRENCY`, `REQUEST_TIMEOUT_MS`, `QUEUE_MAX`, `RATE_LIMIT_PER_MIN`,
  `CACHE_MAX`, `LOOM_BIN_DIR`, `LOOM_ENABLED=false` for diagnostics only).
- Tier clamp happens in the gateway on every request regardless of frontend
  tier advertisement.

## Unresolved risks / things to watch

- Docker build of LOOM on `debian:bookworm` is unverified here (no Docker).
  The spike compiled on Ubuntu 24.04 with GLPK only; the Dockerfile also installs
  `coinor-libcbc-dev` as in LOOM CI, but the gateway uses heuristics. If the CI
  build fails, check compiler errors first; removing CBC packages is safe.
- Render 512 MB: 300 nodes / 565 edges peaked ~108 MB in the spike. 1500 nodes is
  an estimate below the cap; if a very large network still OOMs on cloud, lower
  `maxNodes` in `src/tiers.js` or return the structured 503 (frontend falls back
  to client snap).
- Render free cold start (~50 s) is expected. Cloud probe allows 45 s and cloud
  cold POST allows 75 s; if Render takes longer, the router falls back and the
  next request retries.
- LOOM build time in GitHub Actions may be several minutes; GHA cache is enabled.
- Frontend Tailscale Funnel URLs in `metroConfig.js` are placeholders and must
  be replaced with the real hostnames (with `:8443` if Funnel uses that port).
- The Metro SVG label placement is simple (right of station); dense networks may
  need collision avoidance later. No visual browser review was done here.
- No end-to-end browser test of failover was run; failover logic is covered by
  unit tests with injected fetch.

## Dev and prod backends

| | prod | dev |
| --- | --- | --- |
| GitHub branch | `main` | `dev` |
| Image tag | `ghcr.io/deniskhaidarov4-ai/utfe-backend:latest` (plus `:<sha>`) | `ghcr.io/deniskhaidarov4-ai/utfe-backend:dev` (plus `:<sha>`) |
| Render service | `utfe-backend`, `https://utfe-backend.onrender.com` | `utfe-backend-dev`, `https://utfe-backend-dev.onrender.com` |
| Render deploy hook secret | `RENDER_DEPLOY_HOOK_URL` | `RENDER_DEPLOY_HOOK_URL_DEV` |
| Frontend Space | prod Space | dev Space |
| `CORS_ORIGINS` | prod Space origin only | dev Space origin only |
| `NODE_TIER` | `cloud-free` | `cloud-free` |

`.github/workflows/docker-publish.yml` runs on every push to `main` or `dev`:

- `dev` push: builds and pushes `:dev` and `:<sha>`, then calls the dev hook.
- `main` push: builds and pushes `:latest` and `:<sha>`, then calls the prod hook.

A push to `dev` does not touch prod. A push to `main` does not touch dev.
The desktop Compose pulls `:latest`, which comes from `main`.

Frontend files per Space are the same except `metroConfig.js`: the dev Space
uses `https://utfe-backend-dev.onrender.com` for the cloud candidate, and the
prod Space keeps `https://utfe-backend.onrender.com`. `contractVersion` must
match on both sides.

The runtime image installs `coinor-libcbc3` because the Docker build links
`loom` against the COIN-OR libraries that the builder stage installs.
`scripts/verify-live.mjs` picks the expected CORS origin from the
`BACKEND_URL` hostname (a `dev` label means dev; `TARGET_ENV` overrides it).
The prod backend must allow the prod origin and block the dev origin; the dev
backend must allow the dev origin and block the prod origin. Both runs exit 0:

```bash
node scripts/verify-live.mjs
BACKEND_URL=https://utfe-backend-dev.onrender.com node scripts/verify-live.mjs
```

## Manual steps for you

1. **Backend deploy**
   - Commit/merge the backend changes and push to `main` so
     `.github/workflows/docker-publish.yml` builds the LOOM image and triggers
     Render. (`RENDER_DEPLOY_HOOK_URL` is already set; do not print it.)
   - Render env (already set; confirm only):
     - `NODE_TIER=cloud-free`
     - `CORS_ORIGINS` must contain only the prod Space origin:
       `https://dhyder-ufa-transit-flow-estimation.static.hf.space`.
       The dev Space origin belongs to the dev Render service only.
     - Do not set `PORT` (Render injects 10000).
   - After deploy run:
     ```bash
     node scripts/verify-live.mjs
     ```
     Expect the same checks to pass and `engine=loom` in the POST response.
     Cold start may need ~50 s on the first request.

2. **Frontend deploy (dev Space first)**
   - Copy these new files into the Space root: `metroAdapter.js`,
     `octilinearSnap.js`, `metroConfig.js`, `metroBackend.js`, `metroView.js`,
     `metroInit.js`.
   - Copy these modified files: `app.js`, `index.html`, `styles.css`, `state.js`,
     `workspace.js`, `workspacePayload.js`, `hydration.js`,
     `workspaceMigrations.js`.
   - Edit `metroConfig.js` `DEFAULT_BACKENDS` URLs to your two real Funnel URLs;
     keep cloud as `https://utfe-backend.onrender.com`.
   - Open the dev Space, Map tab, click "Metro". Check status line shows backend,
     tier, and fallback state. Toggle back to Geographic and confirm the map and
     existing features are unchanged.
   - Promote the same files to the prod Space after dev testing.

3. **Desktop local-a / local-b**
   - Follow `desktop/README.md` on both machines: copy `.env`, set
     `OTHER_DESKTOP_IP`, run `docker compose up -d`, enable Funnel on 8443.
   - Confirm each desktop independently: `curl http://127.0.0.1:7860/` returns
     `tier: local-pc`; `curl http://127.0.0.1:8443/` returns the same through
     Caddy; then test the public Funnel URL.
   - Optional: verify failover by stopping the backend on local-a and checking
     Caddy on local-a still answers through local-b.

4. **Credentials / accounts**
   - No new accounts, cards, or secrets are needed. All required secrets already
     exist (GitHub `RENDER_DEPLOY_HOOK_URL`). Do not paste it into files or chat.
