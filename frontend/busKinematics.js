// busKinematics.js — route geometry and the fleet arithmetic, and NOTHING that places a vehicle.
//
// This module used to own a second position engine: km = elapsed × speed, per-link times, no dwell.
// Wave 4B measured it against vehiclePositions.js on the real 426-stop workspace over 726 stop
// timestamps: every route disagreed. On 9 routes it was 5.00 min ahead because it omitted the
// interior end-stop pause; on the other 5 it was 0.35–4.22 min ahead because it ignored the stated
// speed floor. The worst same-minute gap was 3,078 m (route 226), 2,395 m on 167п. That engine has
// been deleted. vehiclePositions.js is the only one, and every marker, preview dot, capacity clock
// and load minute is now derived from it.
//
// What remains is the part that is not a position:
//   buildRoutePath   the polyline, link distances and per-link times (routeProfile builds it)
//   tripMinutes      length ÷ speed
//   routeMinutes     the sum of the link times, or length ÷ speed
//   routeFleet       the minimum fleet covering a departure list, standing time included
//   previewSummary   the counts a schedule preview shows (no placement)
//   peakConcurrency  peak overlap of runs, as intervals
//
// Dwell is NOT added here: the run's clock is vehiclePositions.routeRunClock(), because where a
// vehicle stands is a schedule rule (stopDwell.dwellPauses) and this module must not hold a second
// opinion about it. routeFleet takes the standing total from its caller.
//
// Pure: no state, no DOM, no map. Tier 1 tests the geometry against a hand-built polyline.

import { getDistance } from './geo.js';

