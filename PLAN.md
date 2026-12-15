# Metro view plan (octilinear schematic)

## Goal

Add a third "Metro" view to the existing transit-planning app without changing the
existing Geographic map (or any other existing view). The Metro view is powered by a
stateless Docker backend around the open-source LOOM suite, with a client-side
octilinear snap as a first-class fallback and test oracle.

The frontend contract stays **GeoJSON in / GeoJSON out**. LOOM native details stay
behind the backend seam.

## Architecture

```
Frontend Static Space (JS)
  Metro adapter (workspace -> canonical GeoJSON)
  Failover router: local-a -> local-b -> cloud -> client-snap
  Metro SVG renderer
        |  GeoJSON in/out (HTTPS, CORS allow-list)
        v
Stateless Docker backend (one image, three placements)
  Express gateway / dispatcher
    - CORS, 50 MB JSON, rate limit, LRU cache, FIFO queue, timeouts
    - tier clamp by NODE_TIER (cloud-free never runs local-pc)
    - handler registry: loom first; future numpy/scipy and ortools handlers
  LOOM handler
    - GeoJSON -> topo -> loom -> octi -> GeoJSON
    - reattaches metadata by stable station_id
  local-a (Tailscale Funnel + Caddy)  local-b (Tailscale Funnel + Caddy)
  cloud-free (Render Free, 512 MB)
```

## Decisions

1. **LOOM is usable.** The Phase 0 spike proved `topo | loom | octi` works without
   Gurobi. GLPK is enough. LOOM input *and* output are GeoJSON FeatureCollections
   (see `docs/LOOM_SPIKE.md`). Node `id`s are unstable internal pointers; `station_id`
   and `station_label` survive all stages, and `lines` survive on edges. Metadata is
   reattached by `station_id`.
2. **No ILP in `octi`.** `octi -m ilp --ilp-solver glpk` crashed (SIGSEGV) on the
   toy network in the spike. Production uses `-m heur --ilp-solver glpk
   --retry-on-error`, which was fast and low-memory. `loom` uses `comb-no-ilp`.
3. **Waypoints enter LOOM as nodes** with an empty `station_label`. LOOM treats
   unlabeled degree-2 nodes as non-station geometry points and can contract them.
   They are never merged into station clusters.
4. **Canonical stop IDs** are `cs_<hash>` derived from the sorted member stop IDs
   (not array indices), so IDs are stable across reloads and reorderings.
5. **Auto-clustering** merges non-waypoint stops only when normalized names match
   and every pair of members is within 250 m (candidate members within 200 m of the
   cluster seed/name match). This prevents corridor-long chaining.
6. **Directional suffixes only.** Normalization strips trailing directional
   parentheticals (`(нечётная)`, `(чётная)`, `(в город)`, `(из города)`, `(в центр)`),
   replaces `ё` with `е`, lowercases and collapses whitespace. Other parentheticals
   stay part of the name.
7. **Segment priority:** `segmentOverrides` > `segmentCache`; conflicting candidates
   for the same undirected stop pair resolve to the longest polyline. Polylines are
   split at a canonical stop only when that stop is within 30 m of a polyline point.
8. **Coordinates:** workspace stores `[lat, lon]`; GeoJSON uses `[lon, lat]`.
9. **Failover states:** `healthy`, `cold`, `down`. Local probes time out at ~2.5 s,
   cloud probes wait up to 45 s for free-tier wake. Candidate order is always
   local-a, local-b, cloud, client-snap. A cold local is still tried before cloud; a
   cold cloud is woken before falling back to client snap.
10. **Backend failure is structured.** Timeouts, queue full, LOOM failure and rate
    limits return JSON errors with a `code`; the frontend moves to the next candidate
    or client snap.
11. **Caching key** is a canonical hash of the canonical stop/segment set plus tier
    and layout options, not raw JSON bytes. Both the gateway and the frontend use
    this idea.
12. **Desktop failover** uses one Tailscale Funnel per desktop. Caddy listens on
    8443 and prefers `127.0.0.1:7860`, then the other desktop's tailnet IP:7860 with
    health checks and `lb_policy first`.
13. **Existing views untouched.** The fetched dev frontend has the Geographic
    Leaflet map. No Thermometer view exists in this snapshot, so the Metro toggle is
    added inside the Map tab and the map code is not changed. Metro redraws are
    triggered when `drawAllRoutes` runs.

## Execution order

1. Phase 0 spike: build LOOM without Gurobi, test toy + 300-stop + Freiburg networks,
   record CLI/flags/time/RSS/property behavior in `docs/LOOM_SPIKE.md`. (Done.)
2. Backend gateway + LOOM handler + tests + multi-stage Dockerfile + workflow.
3. Frontend: schema fields, canonical adapter, workspace->GeoJSON, octilinear snap,
   failover router, Metro SVG renderer, view toggle, tests.
4. Desktop Compose + Caddyfile + setup notes.
5. Docs: `PLAN.md`, `docs/LOOM_SPIKE.md`, `docs/HANDOVER.md`.
6. Verification: live Render checks, adapter/failover/client-snap tests, Docker
   build on CI (local build unavailable in this VM: no Docker daemon).

## Manual steps left for the owner

- Add the production Space origin to Render `CORS_ORIGINS` if missing.
- Push the backend branch, let GitHub Actions build the LOOM image, verify the
  Render deploy and the live endpoint checks.
- Upload the `frontend/` files to the dev Space, test, then promote to prod.
- Set real Tailscale Funnel hostnames in `frontend/metroConfig.js` (or
  `localStorage.metroBackends`) and run the desktop compose steps in
  `desktop/README.md`.
