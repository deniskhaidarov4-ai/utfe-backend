// capacityLoads.js — what rides on each departure, and who is left behind.
//
// 2.4.3. Until now the model allocated riders to routes and stops but never asked whether the bus
// could CARRY them: capacity was not an input and "how many people cannot get on" was not an
// output anywhere. This module closes that gap and nothing else. Given one route's window demand
// (who wanted to board and alight at each stop) and the route's own departures inside that window,
// it returns a head count per departure per stop, the department's level for it, and the passengers
// who did not fit.
//
// THE NATIVE UNIT IS A HEAD COUNT. The 1-5 level is a projection of it through
// demandLevels.assessLoad() (AGENTS.md §8d D14). Never the reverse: a level is a band, and a band
// cannot be turned back into passengers.
//
// THREE THINGS THIS DELIBERATELY DOES NOT DO:
//   1. ONE ROUTE AT A TIME. A rider who cannot board waits for a later departure of THIS route.
//      Moving the remainder to another route on the same place pair is allocation.js's 2.4.5 layer,
//      which runs after this and reports the final per-pair rejection. This module alone is not the
//      network's refusal count.
//   2. UNIFORM ARRIVALS INSIDE THE WINDOW. The model knows the window's stop totals, not the queue
//      at 08:12, so riders are shared between departures by WHEN THEY ARRIVE: each departure carries
//      the arrivals since the previous one. This is the same arrival model the wait weight already
//      uses (serviceSchedule.waitWeight), and it is interpolation, not observation.
//   3. CLIPPING AT PHYSICAL CAPACITY ONLY. A target level is policy ("we accept up to level 3"),
//      not physics (D14). Exceeding a target creates no unmet demand here; only level 5 does.
//
// The tail is not invented. Riders who arrive after the last departure inside the window are not
// charged to a bus they do not take; they are reported as `spilled`, and allocation.js offers them
// only to a later same-pair departure and rejects them if none exists. So
// boarded + unmet + spilled = the window's riders, exactly.

import { vehicleCapacities, assessLoad } from './demandLevels.js';
import { MINUTES_PER_DAY } from './demandProfiles.js';
import { runsServingStop } from './serviceSchedule.js';

export const ARRIVAL_ASSUMPTION =
    'riders are shared between departures by when they arrive (uniform arrivals between departures)';

export const REASSIGNMENT_NOTE =
    'Riders refused here wait for later departures on this route. Cross-route reassignment on the same place pair, and the final rejected counts, are network-level results; this panel does not move riders between routes.';

// One departure's share of the window, and the tail nobody inside the window carries.
//
// `departures` is the route's FULL departure list; `window` is { startMin, lengthMin }. The window
// may wrap midnight (the night period does), so departures are shifted the way the solver already
// counts them. A departure exactly at the window start serves the arrivals before the window, so its
// share is zero here — those riders belong to the previous window's demand, not to this one.
//
// Weights + tailWeight = 1 by construction: they tile the window exactly once.
export function departureWeights(departures, window = {}) {
    const list = (Array.isArray(departures) ? departures : [])
        .map(Number)
        .filter(Number.isFinite)
        .sort((a, b) => a - b);
    const start = Number(window.startMin);
    const length = Number(window.lengthMin);
    if (!Number.isFinite(start) || !(length > 0)) {
        return { entries: [], tailWeight: 1, span: null };
    }
    const end = start + length;
    const inside = [];
    let previousBefore = null;
    for (const minute of list) {
        const shifted = minute < start ? minute + MINUTES_PER_DAY : minute;
        if (shifted >= start && shifted < end) inside.push(shifted);
        // The latest service before the window: the previous departure of this window's first bus.
        const earlier = minute >= start ? minute - MINUTES_PER_DAY : minute;
        if (previousBefore == null || earlier > previousBefore) previousBefore = earlier;
    }

    // A bus that departs exactly when the window opens has no gap before it, so the interval
    // method gave it weight 0 and the first departure of every route carried nobody while the
    // second carried a full headway (owner, 2026-02-20: "first departures don't have ANY
    // ridership"). That is a boundary artefact, not absent demand: give the first bus the same
    // gap as the following one and extend the normaliser by that gap. The window's riders are
    // unchanged and still tile exactly once; the first bus now carries the riders who were
    // already waiting when it left. Only applied when no earlier departure exists and there is at
    // least a second departure to borrow the gap from.
    let previous = previousBefore == null ? start : Math.max(start, previousBefore);
    let leadGap = 0;
    if (inside.length > 1 && previous <= start && inside[0] <= start + 1e-9) {
        leadGap = inside[1] - inside[0];
        previous = start - leadGap;
    }
    const normaliser = length + leadGap;
    const entries = [];
    for (const minute of inside) {
        entries.push({ minute, weight: (minute - previous) / normaliser });
        previous = minute;
    }
    const tailWeight = inside.length ? (end - inside[inside.length - 1]) / normaliser : 1;
    return { entries, tailWeight, span: { startMin: start, lengthMin: length, endMin: end } };
}

