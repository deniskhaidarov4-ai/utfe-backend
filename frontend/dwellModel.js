// dwellModel.js — how long a bus actually stands at a stop.
//
// Owner's spec (2026-02-19): dwell is the time spent boarding PLUS the time spent alighting,
// and both depend on how fares are collected. Three settings, per route:
//
//   on exit   (DEFAULT)  board 2 s   alight 5 s   — payment happens as people get off
//   on entry             board 5 s   alight 2 s   — payment happens as people get on
//   on the move          board 2 s   alight 2 s   — no payment at the door either way
//
// Pure: no state, no DOM. The allocation and the harness both read it, so the numbers live in
// exactly one place.
//
// WHY IT MATTERS THAT THIS IS PER STOP AND PER RUN. A flat "dwell per hop" charges the same
// seconds to a stop nobody uses and to a stop where a full bus unloads. The owner's rule fixes
// both ends of that: quiet end stops are quick, busy ones are not. Everything here is therefore
// expressed per RUN — the caller divides a period's boardings by that period's departures before
// asking, which also makes dwell fall automatically as frequency rises.

export const FARE_COLLECTION_MODES = ['exit', 'entry', 'moving'];
export const DEFAULT_FARE_COLLECTION = 'exit';

export const FARE_COLLECTION_LABELS = Object.freeze({
    exit: 'Fare collected on exit',
    entry: 'Fare collected on entry',
    moving: 'Fare collected on the move'
});

export const FARE_COLLECTION_HINTS = Object.freeze({
    exit: '2 s to board, 5 s to alight — the payment is made leaving the bus',
    entry: '5 s to board, 2 s to alight — the payment is made entering the bus',
    moving: '2 s to board, 2 s to alight — nothing is paid at the door'
});

// Seconds per passenger. The default is deliberately the SLOW alighting case: that is how
// most of the network is run, so a workspace that has never been asked loads with the honest
// default rather than an optimistic one.
const SECONDS = Object.freeze({
    exit: Object.freeze({ board: 2, alight: 5 }),
    entry: Object.freeze({ board: 5, alight: 2 }),
    moving: Object.freeze({ board: 2, alight: 2 })
});

/** Any value → one of FARE_COLLECTION_MODES. Unknown input falls back to the default. */
export function normalizeFareCollection(raw) {
    const key = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    return FARE_COLLECTION_MODES.includes(key) ? key : DEFAULT_FARE_COLLECTION;
}

/** Seconds one passenger costs at the door, by mode. */
export function fareSeconds(mode) {
    return SECONDS[normalizeFareCollection(mode)];
}

/**
 * Seconds a stop spends serving its riders.
 * Counts are per RUN (see the header). Non-numeric or negative counts are treated as 0.
 */
export function dwellSeconds(boardings, alightings, mode) {
    const fare = fareSeconds(mode);
    const b = Math.max(0, Number(boardings) || 0);
    const a = Math.max(0, Number(alightings) || 0);
    return b * fare.board + a * fare.alight;
}

/**
 * Minutes per run that a stop spends at the door.
 *
 * Returns null when there is no service to divide by — the caller then keeps its previous
 * dwell rather than inventing one, because a route with no departures has no riders per run.
 */
export function dwellMinutesPerRun({ boardings, alightings, mode, departures } = {}) {
    const runs = Number(departures);
    if (!(runs > 0)) return null;
    const perRunBoard = (Math.max(0, Number(boardings) || 0)) / runs;
    const perRunAlight = (Math.max(0, Number(alightings) || 0)) / runs;
    return dwellSeconds(perRunBoard, perRunAlight, mode) / 60;
}

/**
 * Turn one route's stop counts into per-stop dwell minutes.
 *
 * Pure, so the allocation and the harness cannot disagree about the arithmetic. Keys are
 * `routeKey|legIndex|stopId` because a place may appear on both legs of a route and the two calls
 * are different calls at different stops.
 *
 * Returns null when the route has no runs to divide by — the caller then keeps the flat constant
 * rather than inventing a dwell, which is the same rule as everywhere else in this model.
 */
export function dwellMapFromFlows({ boardAt = {}, alightAt = {}, routeKey, mode, runs } = {}) {
    if (!(Number(runs) > 0)) return null;
    const prefix = `${routeKey}|`;
    const map = {};
    let stops = 0;
    let sum = 0;
    let max = 0;
    for (const key of Object.keys(boardAt)) {
        if (!key.startsWith(prefix)) continue;
        const minutes = dwellMinutesPerRun({
            boardings: boardAt[key] || 0,
            alightings: alightAt[key] || 0,
            mode,
            departures: runs
        });
        if (minutes == null) continue;
        map[key] = minutes;
        stops += 1;
        sum += minutes;
        if (minutes > max) max = minutes;
    }
    return { map, stops, meanMinutes: stops ? sum / stops : 0, maxMinutes: max };
}

/**
 * Split a period's boardings and alightings over the departures that serve that period.
 * Kept separate from dwellMinutesPerRun so the "which departures count" question is answered
 * once, in the open, at the call site that knows the route.
 */
export function perRunCounts(totalBoardings, totalAlightings, departures) {
    const runs = Number(departures);
    if (!(runs > 0)) return null;
    return {
        boardings: (Math.max(0, Number(totalBoardings) || 0)) / runs,
        alightings: (Math.max(0, Number(totalAlightings) || 0)) / runs
    };
}
