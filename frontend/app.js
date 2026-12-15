import { state, normalizeGhostPopScale } from './state.js';
import { normalizeDeterrence } from './demandmodel.js';
import { getInteractionMode, onInteractionModeChange } from './interactionMode.js';
import './busy.js';
import { map, drawAllRoutes } from './map.js';
import { recalculateModel, solveBeta0 } from './math.js';
import { initTabs, refreshRolesTab, refreshHistoryTab } from './tabs.js';
import { workspaceHref } from './workspaceUrl.js';
import { renderRolesUsers } from './rolesUsers.js';
import { getNetworkSummary, getProposedMaximalDemand } from './allocation.js';
import { loadPopulationGrid } from './grid.js';
import { loadBaselineGrid, computeEffectiveGrids } from './baseline.js';
import { initAuth, saveState, flushSave, loadWorkspaceList, writeWorkspaceRoles, writeGlobalRoles, fetchUserRoster } from './firebase.js';
import { updateUI, syncSlidersToDOM, populateGlobalCalibration, updateCalibSummary, toggleSection } from './ui.js';
import { openMatrixModal } from './matrix.js';
import './diagnostics.js';
import { backfillPopulationFromJSON, showPopulationErrorBanner } from './network.js';
import './voronoi.js';
import './network.js';
import './mirrors.js';
import './gridoffset.js';
import './routes.js';
import './stops.js';
import './workspace.js';
import './scenarios.js';
import './drawing.js';
// 2.4 operating model editors. Each edits a DRAFT and commits through normalizeOperatingModel, so an
// editor bug cannot half-change a workspace. The pulse, day-type and schedule editors are mounted by
// tabEditors.js inside their tab views (Wave 4), so app.js no longer imports them; the vehicle editor
// is still a dialog opened from the sidebar.
import { initSimulationPanel } from './simulationPanel.js';
import { initPeriodSelector } from './periodSelector.js';
import { registerSaveState } from './persistence.js';
import './metroInit.js';

// The editors save through this seam rather than importing firebase.js themselves: that
// chain reaches map.js -> leaflet.js and needs a live map, which a modal does not.
registerSaveState(saveState);

window.saveState = saveState;
window.loadWorkspaceList = loadWorkspaceList;

// A planner can tick or untick a relief stop and reload immediately. The save is encoded
// before the coalescing timer fires, so flush that ready write when the page is leaving.
window.flushSaveState = flushSave;
const flushBeforeLeaving = () => { try { flushSave(); } catch (e) { console.warn('[save] flush failed', e); } };
window.addEventListener('pagehide', flushBeforeLeaving);
window.addEventListener('beforeunload', flushBeforeLeaving);
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushBeforeLeaving();
});

// 2.4.7: the tab shell may ask the map to re-measure after a tab switch. It reads this handle rather
// than importing leaflet.js (tabs.js must stay loadable on a page with no Leaflet).
window.ufaMap = map;

// C7/A10: interaction-mode subscriber. Entering inspect mode with no grid
// layer selects Population and tells the user why; the mode store owns this,
// not the map click handler.
// The stop markers carry their drag ability from the MODE they were built in (mapLayers), so a
// mode change has to rebuild them: otherwise leaving "Move Stop" would leave the last
// drawn stops draggable until something else triggered a redraw.
onInteractionModeChange(() => { drawAllRoutes(); });

onInteractionModeChange((mode) => {
    if (mode !== 'inspectGrid' || state.activeGridLayer !== 'none') return;
    state.activeGridLayer = 'pop';
    const select = document.getElementById('gridLayerSelect');
    if (select) select.value = 'pop';
    drawAllRoutes();
    saveState();
    window.showModeToast?.('🔍 Inspect Grid — auto-selected Population layer');
});
window.canEditWorkspace = function() {
    if (state.isViewingShared) return false;
    if (state.isWorkspaceLocked) return false;
    return true;
};
window.canEditActiveRoute = function() { 
    if (!state.activeRouteName) return false;
    return window.canEditWorkspace();
};
window.getProposedMaximalDemand = getProposedMaximalDemand;
window._getNetworkSummary = getNetworkSummary;

// ── Debounce for grid computation ──
// v2.3.11.1.4 (C6): computeEffectiveGrids is async now. Await before backfill,
// drawAllRoutes, and saveState so no consumer reads stale grids.
let gridDebounceTimer = null;
const triggerGridUpdate = () => {
    if (gridDebounceTimer) clearTimeout(gridDebounceTimer);
    gridDebounceTimer = setTimeout(async () => {
        await computeEffectiveGrids();
        await backfillPopulationFromJSON();
        drawAllRoutes();
        saveState();
    }, 250);
};

// ── Grid Layer Dropdown ──
document.getElementById('gridLayerSelect')?.addEventListener('change', (e) => {
    state.activeGridLayer = e.target.value;
    if (getInteractionMode() === 'inspectGrid' && state.activeGridLayer === 'none') {
        window.setInteractionMode('default');
    }
    drawAllRoutes(); 
    saveState();
});

