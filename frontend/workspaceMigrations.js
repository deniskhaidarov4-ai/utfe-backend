// workspaceMigrations.js — persisted-payload migrations, as pure data transforms.
//
// Extracted from hydration.js in v6. The migrations are pure functions of a parsed
// payload, but hydration.js imports math.js (for the β0 auto-solve), which pulls in
// map.js -> leaflet.js and therefore requires a live Leaflet map. That made the
// migration gate impossible to test in the Tier 1 harness, which is a page with no
// map. A migration is the one thing in this project that MUST be tested, because a
// silent shift here changes every stored workspace on load. So it lives here.
//
// Hard invariant (AGENTS.md §2): anything touching persisted `state` shape needs a
// SCHEMA_VERSION bump and a migration in BOTH the load path (hydration.js) and the
// import path (workspace.js). Both go through this module.
//
// Two guarantees this module makes, and Tier 1 asserts:
//   1. Migrating is IDEMPOTENT — running it twice changes nothing further.
//   2. Migrating never moves a model number. v5 -> v6 was arithmetic-identical by
//      construction (a scalar became eight copies of itself); v6 -> v7 is additive and
//      inert (nothing in the model reads the new fields yet); v15 -> v16 is absent-or-repaired
//      (a payload without a key keeps not having one, and nothing reads the table). v19 -> v20
//      saves the shift rule set the engine has been applying all along, so a v19 block and a v20
//      block resolve to the same rules; the four retired keys are dropped, and non-model code is
//      the only reader of the block.
// v21  THE BLOCK CAP AND THE RELIEF STAND ARE RETIRED. `maxBlockMin`, `blockStops` and
//      `reliefStandMin` leave the duty block; the ten shift settings survive byte for byte, so a v20
//      payload loads with the shift rules it had and none of the three keys. Nothing in the model
//      chain reads any of them.
// v22  A RUN MAY START AND END MID-ROUTE. A route gains up to five `blockBoundaries` and a timetable
//      service gains `departureStarts`/`departureEnds` parallel to `departures`. Both are filtered
//      against the route's own stops on every load path; absent stays absent, a run with no boundary
//      is full-route, and the departure minutes themselves never move.
// v23  STARTING AND ENDING BOUNDARIES ARE TWO SETS. Every v22 `blockBoundaries` list becomes BOTH
//      a starting and an ending list (the old mark allowed either movement). A route with no v22
//      list gains its first stop as a starting boundary and its last as an ending boundary, which
//      is the default the owner asked for. A run generated from a headway/fleet service now starts
//      at the primary starting boundary and ends at the primary ending boundary. The departure
//      minutes themselves still do not move.

import { SCHEMA_VERSION, normalizeGhostPopScale } from './state.js';
import { normalizeDeterrence } from './demandmodel.js';
import {
    normalizeOperatingModel,
    normalizeRouteService,
    normalizeTargetLevel
} from './operatingModel.js';
import { normalizeSegmentTimes } from './segmentTimes.js';
import { normalizeFareCollection } from './dwellModel.js';
import { normalizeStopDwell, endStopIds } from './stopDwell.js';
import { normalizeObservations } from './observations.js';
import { normalizeRules } from './duties.js';
import { MAX_START_BOUNDARIES, MAX_END_BOUNDARIES, normalizeManualDuties } from './serviceSchedule.js';
import { normalizeScenarioBase, normalizeScenarios, normalizeScenarioBar, normalizeScenarioStatsBase } from './scenarioStore.js';

