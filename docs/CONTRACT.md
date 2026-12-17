# Backend contract — Metro octilinear layout

Contract version: **1** (`contractVersion: 1` in `GET /`).
Owner: backend repo (`utfe-backend`). Frontend repo copies this contract; it
does not edit it.

The contract is **GeoJSON in / GeoJSON out**. The frontend sends a GeoJSON
FeatureCollection. The backend returns a GeoJSON FeatureCollection. LOOM details
stay behind the backend.

Samples:

- `fixtures/loom-request.json` — exact request body for `POST /api/octilinearize`.
- `fixtures/loom-response.json` — exact response body from a `cloud-free` node
  with LOOM enabled. It was generated from the request fixture.

`tests/fixtures.test.mjs` checks that the request fixture equals the output of
`workspaceToLoomGeoJSON()` from `frontend/metroAdapter.js` for the sample
workspace, and that the response fixture keeps the canonical stop IDs, labels,
members, edge endpoints, line metadata and octilinear geometry. If you change
the adapter or the backend wire shape, update the fixtures and this file, and
bump `CONTRACT_VERSION` in `server.js` for a breaking change.

## Endpoints

### `GET /` — probe and tier advertisement

Response `200`:

```json
{ "status": "ok", "tier": "cloud-free", "contractVersion": 1 }
```

- `tier` is the node tier, fixed by the deployment: `"local-pc"` or `"cloud-free"`.
- `contractVersion` is an integer. The frontend must check it before it sends
  layout requests. Reject a backend with a different major version.
- The frontend sets the probe state from timing and HTTP status: `healthy`,
  `cold` or `down`. A slow answer or a timeout is `cold`. The backend has no
  state field.

### `POST /api/octilinearize` — layout

Request body:

```json
{
  "geojson": { "type": "FeatureCollection", "properties": {}, "features": [] },
  "tier": "cloud-free"
}
```

- `geojson` (required): a FeatureCollection that follows the input rules below.
- `tier` (optional): `"local-pc"` or `"cloud-free"`. Any other value becomes
  `"cloud-free"`. A node can only clamp this value down to its own tier. A
  `cloud-free` node always runs `cloud-free`, even when the request asks for
  `local-pc`.
- Layout options go in `geojson.properties.options` (see below). A top-level
  `options` field is accepted and included in the cache key, but the handler
  does not pass it to LOOM. To change LOOM flags, put the options inside
  `geojson.properties.options`.

Success response `200`: the response body is a FeatureCollection (see output
rules). The input top-level `properties` are copied first, so
`properties.options` can appear in the output.

Headers on `POST`:

| Header | Value |
| --- | --- |
| `X-Metro-Node-Tier` | node tier on every response |
| `X-Metro-Tier` | tier used for this job (on success) |
| `X-Metro-Backend` | `"loom"` (on success) |
| `X-Metro-Cache` | `"hit"` or `"miss"` (on success) |
| `Retry-After` | seconds, on `429`, `504`, and `503 QUEUE_FULL` |

### `GET /health`

```json
{
  "status": "ok",
  "tier": "cloud-free",
  "version": "0.2.0",
  "handlers": { "octilinearize": { "name": "loom", "available": true, "binDir": "/opt/loom/bin" } },
  "queue": { "concurrency": 1, "active": 0, "queued": 0, "queueMax": 12, "timeoutMs": 45000, "accepted": 0, "completed": 0, "failed": 0, "timedOut": 0, "rejected": 0 },
  "cache": { "size": 0, "max": 24, "hits": 0, "misses": 0 }
}
```

### `GET /api/handlers`

Lists registered handlers with their `info()` result.

### `POST /api/dispatch/:name`

Generic entry for future handlers. `octilinearize` is not accepted here
(`404 UNKNOWN_HANDLER`). Request: `{ "tier": "...", "input": ... }` — the whole
body is passed to the handler. The frontend must not use this endpoint for
layout.

## Tiers and limits

| | `cloud-free` | `local-pc` |
| --- | --- | --- |
| Max Point features (stops + waypoints) | 1500 | 20000 |
| Max LineString features (segments) | 4000 | 40000 |
| Concurrent jobs | 1 | 2 |
| Job timeout | 45 s | 120 s |
| Queue max | 12 | 60 |
| Queue wait timeout | 15 s | 15 s |
| Rate limit per IP | 30 / min | 120 / min |
| Server cache entries | 24 | 64 |
| Max request body | 50 MB | 50 MB |
| LOOM `octi` mode | `heur`, GLPK, `--retry-on-error`, ILP time limit 5 | same, limit 30 |

