import { state, SCHEMA_VERSION, defaultGhostPopScale, normalizeGhostPopScale, defaultModelConstants, defaultDeterrence } from './state.js';
import { defaultOperatingModel, applyPersistedOperatingModel } from './operatingModel.js';
import { saveState, buildWorkspacePayload, migrateStopDatabase, getWorkspaceDoc, setWorkspaceDoc, deleteWorkspaceDoc, writeWorkspacePayload, backendName } from './firebase.js';
import { migrateWorkspacePayload } from './hydration.js';
import { normalizeDutyRules, normalizeRoutePricing, routeStopIdsIn } from './workspaceMigrations.js';
import { normalizeScenarioBase, normalizeScenarios, normalizeScenarioBar, normalizeScenarioStatsBase } from './scenarioStore.js';
import { encodeWorkspaceData } from './workspaceCodec.js';
import { workspaceHref, shareHref } from './workspaceUrl.js';
import { syncSlidersToDOM } from './ui.js';
import { normalizeDeterrence } from './demandmodel.js';
import { normalizeObservations } from './observations.js';
import { map, updateAllLayerVisibilities, drawAllRoutes } from './map.js';
import { computeEffectiveGrids } from './baseline.js';

function generateId() {
    return 'ws_' + Math.random().toString(36).substr(2, 9) + Date.now().toString(36);
}

function blankWorkspacePayload(name, currentUserEmail) {
    const blankOperatingModel = defaultOperatingModel();
    return {
        schemaVersion: SCHEMA_VERSION,
        workspaceName: name,
        operators: {
            "Default Operator": {
                visible: true,
                routes: { "Route 1": { stopRefs: [], visible: true, creator: currentUserEmail || "", category: "current", color: "#0d6efd", annualRidership: 0 } }
            }
        },
        stopDatabase: {},
        segmentCache: {},
        segmentOverrides: {},
        stationGroups: [],
        unmergedStops: [],
        inventoryMode: false,
        activeGridLayer: 'none',
        populationGridOffset: { x: 0, y: 0 },
        baselineGridOffset: { x: 0, y: 0 },
        nextStopId: 1,
        activeRouteName: null,
        activeOperatorName: null,
        isWorkspaceLocked: false,
        globalColorMode: 'flow',
        showCatchment: false,
        sliders: { b0: 1.5, b1: 1.0, b2: 1.3 },
        tripPenalty: { minKm: 0.4, fullKm: 1.0 },
        modelConstants: defaultModelConstants(),
        // v15: a blank workspace pins the shipped decay form; the peak stays anchored to whatever
        // trip length is entered later (null = follow the measurement, else the 15-minute default).
        deterrence: defaultDeterrence(),
        // v16: no observed loads until somebody counts one. Written explicitly rather than omitted,
        // so every save from this version on carries the key and its presence is never ambiguous.
        observations: {},
        weights: { office: 3.5, retail: 2.0, factory: 2.0, health: 3.0, edu: 4.0, park: 1.0, culture: 2.0, transport: 5.0 },
        ghostPopScale: defaultGhostPopScale(),
        // v7 operating model: a blank workspace has one default pattern (a flat
        // 07:00–23:00 day, i.e. exactly the pre-2.4 model) and one default day type that
        // runs every category off it, plus no vehicles until the department enters its
        // fleet. Named explicitly rather than spread, so the persisted keys are greppable.
        patterns: blankOperatingModel.patterns,
        defaultPatternId: blankOperatingModel.defaultPatternId,
        dayTypes: blankOperatingModel.dayTypes,
        activeDayTypeId: blankOperatingModel.activeDayTypeId,
        vehicleLibrary: blankOperatingModel.vehicleLibrary,
        // v8: no per-segment times until somebody types one; every link derives from its
        // length and the speed, which is the pre-2.4 behaviour.
        segmentTimes: {},
        placeNameOverrides: {},
        allocationSensitivity: 5,
        _migratedBeta0_2_3_1: false
        // v17: NO `dutyRules` here on purpose. A blank workspace has not been told the department's
        // shift limits, and an absent block is exactly that statement — the Duties & shifts view then
        // shows duties.js's own default rules, badged uncalibrated. The key appears on the first save
        // that has figures in it, and never before.
        // v18: NO `routePricing` here, for the same reason. A blank workspace has priced no route, and
        // an absent map is that statement: every cost cell reads [not priced] until a rate is typed.
        // Writing `{}` would be a second way to say the same thing, and one of the two would drift.
    };
}