// ── Path Selection Modal ──
window.openPathSelectionModal = function(fromId, toId, options) {
    const fromName = state.stopDatabase[fromId]?.name || fromId;
    const toName = state.stopDatabase[toId]?.name || toId;
    
    document.getElementById('psm_fromName').innerText = fromName;
    document.getElementById('psm_toName').innerText = toName;
    
    const list = document.getElementById('psm_optionsList');
    list.innerHTML = '';
    
    const allOptions = [...options, []]; 
    
    allOptions.forEach((path, idx) => {
        const li = document.createElement('label');
        li.className = `psm-option ${idx === 0 ? 'selected' : ''}`;
        
        let labelText = 'Direct connection (No waypoints)';
        if (path.length > 0) {
            const wNames = path.map(id => state.stopDatabase[id]?.name || id);
            labelText = `Via ${wNames.join(' ➡️ ')}`;
        }
        
        li.innerHTML = `
            <input type="radio" name="psm_path" value="${idx}" ${idx === 0 ? 'checked' : ''}>
            <span>${labelText}</span>
        `;
        
        li.addEventListener('click', () => {
            list.querySelectorAll('.psm-option').forEach(el => el.classList.remove('selected'));
            li.classList.add('selected');
            li.querySelector('input').checked = true;
        });
        
        list.appendChild(li);
    });

    document.getElementById('pathSelectionModal').classList.add('show');
};

document.getElementById('psmCancelBtn')?.addEventListener('click', () => {
    document.getElementById('pathSelectionModal').classList.remove('show');
    state._pendingStopAdd = null;
});

document.getElementById('psmConfirmBtn')?.addEventListener('click', () => {
    const selected = document.querySelector('input[name="psm_path"]:checked');
    if (!selected) return;
    const idx = parseInt(selected.value);
    if (state._pendingStopAdd) {
        const isDirect = idx === state._pendingStopAdd.options.length;
        window.confirmAddStopWithWaypoints(isDirect ? -1 : idx);
    }
});

// ── Drawing Widget Wiring ──
document.getElementById('dwCancelTop')?.addEventListener('click', window.cancelSegmentDraw);
document.getElementById('dwCancelBtn')?.addEventListener('click', window.cancelSegmentDraw);
document.getElementById('dwSaveBtn')?.addEventListener('click', window.commitSegmentDraw);

document.getElementById('dwUndoBtn')?.addEventListener('click', () => {
    if (state.drawingVertices.length > 2) {
        state.drawingVertices.splice(state.drawingVertices.length - 2, 1);
        if (window.renderDrawingUI) window.renderDrawingUI();
    }
});

document.getElementById('dwResetBtn')?.addEventListener('click', () => {
    const key = state.drawingSegmentKey;
    if (!key) return;
    
    const parts = key.split('||');
    const s1 = state.stopDatabase[parts[0]];
    const s2 = state.stopDatabase[parts[1]];

    delete state.segmentOverrides[key];
    
    if (s1) { delete s1.trajectoryLat; delete s1.trajectoryLon; }
    if (s2) { delete s2.trajectoryLat; delete s2.trajectoryLon; }
    
    if (state.segmentCache[key]) delete state.segmentCache[key];
    
    import('./math.js').then(m => m.bumpSegmentCacheVersion());
    
    window.cancelSegmentDraw();
    drawAllRoutes();
    recalculateModel();
    saveState();
    
    if (state.activeRouteName && state.activeOperatorName) {
        window.updateRoutePaths?.();
    }
});

// ── needsReview Modal ──
let _activeReviewKey = null;

window.openReviewModal = function(key) {
    _activeReviewKey = key;
    document.getElementById('needsReviewModal').classList.add('show');
};

document.getElementById('reviewCancelBtn')?.addEventListener('click', () => {
    document.getElementById('needsReviewModal').classList.remove('show');
    _activeReviewKey = null;
});

document.getElementById('reviewOsrmBtn')?.addEventListener('click', () => {
    if (_activeReviewKey && state.segmentOverrides[_activeReviewKey]) {
        delete state.segmentOverrides[_activeReviewKey];
        import('./math.js').then(m => m.bumpSegmentCacheVersion());
        drawAllRoutes(); recalculateModel(); saveState();
    }
    document.getElementById('needsReviewModal').classList.remove('show');
    _activeReviewKey = null;
});

document.getElementById('reviewEditBtn')?.addEventListener('click', () => {
    const key = _activeReviewKey;
    document.getElementById('needsReviewModal').classList.remove('show');
    _activeReviewKey = null;
    if (!key) return;
    if (state.segmentOverrides[key]) delete state.segmentOverrides[key];
    import('./math.js').then(m => m.bumpSegmentCacheVersion());
    window.startSegmentDraw(key);
});

