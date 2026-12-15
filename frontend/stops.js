import { state, zeroPoiFields, copyPoiFields } from './state.js';
import { map, drawAllRoutes, buildUsedStopIdSet } from './map.js';
import { recalculateModel, bumpStopVersion, invalidateSegmentsForStop, bumpSegmentCacheVersion } from './math.js';
import { fetchStopData } from './api.js';
import { saveState, queueHistoryAction } from './firebase.js';
import { setInteractionModeState } from './interactionMode.js';
import { boundaryRefusal } from './serviceSchedule.js';

// A new route defaults to first=starting and last=ending. The arrays are kept even when empty:
// deleting them would let a reload re-apply the default and undo an explicit "no boundary" choice.
// While a route is being built by appending stops, an ending mark that was the old last stop follows
// the new terminus; a manually chosen interior ending mark is left where the planner put it.
function syncRouteBoundaryDefaults(route, previousLastId = null) {
    if (!route || !Array.isArray(route.stopRefs) || !route.stopRefs.length) return;
    const ids = route.stopRefs.filter(ref => ref && ref.id).map(ref => ref.id);
    if (!ids.length) return;
    const firstId = ids[0];
    const lastId = ids[ids.length - 1];
    if (!Array.isArray(route.startBoundaries)) route.startBoundaries = [firstId];
    if (!Array.isArray(route.endBoundaries)) {
        route.endBoundaries = [lastId];
    } else if (previousLastId && previousLastId !== lastId && route.endBoundaries.includes(previousLastId)) {
        route.endBoundaries = route.endBoundaries.map(id => id === previousLastId ? lastId : id);
    }
}

function findPathsBetween(fromId, toId) {
    const fromStop = state.stopDatabase[fromId];
    const toStop = state.stopDatabase[toId];
    if (!fromStop || fromStop.isWaypoint || !toStop || toStop.isWaypoint) return [];

    const uniquePaths = new Map();

    for (let op in state.operators) {
        for (let rte in state.operators[op].routes) {
            const refs = state.operators[op].routes[rte].stopRefs;
            for (let i = 0; i < refs.length; i++) {
                if (refs[i].id === fromId) {
                    const path = [];
                    let j = i + 1;
                    while (j < refs.length && state.stopDatabase[refs[j].id]?.isWaypoint) {
                        path.push(refs[j].id);
                        j++;
                    }
                    if (j < refs.length && refs[j].id === toId && path.length > 0) {
                        const key = path.join('|');
                        if (!uniquePaths.has(key)) {
                            uniquePaths.set(key, path);
                        }
                    }
                }
            }
        }
    }
    
    return Array.from(uniquePaths.values());
}

// v2.3.11.1 (A10): small toast helper for interaction-mode feedback.
function showModeToast(text) {
    const existing = document.getElementById('_modeToast');
    if (existing) existing.remove();
    const toast = document.createElement('div');
    toast.id = '_modeToast';
    toast.style.cssText = 'position: fixed; top: 80px; left: 50%; transform: translateX(-50%); background: #e7f1ff; color: #0d6efd; padding: 10px 18px; border-radius: 6px; font-size: 13px; font-weight: bold; box-shadow: 0 2px 10px rgba(0,0,0,0.2); z-index: 5000; border-left: 4px solid #0d6efd;';
    toast.innerText = text;
    document.body.appendChild(toast);
    setTimeout(() => { const el = document.getElementById('_modeToast'); if (el) el.remove(); }, 3000);
}
window.showModeToast = showModeToast;

window.setInteractionMode = function(mode) {
    const allowedModes = ['default', 'addStop', 'moveStop', 'inspectGrid'];
    const next = allowedModes.includes(mode) ? mode : 'default';
    const hasMyRoute = !!(state.activeRouteName && state._activeRouteMine);

    if (next === 'addStop') {
        if (!hasMyRoute && !state.inventoryMode) return alert("Select a route first, or enable inventory mode.");
        if (!window.canEditWorkspace()) return alert("Locked.");
        if (hasMyRoute && !window.canEditActiveRoute()) return alert("Locked.");
    }
    if (next === 'moveStop') {
        if (!window.canEditWorkspace()) return alert("Locked.");
    }

    state.interactionMode = next;
    setInteractionModeState(next);

    document.querySelectorAll('.mode-btn').forEach(b => b.classList.remove('active'));
    document.getElementById(`mode_${next}`)?.classList.add('active');

    const mapContainer = document.getElementById('map');
    if (next === 'addStop') mapContainer.style.cursor = 'crosshair';
    else if (next === 'moveStop') mapContainer.style.cursor = 'move';
    else if (next === 'inspectGrid') mapContainer.style.cursor = 'default';
    else mapContainer.style.cursor = '';
};