// Each entry migrates a payload FROM the numbered version TO the next one.
//
// v5 did not change any field the app reads — it changed the storage envelope
// (plain JSON -> gzip+base64 in workspaceCodec.js), which is decoded before this
// runs. The entry is kept so the version history stays honest.
//
// v6 IS a real shape change: `ghostPopScale` was one global divisor and is now one
// divisor per POI category. A stored scalar becomes eight copies of itself, which
// is arithmetically identical to the pre-v6 formula (asserted bit-for-bit in
// Tier 1), so a workspace saved before the change loads and produces the same
// numbers. That equivalence is the acceptance gate for the migration.
//
// v7 adds the 2.4 operating model: day types, vehicle library, per-route service and
// target level. Every part is additive and nothing in the demand model or allocation
// reads it yet, so the migration cannot change a number. Per-route service is only
// normalised where it already exists — a workspace that never used the feature gains
// three small top-level fields and no per-route data, which keeps the
// backwards-compatibility proof exact rather than approximate.
const PAYLOAD_MIGRATIONS = {
    4: (payload) => payload,
    5: (payload) => {
        payload.ghostPopScale = normalizeGhostPopScale(payload.ghostPopScale);
        return payload;
    },
    6: (payload) => {
        const model = normalizeOperatingModel(payload);
        payload.patterns = model.patterns;
        payload.defaultPatternId = model.defaultPatternId;
        payload.dayTypes = model.dayTypes;
        payload.activeDayTypeId = model.activeDayTypeId;
        payload.vehicleLibrary = model.vehicleLibrary;
        return payload;
    },
    // v7 -> v8: per-segment travel times. Absent means "derive from distance ÷ speed",
    // which is exactly what the previous version did, so this cannot move a bus.
    7: (payload) => {
        payload.segmentTimes = normalizeSegmentTimes(payload.segmentTimes);
        return payload;
    },
    // v8 -> v9: turnaround time at each terminus. Superseded by the v9 -> v10 step below, and kept
    // so an older payload still walks the whole history rather than jumping.
    8: (payload) => {
        payload.layovers = (payload.layovers && typeof payload.layovers === 'object') ? payload.layovers : {};
        return payload;
    },
    // v9 -> v10: standing time moves from an anonymous per-route { start, end } pair onto the END
    // STOPS the route already marks with 🛑. Where an old figure can be attributed — the route is
    // found and its end stops are known — it is carried across; the rest is dropped rather than
    // left in a shape nothing reads. Nothing here touches the demand chain.
    9: (payload) => {
        payload.layovers = (payload.layovers && typeof payload.layovers === 'object') ? payload.layovers : {};
        migrateLayoversToStopDwell(payload);
        delete payload.layovers;
        return payload;
    },
    // v10 -> v11: fleet-derived service ("we have N buses, so what headway does that mean").
    // 'fleet' is a new way to DESCRIBE the same departure list, not a new kind of number, so no
    // stored figure changes: a route that never uses the mode comes out of
    // normalizeRouteOperatingFields below with `fleetSize: null` and its mode, headway and
    // timetable untouched. That normaliser runs for EVERY payload whatever its version, which is
    // why this step is a pass-through — the real work is not version-specific. Nothing in the
    // demand chain reads a service, so this cannot move a model figure.
    10: (payload) => payload,
    // v11 -> v12: `fareCollection` per route (dwellModel.js). Pass-through for the same reason as
    // the step above: the field is materialised by `normalizeRouteOperatingFields`, which runs for
    // every payload whatever its version, so the real work is not version-specific. Nothing reads
    // it yet — dwell only reaches a journey time when that slice lands.
    11: (payload) => payload,
    // v12 -> v13: the observed average bus trip length (modelConstants.observedTripKm). This is the
    // step that makes the version history honest about a field that IS persisted. It does not need
    // to be version-specific work — it normalises whatever the payload has — but it is written as a
    // real migration rather than a pass-through so the record says what changed on disk: every
    // workspace now carries the field, with `null` meaning "never measured".
    //
    // Inert by construction: nothing reads observedTripKm until the peaked distance-decay form is
    // selected, and the shipped form is `power`. A workspace loaded through this step produces
    // exactly the numbers it produced before it, which is the acceptance gate.
    12: (payload) => {
        if (!payload || typeof payload !== 'object') return payload;
        const constants = payload.modelConstants && typeof payload.modelConstants === 'object'
            ? payload.modelConstants
            : {};
        const raw = Number(constants.observedTripKm);
        payload.modelConstants = {
            ...constants,
            observedTripKm: Number.isFinite(raw) && raw > 0 ? raw : null
        };
        return payload;
    },
    // v13 -> v14: how far a resident will walk to reach a stop (modelConstants.walkAccessKm).
    // It was a hidden constant of 1 km - reachable only from the console, invisible in the panel and
    // absent from the workspace, so two people with the same export could be running different
    // access radii without knowing it. `null` means "follow the trip-length full-demand distance",
    // which is what the hidden constant happened to equal; a number means the user chose it.
    // Inert on load: with null the radius resolves to tripPenalty.fullKm, whose default is 1.0 km -
    // the same value the constant held, so a workspace loaded through this step produces the numbers
    // it produced before.
    13: (payload) => {
        if (!payload || typeof payload !== 'object') return payload;
        const constants = payload.modelConstants && typeof payload.modelConstants === 'object'
            ? payload.modelConstants
            : {};
        const raw = Number(constants.walkAccessKm);
        payload.modelConstants = {
            ...constants,
            walkAccessKm: Number.isFinite(raw) && raw > 0 ? raw : null
        };
        return payload;
    },
    // v14 -> v15: the distance-decay form becomes workspace data, so an exported workspace carries
    // its own decay and cannot show one user a peak another user's session invented. INERT on an old
    // payload: an absent key means "no opinion, keep the session setting", so a v14 file keeps the
    // numbers it had (the shipped default is already peaked@15). Only a payload that HAS the key is
    // normalised, and an unusable shape is dropped rather than guessed.
    14: (payload) => {
        if (!payload || typeof payload !== 'object') return payload;
        if (!('deterrence' in payload)) return payload;
        const clean = normalizeDeterrence(payload.deterrence);
        if (clean) payload.deterrence = clean;
        else delete payload.deterrence;
        return payload;
    },
    // v15 -> v16: the department's observed loads (2.4.4a). INERT and, on an old payload, ABSENT: the
    // key is only normalised when it is already there, so a v15 file comes out of this step
    // byte-identical instead of gaining an empty table it never had. Nothing in the model reads it,
    // so no number can move; the rows that ARE present are repaired in place (an unreadable key or an
    // illegal level is dropped) because a stored count has no other legal form.
    15: (payload) => {
        if (!payload || typeof payload !== 'object') return payload;
        if (!('observations' in payload)) return payload;
        payload.observations = normalizeObservations(payload.observations);
        return payload;
    },
    // v16 -> v17: the department's SHIFT RULES (2.5.0). INERT and, on an old payload, ABSENT: the key
    // is only normalised when it is already there, so a v16 file comes out of this step
    // byte-identical instead of gaining a block nobody typed. Nothing in the model reads the rules,
    // so no number can move; a block that IS there is repaired (junk minutes dropped back to the
    // engine's defaults, a relief stop that is on no route dropped, unknown fields dropped) because
    // a persisted rule has no other legal form. The normaliser is the engine's own — duties.js files
    // DEFAULT_DUTY_RULES and normalizeRules() — so this module never keeps a second opinion about
    // what a legal rule is.
    16: (payload) => {
        if (!payload || typeof payload !== 'object') return payload;
        if (!('dutyRules' in payload)) return payload;
        const clean = normalizeDutyRules(payload.dutyRules, routeStopIdsIn(payload.operators));
        if (clean) payload.dutyRules = clean;
        else delete payload.dutyRules;
        return payload;
    },
    // v17 -> v18: PER-ROUTE PRICING gets a home, and the shift rules gain two null placeholders.
    // Absent stays absent on both counts. A v17 payload that carries no pricing map comes out of this
    // step with no map, so every route stays [not priced] exactly as it was; a payload that DOES
    // carry one (written by v18 and reopened here, or hand-edited) is repaired to the legal shape.
    // The step adds nothing to `dutyRules` at v18 time: normalizeDutyRules() filled the two new slots
    // with null, which was the "no figure typed" value, and the repair runs on every load path
    // whatever the version. (v20 keeps `reliefStandMin`, drops `maxGapMin` as retired - see step 19.)
    // Nothing reads pricing in a model number, so no figure moves.
    17: (payload) => {
        if (!payload || typeof payload !== 'object') return payload;
        if (!('routePricing' in payload)) return payload;
        const clean = normalizeRoutePricing(payload.routePricing);
        if (Object.keys(clean).length) payload.routePricing = clean;
        else delete payload.routePricing;
        return payload;
    },
    // v18 -> v19: the Routes tab stops losing what a planner typed (owner, 2026-02-20). The cost
    // fallback pair and the per-sub-view route choice become workspace data. BOTH stay ABSENT when
    // the payload has neither, so a v18 file loads with exactly the state it had (the cost inputs
    // blank, the sub-views following the map's active route) and gains no claim it never made. A key
    // that IS there is repaired to the legal shape: a fallback pair of two nulls is dropped (it says
    // nothing), a route choice that names a route this workspace no longer has is dropped, and junk
    // is dropped rather than carried into a control that would show a route that is not there.
    18: (payload) => {
        if (!payload || typeof payload !== 'object') return payload;
        if ('costAssumptions' in payload) {
            const clean = normalizeCostAssumptions(payload.costAssumptions);
            if (clean) payload.costAssumptions = clean;
            else delete payload.costAssumptions;
        }
        if ('activeRouteBySubview' in payload) {
            const clean = normalizeActiveRouteBySubview(payload.activeRouteBySubview, payload.operators);
            if (Object.keys(clean).length) payload.activeRouteBySubview = clean;
            else delete payload.activeRouteBySubview;
        }
        return payload;
    },
    // v19 -> v20: THE DEPARTMENT'S SHIFT RULE SET BECOMES SAVED DATA. The ten settings the engine has
    // been applying from its own defaults (600 max shift, the 12-hour opt-in, 270 continuous, 45
    // special break, 540 daily, 180 rest, lunch 240 / 30-120, second lunch 480) get a home in
    // `dutyRules`, so the planner can change them and find them again after a reload instead of the
    // panel printing a read-only table. ABSENT STAYS ABSENT: a payload with no `dutyRules` block comes
    // out of this step with none -- a workspace that never typed a rule must not claim figures nobody
    // entered, and hydration.js reads absent as "the engine's uncalibrated defaults".
    //
    // WHAT A v19 BLOCK GAINS AND LOSES. It GAINS all ten settings, written from
    // normalizeDutyRules() -> duties.normalizeRules(), so the values are the engine's own resolved
    // figures (clamped: 720 only with the opt-in, lunch inside 30-120) and never a raw copy of
    // whatever the payload held. It LOSES the four retired keys -- maxDutyMin, breakMin, breakAfterMin,
    // maxGapMin -- which v17-v19 carried for byte-shape stability while the engine already ignored
    // them. They are dropped here on purpose: a persisted key that no surface prints and no engine
    // reads is a key that lies about being a rule, and this is the one bump where changing the shape
    // is sanctioned. The stop lists, maxBlockMin and reliefStandMin survive unchanged.
    //
    // NO MODEL NUMBER MOVES: duties.js reads these settings through the same normalizeRules() it
    // already used, so a v19 payload whose block is empty (or absent) resolves to exactly the figures
    // the engine applied before the bump.
    19: (payload) => {
        if (!payload || typeof payload !== 'object') return payload;
        if (!('dutyRules' in payload)) return payload;
        const clean = normalizeDutyRules(payload.dutyRules, routeStopIdsIn(payload.operators));
        if (clean) payload.dutyRules = clean;
        else delete payload.dutyRules;
        return payload;
    },
    // v20 -> v21: THE BLOCK CAP AND THE RELIEF STAND ARE RETIRED. Three keys leave the duty block:
    // `maxBlockMin` (a block is the whole of a vehicle's day, so there is no cap to hit), `blockStops`
    // (a change of bus may only happen at a designated RELIEF stop, so a second stop list said two
    // things) and `reliefStandMin` (a change costs no minutes of its own; the stand it uses is the
    // timetable's own lunch, special break or rest between parts).
    //
    // The ten shift settings survive untouched, so a v20 workspace loads with EXACTLY the shift rules
    // it had, and loses the three keys that no longer mean anything. Keeping them would leave a
    // persisted rule the engine ignores, which is the one thing the panel must never print.
    //
    // NO MODEL NUMBER MOVES: maxBlockMin only ever ended a block early, and no demand, allocation,
    // capacity or level figure reads either stop list or the retired stand.
    20: (payload) => {
        if (!payload || typeof payload !== 'object') return payload;
        if (!('dutyRules' in payload)) return payload;
        const clean = normalizeDutyRules(payload.dutyRules, routeStopIdsIn(payload.operators));
        if (clean) payload.dutyRules = clean;
        else delete payload.dutyRules;
        return payload;
    },
    // v21 -> v22: A RUN MAY START AND END MID-ROUTE. A route may declare up to five BLOCK
    // BOUNDARIES (places where a bus enters or leaves service), and a timetable run carries the
    // boundary it starts at and the one it ends at. A boundary is not a relief stop and not an end
    // stop: those are duty concepts, and this step touches neither.
    //
    // ABSENT STAYS ABSENT. A route with no boundary list keeps none, so an old payload's operator
    // bytes are unchanged. A service whose starts/ends are all null stores empty lists, exactly the
    // shape the normaliser writes. Every stored id is filtered against the route's OWN stops: a
    // boundary on a stop this route no longer visits is a leftover, and a run starting there would
    // have no clock. An end upstream of its start is dropped to null (never a backwards run); the
    // UI and validateService say why, because a migration has no surface to explain on.
    //
    // NO MODEL NUMBER MOVES: a workspace that declares no boundary expands to the same departure
    // minutes, and every consumer treats an empty start/end list as the full route.
    21: (payload) => {
        if (!payload || typeof payload !== 'object') return payload;
        repairRouteBoundaries(payload.operators);
        return payload;
    },
    // v22 -> v23: split one boundary list into two independent sets. A v22 mark allowed both a run
    // start and a run end, so it becomes BOTH marks; a route that declared none gets the owner's
    // default (first stop starts service, last stop ends it). Empty routes stay empty.
    //
    // NO MODEL NUMBER MOVES: departures are not touched. What changes is where a generated run
    // enters and leaves service, which is the point of the feature.
    22: (payload) => {
        if (!payload || typeof payload !== 'object') return payload;
        splitRouteBoundaries(payload.operators);
        return payload;
    },
    // v23 -> v24: rest stops become a saved rule. The field is ADDITIVE and defaults to null,
    // which is the owner's default (every route's end stops). A workspace that never opened the
    // duty editor keeps null; an explicit list or per-route map is repaired by
    // normalizeDutyRules() on load. No timetable, block or duty number moves.
    23: (payload) => {
        if (!payload || typeof payload !== 'object') return payload;
        if (payload.dutyRules && typeof payload.dutyRules === 'object' && !Array.isArray(payload.dutyRules)
            && !('restStops' in payload.dutyRules)) {
            payload.dutyRules.restStops = null;
        }
        return payload;
    },
    // v24 -> v25: scenario mode is ADDITIVE. There is no old field to reshape: a v24 workspace has no
    // demand rate (reads as the 2.0 default) and no scenario base/registry (reads as "none"). The
    // repair below normalises a present block on every load path, so this step deliberately moves
    // nothing; the version bump exists because the payload may now carry fields an older build would
    // not understand. No model number moves.
    24: (payload) => payload,
    // v25 -> v26: Baseline is permanent and scenarios are read against it. No old field needs
    // reshaping; `blockVehicles`, Basic service fields and `scenarioStatsBase` are additive and
    // absent means "route default", "not Basic" and "no Baseline snapshot yet". This step exists so
    // a v25 payload can gain those fields without an older build misunderstanding them.
    25: (payload) => payload,
    // v26 -> v27: the shift planner's stand lengths are ADDITIVE, a per-route map inside
    // `dutyRules` (the v24 restStops precedent). A workspace that never touched the timeline keeps
    // an empty map, which is also what an absent key means. Nothing here reaches the engine: the duty
    // is still derived, and the stored lengths are painted beside it. No timetable or duty number
    // moves.
    26: (payload) => {
        if (!payload || typeof payload !== 'object') return payload;
        if (payload.dutyRules && typeof payload.dutyRules === 'object' && !Array.isArray(payload.dutyRules)
            && !('manualStands' in payload.dutyRules)) {
            payload.dutyRules.manualStands = {};
        }
        return payload;
    },
    // v27 -> v28: a stand length may also say WHAT the planner made it — a gap rest, a lunch or a
    // special break — because the timeline lets a planner add one of those where the engine placed
    // nothing. The length is unchanged; an entry that carries no kind keeps the engine's own, so
    // every v27 stand reads exactly as it did. No timetable, block or duty number moves.
    27: (payload) => {
        if (!payload || typeof payload !== 'object') return payload;
        const rules = payload.dutyRules;
        const map = rules && typeof rules === 'object' && !Array.isArray(rules) ? rules.manualStands : null;
        if (!map || typeof map !== 'object' || Array.isArray(map)) return payload;
        const kinds = new Set(['stand', 'rest', 'lunch', 'special']);
        for (const key of Object.keys(map)) {
            if (!Array.isArray(map[key])) { delete map[key]; continue; }
            const clean = [];
            for (const entry of map[key]) {
                if (!entry || typeof entry !== 'object') continue;
                const atMinute = Math.round(Number(entry.atMinute));
                const minutes = Math.round(Number(entry.minutes));
                if (!Number.isFinite(atMinute) || !Number.isFinite(minutes)) continue;
                const stand = {
                    atMinute,
                    minutes: Math.max(0, Math.min(240, minutes)),
                    stopId: typeof entry.stopId === 'string' ? entry.stopId : ''
                };
                if (kinds.has(entry.kind)) stand.kind = entry.kind;
                clean.push(stand);
            }
            clean.sort((a, b) => a.atMinute - b.atMinute);
            if (clean.length) map[key] = clean;
            else delete map[key];
        }
        return payload;
    },
    // v28 -> v29: a precise service may be written by its DUTIES, not only by its departure list.
    // `duties` (a list of runs) and `dutiesMode` are ADDITIVE, and the timetable is the union of the
    // run minutes when the mode is on. A day-type override may also say `noService: true` (a route
    // that does not run on that day). An old payload has none of these keys, so it loads unchanged
    // and keeps its departure list; the repair runs on every load path (repairServiceSpansFor) and is
    // where the flags are normalised. No departure minute, block or duty number moves for a payload
    // that never used the features.
    28: (payload) => payload,
    // v29 -> v30: optional Metro grouping inputs. They are ADDITIVE and purely presentational,
    // so an old payload loads unchanged and gets empty defaults in hydration; no model number moves.
    29: (payload) => payload
};