// ── Overlap Modal ──
window.openOverlapModal = function() {
    if (!state.activeRouteName || !state.activeOperatorName) return alert("Select a route first.");
    const select = document.getElementById('overlapTargetSelect');
    select.innerHTML = '';
    let count = 0;
    for (let op in state.operators) {
        for (let rte in state.operators[op].routes) {
            if (op === state.activeOperatorName && rte === state.activeRouteName) continue;
            const opt = document.createElement('option');
            opt.value = `${op}||${rte}`; opt.innerText = `${op} — ${rte}`;
            select.appendChild(opt); count++;
        }
    }
    if (count === 0) select.innerHTML = '<option value="">No other routes available</option>';
    const resultsEl = document.getElementById('overlapResults');
    if (resultsEl) { resultsEl.style.display = 'none'; resultsEl.innerHTML = ''; }
    document.getElementById('overlapModal').classList.add('show');
};

window.runOverlapAnalysis = function() {
    const target = document.getElementById('overlapTargetSelect').value;
    const resultsEl = document.getElementById('overlapResults');
    if (!target) { resultsEl.style.display = 'block'; resultsEl.innerHTML = '⚠️ No comparison route selected.'; return; }
    const [targetOp, targetRte] = target.split('||');
    const activeRefs = state.operators[state.activeOperatorName]?.routes[state.activeRouteName]?.stopRefs || [];
    const targetRefs = state.operators[targetOp]?.routes[targetRte]?.stopRefs || [];
    const activeStops = activeRefs.map(r => state.stopDatabase[r.id]).filter(s => s && !s.isWaypoint && !isNaN(s.lat) && !isNaN(s.lon));
    const targetStops = targetRefs.map(r => state.stopDatabase[r.id]).filter(s => s && !s.isWaypoint && !isNaN(s.lat) && !isNaN(s.lon));
    if (activeStops.length === 0 || targetStops.length === 0) {
        resultsEl.style.display = 'block'; resultsEl.innerHTML = '⚠️ One of the routes has no valid stops to compare.'; return;
    }
    const dist = (lat1, lon1, lat2, lon2) => {
        const R = 6371; const dLat = (lat2 - lat1) * Math.PI / 180; const dLon = (lon2 - lon1) * Math.PI / 180;
        const a = Math.sin(dLat/2) * Math.sin(dLat/2) + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon/2) * Math.sin(dLon/2);
        return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
    };
    const overlaps = [];
    for (const s1 of activeStops) {
        for (const s2 of targetStops) {
            const d = dist(s1.lat, s1.lon, s2.lat, s2.lon);
            if (d <= 0.4) { overlaps.push({ active: s1.name, target: s2.name, dist: d }); break; }
        }
    }
    const pct = ((overlaps.length / activeStops.length) * 100).toFixed(1);
    let html = `<div style="font-weight: bold; margin-bottom: 8px; color: ${overlaps.length > 0 ? '#fd7e14' : '#198754'};">${overlaps.length} of ${activeStops.length} active stops (${pct}%) share 400m catchment with "${targetRte}"</div>`;
    if (overlaps.length > 0) {
        html += '<div style="max-height: 220px; overflow-y: auto;">';
        overlaps.forEach(o => { html += `<div style="padding: 4px 0; border-bottom: 1px solid #f1f3f5;">• <b>${o.active}</b> ↔ <b>${o.target}</b> <span style="color: #6c757d;">(${(o.dist * 1000).toFixed(0)} m)</span></div>`; });
        html += '</div>';
    }
    resultsEl.style.display = 'block'; resultsEl.innerHTML = html;
};

// ── Global Calibration Modal ──
let calibOpenB0 = null;
let calibPreviewActive = false;

function openGlobalCalibrationModal() {
    if (state.isViewingShared) return;
    calibOpenB0 = state.sliders?.b0 ?? 1.5;
    calibPreviewActive = false;
    populateGlobalCalibration();
}

function closeGlobalCalibrationModal() {
    if (calibPreviewActive) {
        state.sliders.b0 = calibOpenB0;
        drawAllRoutes(); recalculateModel(); syncSlidersToDOM();
    }
    calibPreviewActive = false;
}

document.getElementById('closeGlobalCalibrationBtn')?.addEventListener('click', closeGlobalCalibrationModal);

document.getElementById('calibPreviewBtn')?.addEventListener('click', () => {
    if (state.isViewingShared) return;
    const result = solveBeta0();
    if (!result) return alert("Enter annual ridership for at least one route with non-zero model output.");
    const clamped = Math.max(0.1, Math.min(10, result.solved));
    state.sliders.b0 = clamped;
    calibPreviewActive = true;
    drawAllRoutes(); recalculateModel(); syncSlidersToDOM();
    updateCalibSummary(result);
});

document.getElementById('calibrateWorkspaceBtn')?.addEventListener('click', () => {
    if (state.isViewingShared) return;
    const result = solveBeta0();
    if (!result) return alert("Enter annual ridership for at least one route with non-zero model output.");
    const clamped = Math.max(0.1, Math.min(10, result.solved));
    state.sliders.b0 = clamped;
    calibPreviewActive = false;
    drawAllRoutes(); recalculateModel(); syncSlidersToDOM(); saveState();
});

document.getElementById('calibResetBtn')?.addEventListener('click', () => {
    state.sliders.b0 = calibOpenB0;
    calibPreviewActive = false;
    drawAllRoutes(); recalculateModel(); syncSlidersToDOM();
    for (let op in state.operators) {
        for (let rte in state.operators[op].routes) {
            const r = state.operators[op].routes[rte];
            if (r.category === "current") r.annualRidership = 0;
        }
    }
    populateGlobalCalibration();
});

