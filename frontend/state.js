// v2.3.11.1: added state.gridsVersion for overlay cache invalidation (BUG-3).
// Removed dead isAddMode reference in ui.js (not here — state never had the field).
//
// POI_CATEGORIES now lives in poiCategories.js so pure modules can use it without
// importing this hub (which imports them for its defaults — see that file's header).
// Re-exported here so every existing importer is unaffected.
import { POI_CATEGORIES } from './poiCategories.js';
import { defaultOperatingModel } from './operatingModel.js';
import { DEFAULT_DETERRENCE } from './demandmodel.js';
export { POI_CATEGORIES };

// v1 = pre-2.3.5b. v2 = 8-category POI schema. v3 = activeGridLayer. v4 = Baseline effective population & POI grids.
// v5 = compressed workspace storage envelope (workspaceCodec.js). The inner persisted state shape is unchanged; hydration.js records the migration.
// v6 = per-category ghost/attraction scale: `ghostPopScale` became a scalar -> eight-key object, one
//      divisor per POI category. Persisted shape change, so the version moves; the migration is in
//      hydration.js (load) and workspace.js (import/blank), and is arithmetic-identical for old data.
// v7 = 2.4 operating model: day types (presets) with per-category block profiles and per-cell timing
//      overrides, plus a vehicle library and per-route service. All ADDITIVE and inert — nothing in the
//      model reads it yet (2.4.1 is the data model only), so an old workspace loads with identical
//      numbers. Migration and normalisers live in workspaceMigrations.js / operatingModel.js.
// v8 = per-segment travel time overrides, keyed by stop pair so a slow junction typed once on one
//      route applies to every route that uses the same link (owner, 2026-02-19). Additive: absent
//      means "derive from length ÷ speed", which is what every workspace did before, so an old
//      workspace loads and moves its buses exactly as it did.
// v10 = standing time moved onto the route's own end stops (one field per end, applied once per run).
// v11 = fleet-derived service: the depot states its bus count and the headway is cycle ÷ buses,
//      derived on every read and never stored (owner, 2026-02-19). Additive: a service with
//      `fleetSize: null` behaves exactly as before, and the departure list is byte-identical.
// v13 = the observed average bus trip length, the one external anchor the distance-decay shape has
//      (modelConstants.observedTripKm). Additive and inert: null means "never measured", nothing in
//      the model reads it, and the shipped `power` decay form ignores it entirely. It exists so the
//      figure has a home if the department ever measures it, instead of a console variable that
//      nobody writes down. See DEMAND_MODEL.md §11.2.
// v12 = fare collection per route: 'exit' (default), 'entry' or 'moving', which decides how many
//      seconds a passenger costs at the door (dwellModel.js). Additive and inert until dwell is
//      wired into journey times: a workspace that never had the field loads with 'exit' on every
//      route and keeps every number.
// v14 = how far a resident will walk to reach a stop (modelConstants.walkAccessKm). `null` means
//      "follow the trip-length full-demand distance" (tripPenalty.fullKm, default 1.0 km), which is
//      what the hidden 1 km constant happened to equal, so a workspace loaded through this step
//      produces the numbers it produced before. A number means the user chose it. Read it only
//      through walkAccessKmInForce() in demandwiring.js.
// v15 = the distance-decay form travels WITH the workspace (owner, 2026-02-20: an export must be
//      repeatable for another user in another session). `deterrence` holds `{ form, peakMin, decay }`
//      with `peakMin: null` meaning "derive from the stored observed trip length, else the 15-minute
//      placeholder". Absent on older payloads, which keep the active session setting; every save
//      from this version on writes it.
// v16 = the department's OBSERVED loads get a home (2.4.4a). `observations` is a map keyed
//      `opKey||routeKey||legIndex||stopId||departureMin` whose value is
//      `{ level, passUp, boardings?, alightings?, provenance: 'observed' }`, with `5+` stored as
//      `{ level: null, passUp: true }` and never as level 5. INERT by construction: nothing in the
//      demand chain, the allocation or the level projection reads it, so an empty table moves no
//      number. Absent on older payloads and left absent by the migration (a v15 file loads
//      byte-identically); every save from this version on writes the key, empty for a blank one.
//      See observations.js for the shape and the rules.
// v17 = the department's SHIFT RULES become workspace data (2.5.0). `dutyRules` holds
//      { maxDrivingMin, maxSpreadMin, breakMin, breakAfterMin, reliefStops: [stopId, ...] }
//      (the v17-v19 shape; v20 replaces it with the ten applied settings - see the v20 note) and is
//      read only by the duties engine (duties.js), through the Duties & shifts view. INERT for the
//      model: nothing in the demand chain, the allocation, the capacity report or the level
//      projection reads it, so a workspace loaded through this step produces exactly the numbers it
//      produced before. ABSENT on older payloads and left absent by the migration, so a v16 file
//      loads byte-identically; absent also means "this workspace has not overridden the law's
//      figures", and the view shows duties.DEFAULT_DUTY_RULES - the STATUTORY driver-hours limits,
//      not placeholders - and says so.
//      Never persisted with derived blocks or duties in it: those are recomputed from the rules.
// v18 = PRICING travels with the workspace, and the shift rules gain their two pre-allocated slots.
//      (a) `routePricing` is a map keyed `opKey||routeKey` whose value is a PARTIAL
//      `{ costPerVehicleKm?, farePerPassenger? }`. Before v18 the cost panel's two figures were a
//      session assumption (`COST_ASSUMPTION_NOTE` says so) and the Routes table's cost column was
//      therefore unpriced on every load. Now a rate typed against one route is saved against that
//      route and the cost column recomputes from the persisted value; a route with NO entry stays
//      unpriced and prints [not priced], never a fabricated 0, and an absent key on an older payload
//      stays absent. A 0 FARE is legal (a free route is a decision); a 0 or negative rate is not
//      (it would make "recovery" divide by nothing), so the reader rejects it as if it were absent.
//      (b) `dutyRules` gains `maxGapMin` (longest gap tolerated between the blocks of one gapped
//      shift; null = unset) and `reliefStandMin` (the forced stand at a relief point; null = unset,
//      and the editor shows its own 10-minute default). Both are NULL placeholders: the engine reads
//      them in a later slice, so a workspace loaded through this step produces exactly the numbers it
//      produced before, and a payload without them keeps not having a value rather than acquiring one.
//      (v20 keeps reliefStandMin, which v18's editor applies, and DROPS maxGapMin as retired.)
// v19 = the two figures and the one choice a planner types on the ROUTES tab stop being session state
//      (owner, 2026-02-20: "our Cost assumptions fallback must be saved in the workspace").
//      (a) `costAssumptions` is the FALLBACK pair `{ costPerVehicleKm: null, farePerPassenger: null }`,
//      used only for a route with no entry in `routePricing`. NULL, never 0: an untyped figure is not
//      a free one, and the reader rejects it exactly as it rejects an absent key. Before v19 these two
//      inputs were memory only and `COST_ASSUMPTION_NOTE` said so; a fallback that vanishes on reload
//      is the same defect as a price that does. A payload without the key keeps not having one.
//      (b) `activeRouteBySubview` remembers which route each Routes sub-view (capacity, segment,
//      service, shifts) was last looking at, so switching sub-tabs no longer forces the planner to
//      re-pick the route. A map with no remembered route falls back to `state.activeRouteName`, which
//      stays the map's own selection; an empty object is the honest state for a fresh workspace.
//      Neither key is read by the model: a workspace loaded through this step computes the numbers it
//      computed before, which is what makes it arithmetic-neutral.
// v20 = THE SHIFT RULE SET BECOMES SAVED DATA (owner, 2026-02-20: the ten settings "are USER
//      SETTINGS: a planner must be able to change them and find them again after reload"). Before
//      this step duties.js applied the ten from its own DEFAULT_DUTY_RULES and the Duties & shifts
//      panel printed them READ-ONLY, because v17's block had no slot for them; a figure typed into
//      any other surface would have died on reload. `dutyRules` now stores, in the engine's reading
//      order:
//          { maxShiftMin, allow12hUrban, maxContinuousDrivingMin, specialBreakMin,
//            maxDailyDrivingMin, maxRestBetweenPartsMin, lunchThresholdMin, lunchMinMin,
//            lunchMaxMin, secondLunchAfterMin, reliefStops }
//      Every value is the figure duties.normalizeRules() RESOLVED (720 only with the opt-in, lunch
//      inside 30-120 with min <= max, junk repaired to the default), never a raw copy of what a form
//      held, so the panel that prints the value and the engine that applies it cannot disagree.
//      ABSENT STAYS ABSENT: a payload with no block gains none, and hydration.js reads that as null =
//      "the planner has not typed the department's figures yet". The four RETIRED keys (maxDutyMin,
//      breakMin, breakAfterMin, maxGapMin) are no longer stored: v17-v19 carried them for byte-shape
//      stability while the engine already ignored them, and a persisted key that no surface prints is
//      a key that lies about being a rule. No model number moves: nothing in the demand chain, the
//      allocation, the capacity report or the level projection reads the block, and the engine reads
//      the same settings through the same normaliser it always used.
// v21 = THE BLOCK CAP AND THE RELIEF STAND ARE RETIRED (owner, 2026-02-20: 'drop it, we need to
//      exclusively use the rules set by me'). A shift is bound by the ten settings above and by
//      nothing else: a block is the whole of a vehicle's day (no time cap, so `vehicles` equals
//      `blocks`), and a driver change costs NO minutes of its own — it rides on a stand the
//      timetable already gives (a lunch of 30-120 min, the special break owed after 270 min of
//      driving, or the rest between parts, at least specialBreakMin long) at a designated relief
//      stop. Three keys leave `dutyRules`: `maxBlockMin`, `blockStops` (the second stop selector;
//      a change may only happen at a relief stop, so a second list said two things) and
//      `reliefStandMin` (a 10-min placeholder that was never a measurement, and not a minute the
//      change actually costs). A payload saved on v20 loads with the ten shift rules it had and
//      with the three keys gone; nothing reads them, and nothing else about the plan changes.
// v23 = STARTING AND ENDING BOUNDARIES ARE TWO SETS (owner, 2026-02-23). A route records up to
//      five `startBoundaries` and up to five `endBoundaries` (stop ids it actually visits). The two
//      marks are independent: a stop may be both, one, or neither. A boundary is where a bus enters
//      or leaves service; the route's first and last stops are ordinary choices now, not implicit
//      marks, and a new route defaults to first=starting and last=ending. Runs generated from a
//      headway/fleet service start at the first starting boundary and end at the last ending
//      boundary, so a generated run leaves the garage where the planner says it does. A timetable
//      service keeps `departureStarts`/`departureEnds` parallel to `departures`; a start must be a
//      starting boundary (or a designated end stop, which is a turn-around point) and an end an
//      ending boundary (or an end stop). `blockBoundaries` is the v22 shape and is read once by the
//      migration into BOTH sets; it is never written again.
// v24 = REST STOPS ARE A SAVED RULE (owner, 2026-02-24). `dutyRules.restStops` is `null` (the
//      default: every route's end stops), a legacy flat list, or a per-route map `{ "op||route":
//      [stop ids] }` where an explicit empty array means "no split shift on this route". A rest
//      is off-duty time between the parts of one split shift; the shift clock excludes it, and a
//      driver may continue on the same bus or another one. The field is additive: a v23 payload
//      loads with `restStops: null`, and no timetable, block or duty figure moves.
// v25 = SCENARIO MODE AND THE DEMAND RATE (2.5.1, owner, 2026-02-24). The trip rate that the
//      diagnostics band has always shown is now a SAVED model input (`demandRate`), because a named
//      scenario has to reproduce the rate it was built on rather than inherit whichever rate the
//      session happened to be using. A scenario is a named variant of the planning inputs: one
//      `scenarioBase` (the inputs when scenario mode was first used) plus a sparse `patch` per
//      scenario, so a rate-only scenario costs one number instead of a second stop database.
//      `scenarioBar` holds the active id and the one rollback point. All three are ADDITIVE and
//      absent means "no scenario"; no model number moves.
// v26 = BASELINE IS PERMANENT, AND A SCENARIO IS READ AGAINST IT (owner, 2026-02-24). `scenarioBase`
//      is now the Baseline rather than a disposable first-save snapshot, `blockVehicles` gives each
//      planned block its own vehicle model, a Basic service is a route-service mode, and
//      `scenarioStatsBase` is a compact Baseline stats snapshot (route figures, route × hour cells)
//      used only to print red/green deltas. All additive; no model number moves.
// v29 = MANUAL DUTIES ON A PRECISE SERVICE (owner, 2026-12-11). A precise timetable may now be
//      written from duties: `duties` is a list of runs and `dutiesMode: true` marks the service as
//      duty-driven, so the departure list is the union of the runs. Both fields are ADDITIVE and an
//      old payload has neither, so it loads unchanged and keeps its departure list. No model number
//      moves.
// v30 = METRO VIEW GROUPING INPUTS. `stationGroups` (explicit stop groups with an optional label)
//      and `unmergedStops` (stop ids that must never be auto-merged) are OPTIONAL Metro-map inputs.
//      They are ignored by the demand model and every existing view, so an old payload loads with
//      empty defaults and computes identical numbers.
export const SCHEMA_VERSION = 30;