// Routes carry the operating model opt-in. Kept out of the version step so it also
// repairs a payload that is already at the current version (hand-edited import,
// interrupted write, a field dropped by a future exporter).
function normalizeRouteOperatingFields(payload) {
    const operators = payload && payload.operators;
    if (!operators || typeof operators !== 'object') return;
    for (const opKey of Object.keys(operators)) {
        const routes = operators[opKey] && operators[opKey].routes;
        if (!routes || typeof routes !== 'object') continue;
        for (const routeKey of Object.keys(routes)) {
            const route = routes[routeKey];
            if (!route || typeof route !== 'object') continue;

            if ('service' in route) {
                const normalised = normalizeRouteService(route.service);
                // Drop an empty service rather than persisting a null: an absent key is
                // what "no service described yet" looks like, and it keeps the payload
                // identical to an untouched workspace.
                if (normalised) route.service = normalised;
                else delete route.service;
            }
            if ('targetLevel' in route) {
                const level = normalizeTargetLevel(route.targetLevel);
                if (level == null) delete route.targetLevel;
                else route.targetLevel = level;
            }
            // v12: fare collection per route. Written for EVERY payload whatever its version (the
            // same unconditional-repair rule as the fields above), so a hand-edited import or a
            // payload from a future exporter still lands on a legal value.
            route.fareCollection = normalizeFareCollection(route.fareCollection);
        }
    }
    // v22: boundaries and run spans are route-relative, so their repair has to see the route. It
    // runs after the service is normalised, on every load path, and removes a boundary the route no
    // longer visits instead of letting a run start at a phantom stop.
    repairRouteBoundaries(operators);
}

