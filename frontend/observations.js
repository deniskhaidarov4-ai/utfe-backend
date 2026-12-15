// observations.js — the department's observed loads, and nothing else.
//
// 2.4.4a. Until now the department's own counts of how full a bus was existed only in a
// spreadsheet: the model could project a level (demandLevels.assessLoad) but there was nowhere to
// put a level somebody had actually WATCHED, so "does the model agree with the street" could not be
// asked at all. This module gives those counts a home and the rules they must obey.
//
// DELIBERATELY INERT. Nothing in the demand chain, the allocation, capacity or the level projection
// reads this module. With an empty table no number anywhere moves — that is the acceptance gate for
// the schema bump (v15 -> v16), and it is why `observations` is not in any cache key.
//
// THE PERSISTED SHAPE is a map keyed `opKey||routeKey||legIndex||stopId||departureMin`:
//
//     "op||39||0||stop_12||435": { level: 4, passUp: false, boardings: 37, alightings: 12,
//                                 provenance: "observed" }
//     "op||39||0||stop_12||450": { level: null, passUp: true, provenance: "observed" }
//
//   - the KEY carries the identity, so two rows can never disagree about which stop/departure they
//     describe, and a row is its own dedupe key (observing the same bus twice REPLACES, never adds);
//   - `5+` is `{ level: null, passUp: true }` — NEVER level 5. "5+" is not a point on the scale, it
//     is the separate fact that people were left at the stop (demandLevels.PASS_UP_LABEL). Storing it
//     as 5 would make the level agreement claim the bus was exactly full and nobody was refused;
//   - `boardings`/`alightings` are optional non-negative whole passengers. Absent means "not
//     counted", never "zero": a zero beside an uncounted stop would look like a measurement;
//   - `provenance` is always `"observed"`. A model figure that ends up in this table would be
//     indistinguishable from a real count, so there is exactly one legal value.
//
// ABSENT MEANS EMPTY. A payload with no `observations` key loads as an empty table and is NOT
// rewritten by the migration, so a v15 workspace stays byte-identical on load. Every save from v16
// on writes the key (empty for a new/blank workspace), so the field's presence never has to be
// guessed at twice.
//
// LEVEL 5 IS STILL A LEGAL LEVEL. The scale is 1..5 and the model itself produces level 5 for a bus
// at capacity with nobody refused (demandLevels.assessLoad). What is forbidden is storing the
// department's `5+` AS level 5; a row that says passUp normalises to `level: null`.
//
// Pure data arithmetic. No allocation, no demand, no DOM, no state import — the editor and the
// migration are the only callers, and both can be tested without a map.

import { LEVEL_MIN, LEVEL_MAX, PASS_UP_LABEL } from './demandLevels.js';
import { expandDepartures, runsServingStop } from './serviceSchedule.js';
import { MINUTES_PER_DAY, minutesToTime } from './demandProfiles.js';

// The separator the persisted key uses. Same `||` as route/segment keys elsewhere, so a route key
// that contains it cannot exist — which is what lets listObservations() read identity from the key.
export const OBSERVATION_SEPARATOR = '||';
export const OBSERVATION_PROVENANCE = 'observed';
export const OBSERVATION_FIELDS = ['opKey', 'routeKey', 'legIndex', 'stopId', 'departureMin'];

function refuse(reason) { return { ok: false, reason }; }

function textField(value) {
    if (value === null || value === undefined) return '';
    return typeof value === 'string' ? value.trim() : String(value).trim();
}

// A whole number, or null. Booleans are NOT numbers here ("true" is not 1 passenger), and neither is
// a fractional number or a numeric string like "12abc". `''`/null/undefined mean "not given".
function wholeNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'boolean') return null;
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) && Number.isInteger(n) ? n : null;
}

// `5+` is a FACT, not a level: it normalises to `{ level: null, passUp: true }` and is never 5.
function levelField(row) {
    const label = textField(row.level).replace(/\s+/g, ' ');
    if (row.passUp === true || label === PASS_UP_LABEL || label === '5 +') {
        return { level: null, passUp: true };
    }
    const n = wholeNumber(row.level);
    if (n === null || n < LEVEL_MIN || n > LEVEL_MAX) return null;
    return { level: n, passUp: false };
}

/**
 * The persisted key for one observation.
 *
 *     observationKey('op', '39', 0, 'stop_12', 435)  // "op||39||0||stop_12||435"
 *     observationKey({ opKey, routeKey, legIndex, stopId, departureMin })  // the same string
 */
