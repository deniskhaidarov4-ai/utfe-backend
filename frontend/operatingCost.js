// operatingCost.js — what it costs to run a route, and what the fare box gives back.
//
// 2.4.4 (the cost half). The route-insights panel already knows how far a route runs and how many
// times, and the capacity report already knows how many vehicles cover it and how many passengers
// actually boarded. This module multiplies those figures by the two numbers only the department can
// supply — a cost per vehicle-km and a fare per passenger — and nothing else.
//
// THE TWO MONEY NUMBERS ARE PARAMETERS, NEVER DEFAULTS. There is no cost per vehicle-km and no fare
// anywhere in this codebase, and inventing one would put a confident subsidy figure in front of a
// planner that nobody could trace. So both are REQUIRED: absent, zero-or-negative cost, or a
// negative fare is refused with a reason. They are echoed back in `inputs` so every figure in the
// result can be re-derived from the result alone.
//
// NO SECOND DISTANCE, NO SECOND TIMETABLE. The route's own length comes from
// routeProfile.buildRouteProfile() — the same per-link geometry and speed the service editor, the
// movement preview and the fleet estimate use — and the departures come from the capacity report's
// own expansion (routeCapacity.buildRouteCapacity → serviceSchedule.expandDepartures), falling back
// to that same expansion over the route's resolved service when the report carries no count. This
// module re-derives no travel time and no headway: a second cycle is exactly how the fleet count and
// the cost would start disagreeing.
//
// VEHICLE-KM IS THE WHOLE DAY. distance × departures/day, so the cost is the cost of running the
// route for a day, not of one run. The vehicle COUNT is not a multiplier here: it is the fleet
// needed to supply those departures (the report's minimum-fleet result), reported beside the cost
// because a planner reads them together.
//
// PASSENGERS ARE THE REPORT'S, AND THE REPORT HAS A WINDOW. `loads.totals.boarded` counts the riders
// the buses actually carried in the window the allocation was solved for. When that window is the
// whole day, every ratio below is a day against a day. When it is a period, the ratios mix a daily
// cost with that period's passengers and the result SAYS SO in `warnings` rather than silently
// scaling one to the other — scaling would be an invented assumption about the rest of the day.
//
// FAREBOX RECOVERY is fare revenue ÷ cost, and SUBSIDY PER PASSENGER is cost per carried passenger
// minus the fare. A negative subsidy is a surplus, which is a real answer, not an error.

import { buildRouteProfile } from './routeProfile.js';
import { routeDwell } from './stopDwell.js';
import { expandDepartures } from './serviceSchedule.js';
import { resolveService } from './operatingModel.js';

const VEHICLE_KM_SOURCE = 'routeProfile.buildRouteProfile().path.totalKm × departures/day';
const DISTANCE_SOURCE = 'routeProfile.buildRouteProfile().path.totalKm';
const DEPARTURES_SOURCE_REPORT = 'capacityReport.service.departuresPerDay';
const DEPARTURES_SOURCE_SERVICE = 'serviceSchedule.expandDepartures (the route\'s own service)';
const PASSENGERS_SOURCE = 'capacityReport.loads.totals.boarded';
const VEHICLES_SOURCE = 'capacityReport.fleet.vehicles';

function refuse(reason) { return { ok: false, reason }; }

// A number the caller MEANT to give, or null. `''`, null, undefined and booleans are "not given":
// Number('') is 0, and a silent 0 would turn a missing fare into a free service.
function amount(value) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