Env overrides on the node: `MAX_CONCURRENCY`, `REQUEST_TIMEOUT_MS`, `QUEUE_MAX`,
`RATE_LIMIT_PER_MIN`, `CACHE_MAX` (or the `_CLOUD_FREE` / `_LOCAL_PC` suffix
variants). The frontend must not rely on these values staying fixed. It must
handle `413 NETWORK_TOO_LARGE`, `429` and `503/504` by moving to the next
candidate or to the client snap.

## Coordinates

- Workspace (frontend state): `[lat, lon]`.
- GeoJSON (this contract): `[lon, lat]`, WGS84 degrees.
- Octilinear means each straight segment between two vertices has a bearing
  that is a multiple of 45 degrees in the local conformal planar frame:
  `x = lon * cos(meanLat)`, `y = lat`. Tooling and tests check the deviation
  with a limit of 0.5 degree.

## Input GeoJSON rules

Top level: `{ "type": "FeatureCollection", "properties": {}, "features": [...] }`.
`properties.options` is optional:

| Option | Type | Rule |
| --- | --- | --- |
| `gridSize` | string | number with optional `%`, e.g. `"3"` or `"2.5%"`; passed to `octi -g` |
| `baseGraph` | string | `"octilinear"`, `"ortholinear"` or `"orthoradial"`; passed to `octi -b`; default `octilinear` |
| `maxGridDist` | number | integer 1 to 10; passed to `octi --max-grid-dist` |
<<<<<<< HEAD
| `maxAggrDist` | number | 0 to 1000 meters; passed to `topo -d` (`--max-aggr-dist`, default 50). Lower it to stop `topo` from merging nearby parallel branches into one corridor |
| `geoPen` | number | 0 to 100; passed to `octi --geo-pen` (default 0). A positive value keeps lines close to their geographic course so nearby parallel branches stay apart |
| `lineSpacing` | number | lateral offset in meters applied after the layout; default 100, `0` disables it |
=======
| `maxAggrDist` | number | integer 0 to 1000; passed to `topo --max-aggr-dist` |
| `geoPen` | number | integer 0 to 100; passed to `octi --geo-pen` |
>>>>>>> ed7a1f28aa34dfea6b81ec74106c811d80e65dae

### Point feature — one per canonical stop or waypoint

```json
{
  "type": "Feature",
  "geometry": { "type": "Point", "coordinates": [55.9581, 54.7352] },
  "properties": {
    "id": "cs_16736b96c9eb53ba",
    "station_id": "cs_16736b96c9eb53ba",
    "station_label": "Гостиный двор",
    "label": "Гостиный двор",
    "waypoint": false,
    "explicitGroup": false,
    "members": ["a1", "a2"],
    "bidirectional": true,
    "oneWay": false,
    "throughService": false,
    "routeIds": ["Op||R1"]
  }
}
```

Rules:

- Every Point needs `properties.id` or `properties.station_id`. The backend
  copies one to the other. A direct API caller can send only `station_id`.
- `station_label` is required to survive. It may be `""`. A waypoint has an
  empty `station_label` and is never merged.
- The frontend adapter sets `id` and `station_id` to the canonical ID. Custom
  fields (`members`, `waypoint`, `bidirectional`, `oneWay`, `throughService`,
  `routeIds`, `explicitGroup`) are returned by the backend.
- Canonical ID rule (`frontend/metroAdapter.js`, `stableCanonicalId`): take the
  member stop IDs, remove duplicates, sort, join with `|`. Hash that string
  twice with FNV-1a (seed `0x811c9dc5` and seed `0x9e3779b9`). The ID is
  `cs_` + first hash + second hash, each as 8 lowercase hex digits. The ID does
  not depend on array order or reloads.
- Auto-clustering (frontend only): non-waypoint stops merge only when the
  normalized names match. The normalized name removes trailing directional
  parentheticals (`(нечётная)`, `(чётная)`, `(в город)`, `(из города)`,
  `(в центр)`, `(из центра)`, `(обратно)`, `(туда)`, `(оттуда)`), replaces `ё`
  with `е`, lowercases and collapses spaces. A candidate must be within 200 m
  of the cluster seed and within 250 m of every member. Explicit
  `stationGroups` go first. `unmergedStops` and waypoints stay single.

### LineString feature — one per undirected stop pair

