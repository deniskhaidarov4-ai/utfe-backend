// simulationBuses.js — where is every bus of every route shown, at a given minute?
//
// This is the whole of the "simulation time" feature, and it is intentionally pure: give it a
// minute, get back positions. The map layer draws what it returns and does no arithmetic, so a
// circle can never disagree with the timetable that produced it.
//
// Routes answer independently — that is what "synchronise the routes" means. Route 39 and route
// 12 are asked the same question and their buses are drawn together, because a bus network is
// not one route at a time. Previously each movement preview cleared the map and drew its own
// route, so showing a second route appeared to do nothing.
//
// A BUS FOLLOWS THE STOPS OF ITS ROUTE. That is the whole rule, and it is the owner's
// (2026-02-19): *"our routes are already closed loops independently of whether they are true loops
// or simple back and forth. Buses must simply follow the stops of the route, there's no such thing
// as 'mirroring' that you need to draw, all the necessary mirroring already sits in the structure
// of routes."*
//
// So a route's stop list IS the journey, including the way back when there is one: a back-and-forth
// route is listed A...B...A, and the bus simply drives it. Nothing is reflected, nothing is
// duplicated, and there is no separate "return direction" to schedule — if a loop is worked both
// ways, that is TWO routes, and the department already does it that way.
//
// One departure = one traversal of the route. A bus therefore exists on the map from its departure
// until it reaches the last stop, and then it is gone: a one-directional route is a standalone
// shift, so the vehicle disappears at the end of its run and some other vehicle may appear on
// another route. Nothing is wrapped round and nothing is continued, because continuing would put a
// bus on the road after its run has finished.

// WHAT THIS IS NOT: a load model. A dot says a vehicle is here; how many people are on it is read
// from the capacity layer, not computed here (vehicleLoads.js joins the two). The position comes
// from vehiclePositions.js — the ONE engine — so the sidebar clock, the route preview and the
// capacity clock cannot disagree about where a bus is. This file used to call a second, km-per-
// minute engine with no dwell; that engine is gone.

import { state } from './state.js';
import { resolveService } from './operatingModel.js';
import { positionsAt } from './vehiclePositions.js';
import { loadTimelineFor } from './vehicleLoads.js';

// Every route currently switched on in the sidebar, with its resolved service. Kept as its own
// function because the sidebar and the panel need the same list for different reasons.
export function visibleRoutes(dayTypeId) {
    const out = [];
    for (const opKey of Object.keys(state.operators || {})) {
        const operator = state.operators[opKey] || {};
        if (operator.visible === false) continue;
        for (const routeKey of Object.keys(operator.routes || {})) {
            const route = operator.routes[routeKey];
            if (!route || route.visible === false) continue;
            out.push({ opKey, routeKey, route, service: resolveService(route, dayTypeId) });
        }
    }
    return out;
}

// Buses for one route at one minute. One departure, one traversal of the stop list; the vehicle is
// drawn wherever it has got to, and not at all once it has arrived. The schedule's dwell, the
// per-link times and the cache all live in vehiclePositions.positionsAt().
export function busesForRoute(route, serviceSpec, minute) {
    if (!serviceSpec) return [];
    return positionsAt(route, serviceSpec, minute).map(bus => ({ ...bus, direction: 'out' }));
}

// Everything the map should show at this minute, plus an honest account of what is missing: a
// route with no service is not an error, but it must be visible in the panel, not silently absent.
export function busesAt(minute, dayTypeId) {
    const routes = visibleRoutes(dayTypeId);
    const buses = [];
    const drawn = [];
    const withoutService = [];

    for (const entry of routes) {
        const spec = entry.service && entry.service.spec;
        if (!spec) { withoutService.push(`${entry.opKey} · ${entry.routeKey}`); continue; }
        const positions = busesForRoute(entry.route, spec, minute);
        if (positions.length) {
            drawn.push(`${entry.opKey} · ${entry.routeKey}`);
            // ONE load lookup per route per frame, then one binary search per vehicle. The report
            // behind it is memoised by routeCapacityReport(); the descriptor says "not known" and
            // why when the solve did not cover this route, departure or minute.
            const loads = loadTimelineFor(entry.opKey, entry.routeKey);
            for (const bus of positions) {
                buses.push({
                    ...bus,
                    opKey: entry.opKey,
                    routeKey: entry.routeKey,
                    label: `${entry.opKey} · ${entry.routeKey}`,
                    load: loads.at(bus)
                });
            }
        }
    }

    return { buses, drawn, withoutService, routeCount: routes.length };
}