export function observationKey(opKeyOrRow, routeKey, legIndex, stopId, departureMin) {
    const row = (opKeyOrRow && typeof opKeyOrRow === 'object')
        ? opKeyOrRow
        : { opKey: opKeyOrRow, routeKey, legIndex, stopId, departureMin };
    return [
        textField(row.opKey),
        textField(row.routeKey),
        wholeNumber(row.legIndex),
        textField(row.stopId),
        wholeNumber(row.departureMin)
    ].join(OBSERVATION_SEPARATOR);
}

/** The identity a persisted key carries, or null when the key is not an observation key. */
export function parseObservationKey(key) {
    if (typeof key !== 'string') return null;
    const parts = key.split(OBSERVATION_SEPARATOR);
    if (parts.length !== 5) return null;
    const [opKey, routeKey, rawLeg, stopId, rawDeparture] = parts;
    if (!opKey || !routeKey || !stopId) return null;
    const legIndex = wholeNumber(rawLeg);
    const departureMin = wholeNumber(rawDeparture);
    if (legIndex === null || legIndex < 0) return null;
    if (departureMin === null || departureMin < 0 || departureMin > MINUTES_PER_DAY) return null;
    return { opKey, routeKey, legIndex, stopId, departureMin };
}

/**
 * Inspect one row WITHOUT the route/service cross-checks, and say exactly what is wrong.
 *
 * The identity may arrive as fields (the editor's form) or in `row.key` (the persisted map entry,
 * whose value fields are the whole row). A row where both are present is read from the key: the key
 * is what the table is stored under, so it is what the row means.
 *
 * Returns `{ ok: true, value }` with the canonical row (identity + level/passUp + optional counts +
 * provenance) or `{ ok: false, reason }` with a sentence a planner can act on.
 */
export function inspectObservation(row) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
        return refuse(`an observation must be a row of fields, not ${row === null ? 'nothing' : typeof row}`);
    }

    let identity = {
        opKey: textField(row.opKey),
        routeKey: textField(row.routeKey),
        legIndex: wholeNumber(row.legIndex),
        stopId: textField(row.stopId),
        departureMin: wholeNumber(row.departureMin)
    };
    // A departure typed as a clock ("07:15") is accepted too: the time input produces one.
    if (identity.departureMin === null && typeof row.departureMin === 'string' && row.departureMin.includes(':')) {
        const [h, m] = row.departureMin.split(':').map(Number);
        if (Number.isInteger(h) && Number.isInteger(m) && m >= 0 && m < 60) identity.departureMin = h * 60 + m;
    }

    const keyed = parseObservationKey(row.key);
    if (keyed) identity = keyed;
    else if (typeof row.key === 'string' && row.key) {
        return refuse(`"${row.key}" is not an observation key (expected op||route||leg||stop||departure)`);
    }

    if (!identity.opKey) return refuse('an observation needs the operator that runs the route');
    if (!identity.routeKey) return refuse('an observation needs the route it was seen on');
    if (!identity.stopId) return refuse('an observation needs the stop it was seen at');
    if (identity.legIndex === null || identity.legIndex < 0) {
        return refuse('the leg must be a whole number of 0 or more');
    }
    if (identity.departureMin === null) {
        return refuse('the departure must be a whole minute of the day, e.g. 07:15');
    }
    if (identity.departureMin < 0 || identity.departureMin > MINUTES_PER_DAY) {
        return refuse(`the departure ${minutesToTime(identity.departureMin)} is outside the day (00:00–24:00)`);
    }

    const level = levelField(row);
    if (!level) {
        return refuse(`level must be ${LEVEL_MIN}–${LEVEL_MAX}, or ${PASS_UP_LABEL} when people were left at the stop`);
    }

    const counts = {};
    for (const field of ['boardings', 'alightings']) {
        const raw = row[field];
        if (raw === undefined || raw === null || raw === '') continue;   // not given is not zero
        const n = wholeNumber(raw);
        if (n === null || n < 0) {
            return refuse(`${field} must be a whole number of passengers (0 or more), or left empty`);
        }
        counts[field] = n;
    }

    return {
        ok: true,
        value: {
            key: observationKey(identity),
            ...identity,
            level: level.level,
            passUp: level.passUp,
            ...counts,
            provenance: OBSERVATION_PROVENANCE
        }
    };
}

/** The canonical row, or null when it is not a legal observation. */
export function normalizeObservation(row) {
    const inspected = inspectObservation(row);
    return inspected.ok ? inspected.value : null;
}

/**
 * The persisted form of one observation: the value fields only, because the key already says which
 * stop and which departure this is. Returns null for a row that is not legal.
 */