window.moveStopInRoute = function(index, direction) { 
    if (state.isViewingShared || !window.canEditActiveRoute()) return; 
    const route = state.operators[state.activeOperatorName].routes[state.activeRouteName]; 
    const refs = route.stopRefs; 
    if (index + direction < 0 || index + direction >= refs.length) return; 
    const temp = refs[index]; 
    refs[index] = refs[index + direction]; 
    refs[index + direction] = temp; 
    saveState(); 
    drawAllRoutes(); 
    recalculateModel(); 
    window.updateRoutePaths(); 
};

window.moveStopToPosition = function(oldIndex, newIndex) {
    if (state.isViewingShared || !window.canEditActiveRoute()) return;
    const route = state.operators[state.activeOperatorName].routes[state.activeRouteName];
    const refs = route.stopRefs;
    if (oldIndex === newIndex || oldIndex < 0 || oldIndex >= refs.length || newIndex < 0 || newIndex >= refs.length) return;
    
    const item = refs.splice(oldIndex, 1)[0];
    refs.splice(newIndex, 0, item);
    
    saveState();
    drawAllRoutes();
    recalculateModel();
    window.updateRoutePaths();
};

window.promptStopPosition = function(index) {
    if (state.isViewingShared || !window.canEditActiveRoute()) return;
    const route = state.operators[state.activeOperatorName].routes[state.activeRouteName];
    const refs = route.stopRefs;
    const current = index + 1;
    const input = prompt(`Move stop to position (1 to ${refs.length}):`, current);
    if (input === null) return;
    const newPos = parseInt(input, 10);
    if (isNaN(newPos) || newPos < 1 || newPos > refs.length) return alert("Invalid position.");
    if (newPos - 1 === index) return;
    window.moveStopToPosition(index, newPos - 1);
};

window.toggleEndStop = function(index) { 
    if (state.isViewingShared || !window.canEditActiveRoute()) return; 
    const route = state.operators[state.activeOperatorName].routes[state.activeRouteName]; 
    route.stopRefs[index].isEndStop = !route.stopRefs[index].isEndStop; 
    saveState(); recalculateModel(); window.updateUI(); 
};

// A BOUNDARY is where a bus enters or leaves service. There are TWO independent sets — starting
// (where a run may begin) and ending (where it may end) — each capped at five. The first/last stops
// are ordinary candidates: a new route marks them by default, and the planner may untick either.
// A boundary is not a relief stop and not the end-stop mark. Returns {ok, reason} so a caller can
// report the cap; an empty array is stored deliberately, because "no boundary" is a decision and
// must survive a reload.
window.toggleBoundary = function(index, kind) {
    if (kind !== 'start' && kind !== 'end') return { ok: false, reason: 'unknown boundary kind' };
    if (state.isViewingShared || !window.canEditActiveRoute()) return { ok: false, reason: 'locked' };
    const route = state.operators[state.activeOperatorName].routes[state.activeRouteName];
    const ref = route.stopRefs[index];
    if (!ref || !ref.id) return { ok: false, reason: 'no such stop' };
    const key = kind === 'start' ? 'startBoundaries' : 'endBoundaries';
    const list = Array.isArray(route[key]) ? route[key].slice() : [];
    const at = list.indexOf(ref.id);
    if (at >= 0) {
        list.splice(at, 1);
    } else {
        const refusal = boundaryRefusal(route, ref.id, kind);
        if (refusal) {
            if (typeof window.showModeToast === 'function') window.showModeToast('⚠️ ' + refusal);
            else alert(refusal);
            return { ok: false, reason: refusal };
        }
        list.push(ref.id);
    }
    // Keep the key even when empty: delete would make the next load think the planner never chose,
    // and the default would silently come back.
    route[key] = list;
    saveState(); recalculateModel(); window.updateUI();
    return { ok: true, count: list.length };
};

// One old name, kept for a caller that has not been updated: a v22 "block" mark is a starting mark.
window.toggleBlockBoundary = function(index) { return window.toggleBoundary(index, 'start'); };

window.toggleStopMode = function(stopId) {
    if (!window.canEditWorkspace()) return;
    const s = state.stopDatabase[stopId];
    if (!s || s.isWaypoint) return;
    const usedIds = buildUsedStopIdSet();
    if (usedIds.has(stopId)) return alert("Cannot change stop type while it is attached to a route.");
    s.stopType = s.stopType === "tram" ? "bus" : "tram";
    saveState(); drawAllRoutes(); map.closePopup();
};

