// busStyle.js — how a bus looks on the map.
//
// Owner's scheme (2026-02-19): a bus is a plain circle filled by how loaded it is — levels 1 to
// 3 green, 4 amber, 5 red.
//
// Kept pure and separate from busLayer.js on purpose. busLayer needs the live Leaflet map, so
// anything defined in it cannot be tested without a map; the COLOUR RULE is the part that
// matters and the part most likely to be got wrong, so it lives here where Tier 1 can pin it.
//
// An unknown load is drawn HOLLOW AND GREY, not green. Load now comes from the capacity layer
// (vehicleLoads.js joins it to the marker), but a minute outside the solved window, a route the solve
// skipped or a run the solver never saw still has no number; green would read as "there is room" on
// a map where we simply do not know.

export const BUS_COLOURS = {
    low: '#198754',    // levels 1–3: seats available
    high: '#ffc107',   // level 4: seats full, some standing room used
    full: '#dc3545',   // level 5 / 5+: at or beyond capacity
    unknown: '#6c757d'
};

export function busColourForLevel(level) {
    const n = Number(level);
    if (!Number.isFinite(n) || n <= 0) return BUS_COLOURS.unknown;
    if (n >= 5) return BUS_COLOURS.full;
    if (n >= 4) return BUS_COLOURS.high;
    return BUS_COLOURS.low;
}

// A bus has to be findable on a map that is already full of stops. Owner, 2026-02-19: *"can we make
// bus markers larger than waypoints? Now they look identical."*
//
// They WERE identical: a bus was radius 7, the same as a bulk inventory stop dot, and bigger than a
// 12 px waypoint icon only by accident. Fixing the number in one place, with the comparison written
// down, stops the next styling pass quietly shrinking it back.
export const BUS_RADIUS = 11;   // px, radius — 22 px across
export const STOP_RADIUS = 7;   // px, radius — bulk inventory stop dot in mapLayers.js
export const WAYPOINT_RADIUS = 6; // px, radius — 12 px waypoint divIcon in mapLayers.js

// Leaflet circleMarker options. Unknown = hollow, so "no data" cannot look like "plenty of room".
export function busCircleStyle(level) {
    const n = Number(level);
    if (!Number.isFinite(n) || n <= 0) {
        return { radius: BUS_RADIUS, color: BUS_COLOURS.unknown, weight: 2.5, fillColor: '#ffffff', fillOpacity: 0.95 };
    }
    return { radius: BUS_RADIUS, color: '#212529', weight: 2, fillColor: busColourForLevel(n), fillOpacity: 0.95 };
}

export function formatMinute(minute) {
    const n = Math.max(0, Math.min(1439, Math.round(Number(minute) || 0)));
    return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
}

// The marker's tooltip. `load` is vehicleLoads' descriptor: it carries the head count AND the
// capacity it was measured against, because "level 4" alone is not evidence a planner can check.
// Three honest states, and no fourth:
//   known head count + known capacity  -> "43 on board of 75 places (...) · load level 4"
//   known head count, no vehicle       -> the number, and "capacity not known", never a level
//   no number for this minute          -> "load not known: <reason>", the reason being printable
export function busTooltip(bus, load) {
    const head = `Departed ${formatMinute(bus.departureMinute)} · ${Number(bus.km || 0).toFixed(1)} km along`;
    if (!load) return `${head} · load not known at this minute`;
    if (!load.known) return `${head} · load not known: ${load.reason}`;
    const onboard = Math.round(Number(load.onboard) || 0);
    if (!load.capacityKnown) {
        return `${head} · ${onboard} on board · capacity not known (no vehicle assigned), so no load level`;
    }
    const places = load.seatsOnly
        ? `${Math.round(load.capacity)} seats`
        : `${Math.round(load.capacity)} places (${load.seated} seated + ${load.standing} standing)`;
    let text = `${head} · ${onboard} on board of ${places} · load level ${load.level}`;
    if (load.passUp && load.unmet > 0) {
        text += ` · ${Math.round(load.unmet)} left behind at this stop`;
    }
    return text;
}

// The legend the map layer and the preview both show, so the colours mean one thing.
export function busLegend() {
    return [
        { colour: BUS_COLOURS.low, label: 'levels 1–3 — seats available' },
        { colour: BUS_COLOURS.high, label: 'level 4 — all seats taken' },
        { colour: BUS_COLOURS.full, label: 'level 5 or 5+ — at capacity' },
        { colour: BUS_COLOURS.unknown, label: 'load not known at this minute' }
    ];
}
