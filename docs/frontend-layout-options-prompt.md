# Frontend Agent Prompt: Send Layout Options so Branches Separate

## Problem

Two route sets leave the same stop and run on parallel streets. They never
remerge. The Metro layout shows them on top of each other.

The backend now accepts two LOOM options to fix this:

- `maxAggrDist`: distance in meters. `topo` merges parallel segments that are
  closer than this distance into one corridor. Default is 50 m. A lower value
  keeps nearby parallel branches separate.
- `geoPen`: number from 0 to 100. `octi` uses it to keep lines close to their
  real geographic course. Default is 0. A positive value stops nearby branches
  from snapping onto the same or adjacent grid line.

The backend is ready. The frontend does not send these options yet.

## What to change

### 1. Add defaults in `metroConfig.js`

Add a default value and a reader. Runtime overrides use the same pattern as
`metroBackends`.

```js
export const DEFAULT_LAYOUT_OPTIONS = {
  maxAggrDist: 10,
  geoPen: 5,
};

export function getLayoutOptions() {
  let opts = { ...DEFAULT_LAYOUT_OPTIONS };
  try {
    const stored = typeof localStorage !== 'undefined' ? localStorage.getItem('metroLayoutOptions') : null;
    if (stored) {
      const parsed = JSON.parse(stored);
      if (parsed && typeof parsed === 'object') opts = { ...opts, ...parsed };
    }
  } catch (_) {}
  try {
    if (typeof window !== 'undefined' && window.METRO_LAYOUT_OPTIONS && typeof window.METRO_LAYOUT_OPTIONS === 'object') {
      opts = { ...opts, ...window.METRO_LAYOUT_OPTIONS };
    }
  } catch (_) {}
  return opts;
}
```

### 2. Send the options in `metroBackend.js`

In `getMetroLayout(workspace, opts = {})`:

1. Merge the defaults with caller options:
   `const layoutOptions = { ...getLayoutOptions(), ...(opts.options || {}) };`
2. Pass them to the adapter:
   `workspaceToLoomGeoJSON(workspace, { ...opts, ...layoutOptions })`
3. Put them in `payloadOptions.options`.

In `post(...)`, send the options flat in the request body. Do not wrap them in
another `options` field:

```js
const bodyOptions = { ...((payloadOptions && payloadOptions.options) || {}) };
const body = JSON.stringify({ geojson: input, tier: requestedTier, options: bodyOptions });
```

The request body must look like this:

```json
{
  "geojson": { "type": "FeatureCollection", "features": [] },
  "tier": "cloud-free",
  "options": { "maxAggrDist": 10, "geoPen": 5 }
}
```

The cache key must include these options. `stableStringify(payloadOptions.options)`
already does this.

### 3. Keep the options in `metroAdapter.js`

`workspaceToLoomGeoJSON(workspace, options)` must copy `maxAggrDist` and
`geoPen` into `cleanOptions`, so they also appear in
`geojson.properties.options`. Accept both top-level options and nested
`options.options`, and convert valid values with `Number(...)`.

```js
if (options && Number.isFinite(Number(options.maxAggrDist))) cleanOptions.maxAggrDist = Number(options.maxAggrDist);
if (options && Number.isFinite(Number(options.geoPen))) cleanOptions.geoPen = Number(options.geoPen);
const innerOpts = (options && options.options && typeof options.options === 'object') ? options.options : {};
if (Number.isFinite(Number(innerOpts.maxAggrDist))) cleanOptions.maxAggrDist = Number(innerOpts.maxAggrDist);
if (Number.isFinite(Number(innerOpts.geoPen))) cleanOptions.geoPen = Number(innerOpts.geoPen);
```

### 4. Optional: add UI controls

If the Metro view has a settings panel, add two controls:

- **Parallel merge distance (`maxAggrDist`)**: number input, range 0 to 1000,
  default 10, step 5, unit "m".
- **Geographic penalty (`geoPen`)**: number input, range 0 to 100, default 5,
  step 1.

On change, save the value to `localStorage.metroLayoutOptions` and re-run the
layout with `force: true`, debounced by about 300 ms. Show values as
"{value} m" and "{value}".

## Backend contract

- Endpoint: `POST /api/octilinearize`
- Request body: `{ geojson, tier, options: { maxAggrDist, geoPen } }`
- Valid `maxAggrDist`: number 0 to 1000. Passed to `topo -d`. Default 50 when omitted.
- Valid `geoPen`: number 0 to 100. Passed to `octi --geo-pen`. Default 0 when omitted.
- Invalid values are ignored by the backend.
- No contract version change. The fields are optional.

## Tests

Add tests that check:

1. `getMetroLayout` sends `options.maxAggrDist === 10` and `options.geoPen === 5`
   in the POST body when no caller options are given.
2. `geojson.properties.options` in the same request contains both values.
3. Caller options override the defaults.
4. `workspaceToLoomGeoJSON` keeps `maxAggrDist` and `geoPen` from top-level
   options and from nested `options.options`.
5. A cache hit does not make a new POST when the options do not change, and a
   new POST is made when an option changes.

## Check in the app

1. Open the Metro view on the network with the two parallel branches.
2. Confirm the request body in the network tab contains `options.maxAggrDist`
   and `options.geoPen`.
3. Try `maxAggrDist: 10`, then `5` or `20`, and `geoPen: 5`, then `2` or `10`.
   Pick the values that separate the branches best.
4. Reload the page and confirm the saved values are used again.