window.toggleStopType = function(stopId) { 
    if (state.isViewingShared || !window.canEditActiveRoute()) return; 
    const activeRoute = state.operators[state.activeOperatorName]?.routes?.[state.activeRouteName];
    if (!activeRoute || !activeRoute.stopRefs.some(r => r.id === stopId)) return;
    const s = state.stopDatabase[stopId]; 
    if (!s) return;
    s.isWaypoint = !s.isWaypoint; 
    delete s.exclusivePopulation;
    bumpStopVersion(stopId);
    // v2.3.11.1 (A8): capture version after the bump; discard fetch results
    // if another operation supersedes them (rapid toggle, drag, etc.).
    const expectedVersion = s.dataVersion;
    if (!s.isWaypoint) { 
        s.population = null;
        s.populationSource = null;
        s.populationSourceReason = null;
        s.poisSource = null;
        zeroPoiFields(s);
        fetchStopData(s.lat, s.lon).then(result => { 
            const s2 = state.stopDatabase[stopId];
            if (!s2 || s2.dataVersion !== expectedVersion) return;  // stale
            s2.rawPopulation = result.rawPopulation;
            s2.population = result.population;
            s2.populationSource = result.populationSource;
            s2.populationSourceReason = result.populationSourceReason;
            copyPoiFields(s2, result);
            s2.poisSource = result.poisSource;
            s2.residentialRatio = result.residentialRatio;
            bumpStopVersion(stopId); drawAllRoutes(); recalculateModel(); saveState();
        }).catch(err => console.error("toggleStopType fetchStopData failed:", err));
    } 
    saveState(); drawAllRoutes(); recalculateModel(); 
    if (window.scheduleVoronoiRecompute) window.scheduleVoronoiRecompute();
};

window.addStopToActiveRoute = function(stopId) { 
    if (state.isViewingShared || !window.canEditActiveRoute()) return; 
    const stop = state.stopDatabase[stopId];
    if (stop && stop.stopType === "tram") return alert("Cannot add a Tram stop to a Bus route. (Tram routes coming soon.)");
    const activeRoute = state.operators[state.activeOperatorName].routes[state.activeRouteName]; 
    if (activeRoute.stopRefs.length > 0 && activeRoute.stopRefs[activeRoute.stopRefs.length - 1].id === stopId) return; 
    const previousLastId = activeRoute.stopRefs.length ? activeRoute.stopRefs[activeRoute.stopRefs.length - 1].id : null;

    if (activeRoute.stopRefs.length > 0) {
        const prevId = activeRoute.stopRefs[activeRoute.stopRefs.length - 1].id;
        const paths = findPathsBetween(prevId, stopId);

        if (paths.length === 0) {
            activeRoute.stopRefs.push({ id: stopId, isEndStop: false });
            syncRouteBoundaryDefaults(activeRoute, previousLastId);
            queueHistoryAction('stop_add_to_route', { stopId, stopName: (stop && stop.name) || stopId, routeKey: state.activeRouteName });
            saveState(); drawAllRoutes(); recalculateModel(); window.updateRoutePaths(); map.closePopup();
        } else if (paths.length === 1) {
            for (const wId of paths[0]) activeRoute.stopRefs.push({ id: wId, isEndStop: false });
            activeRoute.stopRefs.push({ id: stopId, isEndStop: false });
            syncRouteBoundaryDefaults(activeRoute, previousLastId);
            queueHistoryAction('stop_add_to_route', { stopId, stopName: (stop && stop.name) || stopId, routeKey: state.activeRouteName });
            saveState(); drawAllRoutes(); recalculateModel(); window.updateRoutePaths(); map.closePopup();
        } else {
            // v2.3.11.1 (A2): capture target operator/route so we can validate
            // at confirm time. Guards against another tab hydrating and
            // replacing state.operators while the modal is open.
            state._pendingStopAdd = { op: state.activeOperatorName, rte: state.activeRouteName, fromId: prevId, toId: stopId, options: paths };
            window.openPathSelectionModal(prevId, stopId, paths);
        }
    } else {
        activeRoute.stopRefs.push({ id: stopId, isEndStop: false }); 
        syncRouteBoundaryDefaults(activeRoute, previousLastId);
        queueHistoryAction('stop_add_to_route', { stopId, stopName: (stop && stop.name) || stopId, routeKey: state.activeRouteName });
            saveState(); drawAllRoutes(); recalculateModel(); window.updateRoutePaths(); map.closePopup();
    }
};