// ── Standard UI event handlers ──
document.getElementById('workspaceSelect')?.addEventListener('change', (e) => { const id = e.target.value; if (!id) return; localStorage.setItem('myWorkspaceId', id); window.location.href = workspaceHref(id); });

document.getElementById('routeSelect')?.addEventListener('change', (e) => { 
    if (state.isViewingShared) return; 
    if (!e.target.value) { state.activeOperatorName = null; state.activeRouteName = null; state._activeRouteMine = false; saveState(); window.updateUI(); }
    else { const [op, rte] = e.target.value.split('||'); window.selectRoute(op, rte); } 
});
document.getElementById('deselectRouteBtn')?.addEventListener('click', () => {
    if (state.isViewingShared) return;
    if (!state.activeRouteName && !state.activeOperatorName) return;
    state.activeOperatorName = null; state.activeRouteName = null;
    state._activeRouteMine = false;
    saveState(); window.updateUI();
});
document.getElementById('colorModeSelect')?.addEventListener('change', (e) => { state.globalColorMode = e.target.value; drawAllRoutes(); saveState(); });
document.getElementById('catchmentToggle')?.addEventListener('change', (e) => { state.showCatchment = e.target.checked; drawAllRoutes(); saveState(); });
document.getElementById('inventoryToggle')?.addEventListener('change', (e) => { state.inventoryMode = e.target.checked; drawAllRoutes(); saveState(); });
// Wave 4: both calibration surfaces are TAB VIEWS now (Calibration › Calibrate model / Ridership
// calibration), reached from the tab bar and its sub-view nav; nothing in the sidebar duplicates them.
// tabs.js calls this hook whenever the tab or one of its views becomes active. The work each modal
// used to do on OPEN stays here, in one place: a preview must start from the committed b0, and the
// ridership list must be rebuilt from state (it is a live edit surface).
window.onCalibrationView = (view) => {
    if (view === 'model') { syncSlidersToDOM(); return; }
    if (view === 'ridership') openGlobalCalibrationModal();
};
// The observation editor keeps its dialog: it is an entry form for one departure, not a view. It is
// opened from Calibration › Observed loads, where the route is chosen before the form (tabs.js).
// 2.4 operating model. Nothing here changes a demand number yet (2.4.2 does that), so these
// controls are safe to use on a live workspace: they describe the day and the fleet, and the
// model keeps computing exactly what it computed before.
// Wave 4: Trip timing and Days are views in the Demand distribution tab and Route service is a view
// in the Routes tab, reached from the tab bar's sub-view nav; tabEditors.js mounts the editors
// inside those views. Vehicles stays a dialog, opened by the sidebar button below.
// The sidebar clock and the vehicles it draws. Created here, after the map exists, because it
// needs Leaflet — which it loads lazily so the editors stay map-free.
initSimulationPanel();
document.getElementById('renameWorkspaceBtn')?.addEventListener('click', window.renameWorkspace);
document.getElementById('forkWorkspaceBtn')?.addEventListener('click', window.forkWorkspace);
document.getElementById('newWorkspaceBtn')?.addEventListener('click', window.createEmptyWorkspace);
document.getElementById('deleteWorkspaceBtn')?.addEventListener('click', window.deleteWorkspace);
document.getElementById('toggleAdvancedBtn')?.addEventListener('click', window.toggleAdvancedInput);
document.getElementById('loadWorkspaceBtn')?.addEventListener('click', window.loadWorkspaceById);
document.getElementById('shareBtn')?.addEventListener('click', window.copyShareLink);
document.getElementById('newRouteBtn')?.addEventListener('click', window.createNewRoute);
document.getElementById('newOperatorBtn')?.addEventListener('click', window.createNewOperator);
document.getElementById('openOverlapBtn')?.addEventListener('click', window.openOverlapModal);
document.getElementById('closeOverlapModalBtn')?.addEventListener('click', () => {
    document.getElementById('overlapModal').classList.remove('show');
});
document.getElementById('runOverlapAnalysisBtn')?.addEventListener('click', window.runOverlapAnalysis);
document.getElementById('openMatrixBtn')?.addEventListener('click', openMatrixModal);
document.getElementById('closeMatrixModalBtn')?.addEventListener('click', () => {
    document.getElementById('matrixModal').classList.remove('show');
});
document.getElementById('matrixModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'matrixModal') e.currentTarget.classList.remove('show');
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') document.getElementById('matrixModal')?.classList.remove('show');
});
document.getElementById('globalLockBtn')?.addEventListener('click', () => {
    if (state.isViewingShared) return;
    state.isWorkspaceLocked = !state.isWorkspaceLocked;
    window.updateUI(); saveState(true);
});
document.getElementById('clearBtn')?.addEventListener('click', () => {
    if (!state.activeOperatorName || !state.activeRouteName) return;
    window.clearRouteStops(state.activeOperatorName, state.activeRouteName);
});

