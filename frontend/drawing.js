// drawing.js — v2.3.11.1.2 (Fix B: cross-route segment propagation)
//
// Behavior:
//   - On first edit (no override): start with JUST the two red endpoints.
//     Do NOT load OSRM cache, do NOT fetch OSRM.
//   - If an override exists: load the saved vertices.
//   - Red endpoints: draggable. Drag moves trajectoryLat/Lon (regular stops)
//     or lat/lon (waypoints), cascaded to other overrides touching the stop.
//   - Blue interior vertices: freely draggable, geometric only.
//   - Green solid polyline.
//   - Click empty map: add blue vertex before the last red.
//   - Backspace: undo last blue. Enter: save. Esc: cancel.
//   - Save writes override. Then:
//       * Adjacent AUTOMATIC segments (no override) in ALL routes are
//         invalidated (cache deleted) so their new endpoints are picked up.
//       * Affected routes — collected from those invalidations plus the
//         active route — are refetched via window.updateRoutePaths(op, rte).
//         This propagates shared-waypoint edits to every route that shares
//         the segment, including routes where the segment appears under the
//         same fromId||toId key.
//   - Reset (dwResetBtn in app.js): deletes override + trajectory + refetches.

import { state } from './state.js';
import { map } from './leaflet.js';
import { bumpSegmentCacheVersion, recalculateModel } from './math.js';
import { drawAllRoutes } from './map.js';
import { saveState } from './firebase.js';

const drawingLayer = L.layerGroup().addTo(map);
let _vertexMarkers = [];
let _previewPolyline = null;
let _vertexSortable = null;
let _drawingGeneration = 0;

const endpointIcon = L.divIcon({
    className: 'drawing-endpoint-marker',
    html: '<div style="width:14px;height:14px;background:#dc3545;border:2px solid #ffffff;border-radius:50%;box-shadow:0 1px 4px rgba(0,0,0,0.5);"></div>',
    iconSize: [18, 18],
    iconAnchor: [9, 9]
});

const interiorIcon = L.divIcon({
    className: 'drawing-vertex-marker',
    html: '<div style="width:12px;height:12px;background:#0d6efd;border:2px solid #ffffff;border-radius:50%;box-shadow:0 1px 3px rgba(0,0,0,0.4);"></div>',
    iconSize: [16, 16],
    iconAnchor: [8, 8]
});

function getStopLabelsFromKey(key) {
    const parts = (key || '').split('||');
    const s1 = state.stopDatabase[parts[0]];
    const s2 = state.stopDatabase[parts[1]];
    return { fromId: parts[0], toId: parts[1], s1, s2 };
}

function getStopVisualPos(stop) {
    if (!stop) return null;
    const lat = stop.trajectoryLat !== undefined ? stop.trajectoryLat : parseFloat(stop.lat);
    const lng = stop.trajectoryLon !== undefined ? stop.trajectoryLon : parseFloat(stop.lon);
    if (isNaN(lat) || isNaN(lng)) return null;
    return { lat, lng };
}

function ensureWidgetVisible() {
    const w = document.getElementById('drawingWidget');
    if (w) w.style.display = 'flex';
}

function hideWidget() {
    const w = document.getElementById('drawingWidget');
    if (w) w.style.display = 'none';
}

function clearOverlay() {
    drawingLayer.clearLayers();
    _vertexMarkers = [];
    _previewPolyline = null;
}

function updatePolyline() {
    if (!_previewPolyline) return;
    _previewPolyline.setLatLngs(state.drawingVertices.map(p => [p.lat, p.lng]));
}