async function createBlankWorkspaceInDb(name) {
    const newId = generateId();
    const payload = blankWorkspacePayload(name, state.currentUserEmail);
    await setWorkspaceDoc(newId, {
        ownerId: state.currentUserId,
        editors: [],
        name,
        data: await encodeWorkspaceData(JSON.stringify(payload), SCHEMA_VERSION)
    });
    return newId;
}

window.forkWorkspace = async function() {
    if (!state.currentUserId || !state.currentUserEmail) return alert("Please log in with an account to fork a workspace.");
    if (!state.isFirebaseReady || !state.activeWorkspaceId) return alert("Workspace not loaded.");
    const sourceName = state.allMyWorkspaces.find(w => w.id === state.activeWorkspaceId)?.name || "Workspace";
    const userInput = prompt("Name for the forked workspace:", sourceName + " (Copy)");
    if (userInput === null) return;
    const newName = userInput.trim();
    if (!newName) return alert("Name cannot be empty.");
    try {
        const payload = buildWorkspacePayload();
        payload.workspaceName = newName;
        const newId = generateId();
        // Same storage rule as a normal save: a fork of a big workspace must
        // not be the one write that hits the 1 MiB document cap.
        await writeWorkspacePayload(newId, JSON.stringify(payload), {
            ownerId: state.currentUserId, editors: [], name: newName
        });
        localStorage.setItem('myWorkspaceId', newId);
        window.location.href = workspaceHref(newId);
    } catch(e) { console.error(e); alert("Fork failed: " + e.message); }
};

window.createEmptyWorkspace = async function() {
    if (!state.currentUserId || !state.currentUserEmail) return alert("Please log in with an account to create a workspace.");
    if (!state.isFirebaseReady) return alert("Not ready.");
    const userInput = prompt("Name for the new workspace:", "Untitled Workspace");
    if (userInput === null) return;
    const newName = userInput.trim();
    if (!newName) return alert("Name cannot be empty.");
    try {
        const newId = await createBlankWorkspaceInDb(newName);
        localStorage.setItem('myWorkspaceId', newId);
        window.location.href = workspaceHref(newId);
    } catch(e) { console.error(e); alert("Creation failed: " + e.message); }
};

window.deleteWorkspace = async function() {
    if (!state.isFirebaseReady || !state.activeWorkspaceId) return alert("Workspace not loaded.");
    const current = state.allMyWorkspaces.find(w => w.id === state.activeWorkspaceId);
    if (!current) return alert("Workspace not found.");
    const canAppOwnerDelete = state.globalRole === 'app_owner' || state.isGlobalAdmin;
    if (current.role !== 'owner' && !canAppOwnerDelete) return alert("Only the workspace owner can delete it.");
    if (!confirm(`Delete workspace "${current.name}"? This cannot be undone.`)) return;
    const deletedId = state.activeWorkspaceId;
    try {
        await deleteWorkspaceDoc(deletedId);
        localStorage.removeItem('backup_' + deletedId);
    } catch(e) { console.error(e); return alert("Delete failed: " + e.message); }
    state.allMyWorkspaces = state.allMyWorkspaces.filter(w => w.id !== deletedId);
    if (state.allMyWorkspaces.length > 0) {
        const next = state.allMyWorkspaces[0];
        localStorage.setItem('myWorkspaceId', next.id);
        window.location.href = workspaceHref(next.id);
    } else {
        try {
            const newId = await createBlankWorkspaceInDb("New Workspace");
            localStorage.setItem('myWorkspaceId', newId);
            window.location.href = workspaceHref(newId);
        } catch(e) { console.error(e); alert("Deleted, but could not create a fresh workspace: " + e.message); }
    }
};

