import { state, POI_CATEGORIES, zeroPoiFields, normalizeGhostPopScale } from './state.js';
import { normalizeDeterrence } from './demandmodel.js';
import { normalizeFareCollection } from './dwellModel.js';
import { normalizeObservations } from './observations.js';
import { normalizeCostAssumptions, normalizeActiveRouteBySubview } from './workspaceMigrations.js';
import { solveBeta0 } from './math.js';

export function migrateStopDatabase(stops) {
    let corrupted = 0;
    let migrated = 0;
    if (!stops || typeof stops !== 'object') return { corrupted, migrated };

    for (const id in stops) {
        const s = stops[id];
        if (!s) continue;

        s.lat = parseFloat(s.lat);
        s.lon = parseFloat(s.lon);
        
        const parsedRaw = parseInt(s.rawPopulation);
        s.rawPopulation = isNaN(parsedRaw) ? (parseInt(s.population) || 0) : parsedRaw;
        
        s.population = parseInt(s.population) || 0;
        s.residentialRatio = s.residentialRatio !== undefined ? s.residentialRatio : null;
        s.dataVersion = 0;
        if (!s.stopType) s.stopType = "bus";
        if (!s.populationSource) s.populationSource = "estimate";
        if (s.populationSource === "estimate" && !s.populationSourceReason) s.populationSourceReason = "unknown";
        if (!s.poisSource) s.poisSource = "estimate";

        if (s.pois !== undefined) {
            zeroPoiFields(s);
            delete s.pois;
            s.poisSource = 'migrated';
            migrated++;
        }

        if (s.pois_massive !== undefined || s.pois_food !== undefined) {
            zeroPoiFields(s);
            delete s.pois_massive;
            delete s.pois_food;
            s.poisSource = 'migrated';
            migrated++;
        }

        for (const cat of POI_CATEGORIES) {
            s['pois_' + cat] = parseInt(s['pois_' + cat]) || 0;
            s['pois_attraction_' + cat] = parseFloat(s['pois_attraction_' + cat]) || 0;
        }

        if (s.exclusivePopulation !== undefined && typeof s.exclusivePopulation !== 'number') {
            delete s.exclusivePopulation;
        }
        if (isNaN(s.lat) || isNaN(s.lon)) {
            delete stops[id];
            corrupted++;
        }
    }
    return { corrupted, migrated };
}

// ─────────────────────────────────────────────────────────────
// Schema migrations live in workspaceMigrations.js.
//
// They were moved out in v6 because they are pure data transforms, while this
// module imports math.js -> map.js -> leaflet.js and therefore needs a live map.
// The Tier 1 harness has no map, so the migration gate could not be tested while
// the code lived here — and a silent shift in a migration changes every stored
// workspace on load, which is the one thing that must never go untested.
//
// Re-exported so existing importers (workspace.js) keep working unchanged.
// The import is separate from the re-export on purpose: `export ... from` does NOT
// create a local binding, and this module calls the migration itself at line ~94.
import { migrateWorkspacePayload, normalizeDutyRules, normalizeRoutePricing, routeStopIdsIn } from './workspaceMigrations.js';
import { normalizeScenarioBase, normalizeScenarios, normalizeScenarioBar, normalizeScenarioStatsBase } from './scenarioStore.js';
import { applyPersistedOperatingModel } from './operatingModel.js';
export { migrateWorkspacePayload };

export function runBeta0MigrationIfNeeded() {
    if (state._migratedBeta0_2_3_1) return;
    let hasRidership = false;
    for (const op in state.operators) {
        for (const rte in state.operators[op].routes) {
            if ((state.operators[op].routes[rte].annualRidership || 0) > 0) { hasRidership = true; break; }
        }
        if (hasRidership) break;
    }
    if (hasRidership) {
        try {
            const result = solveBeta0();
            if (result && typeof result.solved === 'number' && isFinite(result.solved)) {
                const clamped = Math.max(0.1, Math.min(10, result.solved));
                state.sliders.b0 = clamped;
                console.log(`v2.3.1 migration: β0 auto-solved to ${clamped.toFixed(2)} (${result.count} routes, ${result.servedPairs} place pairs).`);
            }
        } catch (e) { console.error("β0 migration failed:", e); }
    }
    state._migratedBeta0_2_3_1 = true;
    setTimeout(() => window.saveState?.(true), 100);
}