document.getElementById('closeRouteSettingsBtn')?.addEventListener('click', () => {
    document.getElementById('routeSettingsModal').classList.remove('show');
    window.currentSettingsContext = null;
});
document.getElementById('applyRouteSettingsBtn')?.addEventListener('click', () => {
    if (!window.currentSettingsContext) return;
    if (state.isViewingShared) return;
    if (state.isWorkspaceLocked) return;
    const { op, rte } = window.currentSettingsContext;
    const newName = document.getElementById('rs_name').value.trim();
    const newCategory = document.getElementById('rs_category').value;
    const newOperator = document.getElementById('rs_operator').value;
    const newColor = document.getElementById('rs_color').value;
    if (!newName) { alert("Route name cannot be empty."); return; }
    if (!state.operators[newOperator]) { alert("Target operator no longer exists."); return; }
    const nameChanged = newName !== rte;
    const opChanged = newOperator !== op;
    if (nameChanged || opChanged) {
        if (state.operators[newOperator]?.routes[newName]) {
            alert("A route with that name already exists in the target operator."); return;
        }
    }
    const route = state.operators[op].routes[rte];
    route.category = newCategory; route.color = newColor;

    const oldKey = `${op}||${rte}`;
    const newKey = `${newOperator}||${newName}`;
    if (oldKey !== newKey && state.routeLayerGroups[oldKey]) {
        const oldGroup = state.routeLayerGroups[oldKey];
        if (map.hasLayer(oldGroup)) map.removeLayer(oldGroup);
        try { oldGroup.clearLayers(); } catch (_) {}
        delete state.routeLayerGroups[oldKey];
    }

    if (opChanged) {
        delete state.operators[op].routes[rte];
        state.operators[newOperator].routes[newName] = route;
        if (state.activeOperatorName === op && state.activeRouteName === rte) {
            state.activeOperatorName = newOperator; state.activeRouteName = newName;
            // _activeRouteMine stays as-is: a rename by this user keeps the route 'mine'.
        }
    } else if (nameChanged) {
        state.operators[op].routes[newName] = route;
        delete state.operators[op].routes[rte];
        if (state.activeOperatorName === op && state.activeRouteName === rte) state.activeRouteName = newName;
    }

    saveState(); window.updateUI();
    import('./map.js').then(m => { m.updateAllLayerVisibilities(); m.drawAllRoutes(); });
    document.getElementById('routeSettingsModal').classList.remove('show');
    window.currentSettingsContext = null;
});

// ── Calibration slider handlers ──
const sliderBounds = {
    b0: { min: 0.1, max: 10, step: 0.1 },
    b1: { min: 0.5, max: 2.5, step: 0.05 },
    b2: { min: 0.5, max: 3.0, step: 0.05 }
};

['b0', 'b1', 'b2'].forEach(id => {
    const el = document.getElementById('modal_' + id);
    if (!el) return;
    el.addEventListener('change', (e) => {
        const raw = parseFloat(e.target.value);
        const bounds = sliderBounds[id];
        if (isNaN(raw)) { e.target.value = state.sliders[id]; return; }
        const clamped = Math.max(bounds.min, Math.min(bounds.max, raw));
        e.target.value = clamped;
        if (state.sliders[id] === clamped) return;
        state.sliders[id] = clamped;
        drawAllRoutes(); recalculateModel(); saveState();
    });
});

document.getElementById('allocation_sensitivity')?.addEventListener('change', (e) => {
    const raw = parseInt(e.target.value, 10);
    if (isNaN(raw)) { e.target.value = state.allocationSensitivity; return; }
    const clamped = Math.max(1, Math.min(10, raw));
    e.target.value = clamped;
    if (state.allocationSensitivity === clamped) return;
    state.allocationSensitivity = clamped;
    saveState(); drawAllRoutes(); recalculateModel();
});

document.getElementById('tp_minKm')?.addEventListener('change', (e) => {
    const v = parseFloat(e.target.value);
    if (isNaN(v) || v < 0) { e.target.value = state.tripPenalty.minKm; return; }
    if (v >= state.tripPenalty.fullKm) { e.target.value = state.tripPenalty.minKm; return; }
    state.tripPenalty.minKm = v;
    drawAllRoutes(); recalculateModel(); saveState();
});
document.getElementById('tp_fullKm')?.addEventListener('change', (e) => {
    const v = parseFloat(e.target.value);
    if (isNaN(v) || v <= state.tripPenalty.minKm) { e.target.value = state.tripPenalty.fullKm; return; }
    state.tripPenalty.fullKm = v;
    // The walk radius follows this distance unless it has been set explicitly, so the panel's hint
    // has to say which of the two is in force now.
    if (typeof window.updateUI === 'function') window.updateUI();
    drawAllRoutes(); recalculateModel(); saveState();
});

