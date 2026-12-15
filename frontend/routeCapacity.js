// routeCapacity.js — one route, one window: capacity, head counts, levels, unmet demand, fleet.
//
// This is the assembly layer for the route-insights panel. It gathers what the route already says
// about itself — its own service, its own vehicle, its own departures, its own stop dwell — and
// hands it to capacityLoads.perDepartureLoads(). The arithmetic lives in that pure module; nothing
// here invents a number.
//
// WHY THE FLEET IS HERE TOO. "Vehicles needed" is not a second way of counting: it is
// busKinematics.routeFleet(), the same minimum-fleet-over-both-directions interval result the route
// service editor and the movement preview already use (AGENTS.md E2/E5). A second fleet count is
// exactly the kind of duplicate this project has been burned by, so there is not one.
//
// THE WINDOW IS THE ONE THE SOLVER USED. The allocation was solved for the selected reporting
// period, or for the route's own service span when the whole day is shown; the per-route
// `capacityWindow` recorded by the solver is therefore the only correct window to share riders
// across. Reading the selector again here would let the two disagree.
//
// NO ALLOCATION IMPORT, DELIBERATELY. `od` arrives as a parameter, so this module never pulls the
// solver into a page that only wants to describe a route — which is what lets the harness load it
// without Leaflet (the harness reaches allocation → places → persistence, which does not pull the map in).

import { state } from './state.js';
import { findVehicle, resolveService } from './operatingModel.js';
import { expandDepartures } from './serviceSchedule.js';
import { buildRouteProfile } from './routeProfile.js';
import { routeFleet } from './busKinematics.js';
import { dutyReport } from './duties.js';
import { buildTrack, routeRunClock } from './vehiclePositions.js';
import { vehicleCapacities, assessLoad } from './demandLevels.js';
import { DEFAULT_PERIODS } from './periods.js';
import { perDepartureLoads, windowCapacity, ARRIVAL_ASSUMPTION, REASSIGNMENT_NOTE } from './capacityLoads.js';