```json
{
  "type": "Feature",
  "geometry": { "type": "LineString", "coordinates": [[55.9581, 54.7352], [55.965, 54.742]] },
  "properties": {
    "id": "seg_cs_16736b96c9eb53ba__cs_e70c2de5ec54d3c1",
    "from": "cs_16736b96c9eb53ba",
    "to": "cs_e70c2de5ec54d3c1",
    "lines": [{ "id": "Op||R1", "label": "R1", "color": "e11a2a" }]
  }
}
```

Rules:

- Every LineString needs `properties.from` and `properties.to`. Both are
  canonical stop IDs that exist as Point features. The backend does not check
  that they exist, but LOOM needs the graph to be connected.
- The frontend adapter deduplicates by undirected pair with `from < to`, keeps
  the longest polyline on conflict, and sets the first and last coordinates to
  the stop coordinates.
- `lines` is an array of `{ id, label, color }`. `color` is hex without `#`
  (`e11a2a`). If `lines` is missing or empty, the backend adds one default line
  `{ id: "default", label: "", color: "0d6efd" }`.
- Segment priority (frontend only): `segmentOverrides` before `segmentCache`.
  A polyline splits at a canonical stop when that stop is within 30 m.
- Each LineString feature needs at least 2 coordinates.

## Output GeoJSON rules

Top-level `properties`:

```json
{
  "engine": "loom",
  "stage": ["topo", "loom", "octi"],
  "requestedTier": "cloud-free",
  "tier": "cloud-free",
  "cached": false
}
```

- `engine` is `"loom"` for a real layout.
- `requestedTier` is the normalized tier the caller asked for. `tier` is the
  tier that actually ran. `cached` is `true` on a server cache hit.
- Other input `properties` are copied through, so `options` can appear.
- The frontend router adds `source` (backend id), and keeps `tier`,
  `requestedTier`, `cached`. On the client-snap fallback it sets `source` and
  `tier` to `"client-snap"`.

Point features in the output:

- Same count as the input. `station_id` and `id` are the canonical ID from the
  input. LOOM's own pointer IDs (for example `0x563cf87911c0`) are replaced.
- `station_label`, `label`, and all input custom properties (`members`,
  `waypoint`, `routeIds`, ...) are restored from the input.
- `restored: true` is added by the backend.
- Extra keys from LOOM can appear: `deg`, `deg_in`, `deg_out`. The frontend
  must ignore unknown keys.
- `coordinates` are `[lon, lat]`, snapped to the octilinear layout.

LineString features in the output:

- `from` and `to` are canonical stop IDs from the input. LOOM pointer IDs are
  mapped back.
- **`id` of a LineString is not stable.** In the response fixture it is a LOOM
  pointer (`0x...`). Use `from` + `to` as the edge identity. Do not store or
  compare LineString `id` across requests.
- `lines` keeps `id`, `label`, `color` (hex without `#`). LOOM can add
  `dbg_lines`; ignore unknown keys.
- A long input polyline can become several LineStrings after the octilinear
  layout. Do not assume the output has the same number of edges as the input.
- `coordinates` are `[lon, lat]`. Each segment is octilinear in the conformal
  planar frame.

The frontend router runs `reattachLoomOutput(input, output)` on every backend
answer. That keeps `station_id`, `station_label`, `id` and `from`/`to` correct
even if the backend replay changes.

## Errors

All errors are JSON with this shape:

```json
{ "error": { "code": "TIMEOUT", "message": "Layout job timed out", "retryable": true, "stage": "octi" } }
```

`stage` is present only for a LOOM stage failure (`topo`, `loom` or `octi`).

