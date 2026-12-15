import { state } from './state.js';
import { map, updateAllLayerVisibilities, drawAllRoutes } from './map.js';
import { saveState, queueHistoryAction } from './firebase.js';
import { normalizeRouteService } from './operatingModel.js';

window.selectRoute = function(op, rte) {
    if (state.isViewingShared) return; 
    state.activeOperatorName = op; 
    state.activeRouteName = rte;
    // Mark this route as 'mine' only when I select it myself in this session.
    // A saved route from another user will not have this flag set when loaded.
    state._activeRouteMine = true;
    if (!state.operators[op].visible) { state.operators[op].visible = true; updateAllLayerVisibilities(); }
    if (!state.operators[op].routes[rte].visible) { state.operators[op].routes[rte].visible = true; updateAllLayerVisibilities(); }
    saveState(); 
    window.updateUI();
    window.updateRoutePaths();
};

window.toggleOperatorVisibility = (op, isVisible) => { 
    state.operators[op].visible = isVisible; 
    updateAllLayerVisibilities(); 
    drawAllRoutes(); 
    saveState(); 
    // The vehicles on the map follow the routes that are switched on, so the picture cannot go
    // stale the moment a route is hidden.
    if (window.refreshSimulationBuses) window.refreshSimulationBuses();
};

window.toggleRouteVisibility = (op, rte, isVisible) => { 
    state.operators[op].routes[rte].visible = isVisible; 
    updateAllLayerVisibilities(); 
    drawAllRoutes(); 
    saveState(); 
    if (window.refreshSimulationBuses) window.refreshSimulationBuses();
};

window.toggleRouteCategory = (op, rte) => { 
    if (state.isViewingShared) return; 
    const route = state.operators[op].routes[rte]; 
    route.category = route.category === "current" ? "proposed" : "current"; 
    saveState(); window.updateUI(); 
};

window.openRouteSettings = function(op, rte) {
    if (state.isViewingShared) return;
    if (state.isWorkspaceLocked) return alert("Workspace is locked.");
    const route = state.operators[op].routes[rte];
    document.getElementById('rs_name').value = rte; document.getElementById('rs_category').value = route.category || "current"; document.getElementById('rs_color').value = route.color || "#0d6efd";
    const opSelect = document.getElementById('rs_operator'); opSelect.innerHTML = ""; for (let o in state.operators) { const opt = document.createElement('option'); opt.value = o; opt.innerText = o; if (o === op) opt.selected = true; opSelect.appendChild(opt); }
    document.getElementById('routeSettingsModal').classList.add('show'); window.currentSettingsContext = { op, rte };
};

window.forkRoute = function(op, rte) {
    if (state.isViewingShared) return alert("Read-only view.");
    if (state.isWorkspaceLocked) return alert("Workspace is locked.");
    const sourceRoute = state.operators[op]?.routes?.[rte];
    if (!sourceRoute) return;

    const baseName = rte.replace(/\s*\(Proposed(?:\s+\d+)?\)\s*$/i, '').trim();

    let newName;
    if (!state.operators[op].routes[`${baseName} (Proposed)`]) {
        newName = `${baseName} (Proposed)`;
    } else {
        let counter = 2;
        while (state.operators[op].routes[`${baseName} (Proposed ${counter})`]) counter++;
        newName = `${baseName} (Proposed ${counter})`;
    }

    const forkedRefs = sourceRoute.stopRefs.map(ref => ({ id: ref.id, isEndStop: !!ref.isEndStop }));

    const forkStarts = Array.isArray(sourceRoute.startBoundaries) ? sourceRoute.startBoundaries.filter(id => forkedRefs.some(ref => ref.id === id)) : null;
    const forkEnds = Array.isArray(sourceRoute.endBoundaries) ? sourceRoute.endBoundaries.filter(id => forkedRefs.some(ref => ref.id === id)) : null;

    state.operators[op].routes[newName] = {
        stopRefs: forkedRefs,
        // A fork carries the garage marks its stops still support. Absent source stays absent, so
        // the first appended stop applies the default (first=starting, last=ending).
        ...(forkStarts ? { startBoundaries: forkStarts } : {}),
        ...(forkEnds ? { endBoundaries: forkEnds } : {}),
        visible: true,
        creator: state.currentUserEmail || "",
        category: "proposed",
        color: sourceRoute.color || "#0d6efd",
        annualRidership: 0
    };

    state.activeOperatorName = op;
    state.activeRouteName = newName;
    state._activeRouteMine = true;

    queueHistoryAction('route_fork', { routeKey: newName, fromRoute: rte, operator: op });    saveState();
    window.updateUI();
};