// A leg's stops in travel order, with a repeated stop's flow counted ONCE. A route may revisit a
// stop inside one leg; the solver's flow map is keyed per stop, so charging it again on the second
// visit would invent boarders. The first visit takes the whole figure and the later one takes none,
// which keeps every total intact.
function legRows(leg) {
    const stops = Array.isArray(leg && leg.stops) ? leg.stops : [];
    const board = (leg && leg.board) || {};
    const alight = (leg && leg.alight) || {};
    const seen = new Set();
    const rows = [];
    for (const stopId of stops) {
        if (!stopId) continue;
        if (seen.has(stopId)) { rows.push({ stopId, board: 0, alight: 0, repeat: true }); continue; }
        seen.add(stopId);
        rows.push({
            stopId,
            board: Math.max(0, Number(board[stopId]) || 0),
            alight: Math.max(0, Number(alight[stopId]) || 0),
            repeat: false
        });
    }
    return rows;
}

/**
 * Per departure, per stop: who was on board, who boarded, who was refused, and the level.
 *
 * `legs`: [{ legIndex, stops: [stopId…], board: {stopId: n}, alight: {stopId: n} }] in travel
 *         order. A run walks every leg in sequence, so the load carries across an end stop.
 * `vehicle`: the route's assigned vehicle record, or null. Null means capacity is UNKNOWN, not zero:
 *         head counts are still reported, levels and unmet demand are not invented.
 * `stopOffsets`: one array per leg of minutes FROM THE DEPARTURE to each stop of that leg
 *         (routeCapacity.stopClockOffsets). Optional: without it every stop's `minute` is null, so a
 *         route with no timed path shows no clock rather than a plausible-looking one. Schedule, not
 *         demand — it changes no head count.
 * `cells`: one nested map per leg, `cells[leg][boardStop][alightStop] = riders`, the same window
 *         flows the solver allocated. Optional but STRONGLY preferred: it is what lets an alighting
 *         be the riders who actually boarded. Without it a leg falls back to clipping each stop's
 *         alighting demand to the head count (the coarse path), which over-alights when the bus was
 *         refusing people upstream — see the note on carriedDestination below.
 *
 * Returns floats for conservation and never rounds: the display rounds, the arithmetic does not.
 */