| HTTP | `code` | When | `retryable` | Frontend action |
| --- | --- | --- | --- | --- |
| 400 | `BAD_REQUEST` | `geojson` missing, wrong type, no Point features, Point without id, LineString without from/to | false | fix the request; do not retry |
| 400 | `BAD_JSON` | body is not valid JSON | false | fix the request |
| 404 | `NOT_FOUND` | unknown route | false | — |
| 404 | `UNKNOWN_HANDLER` | `POST /api/dispatch/:name` with an unknown or `octilinearize` name | false | — |
| 413 | `PAYLOAD_TOO_LARGE` | body above 50 MB | false | — |
| 413 | `NETWORK_TOO_LARGE` | Point or LineString count above the tier limit | true | try a lower tier or client snap |
| 429 | `RATE_LIMITED` | per-IP limit hit | true | wait `Retry-After` seconds or use another backend |
| 503 | `QUEUE_FULL` | queue is full | true | wait `Retry-After` seconds or try another backend |
| 503 | `QUEUE_TIMEOUT` | job waited more than 15 s in the queue | true | try another backend |
| 503 | `LOOM_UNAVAILABLE` | LOOM binaries are not on this node | true | try another backend |
| 503 | `LOOM_SPAWN_FAILED` | LOOM process could not start | true | try another backend |
| 503 | `LOOM_IO_FAILED` | backend could not write input to LOOM | true | try another backend |
| 503 | `LOOM_STAGE_FAILED` | a LOOM stage exited with an error (`stage` field present) | true | try another backend |
| 503 | `LOOM_BAD_OUTPUT` | LOOM output is not valid GeoJSON | true | try another backend |
| 503 | `HANDLER_BAD_OUTPUT` | handler returned no FeatureCollection | true | try another backend |
| 504 | `TIMEOUT` | job exceeded the tier timeout | true | try another backend or client snap |
| * | `HANDLER_FAILED` | any other handler failure | true | try another backend |

## CORS

- `CORS_ORIGINS` is an exact comma-separated allow-list. Wildcards are not
  allowed. Localhost and `127.0.0.0/8` origins are always allowed for local
  testing.
- A request from an origin outside the list still gets a normal HTTP answer,
  but no `Access-Control-Allow-Origin` header. A browser then blocks the body.
  The frontend sees this as a failed probe or POST and moves to the next
  candidate.
- Methods: `GET`, `POST`, `OPTIONS`. Allowed headers: `Content-Type`.

## Frontend files that implement this contract

- `frontend/metroAdapter.js` — `workspaceToLoomGeoJSON` (workspace to input
  GeoJSON), `reattachLoomOutput` (defensive reattach), `canonicalHash`.
- `frontend/metroBackend.js` — probe, failover order (`local-a`, `local-b`,
  `cloud`, `client-snap`), POST, memory cache.
- `frontend/metroConfig.js` — backend URLs and timeouts.
- `frontend/metroView.js` — SVG renderer. It reads Point `station_id`,
  `station_label`, `label`, `waypoint`, `bidirectional`, `members`; and
  LineString `from`, `to`, `lines`.
- `frontend/octilinearSnap.js` — client-side fallback with the same GeoJSON
  shape.

## Regenerate the fixtures

Run from the backend repo root:

```bash
# 1. Request fixture: adapter output for the sample workspace.
node --input-type=module -e '
import fs from "node:fs";
import { workspaceToLoomGeoJSON } from "./frontend/metroAdapter.js";
const mk = (name, lat, lon) => ({ name, lat, lon, isWaypoint: false, stopType: "bus" });
const ws = {
  stopDatabase: {
    a1: mk("Гостиный двор (нечётная)", 54.7350, 55.9580),
    a2: mk("Гостиный двор (чётная)", 54.7354, 55.9582),
    b: mk("Центральный рынок", 54.7420, 55.9650),
    c: mk("Парк", 54.7500, 55.9400),
  },
  operators: { Op: { visible: true, routes: { R1: { visible: true, color: "#e11a2a", stopRefs: [{ id: "a1" }, { id: "b" }, { id: "c" }] } } } },
  segmentCache: {}, segmentOverrides: {}, stationGroups: [], unmergedStops: [],
};
fs.writeFileSync("fixtures/loom-request.json", JSON.stringify({ geojson: workspaceToLoomGeoJSON(ws), tier: "cloud-free" }, null, 2) + "\n");
'

# 2. Response fixture: run the local server with real LOOM binaries, then POST the request.
NODE_TIER=cloud-free PORT=7871 LOOM_BIN_DIR=/path/to/loom/build node server.js &
PID=$!
sleep 2
curl -sS -X POST http://127.0.0.1:7871/api/octilinearize \
  -H 'Content-Type: application/json' \
  --data-binary @fixtures/loom-request.json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{require("fs").writeFileSync("fixtures/loom-response.json",JSON.stringify(JSON.parse(s),null,2)+"\n")})'
kill $PID

# 3. Check that both fixtures still match the adapter and the contract.
npm test
```

The response fixture reflects LOOM commit
`1e4757838104d1e4d22186c9b77d5fc4b98681a0`, GLPK, `cloud-free` tier. LOOM
coordinates can change with a new LOOM build. The tests check structure and
octilinearity, not exact coordinate values.