// v14: how far a resident will walk to a stop. Empty means "follow the full-demand distance", which
// is why clearing the box is a real choice and not a missing value.
document.getElementById('model_walkAccessKm')?.addEventListener('change', (e) => {
    const raw = String(e.target.value || '').trim();
    const v = raw === '' ? null : parseFloat(raw);
    if (v !== null && (isNaN(v) || v <= 0)) {
        const previous = Number(state.modelConstants?.walkAccessKm);
        e.target.value = Number.isFinite(previous) && previous > 0 ? previous : '';
        return;
    }
    if (typeof window.setMaxAccessWalkKm === 'function') window.setMaxAccessWalkKm(v);
    if (typeof window.updateUI === 'function') window.updateUI();
    drawAllRoutes(); recalculateModel(); saveState();
});

document.getElementById('model_speed')?.addEventListener('change', (e) => {
    const v = parseFloat(e.target.value);
    if (isNaN(v) || v <= 0) { e.target.value = state.modelConstants.speedKmH; return; }
    state.modelConstants.speedKmH = v;
    drawAllRoutes(); recalculateModel(); saveState();
});
document.getElementById('model_wait')?.addEventListener('change', (e) => {
    const v = parseFloat(e.target.value);
    if (isNaN(v) || v < 0) { e.target.value = state.modelConstants.waitTimeMin; return; }
    state.modelConstants.waitTimeMin = v;
    drawAllRoutes(); recalculateModel(); saveState();
});
document.getElementById('model_scale')?.addEventListener('change', (e) => {
    const v = parseFloat(e.target.value);
    if (isNaN(v) || v <= 0) { e.target.value = state.modelConstants.gravityScale; return; }
    state.modelConstants.gravityScale = v;
    drawAllRoutes(); recalculateModel(); saveState();
});

// ── The one external anchor: observed average bus trip length ──
// Empty is the resting state and must stay honest: it clears the field rather than inventing a
// number, and the status line says "not measured" instead of showing a placeholder as if it were a
// calibration. The value only affects the peaked distance-decay form, which is not the one in use.
function refreshObservedTripStatus() {
    const el = document.getElementById('observedTripStatus');
    if (!el) return;
    const km = Number(state.modelConstants?.observedTripKm);
    const speed = Number(state.modelConstants?.speedKmH) || 18;
    const wait = Number.isFinite(Number(state.modelConstants?.waitTimeMin)) ? Number(state.modelConstants.waitTimeMin) : 1.5;
    if (!(Number.isFinite(km) && km > 0)) {
        el.innerHTML = '<b>Not measured.</b> The peaked distance-decay form would use a placeholder peak; nothing in the model is anchored to an observation yet.';
        return;
    }
    const minutes = (km / speed) * 60 + wait;
    el.innerHTML = `<b>${km.toFixed(2)} km</b> ≈ <b>${minutes.toFixed(1)} min</b> at ${speed} km/h with ${wait} min wait. `
        + 'The peaked form would peak here. Its decay beyond the peak stays an assumption — one measurement anchors one number.';
}

document.getElementById('model_observedTripKm')?.addEventListener('change', (e) => {
    const raw = String(e.target.value || '').trim();
    const v = raw === '' ? null : parseFloat(raw);
    if (v !== null && (isNaN(v) || v <= 0)) {
        e.target.value = state.modelConstants.observedTripKm ?? '';
        refreshObservedTripStatus();
        return;
    }
    state.modelConstants.observedTripKm = v;
    if (typeof window.setObservedTripKm === 'function') window.setObservedTripKm(v);
    refreshObservedTripStatus();
    // The peaked form derives its peak from this anchor, so an edit here moves that form's numbers
    // even though it cannot move the released ones.
    if (typeof window.refreshDeterrenceUI === 'function') window.refreshDeterrenceUI();
    // No repaint and no recalculation: the value cannot move a number while the power form is in use,
    // and pretending to recompute would imply it had.
    saveState();
});
window.refreshObservedTripStatus = refreshObservedTripStatus;