/** The persisted deterrence shape a brand-new workspace starts with (no peak typed yet). */
export function defaultDeterrence() {
    return { form: DEFAULT_DETERRENCE.form, peakMin: null, decay: null };
}

// The constants block has one shape, everywhere. A fresh workspace, an imported one and a migrated
// one must carry the same keys, or "the workspace carries the field" is true for old files and false
// for new ones — the exact asymmetry v13 and v14 each introduced before this function existed.
// Behaviour is unaffected either way (a missing walkAccessKm reads the same as null), which is why
// the parity is pinned by a harness check rather than left to be noticed.
export function defaultModelConstants() {
    return { speedKmH: 18.0, waitTimeMin: 1.5, gravityScale: 0.01, observedTripKm: null, walkAccessKm: null };
}

// v6: how many non-residential people one unit of building of a given category
// accounts for. Eight divisors, not one: a person in a factory catchment implies a
// different amount of destination attraction than the same person in an office
// quarter, and one global number can only ever fit one of the eight.
export const DEFAULT_GHOST_POP_SCALE = 200;

export function defaultGhostPopScale() {
    const scales = {};
    for (const cat of POI_CATEGORIES) scales[cat] = DEFAULT_GHOST_POP_SCALE;
    return scales;
}

// Accepts a v5 scalar, a v6 object, or junk, and ALWAYS returns an object holding
// all eight keys as finite positive numbers. Never leaves a key undefined: a missing
// divisor divides by undefined and turns attraction into NaN, which would then be
// persisted and poison every later load. A scalar becomes eight copies of itself,
// which is exactly the pre-v6 arithmetic, so an old workspace loads unchanged.
export function normalizeGhostPopScale(raw) {
    const out = defaultGhostPopScale();
    if (raw && typeof raw === 'object') {
        for (const cat of POI_CATEGORIES) {
            const v = Number(raw[cat]);
            if (Number.isFinite(v) && v > 0) out[cat] = v;
        }
        return out;
    }
    const v = Number(raw);
    if (Number.isFinite(v) && v > 0) {
        for (const cat of POI_CATEGORIES) out[cat] = v;
    }
    return out;
}