function clockLabel(minutes) {
    const total = ((Math.round(Number(minutes) || 0) % 1440) + 1440) % 1440;
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

// `periodLabel` is supplied by the caller that knows which window the app is showing (the panel),
// so this module needs no opinion about periods and no import from the solver.
// WHICH SLICE IS BEING SHOWN is `state.period`, not a property of the numbers: a route whose own
// service span happens to equal the morning peak is still "Whole day" when the whole day is shown.
// Derived HERE rather than passed by each caller, because the one caller that mattered (the panel)
// forgot the argument and printed "Whole day 07:00–10:00" over a peak window. Read from periods.js,
// not from allocation.js, so this module stays loadable without the solver (see the header).
function currentPeriodLabel() {
    const id = state.period || 'daily';
    if (id === 'daily') return null;
    const list = Array.isArray(state.periods) && state.periods.length ? state.periods : DEFAULT_PERIODS;
    const period = list.find(p => p && p.id === id);
    return period ? period.label : null;
}

/**
 * When the bus is AT each stop of one run, as minute offsets from its departure.
 *
 * A run leaves its first stop at the departure minute and reaches each later stop after the links
 * before it — routeProfile's own per-link times, the same figures the service editor and the
 * movement preview use, so the three cannot disagree about when the fifth stop is reached. Where the
 * bus STANDS between legs its dwell is added once, to the stops after it: the bus is at the end stop
 * at T and leaves at T + dwell. WHICH stops stand is not decided here: it is
 * stopDwell.dwellPauses()'s rule (AGENTS.md E2/E5 — one pause per end stop, the same figure the cycle
 * and the fleet are built from), applied by the one position engine, so the clock, the map dot and
 * the cycle cannot hold three opinions about where the time is spent. A leg boundary that the route
 * does not mark as an end stop therefore adds nothing, and the run's own first stop (the bus has
 * already stood before it departs) and last stop (it stands after arriving) move no clock inside the
 * run. The building block is vehiclePositions.routeRunClock(), which is the one place that turns
 * links into times; this function only aligns its result with the solver's legs (the end stop that
 * closes one leg and opens the next is one place, so one time).
 *
 * Returns one array per leg, aligned to that leg's `stops`, or null when the route has no timed path:
 * an untimed route gets an empty column, never a made-up clock.
 */
export function stopClockOffsets(route, path, speedKmH, legs) {
    // No drivable path, no clock: an empty column is honest, a plausible-looking one is not.
    // A caller may hand a path whose links carry the times without a precomputed total (the harness
    // fixture does), so accept either signal and still reject an empty link list.
    const timedPath = path && (Number(path.totalMinutes) > 0
        || (Array.isArray(path.links) && path.links.some(link => Number(link && link.minutes) > 0)));
    if (!timedPath) return null;
    const arrivals = routeRunClock(route, { speedKmH });
    if (!arrivals.length) return null;
    const list = Array.isArray(legs) ? legs : [];

    // The run's stops in order, with the shared end stop counted once.
    const sequence = [];
    list.forEach((leg) => {
        const stops = Array.isArray(leg && leg.stops) ? leg.stops : [];
        for (const stopId of stops) {
            if (!stopId) continue;
            if (sequence[sequence.length - 1] !== stopId) sequence.push(stopId);
        }
    });

    // Match the run's stops against the timed path in order (a waypoint the leg list skips is
    // stepped over rather than shifting every later time). The arrivals ALREADY contain the pauses:
    // dwellPauses() decided where they fall, so this function only aligns, never adds time.
    const base = [];
    let cursor = 0;
    for (const stopId of sequence) {
        let at = -1;
        for (let k = cursor; k < arrivals.length; k++) {
            if (arrivals[k].stopId === stopId) { at = k; break; }
        }
        base.push(at >= 0 ? arrivals[at].arriveMin : null);
        if (at >= 0) cursor = at + 1;
    }

    const runMinutes = base;

    const perLeg = [];
    let position = 0;
    for (const leg of list) {
        const offsets = [];
        for (const stopId of (leg && leg.stops) || []) {
            if (!stopId) { offsets.push(null); continue; }
            if (position < sequence.length && sequence[position] === stopId) {
                offsets.push(runMinutes[position]);
                position++;
            } else if (position > 0 && sequence[position - 1] === stopId) {
                offsets.push(runMinutes[position - 1]);
            } else {
                offsets.push(null);
            }
        }
        perLeg.push(offsets);
    }
    return perLeg;
}

// Each leg stop's position in the ROUTE's stop list (the one buildTrack drives). A leg list is a
// slice of that list, so matching in order is enough; a shared terminal that closes one leg and
// opens the next maps to the same position. null means the leg names a stop the route does not have.
function stopIndicesFor(legs, stops) {
    const ids = (stops || []).map(stop => stop.id);
    const sequence = [];
    for (const leg of (legs || [])) {
        for (const stopId of (leg && leg.stops) || []) {
            if (!stopId) continue;
            if (sequence[sequence.length - 1] !== stopId) sequence.push(stopId);
        }
    }
    const globalForSequence = [];
    let cursor = 0;
    for (const id of sequence) {
        while (cursor < ids.length && ids[cursor] !== id) cursor++;
        if (cursor < ids.length) { globalForSequence.push(cursor); cursor++; }
        else globalForSequence.push(null);
    }
    const out = [];
    let position = 0;
    for (const leg of (legs || [])) {
        const indices = [];
        for (const stopId of (leg && leg.stops) || []) {
            if (!stopId) { indices.push(null); continue; }
            if (position < sequence.length && sequence[position] === stopId) {
                indices.push(globalForSequence[position]);
                position++;
            } else if (position > 0 && sequence[position - 1] === stopId) {
                indices.push(globalForSequence[position - 1]);
            } else {
                indices.push(null);
            }
        }
        out.push(indices);
    }
    return out;
}

/**
 * What the buses actually CARRY across each segment of the run, over the departures in the window.
 *
 * The segment table used to print `od.segmentLoads`, which is the demand assigned to the route:
 * everyone whose journey spans the link, whether or not a bus had room. Since 2.4.3 the capacity
 * model knows who was refused, so the honest figure is the head count that actually crosses the
 * link, summed over the departures (2.4.3.1, owner: "actual ridership across all daily departures,
 * not the demand"). `perDepartureLoads` already walks the stops; the load on a segment is the
 * `onboard` leaving its start stop.
 *
 * `average` divides by the departures that traversed the segment, and `level` projects that average
 * through the vehicle's own bands — the map's Load Flow mode paints those levels rather than a
 * demand total. Null means "no bus, no number"; zero is a real, empty bus.
 */
function segmentLoadSummary(od, loads, vehicle) {
    const segments = (od && od.segments) || [];
    const riders = new Array(segments.length).fill(0);
    const counted = new Array(segments.length).fill(0);
    const byLeg = new Map();
    segments.forEach((seg, i) => {
        if (seg.isTerminalWaypoint) return;
        if (!byLeg.has(seg.legIndex)) byLeg.set(seg.legIndex, []);
        byLeg.get(seg.legIndex).push(i);
    });
    for (const run of (loads && loads.departures) || []) {
        for (const leg of run.legs || []) {
            const indices = byLeg.get(leg.legIndex);
            if (!indices) continue;
            // A mid-route run is absent from the rows before its start and after its end, so the
            // segment is credited only where its start stop actually appears in that run's rows.
            // Looking each row up by id (rather than walking a cursor forward) keeps a skipped stop
            // from stopping every later segment of that leg.
            const byId = new Map();
            for (const row of leg.stops || []) {
                if (row && row.stopId && !byId.has(row.stopId)) byId.set(row.stopId, row);
            }
            for (const i of indices) {
                const row = byId.get(segments[i].startId);
                if (!row) continue;
                riders[i] += Number(row.onboard) || 0;
                counted[i] += 1;
            }
        }
    }
    const known = Boolean(vehicle && vehicleCapacities(vehicle).total > 0);
    const average = riders.map((r, i) => (counted[i] ? r / counted[i] : null));
    const level = average.map(v => (v != null && known ? assessLoad(v, vehicle).level : null));
    return { riders, average, level, departures: (loads && loads.departures ? loads.departures.length : 0), available: segments.length > 0 };
}

// One report per route/window/solve. The segment table, the capacity panel and the map's load-flow
// mode all ask for the same figures; without this they would each rebuild the cells and departures.
const REPORT_CACHE_LIMIT = 96;
const reportCache = new Map();
function reportCacheKey(opKey, routeKey, od) {
    return [
        (state.allocatedCache && state.allocatedCache.sig) || 'nosig',
        opKey, routeKey, state.activeDayTypeId || '',
        od && od.capacityWindow ? od.capacityWindow.startMin : '',
        od && od.capacityWindow ? od.capacityWindow.lengthMin : '',
        od && Array.isArray(od.departureMinutes) ? od.departureMinutes.length : 0
    ].join('|');
}

/** buildRouteCapacity(), memoised for the duration of one solve. Presentation only: no new maths. */
export function routeCapacityReport(opKey, routeKey, od) {
    const key = reportCacheKey(opKey, routeKey, od);
    if (reportCache.has(key)) return reportCache.get(key);
    const report = buildRouteCapacity(opKey, routeKey, od);
    if (reportCache.size > REPORT_CACHE_LIMIT) reportCache.clear();
    reportCache.set(key, report);
    return report;
}

function describeWindow(window, periodLabel) {
    const end = Number(window.startMin) + Number(window.lengthMin);
    if (periodLabel) {
        return {
            id: 'period',
            label: periodLabel,
            clock: `${clockLabel(window.startMin)}–${clockLabel(end)}`,
            startMin: window.startMin,
            lengthMin: window.lengthMin
        };
    }
    return {
        id: 'daily',
        label: 'Whole day',
        clock: `${clockLabel(window.startMin)}–${clockLabel(end)}`,
        startMin: window.startMin,
        lengthMin: window.lengthMin
    };
}

/**
 * The report for one route in the window the app is showing.
 * Always returns an object; `available: false` carries a reason a planner can act on, because a
 * missing vehicle or an undescribed service must never read as "no passengers" (a zero).
 */
export function buildRouteCapacity(opKey, routeKey, od, options = {}) {
    const route = state.operators?.[opKey]?.routes?.[routeKey] || null;
    if (!route) return { available: false, routeKey, reason: 'route not found' };
    if (!od || !Array.isArray(od.legs) || !od.legs.length) {
        return { available: false, routeKey, reason: 'this route has no allocated segments in this window' };
    }

    // Name the day type in the refusal. "No service described" beside an editor that is plainly
    // filled in is otherwise impossible to diagnose: a service can exist for another day type (an
    // override with no `base`), and the model only runs the active one.
    const dayType = state.activeDayTypeId || 'default';
    const { spec, source } = resolveService(route, state.activeDayTypeId);
    if (!spec) {
        return {
            available: false, routeKey,
            reason: `no service described for this route on the active day type (${dayType}), so it has no capacity`,
            fix: `Describe a frequency or timetable in 🕐 Route service, or give day type "${dayType}" a service.`
        };
    }

    const profile = buildRouteProfile(route);
    // The cycle and the run clock must be the SAME clock. buildRouteProfile's path sums the typed
    // links before the speed floor, so a physically impossible typed link would shorten the cycle
    // here while the marker (vehiclePositions) lengthened it — a fleet-derived service would then
    // expand to a different departure list than the one the map is driving. buildTrack applies the
    // floor and the end-stop rule once; the capacity report reuses it.
    const clockTrack = buildTrack(route, spec);
    const path = clockTrack.path;
    if (!path || !Number.isFinite(path.totalMinutes) || !(path.totalMinutes > 0)) {
        return { available: false, routeKey, reason: 'this route has no drivable path, so it has no cycle' };
    }

    const cycleMinutes = clockTrack.cycleMinutes;
    const expanded = expandDepartures(spec, { cycleMinutes, rules: state.dutyRules || null });
    if (expanded.needsCycle) {
        return {
            available: false, routeKey,
            reason: 'fleet-derived service needs a cycle, and this route has none yet'
        };
    }
    if (!expanded.out.length) {
        return { available: false, routeKey, reason: 'this service expands to no departures' };
    }

    const vehicle = findVehicle(state.vehicleLibrary, spec.vehicleId);
    // The departures the SOLVER assumed for this window, not a second expansion: if the allocation
    // was solved without departures in this window, the panel must say so instead of inventing a
    // service that the allocation never saw. `capacityWindow` is recorded by the solver for exactly
    // this reason.
    const window = od.capacityWindow;
    const inWindow = Array.isArray(od.departureMinutes) ? od.departureMinutes : [];
    if (!window || !inWindow.length) {
        return {
            available: false, routeKey,
            reason: 'this route has no departure inside the window the allocation was solved for',
            fix: 'Check its service span (or the cycle a fleet-derived service needs) in 🕐 Route service.'
        };
    }
    const legs = od.legs.map(leg => ({
        legIndex: leg.index,
        stops: leg.stopIds,
        board: (od.stopBoardings && od.stopBoardings[leg.index]) || {},
        alight: (od.stopAlightings && od.stopAlightings[leg.index]) || {}
    }));

    const stopOffsets = stopClockOffsets(route, path, profile.speedKmH, legs);
    // Where each rider gets OFF, from the solver's own cells, restricted to pairs that lie inside one
    // leg and in travel order. This is what makes an alighting the people who actually boarded: with
    // only the per-stop totals, a rider refused at stop 5 still "alighted" at stop 20 and drained the
    // bus a leg early (owner spotted the consequence: "why does the segment list below show flow for
    // the segments you show as 0?"). Cells change no boarding total — they only say who is who.
    const floatCells = od.allocFloat || {};
    const cellMatrix = od.legs.map(leg => {
        const order = new Map((leg.stopIds || []).map((id, i) => [id, i]));
        const out = {};
        for (const [so, row] of Object.entries(floatCells)) {
            const i = order.get(so);
            if (i == null) continue;
            for (const [sd, flow] of Object.entries(row || {})) {
                const j = order.get(sd);
                if (j == null || j <= i) continue;
                out[so] = out[so] || {};
                out[so][sd] = (out[so][sd] || 0) + (Number(flow) || 0);
            }
        }
        return out;
    });
    // The same cells keyed by the solver's leg INDEX, for a reader that starts from a leg (the
    // trip-ladder chart). This is a pass-through of the solver's allocated pairs, not a second
    // matrix: the values are the very cells perDepartureLoads() was handed.
    const cellByLeg = {};
    od.legs.forEach((leg, position) => { cellByLeg[leg.index] = cellMatrix[position] || {}; });
    // schema 22: od.departureMinutes are SLOTS at the route's first stop. Resolve each slot to the
    // run it names and then to its numeric start/end position in the track's own stop list, so a
    // run is credited only between them. No span anywhere -> null inputs and the old arithmetic.
    const trackStopIds = clockTrack.stops.map(stop => stop.id);
    const slotIndex = new Map();
    expanded.out.forEach((minute, index) => { if (!slotIndex.has(minute)) slotIndex.set(minute, index); });
    const spanStarts = [];
    const spanEnds = [];
    for (const minute of inWindow) {
        const at = slotIndex.get(Number(minute));
        if (at == null) { spanStarts.push(null); spanEnds.push(null); continue; }
        const startId = expanded.starts[at];
        const endId = expanded.ends[at];
        spanStarts.push(startId ? trackStopIds.indexOf(String(startId)) : 0);
        spanEnds.push(endId ? trackStopIds.lastIndexOf(String(endId)) : trackStopIds.length - 1);
    }
    const spansUsed = expanded.starts.some(Boolean) || expanded.ends.some(Boolean);
    const loads = perDepartureLoads({
        legs,
        departures: inWindow,
        window,
        vehicle,
        stopOffsets,
        cells: cellMatrix,
        stopIndices: stopIndicesFor(legs, clockTrack.stops),
        spanStarts: spansUsed ? spanStarts : null,
        spanEnds: spansUsed ? spanEnds : null
    });
    const capacity = windowCapacity(loads.runs, vehicle);
    // 2.4.5's reassignment loop needs the loads and the physical vehicle, not the fleet/duty report.
    // Asking for `loadsOnly` here keeps ONE expansion and ONE load model; the panel's full report
    // still runs the fleet and shift passes below.
    if (options.loadsOnly) {
        return {
            available: true,
            routeKey,
            vehicle,
            capacityPerRun: capacity.perRun,
            capacityWindow: capacity.places,
            loads,
            odCells: cellByLeg,
            window: describeWindow(window, od.windowLabel !== undefined ? od.windowLabel : currentPeriodLabel()),
            expanded,
            path,
            profile,
            clockTrack
        };
    }
    // The fleet is a DAILY figure, so it is the whole day's departures that are counted, through the
    // one interval method the editor and the preview use (AGENTS.md E2/E5).
    const fleet = routeFleet(expanded.out, path, profile.speedKmH, clockTrack.cycleDwellMinutes);
    // ONE BLOCK IS ONE VEHICLE (owner, 2026-02-24). The interval floor above answers "how many
    // overlapping laps are there"; the shift planner answers "how many physical buses does this
    // timetable actually need once a driver's day is legal". They are different questions, and the
    // shift planner is the authority for the fleet figure the rest of the app reports. The run count
    // comes with it: one generated departure is several end-stop legs, so 64 departures and 128 runs
    // are both true, and this report must name the same runs the duty view shows.
    let shift = null;
    try {
        const shiftReport = dutyReport(route, spec, state.dutyRules || {}, {
            // The route-insights panel is where a planner judges a route, so it reads the same
            // repaired day the shifts panel plans (a day cut in the middle to fit its shift clock).
            shiftCuts: true,
            dayTypeId: state.activeDayTypeId,
            routeKey: `${opKey}||${routeKey}`
        });
        if (shiftReport && Array.isArray(shiftReport.blocks) && shiftReport.blocks.length) {
            shift = {
                vehicles: shiftReport.vehicles,
                runs: shiftReport.runs.length,
                blocks: shiftReport.blocks.length,
                splits: shiftReport.blocksSplitForRelief || 0
            };
            fleet.vehicles = shift.vehicles;
            fleet.runs = shift.runs;
        }
    } catch (error) {
        shift = null;
    }
    const caps = vehicleCapacities(vehicle);

    return {
        available: true,
        routeKey,
        // An od solved for a named window carries that window's own label; only an od with no
        // label (the ordinary active-window path) reads the selector.
        window: describeWindow(window, od.windowLabel !== undefined ? od.windowLabel : currentPeriodLabel()),
        service: {
            mode: spec.mode,
            source,
            departuresInWindow: loads.runs,
            departuresPerDay: expanded.out.length,
            // A rate, not an observation: the panel says so.
            headwayMin: loads.runs > 0 && window.lengthMin > 0 ? window.lengthMin / loads.runs : null
        },
        vehicle: vehicle
            ? {
                id: vehicle.id,
                name: vehicle.name,
                seated: caps.seated,
                standing: caps.standing,
                total: caps.total,
                seatsOnly: caps.standing <= 0
            }
            : null,
        capacityKnown: loads.capacityKnown && capacity.known,
        capacityPerRun: capacity.perRun,
        capacityWindow: capacity.places,
        loads,
        // Per leg, board stop -> alight stop -> riders the solver allocated to that pair in this
        // window. Only pairs inside one leg and in travel order are kept.
        odCells: cellByLeg,
        segments: segmentLoadSummary(od, loads, vehicle),
        fleet: {
            vehicles: fleet.vehicles,
            cycleMinutes: fleet.cycleMinutes,
            runs: fleet.runs,
            busHours: fleet.busHours,
            busKm: fleet.busKm,
            // With a shift plan the count is the block count (one block = one vehicle), not the
            // interval floor. Both are still floors in the real world: no spares, no maintenance.
            note: shift
                ? 'shift plan: one block = one vehicle; no spares or maintenance'
                : 'minimum fleet: peak overlapping runs, both directions; no spares or maintenance',
            shift
        },
        provenance: {
            capacity: vehicle
                ? { badge: 'vehicle library', detail: `${vehicle.name}: ${caps.seated} seated + ${caps.standing} standing` }
                : { badge: 'no vehicle', detail: 'assign a vehicle in Route service; capacity is unknown, not zero' },
            departures: { badge: 'route service', detail: `${spec.mode} service, ${expanded.out.length} departures/day` },
            fleet: shift
                ? { badge: 'shift plan', detail: `${shift.blocks} blocks = ${shift.vehicles} vehicles, ${shift.runs} runs; one block is one vehicle` }
                : { badge: 'minimum fleet', detail: 'interval overlap over the departure list' },
            loads: { badge: 'uncalibrated', detail: 'head counts from the demand model, not observed loads' },
            arrival: ARRIVAL_ASSUMPTION,
            reassignment: REASSIGNMENT_NOTE
        }
    };
}