window.confirmAddStopWithWaypoints = function(selectedPathIndex) {
    const pending = state._pendingStopAdd;
    if (!pending) return;

    // v2.3.11.1 (A2): validate the target route still exists before applying.
    // A multi-tab edit or a workspace switch could have removed it while the
    // modal was open.
    const targetRoute = state.operators[pending.op]?.routes?.[pending.rte];
    if (!targetRoute) {
        state._pendingStopAdd = null;
        const psm = document.getElementById('pathSelectionModal');
        if (psm) psm.classList.remove('show');
        alert("The target route no longer exists. Please try again.");
        return;
    }

    const previousLastId = targetRoute.stopRefs.length ? targetRoute.stopRefs[targetRoute.stopRefs.length - 1].id : null;
    if (selectedPathIndex >= 0 && selectedPathIndex < pending.options.length) {
        for (const wId of pending.options[selectedPathIndex]) {
            targetRoute.stopRefs.push({ id: wId, isEndStop: false });
        }
    }

    targetRoute.stopRefs.push({ id: pending.toId, isEndStop: false });
    syncRouteBoundaryDefaults(targetRoute, previousLastId);
    
    state._pendingStopAdd = null;
    document.getElementById('pathSelectionModal').classList.remove('show');
    
    queueHistoryAction('stop_add_to_route', { stopId: pending.toId, stopName: (state.stopDatabase[pending.toId] && state.stopDatabase[pending.toId].name) || pending.toId, routeKey: pending.rte });    saveState(); 
    drawAllRoutes(); 
    recalculateModel(); 
    window.updateRoutePaths(); 
    map.closePopup();
};

window.removeStopFromRoute = function(stopId) { 
    if (state.isViewingShared || !window.canEditActiveRoute()) return; 
    const route = state.operators[state.activeOperatorName].routes[state.activeRouteName];
    const routeStops = route.stopRefs;
    const index = routeStops.findIndex(r => r.id === stopId); 
    if (index > -1) { 
        routeStops.splice(index, 1); 
        // A boundary that is no longer on the route cannot be one. Drop it from BOTH sets; keep the
        // (possibly empty) key so the planner's remaining choices are not replaced by defaults.
        for (const key of ['startBoundaries', 'endBoundaries']) {
            if (Array.isArray(route[key])) {
                route[key] = route[key].filter(id => id !== stopId && routeStops.some(r => r.id === id));
            }
        }
        saveState(); 
        drawAllRoutes(); 
        recalculateModel();
        window.updateRoutePaths(); 
    } 
};

window.deleteStopGlobally = function(stopId) { 
    if (!window.canEditWorkspace()) return; 
    if (!confirm("Delete stop globally?")) return; 
    invalidateSegmentsForStop(stopId);
    let affectedRoute = null;
    for (let op in state.operators) { 
        for (let rte in state.operators[op].routes) { 
            const refs = state.operators[op].routes[rte].stopRefs; 
            const idx = refs.findIndex(r => r.id === stopId); 
            if (idx > -1) { refs.splice(idx, 1); if (!affectedRoute) affectedRoute = rte; } 
        } 
    } 
    const deletedStop = { stopId, stopName: (state.stopDatabase[stopId] && state.stopDatabase[stopId].name) || stopId };
    if (affectedRoute) deletedStop.routeKey = affectedRoute;
    queueHistoryAction('stop_remove', deletedStop);
    delete state.stopDatabase[stopId]; 
    bumpSegmentCacheVersion();
    queueHistoryAction('stop_remove_from_route', { stopId, stopName: (state.stopDatabase[stopId] && state.stopDatabase[stopId].name) || stopId, routeKey: state.activeRouteName });    saveState(); drawAllRoutes(); recalculateModel(); 
    if (state.activeRouteName && state.activeOperatorName) window.updateRoutePaths();
    if (window.scheduleVoronoiRecompute) window.scheduleVoronoiRecompute();
};

window.renameStop = function(stopId) { 
    if (!window.canEditWorkspace()) return; 
    const stop = state.stopDatabase[stopId]; 
    if (!stop) return; 
    const newName = prompt(`Rename ${stop.name}:`, stop.name); 
    if (!newName || newName.trim() === "") return; 
    const oldName = stop.name;
    stop.name = newName.trim();
    queueHistoryAction('stop_rename', { stopId, stopName: stop.name, oldName, newName: stop.name }); 
    saveState(); drawAllRoutes(); recalculateModel(); 
};