function drawOverlay() {
    clearOverlay();
    if (!state.drawingMode) return;
    const verts = state.drawingVertices;
    if (!Array.isArray(verts) || verts.length < 2) return;

    _previewPolyline = L.polyline(
        verts.map(v => [v.lat, v.lng]),
        { color: '#198754', weight: 4, opacity: 0.95 }
    ).addTo(drawingLayer);

    const lastIdx = verts.length - 1;
    verts.forEach((v, idx) => {
        const isEndpoint = (idx === 0 || idx === lastIdx);
        const marker = L.marker([v.lat, v.lng], {
            icon: isEndpoint ? endpointIcon : interiorIcon,
            draggable: true,
            zIndexOffset: isEndpoint ? 1100 : 1000
        }).addTo(drawingLayer);

        marker.on('drag', (e) => {
            const ll = e.target.getLatLng();
            state.drawingVertices[idx] = { lat: ll.lat, lng: ll.lng };
            updatePolyline();
        });
        marker.on('dragend', () => { renderVertexList(); });

        _vertexMarkers.push(marker);
    });
}

function renderVertexList() {
    const listEl = document.getElementById('dwVertexList');
    if (!listEl) return;
    const verts = state.drawingVertices;
    const lastIdx = verts.length - 1;
    const { s1, s2 } = getStopLabelsFromKey(state.drawingSegmentKey);

    const items = verts.map((v, idx) => {
        let label;
        if (idx === 0) label = `🛑 Start · ${s1?.name || 'from stop'}`;
        else if (idx === lastIdx) label = `🛑 End · ${s2?.name || 'to stop'}`;
        else label = `🔵 Vertex ${idx}`;
        const deleteBtn = (idx === 0 || idx === lastIdx)
            ? ''
            : `<span class="delete-link vertex-delete" data-idx="${idx}" style="color:#dc3545; cursor:pointer; font-weight:bold; font-size:11px;" title="Remove vertex">✖</span>`;
        return `<div class="dw-list-item" data-idx="${idx}">
            <span class="drag-handle" style="cursor:grab; color:#adb5bd; padding:0 4px;">⋮⋮</span>
            <span style="flex-grow:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${label} <small style="color:#6c757d;">(${v.lat.toFixed(4)}, ${v.lng.toFixed(4)})</small></span>
            ${deleteBtn}
        </div>`;
    });
    listEl.innerHTML = items.join('');

    listEl.querySelectorAll('.vertex-delete').forEach(el => {
        el.addEventListener('click', (e) => {
            e.stopPropagation();
            const idx = parseInt(el.dataset.idx, 10);
            if (isNaN(idx) || idx <= 0 || idx >= state.drawingVertices.length - 1) return;
            state.drawingVertices.splice(idx, 1);
            renderDrawingUI();
        });
    });

    if (typeof Sortable !== 'undefined') {
        if (_vertexSortable) _vertexSortable.destroy();
        _vertexSortable = new Sortable(listEl, {
            animation: 150,
            handle: '.drag-handle',
            onEnd: (e) => {
                const { oldIndex, newIndex } = e;
                if (oldIndex === newIndex) return;
                const lastI = state.drawingVertices.length - 1;
                if (oldIndex === 0 || oldIndex === lastI || newIndex === 0 || newIndex === lastI) {
                    renderDrawingUI();
                    return;
                }
                const moved = state.drawingVertices.splice(oldIndex, 1)[0];
                state.drawingVertices.splice(newIndex, 0, moved);
                renderDrawingUI();
            }
        });
    }
}

export function renderDrawingUI() {
    if (!state.drawingMode) { hideWidget(); clearOverlay(); return; }
    ensureWidgetVisible();
    const { s1, s2 } = getStopLabelsFromKey(state.drawingSegmentKey);
    const titleEl = document.getElementById('dwTitle');
    if (titleEl) {
        titleEl.innerText = `${s1?.name || '?'} ➡️ ${s2?.name || '?'}`;
    }
    renderVertexList();
    drawOverlay();
}
window.renderDrawingUI = renderDrawingUI;

function _onKeyDown(e) {
    if (!state.drawingMode) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;

    if (e.key === 'Escape') {
        e.preventDefault(); window.cancelSegmentDraw();
    } else if (e.key === 'Enter') {
        e.preventDefault(); window.commitSegmentDraw();
    } else if (e.key === 'Backspace') {
        e.preventDefault();
        if (state.drawingVertices.length > 2) {
            state.drawingVertices.splice(state.drawingVertices.length - 2, 1);
            renderDrawingUI();
        }
    }
}
window.addEventListener('keydown', _onKeyDown);