export function migrateWorkspacePayload(parsed) {
    if (!parsed || typeof parsed !== 'object') return parsed;
    let version = Number(parsed.schemaVersion) || 1;
    while (version < SCHEMA_VERSION && PAYLOAD_MIGRATIONS[version]) {
        parsed = PAYLOAD_MIGRATIONS[version](parsed) || parsed;
        version += 1;
    }
    parsed.schemaVersion = Math.max(version, Number(parsed.schemaVersion) || 1);

    // Normalise UNCONDITIONALLY, not only on the version step. A payload already at the
    // current version can still arrive with a missing, partial or malformed field, and
    // the migration loop above never runs for it. An undefined divisor divides by
    // undefined and turns attraction into NaN; a malformed day type would break the
    // editors. Doing it here gives all load paths the guarantee instead of each call
    // site having to remember (this was a real bug in v6 — see the decision log).
    parsed.ghostPopScale = normalizeGhostPopScale(parsed.ghostPopScale);
    const model = normalizeOperatingModel(parsed);
    parsed.patterns = model.patterns;
    parsed.defaultPatternId = model.defaultPatternId;
    parsed.dayTypes = model.dayTypes;
    parsed.activeDayTypeId = model.activeDayTypeId;
    parsed.vehicleLibrary = model.vehicleLibrary;
    // v8: normalised unconditionally as well, for the same reason as everything above — a
    // payload already at the current version can still arrive with junk in this field.
    parsed.segmentTimes = normalizeSegmentTimes(parsed.segmentTimes);
    // v10: standing time is normalised unconditionally, for the same reason as everything above — a
    // payload already at the current version can still arrive with junk in a route's stopDwell.
    normalizeRouteStopDwell(parsed);
    normalizeRouteOperatingFields(parsed);
    // v15: repair a persisted deterrence block on every load path, but do NOT add one. An absent key
    // on an older payload is the signal "this workspace has no opinion", which is what keeps an old
    // workspace loading with exactly the session setting and the same numbers.
    if ('deterrence' in parsed) {
        const clean = normalizeDeterrence(parsed.deterrence);
        if (clean) parsed.deterrence = clean;
        else delete parsed.deterrence;
    }
    // v16: repair a present observations table on every load path, and DO NOT add one. A payload
    // without the key is a workspace that has never had a count typed into it, and it stays that way
    // on load so a v15 file is byte-identical after migration. `state.observations` (hydration.js)
    // reads absent as empty, which is why no model number changes either way.
    if ('observations' in parsed) {
        parsed.observations = normalizeObservations(parsed.observations);
    }
    // v17: the same rule one version later, for the same reason. A present duty-rules block is
    // repaired on EVERY load path (junk minutes, relief stops that are on no route, unknown fields);
    // an absent one stays absent, which hydration.js reads as `null` = "uncalibrated, use the engine's
    // defaults". Adding the key here would make an old workspace claim figures nobody entered.
    // From v20 the repair is also the SHAPE the workspace stores: the ten shift settings are written
    // from normalizeRules() (clamped, never raw) and the four retired keys are dropped, so a block a
    // future exporter hands in is re-read the same way a v19 one is.
    if ('dutyRules' in parsed) {
        const clean = normalizeDutyRules(parsed.dutyRules, routeStopIdsIn(parsed.operators));
        if (clean) parsed.dutyRules = clean;
        else delete parsed.dutyRules;
    }
    // v18: repair a present per-route pricing map on every load path, and DO NOT add one. Same rule as
    // the two above, for the same reason: a route nobody priced must stay unpriced (no 0 dropped in),
    // and a priced one must not lose its figures to a hand-edited import. An absent key is a
    // workspace that has never priced a route, and the cost column prints [not priced] for every row.
    if ('routePricing' in parsed) {
        const clean = normalizeRoutePricing(parsed.routePricing);
        if (Object.keys(clean).length) parsed.routePricing = clean;
        else delete parsed.routePricing;
    }
    // v19: the same repair-on-every-load-path rule as v16-v18, for the same reason. A present fallback
    // pair is repaired (a blank or illegal figure becomes null, a pair of nulls is dropped entirely);
    // an absent one stays absent, so an older workspace's cost inputs stay blank instead of acquiring
    // a figure nobody typed. The sub-view route map is repaired against this workspace's own routes,
    // because a remembered `opKey||routeKey` for a deleted route would open the tab on nothing.
    if ('costAssumptions' in parsed) {
        const clean = normalizeCostAssumptions(parsed.costAssumptions);
        if (clean) parsed.costAssumptions = clean;
        else delete parsed.costAssumptions;
    }
    if ('activeRouteBySubview' in parsed) {
        const clean = normalizeActiveRouteBySubview(parsed.activeRouteBySubview, parsed.operators);
        if (Object.keys(clean).length) parsed.activeRouteBySubview = clean;
        else delete parsed.activeRouteBySubview;
    }
    // v25: the demand rate and the scenario registry are repaired on every load path. ABSENT STAYS
    // ABSENT for the rate (no rate chosen = the wiring's own 2.0), and a base-less registry is
    // dropped rather than left for a switch to apply against a base nobody stored.
    if ('demandRate' in parsed) {
        const rate = Number(parsed.demandRate);
        if (Number.isFinite(rate) && rate > 0) parsed.demandRate = rate;
        else delete parsed.demandRate;
    }
    const scenarioBase = normalizeScenarioBase(parsed.scenarioBase);
    if (scenarioBase) {
        parsed.scenarioBase = scenarioBase;
        parsed.scenarios = normalizeScenarios(parsed.scenarios, scenarioBase);
        const bar = normalizeScenarioBar(parsed.scenarioBar, parsed.scenarios, scenarioBase);
        if (bar) parsed.scenarioBar = bar;
        else delete parsed.scenarioBar;
        const stats = normalizeScenarioStatsBase(parsed.scenarioStatsBase);
        if (stats) parsed.scenarioStatsBase = stats;
        else delete parsed.scenarioStatsBase;
    } else {
        delete parsed.scenarioBase;
        delete parsed.scenarios;
        delete parsed.scenarioBar;
        delete parsed.scenarioStatsBase;
    }
    return parsed;
}

