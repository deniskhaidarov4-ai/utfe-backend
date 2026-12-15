// mapInteraction.js — map click handling (C1).
// Rendering lives in mapLayers.js; inspector popups in mapInspector.js.

import { state, copyPoiFields, zeroPoiFields } from './state.js';
import { map } from './leaflet.js';
import { getDistance } from './geo.js';
import { fetchStopData } from './api.js';
import { bumpStopVersion, recalculateModel } from './math.js';
import { drawAllRoutes } from './mapLayers.js';
import { openGridInspector } from './mapInspector.js';
import { getInteractionMode } from './interactionMode.js';
import { queueHistoryAction } from './firebase.js';

map.on('click', async (e) => {
    if (state.drawingMode) {
        state.drawingVertices.splice(state.drawingVertices.length - 1, 0, { lat: e.latlng.lat, lng: e.latlng.lng });
        if (window.renderDrawingUI) window.renderDrawingUI();
        return;
    }

    if (getInteractionMode() === 'inspectGrid') {
        openGridInspector(e.latlng);
        return;
    }

    // 'addStop' adds new stops. 'moveStop' only enables dragging (in mapLayers.js).
    // 'default' and other modes open the stop popup when a stop is clicked.
    if (getInteractionMode() !== 'addStop' || !state.isFirebaseReady) return;
    if (!window.canEditWorkspace()) return;
    // A new stop joins the active route only when this user selected that route
    // (or created it). A route saved by another user must not capture the stop.
    const hasMyRoute = !!(state.activeRouteName && state._activeRouteMine);
    if (!hasMyRoute && !state.inventoryMode) return;

    const lat = e.latlng.lat; const lon = e.latlng.lng;
    const isShiftClick = e.originalEvent.shiftKey;
    const makeWaypoint = isShiftClick && hasMyRoute;

    if (!makeWaypoint) {
        for (let id in state.stopDatabase) {
            const s = state.stopDatabase[id];
            if (!s || s.isWaypoint) continue;
            if (isNaN(s.lat) || isNaN(s.lon)) continue;
            if (getDistance(lat, lon, s.lat, s.lon) < 0.005) return;
        }
    }

    const newId = `stop_${state.nextStopId++}`;
    state.stopDatabase[newId] = {
        id: newId, lat, lon, rawPopulation: 0, population: 0,
        populationSource: "estimate", populationSourceReason: "pending",
        poisSource: "estimate", residentialRatio: null,
        name: makeWaypoint ? `Waypoint ${state.nextStopId - 1}` : `Stop ${state.nextStopId - 1}`,
        isWaypoint: makeWaypoint, stopType: "bus", dataVersion: 0
    };
    zeroPoiFields(state.stopDatabase[newId]);
    queueHistoryAction('stop_add', { stopId: newId, stopName: state.stopDatabase[newId].name });

    if (hasMyRoute) {
        const activeRoute = state.operators[state.activeOperatorName]?.routes?.[state.activeRouteName];
        if (activeRoute) activeRoute.stopRefs.push({ id: newId, isEndStop: false });
        window.saveState?.();
        drawAllRoutes(); window.updateRoutePaths?.();
    } else { window.saveState?.(); drawAllRoutes(); }
    if (window.updateRetryButton) window.updateRetryButton();
    if (!makeWaypoint && window.scheduleVoronoiRecompute) window.scheduleVoronoiRecompute();
    if (makeWaypoint) return;

    const stopRef = state.stopDatabase[newId];
    state.pendingFetches++;
    if (window.setBusyLabel) window.setBusyLabel('poi', "Fetching POI data");
    (async () => {
        try {
            const result = await fetchStopData(lat, lon);
            stopRef.rawPopulation = result.rawPopulation;
            stopRef.population = result.population;
            stopRef.populationSource = result.populationSource;
            stopRef.populationSourceReason = result.populationSourceReason;
            copyPoiFields(stopRef, result);
            stopRef.poisSource = result.poisSource;
            stopRef.residentialRatio = result.residentialRatio;
            bumpStopVersion(newId); drawAllRoutes(); recalculateModel(); window.saveState?.();
        } catch (err) { console.error("Background POI fetch failed:", err); }
        finally {
            state.pendingFetches--;
            if (window.setBusyLabel) window.setBusyLabel('poi', null);
            if (window.updateRetryButton) window.updateRetryButton();
        }
    })();
});