// Read one category's divisor. Tolerates a scalar (pre-v6 state that slipped past
// migration) so a read can never produce NaN.
export function ghostScaleFor(category) {
    const raw = state.ghostPopScale;
    if (raw && typeof raw === 'object') {
        const v = Number(raw[category]);
        if (Number.isFinite(v) && v > 0) return v;
    } else {
        const v = Number(raw);
        if (Number.isFinite(v) && v > 0) return v;
    }
    return DEFAULT_GHOST_POP_SCALE;
}

// Stable, order-independent rendering of all eight divisors. Shared by the grid
// signature (baseline.js) and the demand-zone signature (demandzones.js) so both
// caches invalidate on exactly the same condition — a stale grid reused after a
// scale change is the failure this exists to prevent.
export function ghostScaleSignature(raw) {
    const scales = normalizeGhostPopScale(raw);
    return POI_CATEGORIES.map(cat => `${cat}=${scales[cat]}`).join(',');
}

// v7 defaults, materialised once so the state literal stays readable. A fresh object
// per app instance; nothing shares these references with a loaded workspace.
const _operatingModelDefaults = defaultOperatingModel();

export const state = {
    currentUserId: null,
    currentUserEmail: null,
    currentUserRole: 'viewer',
    isViewingShared: false,
    activeWorkspaceId: null,
    stopDatabase: {}, 
    nextStopId: 1,
    operators: {
        "Default Operator": { visible: true, routes: { "Route 1": { stopRefs: [], visible: true, creator: "", category: "current", color: "#0d6efd", annualRidership: 0 } } }
    },
    activeRouteName: null,
    activeOperatorName: null,
    isWorkspaceLocked: false,
    globalColorMode: 'flow',
    showCatchment: false,
    activeGridLayer: 'none',
    populationGridOffset: { x: 0, y: 0 },
    baselineGridOffset: { x: 0, y: 0 },
    _previewGridOffset: null,
    _previewBaselineOffset: null,
    _alignTarget: 'pop',
    inventoryMode: false,
    interactionMode: 'default', // 'default' | 'addStop' | 'moveStop' | 'inspectGrid'
    // True only when THIS user selected the active route in this session (or the
    // saved active route is a route this user created). A route saved by another
    // user must not capture stops this user adds — those stops stay orphans.
    _activeRouteMine: false,
    routeLayerGroups: {},  
    allMyWorkspaces: [],
    currentWorkspaceOwnerId: null,
    currentWorkspaceEditors: [],
    currentWorkspaceAccess: null,
    // Wave 13: saved versions of the ACTIVE workspace, newest first. Populated
    // from the stored top-level `history` field on hydrate (both backends) and
    // replaced in place after each save records a new entry.
    workspaceHistory: [],
    currentWorkspaceName: null,
    // Two-tier access: config/roles is the app-wide default, resolved only when the
    // workspace document names nobody. roleSource says which tier gave the role.
    globalRoles: {},
    globalRolesAdmins: [],
    isGlobalAdmin: false,
    // The app-wide role itself ('app_owner', 'planner', 'collector' or null). It grants a
    // seat automatically: app owner -> overwatch, planner -> editor. currentUserRole above
    // holds the WORKSPACE role that results, and roleSource says which tier gave it.
    globalRole: null,
    roleSource: null,
    userRoster: [],
    activeUnsubscribe: null, 
    _isSavingDebounced: false,
    pendingFetches: 0,
    isFirebaseReady: false,
    isHydrated: false,
    _cloudStopCount: 0,
    _chunkCount: 0,  // stored chunk count of the loaded workspace (0 = single document)
    sliders: { b0: 1.5, b1: 1.0, b2: 1.3 },
    tripPenalty: { minKm: 0.4, fullKm: 1.0 },
    modelConstants: defaultModelConstants(),
    weights: { office: 3.5, retail: 2.0, factory: 2.0, health: 3.0, edu: 4.0, park: 1.0, culture: 2.0, transport: 5.0 },
    // v6: eight divisors, one per POI category (was a single global 200 before v6).
    // Read through ghostScaleFor(); write through normalizeGhostPopScale() on load.
    ghostPopScale: defaultGhostPopScale(),
    // v7 operating model (2.4). Inert until 2.4.2: nothing in the demand model or the
    // allocation reads these yet, which is what makes the v7 migration arithmetic-neutral.
    // A day type is an OVERLAY of switches (owner, 2026-02-19): which categories run, and
    // which PATTERN each uses. It holds no blocks, no weights and no scales, so loading one
    // can never overwrite tuning (§8d D4). The blocks live in the shared pattern library,
    // so two day types using one pattern genuinely share it.
    patterns: _operatingModelDefaults.patterns,
    defaultPatternId: _operatingModelDefaults.defaultPatternId,
    dayTypes: _operatingModelDefaults.dayTypes,
    activeDayTypeId: _operatingModelDefaults.activeDayTypeId,
    // Vehicles: seats + the department's capacity estimate. Standing room is derived
    // (capacity − seats); the 3 pax/m² figure is an editor tooltip, not a stored field.
    vehicleLibrary: _operatingModelDefaults.vehicleLibrary,
    // v16: the department's observed loads (2.4.4a), keyed
    // `opKey||routeKey||legIndex||stopId||departureMin`. The key carries the identity so a row is
    // its own dedupe key. EMPTY MEANS EMPTY: nothing in the model reads this table yet, which is
    // what makes the schema bump arithmetic-neutral. Never persisted with a model-derived figure in
    // it — `provenance` is always 'observed'. Read/write only through observations.js.
    observations: {},
    // v17/v20: the department's shift rules, or NULL when nobody has typed them yet — null is the
    // honest "uncalibrated" state, and it is what an older payload loads as (the migration does not
    // invent the key). Read it only through `normalizeRules()` from duties.js, which fills the
    // engine's own defaults, so a null workspace still runs on DEFAULT_DUTY_RULES in memory and
    // nothing here repeats those numbers. Since v21 the block stores the TEN APPLIED SETTINGS plus
    // the relief stops, and nothing else (see the v20 and v21 notes above): the four keys retired at
    // v20 and the three retired at v21 are gone. Never holds a derived block, duty or hour: duties.js recomputes them from the
    // rules every time they are asked for, so a stale plan can never be persisted.
    dutyRules: null,
    // v18: per-route pricing, keyed `opKey||routeKey` -> { costPerVehicleKm?, farePerPassenger? }.
    // EMPTY MEANS UNPRICED, and that is not the same as priced at zero: the Routes tab's cost column
    // prints [not priced] for a route with no entry, because a worked-out ₽ per vehicle-km is a
    // figure nobody has entered. Never fill this with a session assumption on save (that is what the
    // fallback in the cost seam is for) and never write a derived cost or recovery into it: those are
    // recomputed from the rate, the fare, the bus-km and the ridership every time the table is drawn.
    routePricing: {},
    // v19: the fallback cost pair, saved in the workspace. NULL means "nobody typed it": the cost
    // column stays [not priced] rather than falling back to an invented rate, and `routePricing` still
    // wins for a route that has its own figures. `typedAmount()` in tabs.js is the only reader.
    costAssumptions: { costPerVehicleKm: null, farePerPassenger: null },
    // v19: the route each Routes sub-view was last looking at, keyed by sub-view id and holding
    // `opKey||routeKey`. VIEW STATE ONLY — it never feeds a model function, and an empty object is a
    // fresh workspace's honest state. The map's own selection stays `activeRouteName`.
    activeRouteBySubview: {},
    // v8: per-link travel time overrides, in MINUTES, keyed "fromStopId||toStopId".
    // Shared across routes on purpose: a segment is the same piece of road whichever route
    // runs over it, so a slow junction typed once applies everywhere it appears. Absent =
    // derive from the link length and the speed. Never written with a derived value — that
    // would freeze today's speed into the data and stop a speed change from taking effect.
    segmentTimes: {},
    // v10: standing time lives on the ROUTE, keyed by END STOP id — `route.stopDwell` — because an
    // end stop is the thing that causes a pause (it is also where allocation.js splits the route
    // into legs). v9's per-route { start, end } pair was replaced by it: it could not express a
    // route with one end stop, and it could not express a circular route with none.
    // The sidebar's simulation clock, in minutes past midnight. VIEW STATE: never persisted, never
    // read by the demand chain, which is why it needed no schema bump.
    simulationMinute: 480,
    modelVersion: 1,
    gridsVersion: 0,          // v2.3.11.1 — bumped by computeEffectiveGrids, read by drawActiveGridLayer
    segmentCache: {},
    segmentOverrides: {},
    // v30: optional Metro view grouping inputs. Empty means auto-cluster only.
    stationGroups: [],
    unmergedStops: [],
    segmentCacheVersion: 0,
    placeNameOverrides: {},
    placeCache: { result: null, sig: null },
    rawODCache: { result: null, sig: null },
    allocationSensitivity: 5,
    // v25: the trip rate in trips per resident per day. NULL means "never chosen here" and the
    // demand wiring keeps its own default (2.0); a number is a deliberate model input and travels
    // with the workspace and with a scenario. Read it through getDemandRate(), never directly.
    demandRate: null,
    // v25: scenario mode. The base is the model-input snapshot scenarios are diffed against; it is
    // written once, when the first scenario is saved, and is never silently replaced. `scenarios`
    // are named patches, and `scenarioBar` names the active one plus the single rollback point.
    // None of these is read by the demand model, allocation or capacity; they are planning-state.
    scenarioBase: null,
    scenarios: [],
    scenarioBar: null,
    scenarioStatsBase: null,
    allocatedCache: { sig: null, perRoute: {}, summary: null },
    matrixView: 'allocated',
    _migratedBeta0_2_3_1: false,
    _manageStopsSig: null,
    _legToggleSig: null,
    _expandedSegments: new Set(),
    drawingMode: false,
    drawingSegmentKey: null,
    drawingVertices: [],
    _pendingStopAdd: null,
    // v7: which day type is active. Superseded in 2.4.2 by a period derived from the
    // day type's blocks; `period` stays 'daily' and inert until then.
    period: 'daily',
    globalMirrors: [],
    localMirrors: []
};