/**
 * Every stop id any route in the workspace visits.
 *
 * A relief stop is a place a bus actually stands, so a rule that names a stop no route serves can
 * only be a typo or a leftover from a deleted route. The normaliser keeps the ids in this set and
 * drops the rest, which is what makes "relief stops only ids that exist on the route(s)" true of
 * every payload that comes through here — old, imported, hand-edited or freshly saved.
 *
 * Reads `stopRefs`, which is the stored shape by the time a payload can have a relief list at all: duty
 * rules arrived in v17, and hydration.js converts a legacy `stopIds` list after the migration runs.
 */
export function routeStopIdsIn(operators) {
    const ids = new Set();
    for (const opKey of Object.keys((operators && typeof operators === 'object') ? operators : {})) {
        const routes = operators[opKey] && operators[opKey].routes;
        if (!routes || typeof routes !== 'object') continue;
        for (const routeKey of Object.keys(routes)) {
            const refs = routes[routeKey] && routes[routeKey].stopRefs;
            if (!Array.isArray(refs)) continue;
            for (const ref of refs) {
                if (ref && ref.id) ids.add(String(ref.id));
            }
        }
    }
    return ids;
}

/**
 * One boundary set, repaired to the persisted shape: present stop ids, no duplicates, at most five,
 * in the order the planner declared them. First and last are ordinary candidates now: they are
 * default marks on a new route, and the planner may untick either when another boundary remains.
 * `null` when the key is absent, so an older payload does not gain an empty list.
 */