window.renameWorkspace = function() {
    if (state.isViewingShared) return alert("Read-only view.");
    if (!state.isFirebaseReady || !state.activeWorkspaceId) return alert("Workspace not loaded.");
    const current = state.allMyWorkspaces.find(w => w.id === state.activeWorkspaceId);
    const currentName = current?.name || "Workspace";
    const userInput = prompt("Rename workspace:", currentName);
    if (userInput === null) return;
    const newName = userInput.trim();
    if (!newName || newName === currentName) return;
    if (current) current.name = newName;
    const select = document.getElementById('workspaceSelect');
    if (select) { const opt = Array.from(select.options).find(o => o.value === state.activeWorkspaceId); if (opt) opt.innerText = newName; }
    saveState(true);
};

window.toggleAdvancedInput = function() {
    const block = document.getElementById('advancedInputBlock');
    if (block) block.style.display = block.style.display === 'block' ? 'none' : 'block';
};

window.loadWorkspaceById = async function() {
    if (!state.isFirebaseReady) return alert("Not ready.");
    const input = document.getElementById('workspaceIdInput');
    if (!input) return;
    const id = input.value.trim();
    if (!id) return alert("Paste a workspace ID first.");
    try {
        const docSnap = await getWorkspaceDoc(id);
        if (!docSnap.exists()) return alert("Workspace not found.");
        localStorage.setItem('myWorkspaceId', id);
        window.location.href = workspaceHref(id);
    } catch(e) { console.error(e); alert("Load failed: " + e.message); }
};

window.copyShareLink = async function() {
    if (!state.activeWorkspaceId) return alert("No active workspace.");
    // Test mode keeps the workspace in this browser only, so a link would open test
    // data on the other side. Say so instead of handing out a dead link.
    if (backendName === 'local') {
        return alert("This page is in test mode, so a shared link would show test data, not this workspace.\n\nOpen the site with ?cloud=1, log in, then copy the link again.");
    }
    const url = shareHref(state.activeWorkspaceId);
    try {
        await navigator.clipboard.writeText(url);
        const btn = document.getElementById('shareBtn');
        if (btn) { const orig = btn.innerText; btn.innerText = "✅ Copied"; setTimeout(() => { btn.innerText = orig; }, 1500); }
    } catch(e) { prompt("Copy this link:", url); }
};

window.exportWorkspace = function() {
    if (!state.activeWorkspaceId) return;
    const payload = buildWorkspacePayload();
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `workspace_${payload.workspaceName.replace(/\s+/g, '_')}_${new Date().toISOString().split('T')[0]}.json`;
    a.click();
    URL.revokeObjectURL(url);
};