window.deleteRoute = function(op, rte) {
    if (state.isViewingShared) return alert("Read-only view.");
    if (state.isWorkspaceLocked) return alert("Workspace is locked.");
    const route = state.operators[op]?.routes?.[rte];
    if (!route) return;
    if (route.category !== "proposed") return alert("Only Proposed routes can be deleted.");
    if (!confirm(`Delete the proposed route "${rte}"? This cannot be undone.`)) return;

    const layerKey = `${op}||${rte}`;
    if (state.routeLayerGroups[layerKey]) {
        if (map.hasLayer(state.routeLayerGroups[layerKey])) map.removeLayer(state.routeLayerGroups[layerKey]);
        delete state.routeLayerGroups[layerKey];
    }

    delete state.operators[op].routes[rte];

    if (state.activeOperatorName === op && state.activeRouteName === rte) {
        state.activeOperatorName = null;
        state.activeRouteName = null;
        state._activeRouteMine = false;
    }

    queueHistoryAction('route_delete', { routeKey: rte, operator: op });    saveState();
    window.updateUI();
};

window.clearRouteStops = function(op, rte) {
    if (state.isViewingShared) return alert("Read-only view.");
    if (state.isWorkspaceLocked) return alert("Workspace is locked.");
    const route = state.operators[op]?.routes?.[rte];
    if (!route) return;
    if (route.category !== "proposed") return alert("Clear is available only on Proposed routes.");
    if (route.stopRefs.length === 0) return alert("This route has no stops to clear.");
    if (!confirm(`Clear all stops from "${rte}"? Stops will remain on the map.`)) return;

    route.stopRefs = [];

    queueHistoryAction('route_clear_stops', { routeKey: rte, operator: op });    saveState();
    window.updateUI();
};

window.createNewRoute = function() {
    if (state.isViewingShared) return alert("Read-only view.");
    if (state.isWorkspaceLocked) return alert("Workspace is locked.");
    
    let targetOp = state.activeOperatorName;
    if (!targetOp || !state.operators[targetOp]) {
        targetOp = Object.keys(state.operators)[0];
    }
    if (!targetOp) return alert("No operators exist. Create an operator first.");
    
    const defaultName = `New Route ${Object.keys(state.operators[targetOp].routes).length + 1}`;
    const userInput = prompt("New route name:", defaultName);
    if (userInput === null) return;
    const newName = userInput.trim();
    if (!newName) return alert("Route name cannot be empty.");
    if (state.operators[targetOp].routes[newName]) {
        return alert(`A route named "${newName}" already exists in "${targetOp}".`);
    }
    
    state.operators[targetOp].routes[newName] = {
        stopRefs: [],
        visible: true,
        creator: state.currentUserEmail || "",
        category: "current",
        color: "#0d6efd",
        annualRidership: 0,
        // A new route opens on fleet-derived service with ONE bus (owner, 2026-02-20): the fleet
        // is the thing a depot knows, and the frequency is the answer. It can be changed in
        // the route service editor like any other mode; this is only the starting point.
        service: normalizeRouteService({ mode: 'fleet', fleetSize: 1 })
    };
    
    state.activeOperatorName = targetOp;
    state.activeRouteName = newName;
    state._activeRouteMine = true;
    
    queueHistoryAction('route_create', { routeKey: newName, operator: targetOp });    saveState();
    window.updateUI();
};

window.createNewOperator = function() {
    if (state.isViewingShared) return alert("Read-only view.");
    if (state.isWorkspaceLocked) return alert("Workspace is locked.");
    
    const defaultName = `Operator ${Object.keys(state.operators).length + 1}`;
    const userInput = prompt("New operator name:", defaultName);
    if (userInput === null) return;
    const newName = userInput.trim();
    if (!newName) return alert("Operator name cannot be empty.");
    if (state.operators[newName]) {
        return alert(`An operator named "${newName}" already exists.`);
    }
    
    state.operators[newName] = {
        visible: true,
        routes: {
            "Route 1": {
                stopRefs: [],
                visible: true,
                creator: state.currentUserEmail || "",
                category: "current",
                color: "#0d6efd",
                annualRidership: 0
            }
        }
    };
    
    state.activeOperatorName = newName;
    state.activeRouteName = "Route 1";
    state._activeRouteMine = true;
    
    queueHistoryAction('operator_create', { operator: newName });    saveState();
    window.updateUI();
};

window.deleteOperator = function(op) {
    if (state.isViewingShared) return alert("Read-only view.");
    if (state.isWorkspaceLocked) return alert("Workspace is locked.");
    if (!state.operators[op]) return;
    if (Object.keys(state.operators).length <= 1) {
        return alert("Cannot delete the last operator. Create another operator first.");
    }
    const routeCount = Object.keys(state.operators[op].routes).length;
    if (!confirm(`Delete operator "${op}" and its ${routeCount} route(s)? This cannot be undone.`)) return;

    for (let rte in state.operators[op].routes) {
        const key = `${op}||${rte}`;
        if (state.routeLayerGroups[key]) {
            if (map.hasLayer(state.routeLayerGroups[key])) map.removeLayer(state.routeLayerGroups[key]);
            delete state.routeLayerGroups[key];
        }
    }

    if (state.activeOperatorName === op) {
        state.activeOperatorName = null;
        state.activeRouteName = null;
        state._activeRouteMine = false;
    }

    delete state.operators[op];

    queueHistoryAction('operator_delete', { operator: op });    saveState();
    window.updateUI();
};