export function normalizeRouteBoundaries(route, kind = 'start') {
    const key = kind === 'end' ? 'endBoundaries' : 'startBoundaries';
    if (!route || typeof route !== 'object' || !Array.isArray(route[key])) return null;
    const cap = kind === 'end' ? MAX_END_BOUNDARIES : MAX_START_BOUNDARIES;
    const refs = Array.isArray(route.stopRefs) ? route.stopRefs : [];
    const present = new Set();
    for (const ref of refs) if (ref && ref.id) present.add(String(ref.id));
    const out = [];
    const seen = new Set();
    for (const raw of route[key]) {
        const id = typeof raw === 'string' ? raw.trim() : String(raw == null ? '' : raw).trim();
        if (!id || !present.has(id) || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
        if (out.length >= cap) break;
    }
    return out;
}

// v22 -> v23: one list becomes two. An old mark allowed both movements, so it is copied to BOTH
// sets; no old mark at all becomes the owner's default (first/last stop). The old key is removed,
// never written again.
export function splitRouteBoundaries(operators) {
    if (!operators || typeof operators !== 'object') return;
    for (const opKey of Object.keys(operators)) {
        const routes = operators[opKey] && operators[opKey].routes;
        if (!routes || typeof routes !== 'object') continue;
        for (const routeKey of Object.keys(routes)) {
            const route = routes[routeKey];
            if (!route || typeof route !== 'object') continue;
            const refs = (Array.isArray(route.stopRefs) ? route.stopRefs : []).filter(ref => ref && ref.id);
            const old = Array.isArray(route.blockBoundaries) ? route.blockBoundaries : null;
            const oldClean = old ? normalizeBoundaryIds(old, refs, Math.max(MAX_START_BOUNDARIES, MAX_END_BOUNDARIES)) : null;
            const firstId = refs.length ? String(refs[0].id) : null;
            const lastId = refs.length ? String(refs[refs.length - 1].id) : null;
            if (!Array.isArray(route.startBoundaries)) {
                const start = oldClean && oldClean.length ? oldClean : (firstId ? [firstId] : []);
                if (start.length) route.startBoundaries = start;
            }
            if (!Array.isArray(route.endBoundaries)) {
                const end = oldClean && oldClean.length ? oldClean : (lastId ? [lastId] : []);
                if (end.length) route.endBoundaries = end;
            }
            delete route.blockBoundaries;
            repairServiceSpansFor(route);
        }
    }
}

function normalizeBoundaryIds(list, refs, cap) {
    const present = new Set();
    for (const ref of refs) if (ref && ref.id) present.add(String(ref.id));
    const out = [];
    const seen = new Set();
    for (const raw of list) {
        const id = typeof raw === 'string' ? raw.trim() : String(raw == null ? '' : raw).trim();
        if (!id || !present.has(id) || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
        if (out.length >= cap) break;
    }
    return out;
}

// Repair a timetable run's start/end against the route that owns it. The arrays are parallel to
// departures; a value that is not an end stop, a declared boundary, or the route's own first/last
// stop becomes null, and an end at or upstream of its start is dropped to null. Nothing here invents
// a number.
function repairServiceSpans(route, spec) {
    if (!spec || typeof spec !== 'object') return;
    if (spec.mode !== 'timetable') {
        spec.departureStarts = [];
        spec.departureEnds = [];
        return;
    }
    const refs = (Array.isArray(route.stopRefs) ? route.stopRefs : []).filter(ref => ref && ref.id);
    const ids = refs.map(ref => String(ref.id));
    if (!ids.length) return;
    const position = new Map();
    ids.forEach((id, index) => { if (!position.has(id)) position.set(id, index); });
    const starts = new Set(Array.isArray(route.startBoundaries) ? route.startBoundaries.map(String) : []);
    const ends = new Set(Array.isArray(route.endBoundaries) ? route.endBoundaries.map(String) : []);
    // End stops are turn-around points, so a timetable run may start or end there even without a
    // boundary mark. A boundary adds the garage movements; it does not remove the turn-around.
    const endStops = new Set(refs.filter(ref => ref.isEndStop).map(ref => String(ref.id)));
    const first = ids[0];
    const last = ids[ids.length - 1];
    const departures = Array.isArray(spec.departures) ? spec.departures : [];
    const rawStarts = Array.isArray(spec.departureStarts) ? spec.departureStarts : [];
    const rawEnds = Array.isArray(spec.departureEnds) ? spec.departureEnds : [];
    const cleanStarts = [];
    const cleanEnds = [];
    for (let i = 0; i < departures.length; i++) {
        const rawStart = typeof rawStarts[i] === 'string' ? rawStarts[i].trim() : null;
        const rawEnd = typeof rawEnds[i] === 'string' ? rawEnds[i].trim() : null;
        let start = rawStart && position.has(rawStart) && (rawStart === first || endStops.has(rawStart) || starts.has(rawStart)) ? rawStart : null;
        let end = rawEnd && position.has(rawEnd) && (rawEnd === last || endStops.has(rawEnd) || ends.has(rawEnd)) ? rawEnd : null;
        if (start && end && ids.lastIndexOf(end) <= position.get(start)) end = null;
        cleanStarts.push(start);
        cleanEnds.push(end);
    }
    if (cleanStarts.some(Boolean) || cleanEnds.some(Boolean)) {
        spec.departureStarts = cleanStarts;
        spec.departureEnds = cleanEnds;
    } else {
        spec.departureStarts = [];
        spec.departureEnds = [];
    }
}

// The manual duties of a PRECISE service (schema 29). A service whose timetable is written by its
// duties carries `duties` and `dutiesMode: true`; every other service must carry neither, because an
// absent pair is exactly how every workspace saved before v29 reads. The array is normalised (runs
// clamped, deduped, sorted) and the departure list is derived from it by normalizeService, so a load
// cannot leave the two views disagreeing.
function repairServiceDuties(spec) {
    if (!spec || typeof spec !== 'object') return;
    // "No service on this day" is a legal day-type override (weekend routes). It is the only flag
    // that may stand without a timetable, and it excludes duties: a day with no service has no runs.
    if (spec.noService !== true) delete spec.noService;
    if (spec.noService === true) {
        delete spec.duties;
        delete spec.dutiesMode;
        return;
    }
    if (spec.mode !== 'timetable' || spec.dutiesMode !== true) {
        delete spec.duties;
        delete spec.dutiesMode;
        return;
    }
    spec.duties = normalizeManualDuties(spec.duties);
    spec.dutiesMode = true;
}

function repairServiceSpansFor(route) {
    if (!route || !('service' in route)) return;
    const normalised = normalizeRouteService(route.service);
    if (!normalised) { delete route.service; return; }
    repairServiceSpans(route, normalised.base);
    repairServiceDuties(normalised.base);
    for (const id of Object.keys(normalised.byDayType)) {
        repairServiceSpans(route, normalised.byDayType[id]);
        repairServiceDuties(normalised.byDayType[id]);
    }
    route.service = normalised;
}

/**
 * Repair every route's boundary list and every timetable run's start/end against its own route.
 * Runs on EVERY load path (not only the version step), so a hand-edited import or a payload from a
 * future exporter cannot carry a boundary this route does not visit. Absent keys stay absent.
 */
export function repairRouteBoundaries(operators) {
    if (!operators || typeof operators !== 'object') return;
    for (const opKey of Object.keys(operators)) {
        const routes = operators[opKey] && operators[opKey].routes;
        if (!routes || typeof routes !== 'object') continue;
        for (const routeKey of Object.keys(routes)) {
            const route = routes[routeKey];
            if (!route || typeof route !== 'object') continue;
            // A v22 payload that skipped the version step (already stamped 23 by hand) still has one
            // list. Split it here rather than dropping marks on the floor.
            if (Array.isArray(route.blockBoundaries) && !Array.isArray(route.startBoundaries) && !Array.isArray(route.endBoundaries)) {
                splitRouteBoundaries({ one: { routes: { route } } });
                continue;
            }
            const starts = normalizeRouteBoundaries(route, 'start');
            const ends = normalizeRouteBoundaries(route, 'end');
            if (starts) route.startBoundaries = starts;
            if (ends) route.endBoundaries = ends;
            // An absent pair on a route with at least two stops gets the owner's default. An EMPTY
            // array is a planner's choice (every mark unticked) and is never refilled.
            const refs = (Array.isArray(route.stopRefs) ? route.stopRefs : []).filter(ref => ref && ref.id);
            if (!Array.isArray(route.startBoundaries) && refs.length >= 2) route.startBoundaries = [String(refs[0].id)];
            if (!Array.isArray(route.endBoundaries) && refs.length >= 2) route.endBoundaries = [String(refs[refs.length - 1].id)];
            delete route.blockBoundaries;
            repairServiceSpansFor(route);
        }
    }
}

/**
 * The persisted duty-rules block, normalised. `null` when there is no block at all.
 *
 *     normalizeDutyRules(state.dutyRules, routeStopIdsIn(state.operators))
 *     -> { maxShiftMin, allow12hUrban, maxContinuousDrivingMin, specialBreakMin,
 *          maxDailyDrivingMin, maxRestBetweenPartsMin, lunchThresholdMin, lunchMinMin,
 *          lunchMaxMin, secondLunchAfterMin, reliefStops } | null
 *
 * THE SHAPE v21 STORES, in one place. The ten shift settings come first, in the engine's own reading
 * order (DUTY_RULE_SETTINGS), then the relief stops. Every one of them is APPLIED by duties.js, and
 * every value is the engine's resolved figure rather than a second copy of what a form held: an out-of-range ask is
 * clamped by normalizeRules() (720 only with the opt-in, lunch inside 30-120 with min <= max) or
 * repaired to the default, so a limit the engine would refuse cannot be persisted, and a persisted
 * limit is applied exactly as saved.
 *
 * RETIRED KEYS ARE NOT STORED. `maxDutyMin`, `breakMin`, `breakAfterMin` and `maxGapMin` were carried
 * through v17-v19 for byte-shape stability while the engine already ignored them. They are dropped
 * from v20 on: the panel prints only applied settings, and a stored key nobody prints is a key a
 * reader has to guess about. Behaviour stays identical because nothing ever read them. Schema 21
 * retires three more the same way — `maxBlockMin` (a block has no time cap), `blockStops` (a change
 * needs a designated relief stop, so a second stop list said two things) and `reliefStandMin` (a
 * 10-min placeholder, never a minute a change costs) — so a v20 payload loads with its ten shift
 * rules and without them.
 *
 * On top of that this drops the one field 2.5.0 does not persist (`turnaroundMin`, which is a
 * route-level standing time, not a rule) and every stop id that exists on no route. Absent
 * (`null`), not-a-block and an unusable block are all `null`: the differences between them are
 * invisible to a reader — all three mean "no figures typed yet, use the engine's uncalibrated
 * defaults" — and inventing a block would make an old workspace claim rules.
 */
function restStopsForSave(raw, known) {
    if (raw === null || raw === undefined) return null;
    if (Array.isArray(raw)) return raw.filter(known);
    if (typeof raw !== 'object') return null;
    const out = {};
    for (const key of Object.keys(raw)) {
        if (Array.isArray(raw[key])) out[String(key)] = raw[key].filter(known);
    }
    return out;
}

export function normalizeDutyRules(raw, allowedStopIds = null) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rules = normalizeRules(raw);
    const known = (id) => !allowedStopIds || allowedStopIds.has(String(id));
    const reliefStops = rules.reliefStops.filter(known);
    // The shape v20 stores, in the engine's reading order. Nothing here is raw: each value is what
    // normalizeRules() resolved, so the block a workspace saves and the rules the engine applies are
    // the same function's output.
    return {
        // 1. THE TEN SHIFT SETTINGS (v20). They are saved BECAUSE the engine applies them: the panel
        //    prints the resolved value, not a second copy kept beside the rule.
        maxShiftMin: rules.maxShiftMin,
        allow12hUrban: rules.allow12hUrban,
        maxContinuousDrivingMin: rules.maxContinuousDrivingMin,
        shiftToleranceMin: rules.shiftToleranceMin,
        specialBreakMin: rules.specialBreakMin,
        maxDailyDrivingMin: rules.maxDailyDrivingMin,
        maxRestBetweenPartsMin: rules.maxRestBetweenPartsMin,
        lunchThresholdMin: rules.lunchThresholdMin,
        lunchMinMin: rules.lunchMinMin,
        lunchMaxMin: rules.lunchMaxMin,
        secondLunchAfterMin: rules.secondLunchAfterMin,
        // 2. The relief stops: where a change of driver may happen. Filtered to stops that exist on
        //    some route, and the ONLY stop list a duty has (schema 21).
        reliefStops,
        // 3. The rest stops (schema 24): where a split shift may take its off-duty rest. `null` is
        //    the owner's default (the end stops of each route); an array is a legacy flat list; a
        //    per-route map keeps each route's own list, including an explicit empty one.
        restStops: restStopsForSave(rules.restStops, known),
        // 4. The SHIFT PLANNER's stand lengths (schema 27, kinds since 28). A per-route map of
        //    { atMinute, minutes, stopId, kind? } — the planner's own lengths for the stands the engine
        //    places, and any stand inserted where the runs leave no gap. They are stored BESIDE the
        //    engine's plan, not folded into it: `dutyReport()` still derives the duty from the
        //    timetable, and the timeline paints the two apart.
        manualStands: manualStandsForSave(raw.manualStands)
        // RETIRED, NOT WRITTEN (schema 20): maxDutyMin, breakMin, breakAfterMin, maxGapMin. v17-v19
        // carried them for byte-shape stability while duties.js already ignored them; the panel
        // prints no row for any of them, so a stored key would be a field that lies about being a
        // rule. The engine still tolerates them in a raw block (normalizeRules) - it just never
        // receives one from a saved workspace.
        // RETIRED, NOT WRITTEN (schema 21): maxBlockMin, blockStops, reliefStandMin. A block has no
        // time cap, a driver change needs a designated relief stop, and a change costs no minutes of
        // its own, so none of the three is a rule. A v20 payload loses them here and keeps its ten
        // shift settings untouched.
    };
}

/**
 * The persisted per-route pricing map, normalised.
 *
 *     normalizeRoutePricing(raw) -> { "opKey||routeKey": { costPerVehicleKm?, farePerPassenger? } }
 *
 * A route with no entry is UNPRICED, and an entry is only kept when it actually carries a usable
 * figure: `costPerVehicleKm` must be finite and > 0 (a rate of nothing makes "recovery = revenue ÷
 * cost" divide by zero), `farePerPassenger` must be finite and >= 0 (a free route is a decision, so
 * 0 is a real price and must not be dropped). An empty entry is dropped entirely rather than stored
 * as `{}`, so "has an entry" keeps meaning "the planner priced this route". Unknown fields are
 * dropped: cost and recovery are DERIVED, and a stored derived figure would go stale the moment the
 * bus-km or the ridership moved.
 *
 * Keys must name a route (two non-empty parts); a key that cannot is junk from a hand-edit, and it is
 * dropped instead of being carried into the table where it would show up in no row.
 */
export function normalizeRoutePricing(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const key of Object.keys(raw)) {
        const parts = String(key).split('||');
        if (parts.length !== 2 || !parts[0] || !parts[1]) continue;
        const entry = raw[key];
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const clean = {};
        const rate = Number(entry.costPerVehicleKm);
        if (entry.costPerVehicleKm !== null && entry.costPerVehicleKm !== undefined && entry.costPerVehicleKm !== ''
            && Number.isFinite(rate) && rate > 0) {
            clean.costPerVehicleKm = rate;
        }
        const fare = Number(entry.farePerPassenger);
        if (entry.farePerPassenger !== null && entry.farePerPassenger !== undefined && entry.farePerPassenger !== ''
            && Number.isFinite(fare) && fare >= 0) {
            clean.farePerPassenger = fare;
        }
        if (Object.keys(clean).length) out[key] = clean;
    }
    return out;
}
// The four Routes sub-views whose route choice v19 remembers. Kept here rather than imported from
// tabs.js so the pure migration layer stays DOM-free; a page check asserts the two lists agree.
export const ROUTE_SUBVIEWS = Object.freeze(['capacity', 'segment', 'service', 'shifts']);