window.startSegmentDraw = function(key) {
    if (!key || typeof key !== 'string' || key.split('||').length !== 2) {
        console.error("startSegmentDraw: invalid key", key);
        return;
    }
    if (!window.canEditActiveRoute?.()) {
        alert("Cannot edit this segment (workspace locked or read-only).");
        return;
    }
    const { fromId, toId, s1, s2 } = getStopLabelsFromKey(key);
    if (!s1 || !s2) { alert("Cannot find the stops for this segment."); return; }

    if (state.drawingMode) {
        state.drawingMode = false;
        state.drawingSegmentKey = null;
        state.drawingVertices = [];
    }

    _drawingGeneration++;
    state.drawingMode = true;
    state.drawingSegmentKey = key;

    const override = state.segmentOverrides?.[key]?.path;
    if (Array.isArray(override) && override.length >= 2) {
        state.drawingVertices = override.map(([lat, lng]) => ({ lat, lng }));
    } else {
        const p1 = getStopVisualPos(s1) || { lat: parseFloat(s1.lat), lng: parseFloat(s1.lon) };
        const p2 = getStopVisualPos(s2) || { lat: parseFloat(s2.lat), lng: parseFloat(s2.lon) };
        state.drawingVertices = [
            { lat: p1.lat, lng: p1.lng },
            { lat: p2.lat, lng: p2.lng }
        ];
    }

    const mapContainer = document.getElementById('map');
    if (mapContainer) mapContainer.style.cursor = 'crosshair';
    renderDrawingUI();
    map.closePopup();
};

// Cascades a moved endpoint position to all OTHER overrides touching the stop.
// (Current segment's override is set by commitSegmentDraw after this runs.)
function cascadeOverrideEndpoints(stopId, newPos) {
    if (!stopId || !newPos) return;
    for (const otherKey in state.segmentOverrides) {
        const ovr = state.segmentOverrides[otherKey];
        if (!ovr || !Array.isArray(ovr.path) || ovr.path.length < 2) continue;
        const [fromId, toId] = otherKey.split('||');
        if (fromId === stopId) {
            ovr.path[0] = [newPos.lat, newPos.lng];
        }
        if (toId === stopId) {
            ovr.path[ovr.path.length - 1] = [newPos.lat, newPos.lng];
        }
    }
}

// v2.3.11.1.2 (Fix B): returns the set of `op||rte` keys that had adjacent
// automatic caches deleted. Callers refetch each affected route so that
// shared-waypoint edits propagate to every route the stop appears in.
// The bump of state.segmentCacheVersion is done once by the caller (below)
// rather than here, so callers that check the return value can decide
// whether a bump is even needed.
function invalidateAdjacentAutomaticSegments(stopId) {
    const affectedRoutes = new Set();
    if (!stopId) return affectedRoutes;
    for (const op in state.operators) {
        for (const rte in state.operators[op].routes) {
            const refs = state.operators[op].routes[rte].stopRefs || [];
            for (let i = 0; i < refs.length; i++) {
                if (refs[i].id !== stopId) continue;
                let touched = false;
                if (i > 0) {
                    const k = `${refs[i-1].id}||${stopId}`;
                    if (!state.segmentOverrides[k] && state.segmentCache[k]) {
                        delete state.segmentCache[k]; touched = true;
                    }
                }
                if (i < refs.length - 1) {
                    const k = `${stopId}||${refs[i+1].id}`;
                    if (!state.segmentOverrides[k] && state.segmentCache[k]) {
                        delete state.segmentCache[k]; touched = true;
                    }
                }
                if (touched) affectedRoutes.add(`${op}||${rte}`);
            }
        }
    }
    return affectedRoutes;
}

