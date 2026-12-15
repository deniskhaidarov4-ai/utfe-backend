# LOOM Phase 0 spike

Date: 2026-12-15. Host: cloud Linux VM, no Docker daemon, no root.
Pinned commit: `ad-freiburg/loom` `1e4757838104d1e4d22186c9b77d5fc4b98681a0`.
Submodules at that commit: `src/cppgtfs` `0a3bbd657ae0c18a3ce1a2e8ef370953cdcdff01`,
`src/util` `205dbe6b415db9c7419f68f22cd40fef6a7da387`.

## Build

No Gurobi, no CBC. GLPK only (Ubuntu 24.04 debs extracted locally):
`libglpk-dev`, `libgmp-dev`, `zlib1g-dev`, `libsuitesparse-dev`, `libltdl-dev`.

```
cmake .. -DGLPK_ROOT_DIR=<glpk> -DCMAKE_BUILD_TYPE=RELEASE
make -j4 topo loom octi
```

CMake found GLPK; Gurobi, COIN-OR and libzip were absent and skipped. Build of the
three targets succeeded. CI apt list for the production image:
`cmake g++ make git ca-certificates libglpk-dev coinor-libcbc-dev pkg-config
zlib1g-dev libltdl-dev` (CBC is optional because the gateway uses heuristics).

## CLI flags that matter

- `topo` reads a line-graph GeoJSON on stdin, writes a planarized line graph to
  stdout. Options: `-d/--max-aggr-dist` (default 50), `--no-infer-restrs`.
- `loom` reads that graph on stdin, writes the optimized graph to stdout.
  Default `-m comb-no-ilp` needs no ILP solver. `--ilp-solver glpk` is accepted.
- `octi` reads that graph, writes the octilinear graph to stdout.
  Useful flags: `-m heur` (default), `-g/--grid-size` (default `100%`),
  `--retry-on-error`, `--ilp-solver glpk`, `--ilp-time-limit`, `--skip-on-error`.

## Input / output format (key finding)

The native format **is GeoJSON** (FeatureCollection), not some opaque format.

Input features:
- Point: `geometry.coordinates = [lon, lat]`, `properties.id`,
  `properties.station_id`, `properties.station_label`.
- LineString: `geometry.coordinates = [[lon, lat], ...]`, `properties.id`,
  `properties.from` (node id), `properties.to` (node id),
  `properties.lines = [{ id, label, color }]`.
  Colors in the LOOM examples are hex without `#`.

Output features:
- Node `properties.id` is an **unstable pointer-like hex id** that changes at every
  stage. It must not be used as an app ID.
- `station_id` and `station_label` **survive** `topo`, `loom` and `octi` on points.
- Custom point metadata does **not** survive (tested `custom_meta`: 0/10 kept).
- Edge `lines` (id/label/color) survive. Edge `from`/`to` refer to the stage's
  internal point ids, so they must be remapped through the stage output's point
  table. Custom edge metadata does not survive.
- Output `LineString` geometries in `octi` are octilinear (horizontal, vertical or
  45° segments). In the toy run all edges were axis-aligned on the grid; the
  Freiburg example was checked for 45° edges.

**Conversion decision:** the frontend/backend seam stays GeoJSON. The backend
adapter adds `station_id = canonicalId` before `topo` and reattaches full point
metadata from the input by `station_id` after `octi`. Edge endpoints are remapped
to canonical ids, and `lines` are kept from output (falling back to input).

## Measurements

All runs use `topo | loom | octi` through pipes; wall time includes process start.
RSS is the max of child processes (cumulative `ru_maxrss`), so it is an upper bound.

| Input | Nodes / edges | Flags | Wall time | Peak RSS |
|---|---|---|---|---|
| 10-stop toy (2 crossing lines) | 10 / 9 after topo | defaults | topo 0.10 s, loom 0.01 s, octi 0.02 s | ~20 MB |
| Freiburg example | 76 / 79 | `octi -m heur --ilp-solver glpk --retry-on-error` | topo 0.57 s, loom 0.03 s, octi 0.34 s | ~26 MB |
| 300-stop synthetic grid (5+5 lines) | 300 / 565 | same | topo 2.99 s, loom 0.06 s, octi 1.29 s (one retry, grid size 434) | ~108 MB |
| 10-stop toy, ILP mode | 10 / 9 | `octi -m ilp --ilp-solver glpk --ilp-time-limit 5` | crash (SIGSEGV, exit -11) after ~5.2 s | ~21 MB |

**Decision:** never use `octi -m ilp` with GLPK in the gateway. Use
`-m heur --ilp-solver glpk --retry-on-error`. `--ilp-time-limit` is still passed
as a guard. Cloud-free fits 512 MB with a 300-stop network (~108 MB observed).
The gateway caps input nodes by tier and returns a structured error if exceeded.

## Error behavior

- No stdout/log noise in successful runs.
- `octi --retry-on-error` prints a warning to stderr when it retries; exit code 0.
- `octi -m ilp` with GLPK exits by signal on the toy input. Treat non-zero exit or
  signal as a stage failure, capture stderr tail, and return a structured 503.

## Test outputs kept

The spike inputs were toy synthetic networks and LOOM's own Freiburg example. The
evidence used for decisions above: point metadata loss (`custom_meta` count 0),
`station_id`/`station_label` retention (10/10 toy, 74/74 labeled Freiburg points),
unstable `id` values across stages, edge `lines` retention, and octilinear output
coordinates.