/**
 * The persisted cost-ASSUMPTION pair, normalised, or `null` when it says nothing.
 *
 *     normalizeCostAssumptions(raw) -> { costPerVehicleKm: number|null, farePerPassenger: number|null }
 *
 * A rate must be finite and > 0; a fare finite and >= 0 (a free service is a legal fare, 0 is not a
 * blank). An illegal or blank figure stays `null` rather than 0, because 0 is a decision and a blank
 * is not — that is the difference the whole cost column rests on. When BOTH are null the pair says
 * nothing, so it is dropped instead of stored as `{null, null}`.
 */
export function normalizeCostAssumptions(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const number = (value, min, strict) => {
        if (value === null || value === undefined || value === '') return null;
        const n = Number(value);
        if (!Number.isFinite(n)) return null;
        if (strict ? !(n > min) : !(n >= min)) return null;
        return n;
    };
    const costPerVehicleKm = number(raw.costPerVehicleKm, 0, true);
    const farePerPassenger = number(raw.farePerPassenger, 0, false);
    if (costPerVehicleKm === null && farePerPassenger === null) return null;
    return { costPerVehicleKm, farePerPassenger };
}

/**
 * The remembered route per Routes sub-view, normalised.
 *
 *     normalizeActiveRouteBySubview(raw, operators) -> { capacity: 'op||route', ... }
 *
 * A value is kept only when its sub-view is one of ROUTE_SUBVIEWS and its `opKey||routeKey` names a
 * route this workspace actually has. A remembered choice for a deleted route would open a tab on
 * nothing, so it is dropped and the sub-view falls back to the map's active route. VIEW STATE ONLY:
 * it feeds no model function and therefore cannot move a number.
 */