export function perDepartureLoads({ legs, departures, window, vehicle, stopOffsets, cells, stopIndices, spanStarts, spanEnds } = {}) {
    const caps = vehicleCapacities(vehicle);
    const capacityKnown = caps.total > 0;
    const { entries, tailWeight } = departureWeights(departures, window);
    const legsInOrder = (Array.isArray(legs) ? legs : []).map((leg, position) => ({
        legIndex: leg && leg.legIndex != null ? leg.legIndex : 0,
        rows: legRows(leg),
        indices: Array.isArray(stopIndices) && Array.isArray(stopIndices[position]) ? stopIndices[position] : null
    }));
    // schema 22: a run's start/end are NUMERIC stop positions aligned to `departures` (and to the
    // entries departureWeights() kept). When every run is full-route the whole block is skipped, so
    // the old numbers are not merely equal — they are computed by the old expression.
    const spanActive = Array.isArray(spanStarts) && Array.isArray(spanEnds)
        && (spanStarts.some(Number.isFinite) || spanEnds.some(Number.isFinite));
    // Which runs serve each stop, and what share of the stop's demand they therefore carry. A stop
    // no run serves is spilled, not silently dropped: conservation is a promise this table makes.
    function stopService(index) {
        if (!spanActive || !Number.isFinite(index)) return null;
        return runsServingStop(spanStarts, spanEnds, index);
    }

    // The window's own totals, before any departure is considered. These are what the report must
    // reconcile to: every rider either boarded inside the window, was refused, or arrived after the
    // last departure (spilled) and is rejected for this period.
    let boardings = 0;
    let alightings = 0;
    let repeatedStops = 0;
    for (const leg of legsInOrder) {
        for (const row of leg.rows) {
            boardings += row.board;
            alightings += row.alight;
            if (row.repeat) repeatedStops++;
        }
    }

    // One service descriptor per stop, so the departure loop does not re-ask the same question.
    const serviceRows = legsInOrder.map(leg => leg.rows.map((row, stopPosition) => {
        const globalIndex = leg.indices ? leg.indices[stopPosition] : null;
        const serving = stopService(globalIndex);
        const all = !serving || serving.length >= entries.length;
        let servedWeight = 0;
        if (serving) for (const i of serving) servedWeight += Number(entries[i] && entries[i].weight) || 0;
        return {
            globalIndex,
            serving,
            all,
            servedWeight,
            scale: servedWeight > 0 ? 1 / servedWeight : 0
        };
    }));
    const anyPartial = serviceRows.some(leg => leg.some(row => row.serving && !row.all));
    // The first clock at which this stop's tail demand can exist: the last run that serves it, or
    // the window start when no run calls there at all. A competing route may only carry the tail on
    // a departure strictly after this minute.
    const tailSince = (legPosition, stopPosition, info) => {
        let index = null;
        if (!info || !info.serving) index = entries.length - 1;
        else if (info.serving.length) index = info.serving[info.serving.length - 1];
        if (index == null || !entries[index]) {
            const start = Number(window && window.startMin);
            return Number.isFinite(start) ? start : null;
        }
        const offsets = Array.isArray(stopOffsets) ? stopOffsets[legPosition] : null;
        const offset = Array.isArray(offsets) ? offsets[stopPosition] : null;
        return Number.isFinite(offset) ? entries[index].minute + offset : null;
    };

    let boarded = 0;
    let unmet = 0;
    let spilled = 0;
    // Per stop, not just per route: 2.4.5 must name the place pair a rider was rejected on, and a
    // window tail is a rejection only when no later same-pair departure exists. This is the demand
    // the departure loop never processes, kept separate from a refusal at a departure.
    const spillByStop = [];
    if (!anyPartial) {
        // The old expression, unchanged, for a route whose every run serves the whole route.
        spilled = boardings * tailWeight;
        for (let legPosition = 0; legPosition < legsInOrder.length; legPosition++) {
            const leg = legsInOrder[legPosition];
            for (let stopPosition = 0; stopPosition < leg.rows.length; stopPosition++) {
                const row = leg.rows[stopPosition];
                const count = row.board * tailWeight;
                if (count > 0) spillByStop.push({
                    legIndex: leg.legIndex, stopId: row.stopId, count,
                    sinceMinute: tailSince(legPosition, stopPosition, serviceRows[legPosition][stopPosition])
                });
            }
        }
    } else {
        // A stop served by only some runs carries only those runs' share; the rest of its demand
        // (including the window tail) is reported as waiting, never quietly dropped.
        serviceRows.forEach((leg, legPosition) => {
            leg.forEach((info, stopPosition) => {
                const row = legsInOrder[legPosition].rows[stopPosition];
                const board = row.board;
                const count = !info.serving || info.all
                    ? board * tailWeight
                    : board * Math.max(0, 1 - info.servedWeight);
                spilled += count;
                if (count > 0) {
                    spillByStop.push({
                        legIndex: legsInOrder[legPosition].legIndex,
                        stopId: row.stopId,
                        count,
                        sinceMinute: tailSince(legPosition, stopPosition, info)
                    });
                }
            });
        });
    }
    let peakLoad = 0;
    let peakMinute = null;
    let peakLevel = null;
    let saturated = 0;
    let passUps = 0;
    let reboarded = 0;
    let stranded = 0;
    const strandedByStop = [];
    // Riders refused by one departure wait for the next run that calls at the SAME stop. This is the
    // later-departure half of 2.4.5; allocation.js layers cross-route reassignment on top. The queue
    // is keyed by leg and stop POSITION, not by stop id: a loop leg may visit one stop twice, and a
    // rider refused at the first visit must not be teleported onto the second.
    const waiting = new Map();
    // When the riders still queued at a stop first arrived there. A competing route can only carry
    // them on a departure strictly after that clock; using the route's LAST departure would refuse a
    // rider who has been standing at the stop since the morning. Cleared when the queue empties.
    const waitingSince = new Map();
    const departureRows = [];

    // Who the riders at this stop are, BY DESTINATION, as absolute head counts. The new arrivals use
    // the solver's cells (or the alighting demand ahead when it has none); the queue brings its own
    // destinations. Both are shared in the same proportion, because a refusal is proportional.
    function wantedByDestination(row, legCells, leg, stopPosition, newWants, queued) {
        const byDest = new Map();
        if (queued) for (const [dest, count] of queued) byDest.set(dest, (byDest.get(dest) || 0) + count);
        if (!(newWants > 0)) return byDest;
        const shares = new Map();
        let total = 0;
        const from = legCells ? legCells[row.stopId] : null;
        if (from) {
            for (const dest in from) {
                const amount = Math.max(0, Number(from[dest]) || 0);
                if (amount > 0) { shares.set(dest, amount); total += amount; }
            }
        }
        if (!(total > 0)) {
            let ahead = 0;
            for (let k = stopPosition + 1; k < leg.rows.length; k++) ahead += Math.max(0, Number(leg.rows[k].alight) || 0);
            if (ahead > 0) {
                for (let k = stopPosition + 1; k < leg.rows.length; k++) {
                    const amount = Math.max(0, Number(leg.rows[k].alight) || 0);
                    if (amount <= 0) continue;
                    const dest = leg.rows[k].stopId;
                    shares.set(dest, (shares.get(dest) || 0) + amount);
                    total += amount;
                }
            }
        }
        if (total > 0) {
            for (const [dest, amount] of shares) byDest.set(dest, (byDest.get(dest) || 0) + newWants * (amount / total));
        }
        return byDest;
    }

    for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
        const entry = entries[entryIndex];
        let onboard = 0;
        let depBoarded = 0;
        let depUnmet = 0;
        let depPeak = 0;
        let worstUnmet = null;
        const legRowsOut = [];

        for (let legPosition = 0; legPosition < legsInOrder.length; legPosition++) {
            const leg = legsInOrder[legPosition];
            const offsets = Array.isArray(stopOffsets) ? stopOffsets[legPosition] : null;
            const legCells = Array.isArray(cells) ? cells[legPosition] : null;
            // Who is on board, BY WHERE THEY GET OFF. Without this, an alighting demand that belongs
            // to a rider refused upstream still "gets off" and drains the bus before the end of the
            // run: on route 39 the tail then read "0 on board" while the segment table reported 394
            // riders crossing the last link. With it, an alighting is the people who actually boarded.
            const carried = new Map();
            const stopsOut = [];
            for (let stopPosition = 0; stopPosition < leg.rows.length; stopPosition++) {
                const row = leg.rows[stopPosition];
                const info = serviceRows[legPosition][stopPosition];
                // A run that does not serve this stop is absent from it: no boarding, no alighting and
                // no row in the departure. Its demand is carried by the runs that DO serve it (see
                // serviceRows), never credited to this one.
                if (info.serving && !info.all && !info.serving.includes(entryIndex)) continue;
                // A partially served stop renormalises its demand over the runs that serve it, so the
                // stop's total is preserved instead of vanishing with the runs that skip it.
                const weight = info.serving && !info.all && info.servedWeight > 0
                    ? entry.weight * info.scale
                    : entry.weight;
                // The riders who planned to get off here: the ones actually carried, when the solver's
                // cells are available; otherwise the stop's own demand, clipped to the head count.
                const destinedHere = carried.get(row.stopId) || 0;
                // A leg ends at an end stop and the solver builds no pair across it, so nobody rides
                // past the last stop: the bus is empty there by construction, and saying so also
                // catches anyone the cells failed to place. A run that ends mid-route is the same
                // claim: nothing is carried beyond the stop where its service stops.
                const lastStopOfLeg = stopPosition === leg.rows.length - 1;
                const lastStopOfRun = spanActive && spanEnds[entryIndex] != null
                    && Number.isFinite(info.globalIndex) && info.globalIndex === Number(spanEnds[entryIndex]);
                const alight = lastStopOfLeg || lastStopOfRun
                    ? onboard
                    : Math.min(onboard, legCells ? destinedHere : row.alight * weight);
                if (legCells) carried.delete(row.stopId);
                const arriving = onboard - alight;
                const key = `${legPosition}::${stopPosition}`;
                const offset = Array.isArray(offsets) ? offsets[stopPosition] : null;
                const stopMinute = Number.isFinite(offset) ? entry.minute + offset : null;
                const queuedSince = waitingSince.get(key) ?? null;
                const queued = waiting.get(key) || null;
                let queuedTotal = 0;
                if (queued) for (const count of queued.values()) queuedTotal += count;
                const newWants = row.board * weight;
                const wants = newWants + queuedTotal;
                // Physical capacity is the only limit (see the header). Without a vehicle nothing
                // can be clipped, so everyone who wants to board does and no unmet demand is claimed.
                const room = capacityKnown ? Math.max(0, caps.total - arriving) : Infinity;
                const got = Math.min(wants, room);
                const refused = Math.max(0, wants - got);
                // Who is waiting here, by destination. The queue and the new arrivals are both shared
                // in the same proportion, which is what proportional pass-up means in head counts.
                const byDest = wantedByDestination(row, legCells, leg, stopPosition, newWants, queued);
                let knownWants = 0;
                for (const count of byDest.values()) knownWants += count;
                let placedBoarded = 0;
                let placedRefused = 0;
                const nextQueue = new Map();
                if (knownWants > 0 && wants > 0) {
                    const boardFactor = got / wants;
                    const refusedFactor = refused / wants;
                    for (const [dest, count] of byDest) {
                        const boardedHere = count * boardFactor;
                        if (boardedHere > 0) carried.set(dest, (carried.get(dest) || 0) + boardedHere);
                        placedBoarded += boardedHere;
                        const refusedHere = count * refusedFactor;
                        if (refusedHere > 0) {
                            nextQueue.set(dest, (nextQueue.get(dest) || 0) + refusedHere);
                            placedRefused += refusedHere;
                        }
                    }
                }
                // A rider with no known destination cannot be carried forward honestly; count it now,
                // against the stop, so allocation can still name the place pair and reject it.
                const strandedHere = refused - placedRefused;
                if (strandedHere > 1e-9) {
                    stranded += strandedHere;
                    strandedByStop.push({ legIndex: leg.legIndex, stopId: row.stopId, count: strandedHere, sinceMinute: stopMinute });
                }
                if (queuedTotal > 0) reboarded += got * (queuedTotal / wants);
                waiting.delete(key);
                waitingSince.delete(key);
                if (nextQueue.size) {
                    waiting.set(key, nextQueue);
                    waitingSince.set(key, queuedSince ?? stopMinute);
                }
                onboard = arriving + got;

                depBoarded += got;
                depUnmet += refused;
                if (onboard > depPeak) depPeak = onboard;
                if (refused > 0 && (!worstUnmet || refused > worstUnmet.count)) {
                    worstUnmet = { stopId: row.stopId, count: refused };
                }

                stopsOut.push({
                    stopId: row.stopId,
                    // When the bus is at this stop: the departure minute plus the run's own running
                    // time to here. Null when the route has no timed path (never a guess).
                    minute: stopMinute,
                    alighted: alight,
                    arriving,
                    wanted: wants,
                    boarded: got,
                    unmet: refused,
                    onboard,
                    // A level is a projection of the head count through the department's own scale.
                    level: capacityKnown ? assessLoad(onboard, vehicle).level : null,
                    passUp: capacityKnown && refused > 0
                });
            }
            legRowsOut.push({ legIndex: leg.legIndex, stops: stopsOut });
        }

        boarded += depBoarded;
        const depLevel = capacityKnown ? assessLoad(depPeak, vehicle).level : null;
        if (depPeak > peakLoad) { peakLoad = depPeak; peakMinute = entry.minute; peakLevel = depLevel; }
        if (capacityKnown) {
            if (depPeak >= caps.total) saturated++;
            if (depUnmet > 0) passUps++;
        }
        departureRows.push({
            minute: entry.minute,
            weight: entry.weight,
            legs: legRowsOut,
            boarded: depBoarded,
            unmet: depUnmet,
            peakLoad: depPeak,
            level: depLevel,
            passUp: capacityKnown && depUnmet > 0,
            worstUnmet
        });
    }

    // A refusal is not yet a rejection: the queue carries it to the next run that calls at the same
    // stop. Whatever is still waiting after the last departure could not be served inside this
    // window, and is the route's final unmet demand. `stranded` is demand whose destination the
    // model never knew, which cannot be queued honestly.
    let waitingTotal = 0;
    const unmetByStop = [];
    for (const [key, queue] of waiting) {
        let count = 0;
        for (const value of queue.values()) count += value;
        waitingTotal += count;
        if (!(count > 0)) continue;
        const [legPosition, stopPosition] = key.split('::').map(Number);
        const leg = legsInOrder[legPosition];
        const row = leg && leg.rows[stopPosition];
        if (row) unmetByStop.push({ legIndex: leg.legIndex, stopId: row.stopId, count, sinceMinute: waitingSince.get(key) ?? null });
    }
    for (const item of strandedByStop) unmetByStop.push(item);
    const finalUnmet = capacityKnown ? waitingTotal + stranded : null;
    unmet = finalUnmet || 0;

    return {
        capacityKnown,
        capacityPerRun: capacityKnown ? caps.total : null,
        seated: capacityKnown ? caps.seated : null,
        standing: capacityKnown ? caps.standing : null,
        runs: entries.length,
        legs: legsInOrder.map(leg => ({ legIndex: leg.legIndex, stopCount: leg.rows.length })),
        departures: departureRows,
        spillByStop,
        unmetByStop,
        totals: {
            boardings,
            alightings,
            boarded,
            unmet: finalUnmet,
            // Riders who arrive after this window's last departure: they are offered to a later
            // same-pair departure by allocation.js, and rejected for this period if none exists.
            spilled,
            // Riders refused by an earlier run who boarded a later run of the SAME route inside this
            // window. They are counted once in `boarded`, never again in `unmet`.
            reboarded: capacityKnown ? reboarded : null,
            deferred: capacityKnown ? waitingTotal : null,
            attributed: boarded + (finalUnmet || 0),
            peakLoad,
            peakMinute,
            peakLevel,
            saturated: capacityKnown ? saturated : null,
            passUps: capacityKnown ? passUps : null,
            departuresWithRiders: departureRows.filter(d => d.boarded > 0).length,
            repeatedStops
        },
        assumptions: [ARRIVAL_ASSUMPTION, REASSIGNMENT_NOTE]
    };
}