export function persistObservation(row) {
    const value = normalizeObservation(row);
    if (!value) return null;
    const out = { level: value.level, passUp: value.passUp };
    if (value.boardings !== undefined) out.boardings = value.boardings;
    if (value.alightings !== undefined) out.alightings = value.alightings;
    out.provenance = OBSERVATION_PROVENANCE;
    return out;
}

/**
 * A whole observations map, repaired. Illegal rows are DROPPED (a migration cannot ask a question),
 * which is why the editor uses validateObservation() instead: silently losing a count somebody typed
 * would be the worst possible outcome of a save.
 *
 * Absent/invalid input is an empty table, never a fabricated key, so `normalizeObservations(undefined)`
 * is `{}` and a payload without the field stays without it (the migration only calls this when the
 * key is present).
 */
export function normalizeObservations(map) {
    const out = {};
    if (!map || typeof map !== 'object' || Array.isArray(map)) return out;
    for (const key of Object.keys(map)) {
        const entry = map[key];
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const identity = parseObservationKey(key);
        if (!identity) continue;                       // a key we cannot read is not an observation
        const persisted = persistObservation({ ...entry, ...identity });
        if (!persisted) continue;                      // an illegal level or count cannot be repaired
        out[observationKey(identity)] = persisted;     // the key is rebuilt canonically
    }
    return out;
}

/**
 * Add (or replace) one observation. PURE: `observations` is never mutated, because an editor's draft
 * has to be abandoned on Cancel without a trace.
 *
 * Returns `{ ok: true, key, observations }` with a new map, or `{ ok: false, reason }`.
 * Note the replace-not-add rule: the key is the identity, so re-observing the same departure at the
 * same stop REPLACES the previous count instead of doubling the table.
 */
export function addObservation(observations, row) {
    const inspected = inspectObservation(row);
    if (!inspected.ok) return inspected;
    const next = { ...(observations && typeof observations === 'object' ? observations : {}) };
    next[inspected.value.key] = persistObservation(inspected.value);
    return { ok: true, key: inspected.value.key, observations: next };
}

/** Remove one observation by key. PURE, like addObservation(). */
export function removeObservation(observations, key) {
    const next = { ...(observations && typeof observations === 'object' ? observations : {}) };
    const removed = Object.prototype.hasOwnProperty.call(next, key);
    delete next[key];
    return { removed, observations: next };
}

/**
 * The table as rows, in reading order (route, leg, departure, stop), optionally filtered.
 *
 * `filter` accepts opKey, routeKey, legIndex, stopId, departureMin and passUp; anything omitted is
 * not filtered. A row that cannot be read (a hand-edited payload) is skipped rather than shown with
 * invented identity.
 */
export function listObservations(observations, filter = {}) {
    const out = [];
    const source = (observations && typeof observations === 'object') ? observations : {};
    for (const key of Object.keys(source)) {
        const identity = parseObservationKey(key);
        const stored = source[key];
        if (!identity || !stored || typeof stored !== 'object') continue;
        const row = normalizeObservation({ ...stored, ...identity });
        if (!row) continue;
        if (filter.opKey != null && row.opKey !== filter.opKey) continue;
        if (filter.routeKey != null && row.routeKey !== filter.routeKey) continue;
        if (filter.legIndex != null && row.legIndex !== filter.legIndex) continue;
        if (filter.stopId != null && row.stopId !== filter.stopId) continue;
        if (filter.departureMin != null && row.departureMin !== filter.departureMin) continue;
        if (filter.passUp != null && row.passUp !== !!filter.passUp) continue;
        out.push(row);
    }
    out.sort((a, b) => (a.routeKey.localeCompare(b.routeKey)
        || a.legIndex - b.legIndex
        || a.departureMin - b.departureMin
        || a.stopId.localeCompare(b.stopId)));
    return out;
}

/**
 * How much of the network has ever been observed: `{ count, routes, departures }`.
 *
 * `routes` is the distinct `opKey||routeKey` list, and `departures` counts distinct departure MINUTES
 * across the whole table (the third dimension a planner thinks in: how many runs were watched).
 */
export function coverage(observations) {
    const rows = listObservations(observations);
    const routes = [...new Set(rows.map(r => `${r.opKey}${OBSERVATION_SEPARATOR}${r.routeKey}`))].sort();
    const departures = new Set(rows.map(r => r.departureMin)).size;
    return { count: rows.length, routes, departures };
}