export function applyHydratedWorkspace(parsed) {
    parsed = migrateWorkspacePayload(parsed);
    if (parsed.operators) {
        for (let op in parsed.operators) {
            if (!parsed.operators[op].routes) parsed.operators[op].routes = {};
            for (let rte in parsed.operators[op].routes) {
                const route = parsed.operators[op].routes[rte];
                if (route.stopIds && Array.isArray(route.stopIds)) {
                    route.stopRefs = route.stopIds.map(id => ({ id: typeof id === 'string' ? id : id.id, isEndStop: false }));
                    delete route.stopIds;
                } else if (route.stopRefs && Array.isArray(route.stopRefs)) {
                    route.stopRefs = route.stopRefs.map(ref => (typeof ref === 'string' ? { id: ref, isEndStop: false } : ref));
                } else { route.stopRefs = []; }
                // v12: fare collection per route. Materialised here (not only in the migration) so a
                // hand-written import, an interrupted write or a payload from a future exporter also
                // lands on a legal value. Inert until dwell reaches journey times.
                route.fareCollection = normalizeFareCollection(route.fareCollection);
                delete route.locked; delete route.actualRidership;
                if (route.annualRidership === undefined) route.annualRidership = 0;
            }
        }
    }

    state.stopDatabase = parsed.stopDatabase || {};
    state._cloudStopCount = Object.keys(state.stopDatabase).length;

    const migrationResult = migrateStopDatabase(state.stopDatabase);

    state.segmentCache = parsed.segmentCache || {};
    state.segmentOverrides = parsed.segmentOverrides || {};
    // v30: optional Metro grouping inputs. Absent on older payloads -> empty.
    state.stationGroups = Array.isArray(parsed.stationGroups) ? parsed.stationGroups : (parsed.stationGroups && typeof parsed.stationGroups === 'object' ? parsed.stationGroups : []);
    state.unmergedStops = Array.isArray(parsed.unmergedStops) ? parsed.unmergedStops : [];
    let migratedPaths = false;
    for (let id in state.stopDatabase) {
        const s = state.stopDatabase[id];
        if (s.pathFromPrev && Array.isArray(s.pathFromPrev) && s.pathFromPrev.length > 0 && s.pathPrevFromId) {
            const key = `${s.pathPrevFromId}||${id}`;
            if (!state.segmentCache[key]) { state.segmentCache[key] = s.pathFromPrev; migratedPaths = true; }
        }
        if (s.pathFromPrev !== undefined) { delete s.pathFromPrev; migratedPaths = true; }
        if (s.pathPrevFromId !== undefined) { delete s.pathPrevFromId; migratedPaths = true; }
    }
    if (migratedPaths) console.log("Phase 2.1: migrated legacy path data into segmentCache.");
    state.segmentCacheVersion = (state.segmentCacheVersion || 0) + 1;
    state.inventoryMode = parsed.inventoryMode || false;

    state.nextStopId = parsed.nextStopId || 1;

    if (!parsed.operators || Object.keys(parsed.operators).length === 0) {
        if (Object.keys(state.stopDatabase).length > 0) {
            const allStops = Object.keys(state.stopDatabase);
            state.operators = {
                "Recovered Operator": { visible: true, routes: { "Recovered Route": { stopRefs: allStops.map(id => ({ id, isEndStop: false })), visible: true, creator: state.currentUserEmail || "", category: "current", color: "#0d6efd", annualRidership: 0 } } }
            };
            state.activeRouteName = "Recovered Route"; state.activeOperatorName = "Recovered Operator";
        } else {
            state.operators = { "Default Operator": { visible: true, routes: { "Route 1": { stopRefs: [], visible: true, creator: state.currentUserEmail || "", category: "current", color: "#0d6efd", annualRidership: 0 } } } };
            state.activeRouteName = null; state.activeOperatorName = null;
        }
    } else {
        state.operators = parsed.operators;
        state.activeRouteName = parsed.activeRouteName || null; 
        state.activeOperatorName = parsed.activeOperatorName || null;
        if (state.activeRouteName && !state.activeOperatorName) {
            for (let op in state.operators) {
                if (state.operators[op].routes[state.activeRouteName]) { state.activeOperatorName = op; break; }
            }
        }
    }
    // The saved active route is mine when I created it, or when the saved
    // per-user record names me as the user who selected it. Otherwise new
    // stops I add stay orphans.
    const activeRoute = (state.activeOperatorName && state.activeRouteName)
        ? state.operators?.[state.activeOperatorName]?.routes?.[state.activeRouteName] : null;
    const mineBy = typeof parsed._activeRouteMineBy === 'string' ? parsed._activeRouteMineBy.toLowerCase() : null;
    state._activeRouteMine = !!(activeRoute && state.currentUserEmail && (
        activeRoute.creator === state.currentUserEmail ||
        (mineBy && mineBy === state.currentUserEmail.toLowerCase())
    ));

    state.isWorkspaceLocked = parsed.isWorkspaceLocked || false; 
    state.globalColorMode = parsed.globalColorMode || 'flow'; 
    state.showCatchment = parsed.showCatchment || false;
    state.activeGridLayer = parsed.activeGridLayer || 'none';
    state.populationGridOffset = parsed.populationGridOffset || { x: 0, y: 0 };
    state.baselineGridOffset = parsed.baselineGridOffset || { x: 0, y: 0 };

    if (parsed.sliders) state.sliders = parsed.sliders;
    if (parsed.tripPenalty) state.tripPenalty = parsed.tripPenalty;
    if (parsed.modelConstants) state.modelConstants = parsed.modelConstants;
    // v15: only a workspace that carries its own decay sets it. An older payload leaves the session
    // setting (URL / remembered preference / default) in place, and the next save pins whatever was
    // active, so an old workspace keeps its numbers until it is saved again.
    const storedDeterrence = normalizeDeterrence(parsed.deterrence);
    if (storedDeterrence) state.deterrence = storedDeterrence;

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
        let sum = 0;
        for (const k in state.weights) sum += state.weights[k];
        if (sum === 0) {
            state.weights = { office: 3.5, retail: 2.0, factory: 2.0, health: 3.0, edu: 4.0, park: 1.0, culture: 2.0, transport: 5.0 };
        }
    } else {
        state.weights = { office: 3.5, retail: 2.0, factory: 2.0, health: 3.0, edu: 4.0, park: 1.0, culture: 2.0, transport: 5.0 };
    }
    state.ghostPopScale = normalizeGhostPopScale(parsed.ghostPopScale);
    // v16: the observed loads. ABSENT READS AS EMPTY — a workspace that never had a count typed into
    // it loads with an empty table, and the migration deliberately did not add the key, so the
    // payload itself is untouched. Nothing in the model reads this table, which is the whole reason
    // the bump cannot move a number.
    state.observations = normalizeObservations(parsed.observations);
    // v17: the shift rules. ABSENT READS AS NULL — a workspace that never had the department's
    // figures typed into it loads with no rules at all and the duties view shows the engine's
    // uncalibrated defaults, so the payload itself is untouched (a v16 file loads byte-identically)
    // and nothing in the model can move: nothing but duties.js reads this block.
    state.dutyRules = normalizeDutyRules(parsed.dutyRules, routeStopIdsIn(state.operators));
    // v18: per-route pricing. ABSENT READS AS EMPTY, which reads as [not priced] in the Routes table —
    // a workspace that never priced a route keeps having priced none, and the migration did not add
    // the key. A present map is repaired by the same normaliser the save path uses, so a hand-edited
    // import can carry neither a zero rate nor a derived figure.
    state.routePricing = normalizeRoutePricing(parsed.routePricing);
    // v19: the cost fallback and the per-sub-view route choice. ABSENT READS AS NOTHING TYPED / NO
    // CHOICE — a workspace saved before v19 loads with blank cost inputs and sub-views that follow the
    // map's active route, exactly as it behaved, because the migration added no key. A present pair is
    // repaired by the same normaliser the save path uses (an illegal figure becomes null, never 0).
    state.costAssumptions = normalizeCostAssumptions(parsed.costAssumptions)
        || { costPerVehicleKm: null, farePerPassenger: null };
    state.activeRouteBySubview = normalizeActiveRouteBySubview(parsed.activeRouteBySubview, state.operators);
    // v7 operating model + v8 travel times, applied through the one shared function so this path
    // and the import button cannot drift apart again (they did: import dropped the vehicle library).
    applyPersistedOperatingModel(state, parsed);
    state.placeNameOverrides = (parsed.placeNameOverrides && typeof parsed.placeNameOverrides === 'object') ? parsed.placeNameOverrides : {};
    state.allocationSensitivity = typeof parsed.allocationSensitivity === 'number' ? parsed.allocationSensitivity : 5;
    // v25: the demand rate is a saved model input. ABSENT or junk reads as null = the wiring's 2.0,
    // so a v24 workspace loads with the numbers it always had. The scenario registry is normalised
    // against its own base; a malformed/absent base drops the registry instead of guessing one.
    const rate = Number(parsed.demandRate);
    state.demandRate = Number.isFinite(rate) && rate > 0 ? rate : null;
    state.scenarioBase = normalizeScenarioBase(parsed.scenarioBase);
    state.scenarios = normalizeScenarios(parsed.scenarios, state.scenarioBase);
    state.scenarioBar = normalizeScenarioBar(parsed.scenarioBar, state.scenarios, state.scenarioBase);
    state.scenarioStatsBase = normalizeScenarioStatsBase(parsed.scenarioStatsBase);
    state._migratedBeta0_2_3_1 = !!parsed._migratedBeta0_2_3_1;

    state.allocatedCache = { sig: null, perRoute: {}, summary: null };
    state.placeCache = { result: null, sig: null };
    state.rawODCache = { result: null, sig: null };
    state.matrixView = 'allocated';
    state._legFilterRouteKey = null;
    state._manageStopsSig = null;
    state._legToggleSig = null;

    if(document.getElementById('colorModeSelect')) document.getElementById('colorModeSelect').value = state.globalColorMode;
    if(document.getElementById('catchmentToggle')) document.getElementById('catchmentToggle').checked = state.showCatchment;
    if(document.getElementById('inventoryToggle')) document.getElementById('inventoryToggle').checked = state.inventoryMode;
    if(document.getElementById('gridLayerSelect')) document.getElementById('gridLayerSelect').value = state.activeGridLayer;

    state.isHydrated = true;

    return {
        hasCorruptedStops: migrationResult.corrupted > 0,
        migratedCount: migrationResult.migrated,
        migratedPaths
    };
}