window.importWorkspace = function(e) {
    const file = e.target.files[0];
    if (!file) return;

    if (state.isViewingShared) { alert("Read-only view. Import is disabled."); e.target.value = ''; return; }
    if (state.isWorkspaceLocked) { alert("Workspace is locked. Unlock it first."); e.target.value = ''; return; }

    const reader = new FileReader();
    reader.onload = async (event) => {
        try {
            const parsed = migrateWorkspacePayload(JSON.parse(event.target.result));
            if (!parsed.stopDatabase || !parsed.operators) throw new Error("Invalid workspace JSON format.");
            if (!confirm("This will overwrite your current workspace with the file data. Proceed?")) return;

            const incomingSchema = parsed.schemaVersion || 1;
            if (incomingSchema > SCHEMA_VERSION) {
                console.warn(`Import: file schema v${incomingSchema} is newer than this app (v${SCHEMA_VERSION}). Loading anyway — some features may not work.`);
            }

            const rawStops = (parsed.stopDatabase && typeof parsed.stopDatabase === 'object') ? parsed.stopDatabase : {};
            const migrationResult = migrateStopDatabase(rawStops);
            state.stopDatabase = rawStops;
            if (migrationResult.corrupted > 0) {
                console.warn(`Import: removed ${migrationResult.corrupted} corrupted stop(s).`);
            }
            if (migrationResult.migrated > 0) {
                console.log(`Import: migrated ${migrationResult.migrated} stop(s) to 8-category schema (poisSource='migrated').`);
            }

            for (const key in state.routeLayerGroups) {
                const group = state.routeLayerGroups[key];
                if (group && map.hasLayer(group)) map.removeLayer(group);
                if (group) try { group.clearLayers(); } catch (_) {}
            }
            state.routeLayerGroups = {};
            try { map.closePopup(); } catch (_) {}
            state._pendingStopAdd = null;
            const psm = document.getElementById('pathSelectionModal');
            if (psm) psm.classList.remove('show');

            state.operators = parsed.operators;
            state.nextStopId = parsed.nextStopId || 1;
            state.segmentCache = parsed.segmentCache || {};
            state.segmentOverrides = parsed.segmentOverrides || {};
            state.sliders = parsed.sliders || { b0: 1.5, b1: 1.0, b2: 1.3 };
            state.tripPenalty = parsed.tripPenalty || { minKm: 0.4, fullKm: 1.0 };
            state.modelConstants = parsed.modelConstants || defaultModelConstants();
            // v15: a workspace that carries its own decay wins over the session setting; an older
            // file has no opinion and leaves whatever is active in place.
            const importedDeterrence = normalizeDeterrence(parsed.deterrence);
            if (importedDeterrence) state.deterrence = importedDeterrence;
            state.populationGridOffset = parsed.populationGridOffset || { x: 0, y: 0 };
            state.baselineGridOffset = parsed.baselineGridOffset || { x: 0, y: 0 };
            
            state.isWorkspaceLocked = !!parsed.isWorkspaceLocked;
            state.globalColorMode = parsed.globalColorMode || 'flow';
            state.showCatchment = !!parsed.showCatchment;
            state.inventoryMode = !!parsed.inventoryMode;
            state.activeGridLayer = parsed.activeGridLayer || 'none';
            
            state.activeRouteName = parsed.activeRouteName || null;
            state.activeOperatorName = parsed.activeOperatorName || null;
            if (state.activeRouteName && !state.activeOperatorName) {
                for (const op in state.operators) {
                    if (state.operators[op]?.routes?.[state.activeRouteName]) { state.activeOperatorName = op; break; }
                }
            }
            // Same rule as hydration.js: mine if I created it or the saved record names me.
            const activeRoute = (state.activeOperatorName && state.activeRouteName)
                ? state.operators?.[state.activeOperatorName]?.routes?.[state.activeRouteName] : null;
            const mineBy = typeof parsed._activeRouteMineBy === 'string' ? parsed._activeRouteMineBy.toLowerCase() : null;
            state._activeRouteMine = !!(activeRoute && state.currentUserEmail && (
                activeRoute.creator === state.currentUserEmail ||
                (mineBy && mineBy === state.currentUserEmail.toLowerCase())
            ));
            
            state.segmentCacheVersion = (state.segmentCacheVersion || 0) + 1;
            state.allocatedCache = { sig: null, perRoute: {}, summary: null };
            state.placeCache = { result: null, sig: null };
            state.rawODCache = { result: null, sig: null };
            state.matrixView = 'allocated';
            state._legFilterRouteKey = null;
            state._manageStopsSig = null;
            state._legToggleSig = null;
            state._expandedSegments = new Set();
            state.isHydrated = true;
            state._cloudStopCount = Object.keys(state.stopDatabase).length;

            state.placeNameOverrides = (parsed.placeNameOverrides && typeof parsed.placeNameOverrides === 'object') ? parsed.placeNameOverrides : {};
            state.allocationSensitivity = typeof parsed.allocationSensitivity === 'number' ? parsed.allocationSensitivity : 5;
            const importedRate = Number(parsed.demandRate);
            state.demandRate = Number.isFinite(importedRate) && importedRate > 0 ? importedRate : null;
            state.scenarioBase = normalizeScenarioBase(parsed.scenarioBase);
            state.scenarios = normalizeScenarios(parsed.scenarios, state.scenarioBase);
            state.scenarioBar = normalizeScenarioBar(parsed.scenarioBar, state.scenarios, state.scenarioBase);
            state.scenarioStatsBase = normalizeScenarioStatsBase(parsed.scenarioStatsBase);
            state._migratedBeta0_2_3_1 = !!parsed._migratedBeta0_2_3_1;
            state.ghostPopScale = normalizeGhostPopScale(parsed.ghostPopScale);
            // v16: an imported file with no observations table is an empty one (absent reads as
            // empty); a file that HAS one is normalised, exactly as the cold-load path does.
            state.observations = normalizeObservations(parsed.observations);
            // v17: the shift rules. A file without them leaves the workspace with NO rules (null),
            // not with whatever the previous workspace in this session had, which is the bug the
            // duties view would otherwise inherit. A file that HAS them is repaired through the
            // engine's normaliser, exactly as the cold-load path does.
            state.dutyRules = normalizeDutyRules(parsed.dutyRules, routeStopIdsIn(state.operators));
            // v18: per-route pricing. An imported file without a pricing map leaves the workspace with
            // NO priced routes, not with the previous workspace's rates, which is the same bug class
            // the duty rules above would otherwise inherit. Absent reads as empty, and empty means
            // [not priced] in the cost column — never a fabricated 0.
            state.routePricing = normalizeRoutePricing(parsed.routePricing);
            // The operating model and the travel times used to be left out of this list entirely, so
            // an export/import round trip silently reset the vehicle library, the pattern library, the
            // day types and every per-segment time. The list now lives in ONE place, shared with the
            // cold-load path (hydration.js), so the two cannot drift again.
            applyPersistedOperatingModel(state, parsed);
            if (typeof window.applyWorkspaceDeterrence === 'function') {
                window.applyWorkspaceDeterrence(state.deterrence);
            }
            
            if (parsed.weights) {
                const wn = (v, d) => {
                    if (v === undefined || v === null || v === '') return d;
                    const n = parseFloat(v);
                    return isNaN(n) ? d : n;
                };
                state.weights = {
                    office: wn(parsed.weights.office, 3.5), 
                    retail: wn(parsed.weights.retail, 2.0), 
                    factory: wn(parsed.weights.factory, 2.0),
                    health: wn(parsed.weights.health, 3.0), 
                    edu: wn(parsed.weights.edu, 4.0), 
                    park: wn(parsed.weights.park, 1.0),
                    culture: wn(parsed.weights.culture, 2.0), 
                    transport: wn(parsed.weights.transport, 5.0)
                };
            }

            try { await computeEffectiveGrids(); } catch (err) { console.warn("Post-import computeEffectiveGrids failed:", err); }

            saveState(true);
            window.updateUI();
            updateAllLayerVisibilities();
            syncSlidersToDOM();
            if (window.updateVoronoiPendingUI) window.updateVoronoiPendingUI();
            let anyPending = false;
            for (const id in state.stopDatabase) {
                const s = state.stopDatabase[id];
                if (s && !s.isWaypoint && s.exclusivePopulation === undefined) { anyPending = true; break; }
            }
            if (anyPending && window.scheduleVoronoiRecompute) window.scheduleVoronoiRecompute();
            alert("Workspace imported successfully.");
        } catch (err) { console.error(err); alert("Failed to import: " + err.message); }
    };
    reader.readAsText(file);
    e.target.value = ''; 
};

document.getElementById('exportWorkspaceBtn')?.addEventListener('click', window.exportWorkspace);
document.getElementById('importWorkspaceBtn')?.addEventListener('click', () => document.getElementById('importFileInput').click());
document.getElementById('importFileInput')?.addEventListener('change', window.importWorkspace);

document.getElementById('currentWorkspaceIdDisplay')?.addEventListener('click', async function() {
    if (!state.activeWorkspaceId) return;
    try {
        await navigator.clipboard.writeText(state.activeWorkspaceId);
        const hint = document.getElementById('wsIdCopyHint');
        if (hint) { hint.style.display = 'inline'; setTimeout(() => { hint.style.display = 'none'; }, 1200); }
    } catch(e) { }
});