/**
 * The legs of a route as stop-id lists, derived from `route.stopRefs` exactly the way the allocation
 * splits them (allocation.getValidSegments / getLegStopLists): a leg CLOSES at an end stop, and that
 * stop is the last stop of one leg and the first of the next — it is one place the bus stands.
 *
 * Only the refs are read (no stop database), so this works in a modal, in a migration and in a test
 * without a map. A route with no marked end stop is one leg; a route with no stops has none.
 */
export function routeLegs(route) {
    const refs = Array.isArray(route && route.stopRefs) ? route.stopRefs : [];
    const stops = [];
    for (let i = 0; i < refs.length; i++) {
        const ref = refs[i];
        if (!ref || !ref.id) continue;
        stops.push({ id: ref.id, isEndStop: !!ref.isEndStop });
    }
    if (!stops.length) return [];

    const legs = [];
    let from = 0;
    for (let k = 1; k < stops.length; k++) {
        if (!stops[k].isEndStop) continue;
        legs.push({ legIndex: legs.length, stops: stops.slice(from, k + 1).map(s => s.id) });
        from = k;
    }
    // A remainder after the last end stop is a further leg; the end stop itself is not repeated.
    if (from < stops.length - 1) {
        legs.push({ legIndex: legs.length, stops: stops.slice(from).map(s => s.id) });
    }
    if (!legs.length) legs.push({ legIndex: 0, stops: stops.map(s => s.id) });
    return legs;
}

/**
 * Is this row something the route could actually have produced?
 *
 * The editor refuses rather than repairs, and says why: a saved observation that describes a bus the
 * route does not run, or a stop it does not call at, is worse than no observation at all — it would
 * later read as evidence that the model disagrees with reality.
 *
 *     { route, service }                  // route: operators[op].routes[routeKey]; service: the
 *                                         // resolved service (operatingModel.resolveService)
 *     { route, service, cycleMinutes }    // needed only by a fleet-derived service
 *     { route, service, stopName }        // a label for the refusal message
 *
 * Returns `{ ok: true, value }` (the canonical row) or `{ ok: false, reason }`.
 */
export function validateObservation(row, context = {}) {
    const inspected = inspectObservation(row);
    if (!inspected.ok) return inspected;
    const value = inspected.value;
    const route = context.route;
    const label = context.stopName || value.stopId;

    if (!route || typeof route !== 'object') {
        return refuse('that route was not found, so the observation cannot be checked against it');
    }

    const legs = routeLegs(route);
    const leg = legs.find(l => l.legIndex === value.legIndex);
    if (!leg) {
        return refuse(legs.length
            ? `leg ${value.legIndex + 1} does not exist on this route (it has ${legs.length === 1 ? '1 leg' : `${legs.length} legs`})`
            : 'this route has no stops, so it has no leg to observe');
    }
    if (!leg.stops.includes(value.stopId)) {
        // Leg numbers are 1-based in the message because that is what the editor's own picker says;
        // the 0-based index stays in the persisted key, where it is a detail.
        return refuse(`${label} is not on leg ${value.legIndex + 1} of this route`);
    }

    if (!context.service) {
        return refuse('this route has no service on the active day type, so it has no departure at that time');
    }
    const expanded = expandDepartures(context.service, { cycleMinutes: context.cycleMinutes });
    if (expanded.needsCycle && !expanded.out.length) {
        return refuse('this route\'s fleet-derived service needs a cycle time before its departures can be checked');
    }
    const at = expanded.out.indexOf(value.departureMin);
    if (at < 0) {
        return refuse(`this service has no departure at ${minutesToTime(value.departureMin)}`);
    }
    // schema 22: the run must also SERVE the stop the observation is at. A mid-route start or an
    // early end is absent from the stops outside its span, so a row at one of those stops describes
    // a bus that never went there.
    if (expanded.starts.length || expanded.ends.length) {
        const refs = (Array.isArray(route.stopRefs) ? route.stopRefs : []).filter(ref => ref && ref.id);
        const ids = refs.map(ref => ref.id);
        const stopIndex = ids.indexOf(value.stopId);
        const startId = expanded.starts[at];
        const endId = expanded.ends[at];
        const startIndex = startId ? ids.indexOf(startId) : 0;
        const endIndex = endId ? ids.lastIndexOf(endId) : ids.length - 1;
        if (!runsServingStop([startIndex], [endIndex], stopIndex).length) {
            return refuse(`the ${minutesToTime(value.departureMin)} run starts at ${startId || ids[0]} and ends at ${endId || ids[ids.length - 1]}, so it does not serve ${label}`);
        }
    }

    return { ok: true, value };
}