// ─────────────────────────────────────────────────────────────
// POI field helpers.
// ─────────────────────────────────────────────────────────────

export function getAttractionMass(stop) {
    if (!stop) return 0;
    let total = 0;
    for (const cat of POI_CATEGORIES) {
        total += (stop['pois_attraction_' + cat] || 0);
    }
    return total;
}

export function stopPoiCount(stop) {
    if (!stop) return 0;
    let n = 0;
    for (const cat of POI_CATEGORIES) {
        n += (stop['pois_' + cat] || 0);
    }
    return n;
}

export function copyPoiFields(dest, source) {
    if (!dest || !source) return;
    for (const cat of POI_CATEGORIES) {
        const v = source['pois_' + cat];
        dest['pois_' + cat] = (v !== undefined && v !== null) ? v : 0;
        
        const va = source['pois_attraction_' + cat];
        dest['pois_attraction_' + cat] = (va !== undefined && va !== null) ? va : 0;
    }
}

export function zeroPoiFields(stop) {
    if (!stop) return;
    for (const cat of POI_CATEGORIES) {
        stop['pois_' + cat] = 0;
        stop['pois_attraction_' + cat] = 0;
    }
}

Object.defineProperty(state, 'isSavingLocally', {
    get() { return this.pendingFetches > 0 || this._isSavingDebounced; },
    configurable: true
});

window.state = state;