export function normalizeActiveRouteBySubview(raw, operators) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    const ops = (operators && typeof operators === 'object') ? operators : {};
    for (const subview of ROUTE_SUBVIEWS) {
        const value = raw[subview];
        if (typeof value !== 'string') continue;
        const parts = value.split('||');
        if (parts.length !== 2 || !parts[0] || !parts[1]) continue;
        const routes = ops[parts[0]] && ops[parts[0]].routes;
        if (!routes || !routes[parts[1]]) continue;
        out[subview] = value;
    }
    return out;
}

// Carry v9's per-route { start, end } onto the route's own end stops. The old pair meant "at the
// first end" and "at the far end", which are the first and last marked end stops of the stop list.
// A route with a single end stop takes the first figure; a route with none (a circular route) keeps
// nothing, because it has nowhere to stand.
function migrateLayoversToStopDwell(payload) {
    const layovers = payload.layovers || {};
    for (const routeKey of Object.keys(layovers)) {
        const pair = layovers[routeKey];
        if (!pair || typeof pair !== 'object') continue;
        const [opKey, name] = String(routeKey).split('||');
        const route = payload.operators && payload.operators[opKey] && payload.operators[opKey].routes
            ? payload.operators[opKey].routes[name]
            : null;
        if (!route) continue;
        // Every end stop, in travel order — one field each, as the owner specified.
        const endStops = endStopIds(route);
        if (!endStops.length) continue;
        const next = { ...(route.stopDwell || {}) };
        // The old pair meant "at the near end" and "at the far end". Both have a home: the near end
        // is the stop the run starts from, which the vehicle reaches again on its way back, and the
        // far end is the last end stop of the list.
        const near = Number(pair.start);
        const far = Number(pair.end);
        if (Number.isFinite(near)) next[endStops[0]] = near;
        if (endStops.length > 1 && Number.isFinite(far)) next[endStops[endStops.length - 1]] = far;
        else if (endStops.length === 1 && Number.isFinite(far) && !Number.isFinite(near)) next[endStops[0]] = far;
        route.stopDwell = normalizeStopDwell(next);
        if (!Object.keys(route.stopDwell).length) delete route.stopDwell;
    }
}

// Every route's standing time, on every load path. Runs for a payload already at the current
// version too, because junk does not need a version number to arrive.
function normalizeRouteStopDwell(payload) {
    for (const opKey of Object.keys((payload && payload.operators) || {})) {
        const routes = payload.operators[opKey].routes || {};
        for (const routeKey of Object.keys(routes)) {
            const route = routes[routeKey];
            if (!route || typeof route !== 'object') continue;
            if (route.stopDwell == null) continue;
            const clean = normalizeStopDwell(route.stopDwell);
            if (Object.keys(clean).length) route.stopDwell = clean;
            else delete route.stopDwell;
        }
    }
}

// The planner's stand lengths, per route. Empty means "never touched", and an absent route key is
// the same thing — so a workspace that never opened the timeline saves no extra bytes.
const MANUAL_STAND_KINDS = new Set(['stand', 'rest', 'lunch', 'special']);

function manualStandsForSave(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const key of Object.keys(raw)) {
        const list = Array.isArray(raw[key]) ? raw[key] : [];
        // One answer per minute, and the LATER one wins: that is what the panel's own writer does when
        // a length is changed, so a hand-edited import cannot mean something the panel could not.
        const byMinute = new Map();
        for (const entry of list) {
            if (!entry || typeof entry !== 'object') continue;
            const atMinute = Math.round(Number(entry.atMinute));
            if (!Number.isFinite(atMinute) || atMinute < 0 || atMinute > 1440) continue;
            // 0 minutes is how the panel records "take this stand out": it is stored, not dropped,
            // so a removed stand stays removed across a reload instead of coming back from the plan.
            const minutes = Math.round(Number(entry.minutes));
            if (!Number.isFinite(minutes) || minutes < 0 || minutes > 240) continue;
            // The stop is a note, not an anchor: a stand is placed by its MINUTE (that is what the bar
            // matches on), so a stop the route no longer visits must not cost the planner the length
            // they set. `known` is deliberately not applied here, unlike the relief and rest stops,
            // whose whole meaning is being a stop.
            const stopId = typeof entry.stopId === 'string' ? entry.stopId.trim() : '';
            const clean = { atMinute, minutes, stopId };
            // schema 28: WHAT the planner made this stand (a gap rest, a lunch, a special break).
            // Absent means "keep the engine's own kind", which is how every v27 stand reads.
            if (MANUAL_STAND_KINDS.has(entry.kind)) clean.kind = entry.kind;
            byMinute.set(atMinute, clean);
        }
        const clean = [...byMinute.values()].sort((a, b) => a.atMinute - b.atMinute);
        if (clean.length) out[String(key)] = clean;
    }
    return out;
}

// Exposed for the harness so it can assert the version history has no holes.
export function migrationVersions() {
    return Object.keys(PAYLOAD_MIGRATIONS).map(Number).sort((a, b) => a - b);
}
