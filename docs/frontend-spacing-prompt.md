# Frontend Agent Prompt: Connect UI to Line Spacing Settings

## Context

The backend metro layout endpoint (`POST /api/octilinearize`) supports a `lineSpacing` option (in meters) that controls the lateral offset applied to overlapping/parallel lines in the regular metro view. The default spacing is 100 meters. Setting `lineSpacing: 0` disables the offset entirely.

The option flows through the system as follows:

1. **Frontend adapter** (`frontend/metroAdapter.js`): `workspaceToLoomGeoJSON(workspace, options)` already preserves `lineSpacing` from `options` and nested `options.options`, writing it into `geojson.properties.options.lineSpacing`.

2. **Backend server** (`server.js`): `mergeBodyOptionsIntoGeojson()` merges body-level `options` (including `lineSpacing`) into `geojson.properties.options`. The `/api/octilinearize` endpoint reads `options` from the request body.

3. **Backend handler** (`src/handlers/loom.js`): `applyLateralOffset(output, options)` reads `options.lineSpacing` and applies perpendicular offset to lines sharing a common prefix.

## What the Frontend Needs to Do

### 1. Add a UI control for line spacing

Add a numeric input or slider to the metro view settings panel:

- **Label**: "Line spacing (meters)" or localized equivalent
- **Range**: 0–300 meters (0 disables offset)
- **Default**: 100
- **Step**: 25 or 50
- **Type**: number input or range slider

### 2. Wire the control to the layout request

When the user changes the spacing value, the frontend should:

1. Store the value in workspace settings or a local state variable (e.g., `workspace.lineSpacing` or `uiSettings.lineSpacing`).
2. Pass it as `options.lineSpacing` when calling `workspaceToLoomGeoJSON(workspace, { lineSpacing: value })`.
3. Also pass it in the request body `options` field when calling the backend:

```javascript
const geojson = workspaceToLoomGeoJSON(workspace, { lineSpacing: spacingValue });
const response = await fetch('/api/octilinearize', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    geojson,
    tier: requestedTier,
    options: { lineSpacing: spacingValue }
  })
});
```

### 3. Re-trigger layout on change

When the spacing value changes, re-run the metro layout pipeline (same as when routes/stops change) so the offset is recalculated. Debounce rapid changes (e.g., 300ms) to avoid excessive backend calls.

### 4. Display the current value

Show the current spacing value next to the control, formatted as "{value} m" (e.g., "100 m"). When set to 0, show "Off" or "Disabled".

### 5. Persist the setting

Save the spacing value in the workspace or user preferences so it persists across sessions. Use the same persistence mechanism as other workspace settings (e.g., localStorage or the workspace save/load flow).

## Backend Contract

- **Endpoint**: `POST /api/octilinearize`
- **Request body**: `{ geojson, tier, options: { lineSpacing: <number> } }`
- **Response**: FeatureCollection with offset LineString coordinates
- **Default**: 100 meters (if `lineSpacing` is omitted or invalid)
- **Disable**: Set `lineSpacing: 0` to disable offset entirely
- **Valid range**: Any positive number (recommended 50–150)

## Testing

After wiring the UI:

1. Set spacing to 100m, verify parallel lines are visually separated.
2. Set spacing to 0, verify lines overlap (no offset).
3. Change spacing to 50m, verify lines are closer together.
4. Reload the page, verify the saved spacing value is restored.
5. Verify the backend receives the correct `lineSpacing` value in the request body.