// ── Distance-decay form (2.4.4, under review) ──────────────────────────────────
//
// The switch the owner went looking for and could not find: until now the peaked form was
// reachable only by typing window.setDeterrence(...) or hand-editing the URL, which is not a
// control, it is a secret. Since 2.4.3.4 the choice is WORKSPACE DATA (schema 15): an export must
// reproduce the same numbers for another user in another session, so a saved workspace pins the
// form and whatever peak/decay it was using. The URL is still an override for a shared link and
// for a workspace that predates the field; localStorage remains the fallback for a legacy file.
//
// The URL is kept in step on purpose. A link that says ?deterrence=peaked is how a comparison gets
// shared, and a shared link that silently shows different numbers is the failure this project keeps
// writing warnings about — so the same parameters are written back with replaceState (no history
// entries, no reload). This panel is never tinted: the peaked form is the app's default since
// 2.4.3.1, and a permanent alarm would say otherwise.
function refreshDeterrenceUI() {
    const el = document.getElementById('deterrenceStatus');
    const formSel = document.getElementById('deterrenceForm');
    const peakEl = document.getElementById('deterrencePeak');
    const decayEl = document.getElementById('deterrenceDecay');
    if (!formSel || typeof window.getDeterrence !== 'function') return;
    const d = window.getDeterrence() || { form: 'peaked', source: 'default' };
    const peaked = d.form === 'peaked';
    formSel.value = peaked ? 'peaked' : 'power';
    if (decayEl && document.activeElement !== decayEl) decayEl.value = d.decay ?? 0.05;
    // Keep the typed peak on screen while the previous form is selected: clearing it here meant
    // that switching away and back silently reset a measured 25 to the 15 placeholder. On a fresh
    // load the stored preference already supplies the value.
    if (peakEl && document.activeElement !== peakEl && peaked) peakEl.value = d.peakMin ?? '';
    if (peakEl) peakEl.disabled = !peaked;
    if (decayEl) decayEl.disabled = !peaked;

    if (!el) return;
    if (!peaked) {
        el.innerHTML = '<b>The previous decay.</b> Every destination is weighted by c<sup>&minus;'
            + (Number(state?.sliders?.b2) > 0 ? Number(state.sliders.b2).toFixed(2) : '1.30')
            + '</sup>, so the nearest destination is always the most attractive. The model shipped with this '
            + 'form and it is kept bit-identical for comparison; the app now opens with the peaked form.';
    } else {
        const source = d.source === 'observed'
            ? 'from the trip length you measured'
            : d.source === 'explicit' ? 'set by hand' : 'a placeholder peak, because no trip length has been measured';
        const peakText = Number(d.peakMin).toFixed(1);
        const decayText = Number(d.decay ?? 0).toFixed(3);
        el.innerHTML = '<b>The default decay.</b> The peak is <b>'
            + peakText + ' min</b> (' + source + '), falling at ' + decayText + ' per '
            + 'minute beyond it. '
            + (d.source === 'assumed'
                ? 'This form is the default since 2.4.3.1; the peak is a PLACEHOLDER, not a calibration, '
                  + 'and the status above says so. '
                : '')
            + 'To share exactly these numbers, share the address bar; to see the previous form, set the selector to "Falls steadily".';
    }
}

function persistedDeterrence(resolved) {
    // A measured anchor is stored as null, not as today's derived minute, so the workspace keeps
    // following the trip length when that measurement is edited. `source: 'observed'` therefore
    // round-trips through modelConstants.observedTripKm, which is itself persisted.
    if (!resolved || resolved.form !== 'peaked') return { form: 'power' };
    return {
        form: 'peaked',
        peakMin: resolved.source === 'explicit' && Number(resolved.peakMin) > 0 ? Number(resolved.peakMin) : null,
        decay: Number(resolved.decay) > 0 ? Number(resolved.decay) : null
    };
}

function writeDeterrenceUrl(resolved) {
    try {
        const url = new URL(window.location.href);
        if (resolved.form === 'peaked') {
            url.searchParams.set('deterrence', 'peaked');
            // Only a peak that is NOT the placeholder is a choice worth carrying in the link; the
            // placeholder is the app's own default and must reload as `assumed`, not `explicit`.
            if (resolved.source !== 'assumed' && Number.isFinite(Number(resolved.peakMin))) {
                url.searchParams.set('peak', String(resolved.peakMin));
            } else {
                url.searchParams.delete('peak');
            }
            url.searchParams.set('decay', String(resolved.decay ?? 0.05));
        } else {
            // The DEFAULT is peaked now, so leaving the parameter out would silently show the other
            // form's numbers. Say "power" explicitly; a shared link must mean what the screen shows.
            url.searchParams.set('deterrence', 'power');
            url.searchParams.delete('peak');
            url.searchParams.delete('decay');
        }
        window.history.replaceState(null, '', url.pathname + (url.search || '') + url.hash);
    } catch (e) { /* file:// or a blocked history API: the switch still works, only the URL lags */ }
}

function applyDeterrence(next) {
    if (typeof window.setDeterrence !== 'function') return;
    const resolved = window.setDeterrence(next);
    // Write the form back into the URL so a reload and a copied link both mean what is on screen.
    writeDeterrenceUrl(resolved);
    refreshDeterrenceUI();
    drawAllRoutes(); recalculateModel();
    // v15: the workspace owns the choice now, so a change is a workspace change. Saving here is what
    // makes an export repeatable; without it the next reload would restore the session default and
    // the workspace would quietly disagree with the screen.
    state.deterrence = persistedDeterrence(resolved);
    saveState();
}

// A loaded workspace (cold load or import) carries its own decay. Applying it must NOT save and must
// NOT overwrite the remembered session preference, which is only a fallback for legacy files.
window.applyWorkspaceDeterrence = function(config) {
    if (typeof window.setDeterrence !== 'function') return;
    const clean = normalizeDeterrence(config);
    if (!clean) return;
    const resolved = window.setDeterrence({
        form: clean.form,
        peakMin: clean.peakMin ?? undefined,
        decay: clean.decay ?? undefined
    }, { remember: false });
    writeDeterrenceUrl(resolved);
    refreshDeterrenceUI();
};

// Both the cloud and local load paths dispatch this after hydration; import calls the hook directly.
window.addEventListener('stateUpdated', () => {
    if (state.deterrence) window.applyWorkspaceDeterrence(state.deterrence);
});

