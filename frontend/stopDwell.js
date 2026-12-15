// stopDwell.js — how long a bus stands at each END STOP.
//
// Owner, 2026-02-19: *"Do we take into account time spent by buses on the end-stops? ... What about
// if we had shown specific end-stops of the route (if it has any, circular routes don't!) and could
// assign the time to them. A route can have a single end-stop as well. Does this logic blend with
// our end-stop markers?"*
//
// It does, and they were the right thing to ask about. `stopRef.isEndStop` already exists in the
// data: the planner marks end stops with 🛑, and `allocation.js` splits the route into LEGS at
// exactly those points. So an end stop is not "the end of the route" — it is a place where the
// vehicle stops being one service and starts being the next. That is precisely where time is spent.
//
// So dwell is attached to the marked END STOPS, one figure each, and every one of those figures is
// spent once per run:
//
//   no end stops (a circular route)  -> no dwell at all, and the editor shows no fields
//   one end stop                     -> one pause per run
//   two or more end stops            -> one pause at each, per run
//
// Owner, 2026-02-19, second correction: *"We need to take into account time of both end-stops once.
// Now it ignores the first one."* The earlier version excluded the stop the run DEPARTS from, on the
// reasoning that the wait before the first departure is the headway rather than a turnaround. That
// was wrong for a cycle: the bus stands at its starting terminus before it leaves again on the next
// run, and a frequency has to pay for that standing time. Excluding it understated the cycle — and
// so understated the fleet — on every route whose stop list does not close back on its own start.
//
// A route whose list closes (A…B…A) is unaffected in total: A was already counted once, on the way
// back. What changes is the one-way list (Stop 1 … Stop 46), where Stop 1's figure is now counted
// instead of being silently discarded.
//
// The default is the department's 5 minutes. It is applied when a stop has no figure of its own and
// is NEVER written into the workspace (A8), so changing the default later changes every stop that
// never set one. An entered 0 is kept: "this bus leaves again immediately" is a statement.

export const DEFAULT_DWELL_MINUTES = 5;
export const MIN_DWELL_MINUTES = 0;
// Six hours. A bus standing longer than that is not a turnaround, and a typo of 2400 instead of 240
// would silently destroy the fleet calculation.
export const MAX_DWELL_MINUTES = 360;

function clampDwell(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    return Math.min(MAX_DWELL_MINUTES, Math.max(MIN_DWELL_MINUTES, Math.round(n)));
}

// The stored map: stopId -> whole minutes. Junk and negative entries are dropped rather than
// carried forward for every later reader to defend against.
export function normalizeStopDwell(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const key of Object.keys(raw)) {
        const stopId = String(key || '').trim();
        if (!stopId) continue;
        const minutes = clampDwell(raw[key]);
        if (minutes == null) continue;
        out[stopId] = minutes;
    }
    return out;
}

// The FIELDS: one per end stop, however many times the run reaches it.
//
// Owner, 2026-02-19: *"If we have A-B-A — we need two fields! Number of fields is equal to the
// number of end-stops, full stop! It's just that we apply A's layover time only after leg B-A, i.e.
// once!"* So the panel is a list of the route's end stops, and the count of fields is the count of
// stops — not the count of visits.
export function endStopIds(route) {
    const refs = Array.isArray(route && route.stopRefs) ? route.stopRefs : [];
    const seen = new Set();
    const out = [];
    for (const ref of refs) {
        if (!ref || !ref.id || !ref.isEndStop) continue;
        if (seen.has(ref.id)) continue;
        seen.add(ref.id);
        out.push(ref.id);
    }
    return out;
}

// The PAUSES: where that time is actually spent during a run — once at every end stop.
//
// Owner, 2026-02-19, second correction: *"We need to take into account time of both end-stops
// once. Now it ignores the first one."* So the departure stop is included: the vehicle stands there
// before its next run, and the cycle a frequency needs has to contain that standing time. Every end
// stop therefore contributes exactly one pause, whatever the list does around it — the stop a closed
// list returns to is not counted twice, and the stop a one-way list starts from is no longer
// dropped.
export function endStopOccurrences(route) {
    const refs = Array.isArray(route && route.stopRefs) ? route.stopRefs : [];
    const seen = new Set();
    const out = [];
    refs.forEach((ref, index) => {
        if (!ref || !ref.id || !ref.isEndStop) return;
        if (seen.has(ref.id)) return;
        seen.add(ref.id);
        out.push({ stopId: ref.id, index });
    });
    return out;
}

export function stopsMarkedAsEnd(route) {
    const refs = Array.isArray(route && route.stopRefs) ? route.stopRefs : [];
    return refs.map((r, index) => ({ ref: r, index })).filter(x => x.ref && x.ref.isEndStop).map(x => x.ref.id);
}

// The effective figure for one stop: entered, or the department's default.
export function dwellForStop(route, stopId) {
    const stored = normalizeStopDwell(route && route.stopDwell);
    return Object.prototype.hasOwnProperty.call(stored, stopId) ? stored[stopId] : DEFAULT_DWELL_MINUTES;
}