// Straight-line fallback when a segment has no OSRM geometry. Flagged in the summary so the
// preview can say "2 of 12 segments are straight lines, not roads".
//
// `getSegmentMinutes(fromId, toId, km)` is optional. When it is absent the links carry no
// times and the caller's speed is used instead, which is the pre-2.4 behaviour and keeps the
// function usable for a rough check.
export function buildRoutePath(stopIds, getStop, getSegmentPath, getSegmentMinutes) {
    const ids = Array.isArray(stopIds) ? stopIds.filter(id => getStop(id)) : [];
    if (ids.length < 2) {
        return { points: [], stopOffsets: [], links: [], totalKm: 0, totalMinutes: null, straightSegments: 0, segments: 0 };
    }

    const points = [];
    const stopOffsets = [];
    const links = [];
    let totalKm = 0;
    let totalMinutes = 0;
    let anyMinutes = false;
    let straightSegments = 0;
    let segments = 0;

    const first = getStop(ids[0]);
    points.push([first.lat, first.lon]);
    stopOffsets.push({ stopId: ids[0], km: 0, minutes: 0 });

    for (let i = 1; i < ids.length; i++) {
        const fromId = ids[i - 1];
        const toId = ids[i];
        const from = getStop(fromId);
        const to = getStop(toId);
        segments++;

        const startKm = totalKm;
        const path = getSegmentPath ? getSegmentPath(fromId, toId) : null;
        // Accept the stored shape: an array of [lat, lon]. A degenerate path is treated as
        // missing rather than trusted.
        const usable = Array.isArray(path) && path.length >= 2 &&
            Array.isArray(path[0]) && Number.isFinite(path[0][0]);
        if (!usable) straightSegments++;

        const leg = usable ? path : [[from.lat, from.lon], [to.lat, to.lon]];
        let prev = points[points.length - 1];
        // Skip a duplicated first vertex (the path usually starts at the previous stop).
        const startAt = (Math.abs(leg[0][0] - prev[0]) < 1e-9 && Math.abs(leg[0][1] - prev[1]) < 1e-9) ? 1 : 0;

        for (let j = startAt; j < leg.length; j++) {
            const p = leg[j];
            if (!Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
            totalKm += getDistance(prev[0], prev[1], p[0], p[1]);
            points.push([p[0], p[1]]);
            prev = p;
        }

        // The stop must land exactly on the polyline end, even if the geometry overshot or
        // stopped short, so that "arrives at stop 5 at 07:12" is truthful.
        const last = points[points.length - 1];
        if (Math.abs(last[0] - to.lat) > 1e-9 || Math.abs(last[1] - to.lon) > 1e-9) {
            totalKm += getDistance(last[0], last[1], to.lat, to.lon);
            points.push([to.lat, to.lon]);
        }

        const linkKm = totalKm - startKm;
        let linkMinutes = null;
        let source = 'none';
        if (typeof getSegmentMinutes === 'function') {
            const resolved = getSegmentMinutes(fromId, toId, linkKm);
            const minutes = Number(resolved && resolved.minutes);
            if (Number.isFinite(minutes) && minutes > 0) {
                linkMinutes = minutes;
                source = (resolved && resolved.source) || 'derived';
                totalMinutes += minutes;
                anyMinutes = true;
            }
        }

        links.push({
            fromStopId: fromId,
            toStopId: toId,
            km: linkKm,
            minutes: linkMinutes,
            source,
            startKm,
            startMinute: anyMinutes ? totalMinutes - (linkMinutes || 0) : null
        });
        stopOffsets.push({ stopId: toId, km: totalKm, minutes: anyMinutes ? totalMinutes : null });
    }

    return {
        points,
        stopOffsets,
        links,
        totalKm,
        // null, not 0: "no per-link times were supplied" is different from "takes no time".
        totalMinutes: anyMinutes ? totalMinutes : null,
        straightSegments,
        segments
    };
}

// Minutes of travel needed to cover the whole route at a constant speed. With per-link times
// this is only the DEFAULT used to fill in links the planner has not typed.
export function tripMinutes(totalKm, speedKmH) {
    const speed = Number(speedKmH);
    if (!(totalKm > 0) || !(speed > 0)) return null;
    return (totalKm / speed) * 60;
}

// How long the whole route takes: the sum of the links if they carry times, otherwise the
// length at the given speed.
export function routeMinutes(path, speedKmH) {
    if (path && Number.isFinite(path.totalMinutes) && path.totalMinutes > 0) return path.totalMinutes;
    return tripMinutes(path ? path.totalKm : 0, speedKmH);
}

// Counts that make the preview honest about itself.
export function previewSummary(path, departures, speedKmH, dwellMinutes = 0) {
    const list = Array.isArray(departures) ? departures : [];
    const manualLinks = ((path && path.links) || []).filter(l => l.source === 'manual').length;
    const travel = routeMinutes(path, speedKmH);
    const dwell = Math.max(0, Number(dwellMinutes) || 0);
    return {
        totalKm: path ? path.totalKm : 0,
        // The run clock the markers use: driving time plus the pauses that fall INSIDE the run.
        tripMinutes: travel == null ? null : travel + dwell,
        departures: list.length,
        straightSegments: path ? path.straightSegments : 0,
        segments: path ? path.segments : 0,
        // How many links carry a time the planner typed, so a preview never implies the whole
        // route was measured when it is one junction.
        manualLinks,
        concurrentAtPeak: peakConcurrency(list, path, speedKmH, dwell),
        speedKmH,
        assumptions: [
            'constant speed on links with no typed time',
            dwell > 0 ? `${dwell} min of standing time inside the run` : 'no standing time inside the run',
            'no congestion'
        ],
        usesPerLinkTimes: Boolean(path && Number.isFinite(path.totalMinutes) && path.totalMinutes > 0)
    };
}

// Peak overlap of the runs, as intervals. A run occupies its vehicle from departure until it is back
// at the origin, standing time included; no position engine is involved, so this survives the
// deletion of busKinematics' old km-per-minute placement.
export function peakConcurrency(departures, path, speedKmH, dwellMinutes = 0) {
    const travel = routeMinutes(path, speedKmH);
    const list = (Array.isArray(departures) ? departures : []).filter(Number.isFinite);
    if (travel == null || !list.length) return 0;
    const cycle = travel + Math.max(0, Number(dwellMinutes) || 0);
    const events = [];
    for (const d of list) {
        events.push({ at: d, delta: 1 });
        events.push({ at: d + cycle, delta: -1 });
    }
    // An end at the same minute as a start is not an overlap: endings sort first.
    events.sort((a, b) => a.at - b.at || a.delta - b.delta);
    let active = 0;
    let best = 0;
    for (const event of events) {
        active += event.delta;
        if (active > best) best = active;
    }
    return best;
}

// The minimum number of resources that can cover a set of intervals, and the moment it peaks.
// Each interval occupies one vehicle from its start until it finishes; a vehicle cannot begin a
// second interval before it is free. For intervals this is exact, not an approximation: the
// answer is the largest number in progress at the same moment.
function minFleet(intervals) {
    if (!intervals.length) return { vehicles: 0, peakMinute: null };
    let vehicles = 0;
    let peakMinute = null;
    for (const iv of intervals) {
        const inProgress = intervals.filter(other => other.start <= iv.start && iv.start < other.end).length;
        if (inProgress > vehicles) { vehicles = inProgress; peakMinute = iv.start; }
    }
    return { vehicles, peakMinute };
}

// The fleet for one route.
//
// ONE LAP PER RUN. A route's stop list already contains the way home where there is one (owner,
// 2026-02-19), so a "lap" is the whole journey and there is no second direction to add. What
// extends the cycle beyond the driving is the time the vehicle stands at the points the planner
// marked as END STOPS — each pause, each time it is reached.
//
// So cycle = lap + standing time, and `standingMinutes` is that total (stopDwell.routeDwell()).
//
// The cycle is NOT doubled. It was, briefly, while the code still believed a "return direction"
// existed separately from the stop list: `travel * 2 + both ends` doubled a lap that already
// included the way back and inflated the fleet by about half. The regression check is that a
// there-and-back route's cycle equals its lap plus its standing time, full stop.
export function routeFleet(departures, path, speedKmH, standingMinutes = 0) {
    const travel = routeMinutes(path, speedKmH);
    const standing = Math.max(0, Number(standingMinutes) || 0);
    const list = (Array.isArray(departures) ? departures : []).filter(m => Number.isFinite(m)).sort((a, b) => a - b);
    const cycleMinutes = travel == null ? null : travel + standing;

    if (travel == null || !(travel > 0) || !list.length) {
        return {
            vehicles: 0, runs: list.length, tripMinutes: travel, standingMinutes: standing,
            cycleMinutes, peakMinute: null, busMinutes: 0, busHours: 0, busKm: 0
        };
    }

    // A bus is busy from its departure until it is back where it started, standing time included.
    const { vehicles, peakMinute } = minFleet(list.map(d => ({ start: d, end: d + cycleMinutes })));

    return {
        vehicles,
        runs: list.length,
        tripMinutes: travel,
        standingMinutes: standing,
        cycleMinutes,
        peakMinute,
        busMinutes: travel * list.length,
        busHours: (travel * list.length) / 60,
        busKm: (path ? path.totalKm : 0) * list.length
    };
}