function wholeCount(value) {
    const n = amount(value);
    return n !== null && Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * The operating cost of one route, from its own distance and departures and the report's passengers.
 *
 *     operatingCost({ route, capacityReport, costPerVehicleKm, farePerPassenger })
 *
 * `route` is the route object (the same one routeCapacity reads), `capacityReport` is
 * buildRouteCapacity()'s output for that route (its window, its passengers, its fleet), and the two
 * money figures are the department's. `dayTypeId` may be supplied to pick the service override when
 * the report carries no departure count; it defaults, as everywhere else, to the default day type.
 *
 * Returns `{ ok: true, vehicleKm, cost, costPerCarriedPassenger, subsidyPerPassenger,
 * fareboxRecovery, capacityKm, cask, ... }` with every input echoed, or `{ ok: false, reason }`.
 */
export function operatingCost({ route, capacityReport, costPerVehicleKm, farePerPassenger, dayTypeId } = {}) {
    const rate = amount(costPerVehicleKm);
    if (rate === null || !(rate > 0)) {
        return refuse('a cost per vehicle-km is required and must be greater than zero: there is no ' +
            'default, because a guessed rate would print a made-up subsidy');
    }
    const fare = amount(farePerPassenger);
    if (fare === null || fare < 0) {
        return refuse('a fare per passenger is required and cannot be negative: there is no default, ' +
            'because a guessed fare would print a made-up recovery rate (0 is a legal fare — a free service)');
    }

    if (!route || typeof route !== 'object') {
        return refuse('a route is required: its own distance and departures are what the vehicle-km are made of');
    }

    // The route's length, from the one function that turns a route into a path.
    const profile = buildRouteProfile(route);
    const distanceKm = Number(profile && profile.path && profile.path.totalKm);
    if (!Number.isFinite(distanceKm) || !(distanceKm > 0)) {
        return refuse('this route has no measurable distance (no stops, or stops that are not placed on the map), '
            + 'so vehicle-km cannot be computed');
    }

    const report = capacityReport && typeof capacityReport === 'object' ? capacityReport : null;

    // Departures: the report's own count, because the report is what the allocation was solved for.
    // Only when it carries none is the route's own service expanded, through the same function.
    let departuresPerDay = wholeCount(report && report.service && report.service.departuresPerDay);
    let departuresSource = DEPARTURES_SOURCE_REPORT;
    if (departuresPerDay === null) {
        const { spec } = resolveService(route, dayTypeId);
        if (!spec) {
            return refuse('this route has no service on this day type, so it has no departures to cost');
        }
        // A fleet-derived service needs the cycle to expand; it is the SAME cycle routeCapacity and
        // the service editor use (path minutes + dwell), read here rather than re-derived.
        const cycleMinutes = Number.isFinite(profile.path.totalMinutes)
            ? profile.path.totalMinutes + routeDwell(route).totalMinutes
            : undefined;
        const expanded = expandDepartures(spec, { cycleMinutes });
        if (expanded.needsCycle && !expanded.out.length) {
            return refuse('this route\'s fleet-derived service needs a cycle time before its departures can be costed');
        }
        departuresPerDay = expanded.out.length;
        departuresSource = DEPARTURES_SOURCE_SERVICE;
    }
    if (!(departuresPerDay > 0)) {
        return refuse('this route has no departures to cost on the active day type');
    }

    // Passengers: the riders the buses actually carried in the report's window. Without them a
    // per-passenger figure would be a division by nothing, not a cheap route.
    const passengers = amount(report && report.loads && report.loads.totals && report.loads.totals.boarded);
    if (passengers === null || passengers < 0) {
        return refuse('a capacity report carrying this route\'s passengers is required: farebox recovery and '
            + 'cost per carried passenger need the riders the buses actually carried');
    }

    const vehicleKm = distanceKm * departuresPerDay;
    const cost = vehicleKm * rate;
    const fareRevenue = fare * passengers;
    const costPerCarriedPassenger = passengers > 0 ? cost / passengers : null;
    const subsidyPerPassenger = costPerCarriedPassenger === null ? null : costPerCarriedPassenger - fare;
    const fareboxRecovery = cost > 0 ? fareRevenue / cost : null;

    // CASK: the day's cost spread over the places the fleet puts on the road — total capacity
    // (seated + standing planned places of the route's assigned vehicle) × vehicle-km. The
    // report carries that vehicle; without one there is no denominator, so CASK is null rather
    // than 0 — a route can be priced (cost, recovery) and still have no CASK.
    const places = amount(report && report.vehicle && report.vehicle.total);
    const capacityKm = places !== null && places > 0 ? places * vehicleKm : null;
    const cask = capacityKm !== null && capacityKm > 0 ? cost / capacityKm : null;
    const capacity = {
        places: capacityKm !== null ? places : null,
        vehicleName: (report && report.vehicle && report.vehicle.name) || null,
        source: 'capacityReport.vehicle.total (seated + standing planned places) × vehicle-km'
    };

    const departuresInWindow = wholeCount(report && report.service && report.service.departuresInWindow);
    const window = (report && report.window) || null;
    const coversWholeDay = departuresInWindow !== null
        ? departuresInWindow === departuresPerDay
        : Boolean(window && window.id === 'daily');
    const warnings = [];
    if (!coversWholeDay) {
        const label = window ? `${window.label || window.id}${window.clock ? ` ${window.clock}` : ''}` : 'a period';
        warnings.push(`the capacity report covers ${label}, not the whole day: the passenger count is that `
            + 'window\'s while the vehicle-km and cost are the day\'s, so the per-passenger figures mix the two. '
            + 'Cost the whole day (reporting period "daily") for a like-for-like ratio.');
    }

    return {
        ok: true,
        distance: { km: distanceKm, source: DISTANCE_SOURCE },
        service: {
            departuresPerDay,
            departuresInWindow,
            source: departuresSource,
            window: window ? { id: window.id || null, label: window.label || null, clock: window.clock || null } : null
        },
        vehicleKm,
        vehicleKmSource: VEHICLE_KM_SOURCE,
        vehicles: {
            // The minimum fleet that can supply those departures, from the report's own interval
            // result — a count of vehicles, not a multiplier on the cost.
            needed: wholeCount(report && report.fleet && report.fleet.vehicles),
            cycleMinutes: amount(report && report.fleet && report.fleet.cycleMinutes),
            source: VEHICLES_SOURCE
        },
        cost,
        passengers: {
            count: passengers,
            source: PASSENGERS_SOURCE,
            scope: coversWholeDay ? 'day' : 'window'
        },
        inputs: {
            costPerVehicleKm: rate,
            farePerPassenger: fare
        },
        fareRevenue,
        costPerCarriedPassenger,
        // Negative when the fare more than covers the cost: a surplus, stated rather than clamped.
        subsidyPerPassenger,
        fareboxRecovery,
        capacityKm,
        cask,
        capacity,
        warnings,
        notes: [
            'vehicle-km is the route\'s own length × its departures per day, so the cost is a day of service, not one run',
            'the fare and the cost per vehicle-km are the caller\'s figures, echoed in inputs; no default exists',
            'passengers are the riders the buses actually carried (boarded, after capacity), not demand',
            'subsidy per passenger is cost per carried passenger minus the fare; a negative figure is a surplus',
            'cask is cost ÷ (total places × vehicle-km), the route vehicle\'s seated + standing places from the capacity report; null when the route has no vehicle capacity'
        ]
    };
}