export function isDwellEntered(route, stopId) {
    const stored = normalizeStopDwell(route && route.stopDwell);
    return Object.prototype.hasOwnProperty.call(stored, stopId);
}

// Immutable setter. `null` means "go back to the default" and removes the entry, so a cleared field
// and an entered 0 stay different things.
export function setStopDwell(route, stopId, minutes) {
    const next = { ...((route && route.stopDwell) || {}) };
    if (!stopId) return next;
    const value = minutes === null || minutes === undefined || minutes === '' ? null : clampDwell(minutes);
    if (value === null) delete next[stopId];
    else next[stopId] = value;
    return normalizeStopDwell(next);
}

// The whole picture: one ROW per end stop (the fields the planner sees), and the number of times
// each of those times is actually applied during one run.
export function routeDwell(route) {
    const fields = endStopIds(route);
    const occurrences = endStopOccurrences(route);
    const pauses = new Map();
    for (const occurrence of occurrences) {
        pauses.set(occurrence.stopId, (pauses.get(occurrence.stopId) || 0) + 1);
    }

    const rows = fields.map(stopId => ({
        stopId,
        minutes: dwellForStop(route, stopId),
        entered: isDwellEntered(route, stopId),
        appliedCount: pauses.get(stopId) || 0
    }));

    const totalMinutes = rows.reduce((sum, row) => sum + row.minutes * row.appliedCount, 0);

    return {
        rows,
        totalMinutes,
        endStopCount: fields.length,
        pauseCount: occurrences.length,
        hasEndStops: fields.length > 0,
        anyEntered: rows.some(r => r.entered)
    };
}

// The one number the fleet needs.
export function dwellMinutes(route) {
    return routeDwell(route).totalMinutes;
}

// WHERE the standing happens INSIDE a run, by the stop's index in the route's stop list.
//
// routeDwell()'s total is the cycle figure: it includes the stand at the stop a run starts from,
// because the bus waits there before its next departure. That wait is NOT part of this run's clock,
// or a vehicle would sit at the origin for minutes after its own departure time. The same is true of
// the terminus, where the stand happens after the run has ended. So this returns only the pauses
// between the first and the last stop, one per end stop:
//
//   A…B…A   A's pause is at the closing A (outside the run) and B's is inside  -> B only
//   A…B…A…C A's pause is at the middle A (inside), and C closes the run         -> A + B
//   Stop 1 … Stop 46 (one-way)                                                  -> every interior end stop
//
// WHY THIS LIVES HERE AND NOT IN THE ENGINE. The engine turns link times into minutes; which stop
// stands and for how long is the schedule's rule. renderers and the capacity report both ask for the
// same paused run clock, and two copies of this index rule is exactly how the marker and the load
// table start disagreeing about the minute a bus reaches stop 12.
export function dwellPauses(route) {
    const refs = Array.isArray(route && route.stopRefs) ? route.stopRefs : [];
    const n = refs.length;
    const byIndex = new Map();
    const seen = new Set();
    refs.forEach((ref, index) => {
        if (!ref || !ref.id || !ref.isEndStop || seen.has(ref.id)) return;
        seen.add(ref.id);
        // A stop that starts the run is reached again later on a closed list; the pause belongs at
        // that later visit, not at the origin where it would delay a bus that has already left.
        let at = index;
        if (at === 0) {
            for (let k = 1; k < n; k++) {
                if (refs[k] && refs[k].id === ref.id) { at = k; break; }
            }
        }
        if (at > 0 && at < n - 1) {
            const minutes = dwellForStop(route, ref.id);
            if (minutes > 0) byIndex.set(at, minutes);
        }
    });
    let insideMinutes = 0;
    for (const minutes of byIndex.values()) insideMinutes += minutes;
    const key = `dwell:${[...byIndex.entries()].map(([index, minutes]) => `${index}=${minutes}`).join(',')}|${routeDwell(route).totalMinutes}`;
    return {
        byIndex,
        insideMinutes,
        totalMinutes: routeDwell(route).totalMinutes,
        // A deterministic key, so the track cache cannot hand a no-dwell clock to a caller that
        // asked for the paused one (or the reverse) after a planner edits an end stop.
        key,
        // What buildTrack expects: (stopId, index) -> whole minutes.
        resolve: (stopId, index) => byIndex.get(index) || 0
    };
}

export function describeDwell(route) {
    const dwell = routeDwell(route);
    if (!dwell.hasEndStops) {
        return { ...dwell, label: 'no end stops, so no standing time is added', provenance: 'none' };
    }
    if (!dwell.pauseCount) {
        return { ...dwell, label: 'no pause during the run, so no standing time is added', provenance: 'none' };
    }
    const each = new Set(dwell.rows.map(r => r.minutes));
    const label = each.size === 1
        ? `${dwell.rows[0].minutes} min at each end stop`
        : `${dwell.totalMinutes} min across the route's end stops`;
    return {
        ...dwell,
        label,
        provenance: dwell.anyEntered ? 'entered' : 'default',
        isDefault: !dwell.anyEntered
    };
}