document.getElementById('deterrenceForm')?.addEventListener('change', (e) => {
    const form = e.target.value === 'peaked' ? 'peaked' : 'power';
    const peak = parseFloat(document.getElementById('deterrencePeak')?.value);
    const decay = parseFloat(document.getElementById('deterrenceDecay')?.value);
    applyDeterrence({
        form,
        peakMin: Number.isFinite(peak) && peak > 0 ? peak : undefined,
        decay: Number.isFinite(decay) && decay > 0 ? decay : undefined
    });
});
['deterrencePeak', 'deterrenceDecay'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', () => {
        const form = document.getElementById('deterrenceForm')?.value === 'peaked' ? 'peaked' : 'power';
        if (form !== 'peaked') return;
        const peak = parseFloat(document.getElementById('deterrencePeak')?.value);
        const decay = parseFloat(document.getElementById('deterrenceDecay')?.value);
        applyDeterrence({
            form, 
            peakMin: Number.isFinite(peak) && peak > 0 ? peak : undefined,
            decay: Number.isFinite(decay) && decay > 0 ? decay : undefined
        });
    });
});
window.refreshDeterrenceUI = refreshDeterrenceUI;
// Run once at load: a ?deterrence=peaked link must announce itself immediately, not after a click.
// It also seeds the persisted field, so the next save of a workspace that predates schema 15 pins
// the form that was actually on screen.
if (typeof window.getDeterrence === 'function') {
    state.deterrence = persistedDeterrence(window.getDeterrence());
}
refreshDeterrenceUI();

// v6: eight per-category ghost/attraction divisors (was one global input).
// Each edit bumps the grid signature, so computeEffectiveGrids recomputes and the
// overlay/zone caches invalidate — a per-category edit must not reuse a stale grid.
const ghostScaleKeys = ['office', 'retail', 'factory', 'health', 'edu', 'park', 'culture', 'transport'];
ghostScaleKeys.forEach((key) => {
    document.getElementById('gs_' + key)?.addEventListener('change', (e) => {
        state.ghostPopScale = normalizeGhostPopScale(state.ghostPopScale);
        const v = parseFloat(e.target.value);
        if (isNaN(v) || v <= 0) { e.target.value = state.ghostPopScale[key]; return; }
        state.ghostPopScale[key] = v;
        triggerGridUpdate();
    });
});

const weightIds = ['w_office', 'w_retail', 'w_factory', 'w_health', 'w_edu', 'w_park', 'w_culture', 'w_transport'];
const weightKeys = ['office', 'retail', 'factory', 'health', 'edu', 'park', 'culture', 'transport'];
weightIds.forEach((id, i) => {
    document.getElementById(id)?.addEventListener('change', (e) => {
        const v = parseFloat(e.target.value);
        if (isNaN(v)) { e.target.value = state.weights[weightKeys[i]]; return; }
        state.weights[weightKeys[i]] = v;
        triggerGridUpdate();
    });
});

document.querySelectorAll('.section-header').forEach(header => {
    header.addEventListener('click', () => { const targetId = header.getAttribute('data-target'); if (targetId) toggleSection(targetId); });
});

// ── Bootstrap ──
initAuth();

try {
    const stored = localStorage.getItem('ufa_local_mirrors');
    if (stored) state.localMirrors = JSON.parse(stored);
} catch (e) {}

import('./firebase.js').then(({ fetchGlobalConfig }) => {
    fetchGlobalConfig().then(() => {
        console.log("Global mirrors loaded from Firebase.");
    });
});

window.setBusyLabel('grid', "Loading grids");
Promise.allSettled([loadPopulationGrid(), loadBaselineGrid()]).then(async (results) => {
    window.setBusyLabel('grid', null);
    const popOk = results[0].status === 'fulfilled';
    const baselineOk = results[1].status === 'fulfilled';
    try {
        if (popOk && baselineOk) {
            await computeEffectiveGrids();
            await backfillPopulationFromJSON();
        } else {
            console.warn("Partial grid load — running in degraded mode:", { popOk, baselineOk });
            showPopulationErrorBanner();
        }
    } catch (e) {
        console.error("Grid bootstrap error:", e);
        showPopulationErrorBanner();
    }
    drawAllRoutes();
    window.updateUI();
}).catch((e) => {
    console.error("Fatal bootstrap error:", e);
    window.setBusyLabel('grid', null);
    showPopulationErrorBanner();
});

updateUI();
// 2.4.7: wire the tab shell after the map and the panels exist. Only the Map tab paints now;
// Answers/Diagnostics/Report compute when their tab is first opened.
window.renderRolesUsers = renderRolesUsers;
window.writeWorkspaceRoles = writeWorkspaceRoles;
window.writeGlobalRoles = writeGlobalRoles;
window.fetchUserRoster = fetchUserRoster;
window.refreshRolesTab = refreshRolesTab;
window.refreshHistoryTab = refreshHistoryTab;
initTabs();
try { initPeriodSelector(); } catch (e) { console.error('Period selector failed to start:', e); }
window.recalculateModel = recalculateModel;
window.drawAllRoutes = drawAllRoutes;
import('./voronoi.js').then(({ updateVoronoiPendingUI }) => updateVoronoiPendingUI());