// A route's capacity for a window, from the fleet that serves it: departures in the window × what
// one vehicle carries. This is a book capacity, not an achieved one — the achieved load comes from
// perDepartureLoads(), because a bus that nobody uses is not "full".
export function windowCapacity(runs, vehicle) {
    const caps = vehicleCapacities(vehicle);
    const n = Math.max(0, Math.floor(Number(runs) || 0));
    return {
        known: caps.total > 0 && n > 0,
        runs: n,
        perRun: caps.total > 0 ? caps.total : null,
        places: caps.total > 0 ? caps.total * n : null
    };
}

/**
 * The same departure as whole numbers that ADD UP.
 *
 * The report keeps floats — "floats for conservation, integers for display" — but three columns
 * rounded INDEPENDENTLY do not satisfy `In − Out = the change in On board`, and a planner is entitled
 * to add up the row they are reading. Owner, 2026-02-19: *"Are you sure this thing calculates
 * correctly?"* about a table whose rows were each off by one for exactly this reason. The arithmetic
 * was exact (the floats reconcile to ~1e-14); the display was not.
 *
 * So the DISPLAY sequence is rounded at the cumulative level: each printed In/Out is the difference
 * between consecutive rounded totals. That makes every row reconcile exactly, cannot swallow a small
 * event into its neighbour, and never produces a negative count (the cumulative totals are monotone).
 * The level is then projected from the PRINTED head count through the same assessLoad(), so the band
 * always belongs to the number beside it. Nothing here changes the report, any total, or the model.
 */