window.commitSegmentDraw = function() {
    if (!state.drawingMode) return;
    const key = state.drawingSegmentKey;
    if (!key) { window.cancelSegmentDraw(); return; }
    if (!state.drawingVertices || state.drawingVertices.length < 2) {
        alert("The drawn path needs at least two points.");
        return;
    }

    const { fromId, toId, s1, s2 } = getStopLabelsFromKey(key);
    if (!s1 || !s2) { window.cancelSegmentDraw(); return; }

    const hadPriorOverride = !!state.segmentOverrides[key];
    if (state.drawingVertices.length === 2 && !hadPriorOverride) {
        if (!confirm("You haven't added any intermediate vertices.\n\nSaving will draw a straight line between the two endpoints, replacing the current road path.\n\nContinue?")) {
            return;
        }
    }

    const firstV = state.drawingVertices[0];
    const lastV = state.drawingVertices[state.drawingVertices.length - 1];

    const s1Visual = getStopVisualPos(s1);
    const s2Visual = getStopVisualPos(s2);
    const s1Moved = !s1Visual || Math.abs(s1Visual.lat - firstV.lat) > 1e-7 || Math.abs(s1Visual.lng - firstV.lng) > 1e-7;
    const s2Moved = !s2Visual || Math.abs(s2Visual.lat - lastV.lat) > 1e-7 || Math.abs(s2Visual.lng - lastV.lng) > 1e-7;

    // 1. Apply moved endpoints to the stops, cascade to other overrides
    if (s1Moved) {
        if (s1.isWaypoint) {
            s1.lat = firstV.lat; s1.lon = firstV.lng;
        } else {
            s1.trajectoryLat = firstV.lat; s1.trajectoryLon = firstV.lng;
        }
        cascadeOverrideEndpoints(fromId, { lat: firstV.lat, lng: firstV.lng });
    }
    if (s2Moved) {
        if (s2.isWaypoint) {
            s2.lat = lastV.lat; s2.lon = lastV.lng;
        } else {
            s2.trajectoryLat = lastV.lat; s2.trajectoryLon = lastV.lng;
        }
        cascadeOverrideEndpoints(toId, { lat: lastV.lat, lng: lastV.lng });
    }

    // 2. Save the override for this segment
    const path = state.drawingVertices.map(v => [v.lat, v.lng]);
    state.segmentOverrides[key] = {
        path,
        needsReview: false,
        reviewReason: null
    };
    if (state.segmentCache[key]) delete state.segmentCache[key];

    // 3. Invalidate adjacent automatic segments across ALL routes.
    //    Collect the set of affected routes for cross-route propagation.
    const affectedRoutes = new Set();
    if (s1Moved) invalidateAdjacentAutomaticSegments(fromId).forEach(r => affectedRoutes.add(r));
    if (s2Moved) invalidateAdjacentAutomaticSegments(toId).forEach(r => affectedRoutes.add(r));

    // 4. If endpoints moved, bump cache version and ensure active route
    //    is in the refetch set so its own rendering heals even if no
    //    adjacent caches existed to invalidate (e.g., trajectory-only move).
    if (s1Moved || s2Moved) {
        bumpSegmentCacheVersion();
        if (state.activeOperatorName && state.activeRouteName) {
            affectedRoutes.add(`${state.activeOperatorName}||${state.activeRouteName}`);
        }
    }

    // 5. Close the editor and redraw everything
    window.cancelSegmentDraw();
    drawAllRoutes();
    recalculateModel();
    saveState();

    // 6. Refetch all affected routes.
    //    Each call queues via network.updateRoutePaths' FIFO queue, so the
    //    active route plus all shared routes heal sequentially with respect
    //    to OSRM rate limiting. Straight-line renders during the ~1-3s
    //    refetch are the standard pattern for this codebase.
    for (const routeKey of affectedRoutes) {
        const [op, rte] = routeKey.split('||');
        if (op && rte && window.updateRoutePaths) {
            window.updateRoutePaths(op, rte);
        }
    }
};

window.cancelSegmentDraw = function() {
    _drawingGeneration++;
    state.drawingMode = false;
    state.drawingSegmentKey = null;
    state.drawingVertices = [];
    hideWidget();
    clearOverlay();
    const mapContainer = document.getElementById('map');
    if (mapContainer) mapContainer.style.cursor = '';
    if (_vertexSortable) { _vertexSortable.destroy(); _vertexSortable = null; }
};

window.undoDrawingVertex = function() {
    renderDrawingUI();
};