// vehicleLoads.js — how many people are on the bus the map is drawing, at the minute it is drawn.
//
// A position says WHERE a vehicle is. A load says HOW FULL it is, and the two are different claims:
// the position comes from the schedule (vehiclePositions.js), the load comes from the capacity layer
// (routeCapacity.js -> capacityLoads.perDepartureLoads), which walks the solver's allocated riders
// stop by stop. This module is only the join between them, and it is deliberately the only join:
// the marker, its tooltip and the route-insights panel all read the same per-departure table, so the
// tooltip cannot print a head count that the panel's segment table disagrees with.
//
// UNKNOWN IS NOT ZERO. A marker outside the solved window, a route the solve did not include, a
// departure the solver never saw — each of those returns a reason and NO level. The marker is drawn
// hollow grey (busStyle.js) and the tooltip says why. A level invented for an unknown minute is the
// one thing this file must never do.

import { state } from './state.js';
import { routeCapacityReport } from './routeCapacity.js';

const ARRIVAL_EPSILON_MIN = 1e-9;

function clockLabel(minutes) {
    const total = ((Math.round(Number(minutes) || 0) % 1440) + 1440) % 1440;
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

// Flatten one report's per-departure rows into departure minute -> stops in travel order.
// The rows already carry absolute minutes (capacityLoads adds the departure), so nothing here
// re-derives a clock: if the report said a stop is at 08:17, the marker at 08:17 uses that row.
const timelineCache = new WeakMap();
function timelineFor(report) {
    if (timelineCache.has(report)) return timelineCache.get(report);
    const byDeparture = new Map();
    for (const run of (report.loads && report.loads.departures) || []) {
        const rows = [];
        for (const leg of run.legs || []) {
            for (const stop of leg.stops || []) {
                if (!Number.isFinite(stop.minute)) continue;
                rows.push(stop);
            }
        }
        rows.sort((a, b) => a.minute - b.minute);
        byDeparture.set(Number(run.minute), rows);
    }
    const result = {
        byDeparture,
        capacityKnown: Boolean(report.capacityKnown),
        places: report.capacityPerRun,
        vehicle: report.vehicle || null,
        window: report.window || null,
        note: report.provenance && report.provenance.reassignment
    };
    timelineCache.set(report, result);
    return result;
}

// The latest stop the run has reached at `minute`. Rows are in travel order, so the last row whose
// minute is at or before the marker is the leg the bus is on: the head count LEAVING that stop is
// the head count between it and the next. At the exact arrival minute the bus is counted as having
// that stop's load, which is what the tooltip then reports.
function rowAt(rows, minute) {
    let lo = 0;
    let hi = rows.length - 1;
    let found = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (rows[mid].minute <= minute + ARRIVAL_EPSILON_MIN) { found = mid; lo = mid + 1; }
        else hi = mid - 1;
    }
    return found >= 0 ? rows[found] : null;
}

/**
 * The load table for one route in the window the app is showing.
 *
 * Always an object. `available: false` carries a `reason` that can be printed: the marker must say
 * why it has no level rather than quietly turning grey. `at(bus)` returns a descriptor for one
 * marker (see busStyle.busTooltip), or an unknown descriptor with the same reason.
 */
export function loadTimelineFor(opKey, routeKey) {
    const od = (state.allocatedCache && state.allocatedCache.perRoute
        && state.allocatedCache.perRoute[`${opKey}||${routeKey}`]) || null;
    if (!od) {
        return {
            available: false,
            reason: 'this route is not in the current allocation solve',
            at: () => ({ known: false, level: null, reason: 'this route is not in the current allocation solve' })
        };
    }
    const report = routeCapacityReport(opKey, routeKey, od);
    if (!report.available) {
        return {
            available: false,
            reason: report.reason || 'this route has no capacity report',
            at: () => ({ known: false, level: null, reason: report.reason || 'this route has no capacity report' })
        };
    }
    const timeline = timelineFor(report);
    const vehicle = timeline.vehicle;
    const seatsOnly = Boolean(vehicle && vehicle.seatsOnly);

    function at(bus) {
        // A capacity row is keyed by the SLOT (the departure minute at the route's first stop). A
        // mid-route run leaves its start stop later, so its actual departureMinute is not that key.
        const key = bus && bus.slotMinute != null ? bus.slotMinute : (bus && bus.departureMinute);
        const rows = timeline.byDeparture.get(Number(key));
        if (!rows || !rows.length) {
            return {
                known: false, level: null,
                reason: `no solved departure at ${clockLabel(bus && bus.departureMinute)}`
            };
        }
        const row = rowAt(rows, Number(bus && bus.minute));
        if (!row) {
            return {
                known: false, level: null,
                reason: `no stop reached by ${clockLabel(bus && bus.minute)}`
            };
        }
        return {
            known: true,
            capacityKnown: timeline.capacityKnown,
            level: timeline.capacityKnown ? row.level : null,
            onboard: row.onboard,
            capacity: timeline.places,
            seated: vehicle ? vehicle.seated : null,
            standing: vehicle ? vehicle.standing : null,
            seatsOnly,
            passUp: Boolean(row.passUp),
            unmet: Number(row.unmet) || 0,
            stopId: row.stopId,
            stopMinute: row.minute,
            window: timeline.window,
            note: timeline.note
        };
    }

    return {
        available: true,
        capacityKnown: timeline.capacityKnown,
        places: timeline.places,
        vehicle: timeline.vehicle,
        note: timeline.note,
        at
    };
}