export function displayDeparture(departure, vehicle = null) {
    const capacityKnown = vehicle ? vehicleCapacities(vehicle).total > 0 : false;
    let cumIn = 0, cumOut = 0, prevIn = 0, prevOut = 0;
    let peakLoad = 0;
    const legs = [];
    for (const leg of (departure && departure.legs) || []) {
        const stops = [];
        for (const stop of leg.stops || []) {
            cumIn += Number(stop.boarded) || 0;
            cumOut += Number(stop.alighted) || 0;
            const roundedIn = Math.round(cumIn);
            const roundedOut = Math.round(cumOut);
            const onboard = roundedIn - roundedOut;
            stops.push({
                stopId: stop.stopId,
                minute: Number.isFinite(stop.minute) ? stop.minute : null,
                in: roundedIn - prevIn,
                out: roundedOut - prevOut,
                onboard,
                level: capacityKnown ? assessLoad(onboard, vehicle).level : null,
                // 5+ is about people left at the stop, not about the level: unmet demand decides it.
                passUp: Boolean(capacityKnown && stop.unmet > 0),
                unmet: Number(stop.unmet) || 0
            });
            prevIn = roundedIn;
            prevOut = roundedOut;
            if (onboard > peakLoad) peakLoad = onboard;
        }
        legs.push({ legIndex: leg.legIndex, stops });
    }
    return {
        minute: departure ? departure.minute : null,
        legs,
        peakLoad,
        level: capacityKnown ? assessLoad(peakLoad, vehicle).level : null
    };
}
