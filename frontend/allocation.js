import { state, getAttractionMass } from './state.js';
import { getRoadDistance } from './geo.js';
import { computePlaces, computeRawOD, computeRawODSignature } from './places.js';
import { getSegmentGeometry } from './api.js';
import { getDemandPlaceOD, getDemandWiringSignature, isDemandModelEnabled } from './demandwiring.js';
import { logitShares, stopPairCosts, timePenalisedShares } from './allocationMath.js';
import { findVehicle, resolveService } from './operatingModel.js';
import { vehicleCapacities } from './demandLevels.js';
import { expandDepartures, runsServingStop, waitPenaltyMinutes } from './serviceSchedule.js';
import { MINUTES_PER_DAY } from './demandProfiles.js';
import { DEFAULT_PERIODS } from './periods.js';
import { normalizeFareCollection, dwellMapFromFlows } from './dwellModel.js';
import { routeCycleMinutes } from './vehiclePositions.js';
import { buildRouteCapacity } from './routeCapacity.js';

export function getValidSegments(routeStopRefs) {
    if (!Array.isArray(routeStopRefs)) return [];
    const segments = []; 
    let currentStartId = null; 
    let currentDist = 0;
    let currentPath = [];
    let currentSubSegments = [];
    let lastStopId = null;
    let legIndex = 0;

    for (let i = 0; i < routeStopRefs.length; i++) {
        const ref = routeStopRefs[i]; 
        if (!ref || !ref.id) continue;
        const s = state.stopDatabase[ref.id]; 
        if (!s) continue;
        
        const lat = parseFloat(s.lat);
        const lon = parseFloat(s.lon);
        if (isNaN(lat) || isNaN(lon)) continue;
        
        const tLat = s.trajectoryLat !== undefined ? s.trajectoryLat : lat;
        const tLon = s.trajectoryLon !== undefined ? s.trajectoryLon : lon;

        if (i > 0) {
            const prevRef = routeStopRefs[i-1];
            const prev = prevRef && prevRef.id ? state.stopDatabase[prevRef.id] : null; 
            if (prev) {
                const pLat = parseFloat(prev.lat);
                const pLon = parseFloat(prev.lon);
                if (!isNaN(pLat) && !isNaN(pLon)) {
                    const ptLat = prev.trajectoryLat !== undefined ? prev.trajectoryLat : pLat;
                    const ptLon = prev.trajectoryLon !== undefined ? prev.trajectoryLon : pLon;

                    const subKey = `${prevRef.id}||${s.id}`;
                    const geo = getSegmentGeometry(prevRef.id, s.id);
                    
                    const hopDist = getRoadDistance(geo, {lat: ptLat, lon: ptLon}, {lat: tLat, lon: tLon});
                    currentDist += hopDist;
                    
                    const stepPath = (geo && Array.isArray(geo) && geo.length > 0) ? geo : [[ptLat, ptLon], [tLat, tLon]];
                    
                    const startIdx = currentPath.length === 0 ? 0 : currentPath.length - 1;
                    
                    if (currentPath.length === 0) currentPath.push(...stepPath);
                    else currentPath.push(...stepPath.slice(1));
                    
                    currentSubSegments.push({
                        fromId: prevRef.id, toId: s.id, key: subKey, dist: hopDist,
                        startIdx: startIdx, endIdx: currentPath.length - 1
                    });
                }
            }
        }

        lastStopId = s.id;

        if (!s.isWaypoint) { 
            if (currentStartId !== null) {
                segments.push({ 
                    startId: currentStartId, endId: s.id, dist: currentDist, 
                    isEndStop: ref.isEndStop, isTerminalWaypoint: false,
                    legIndex, path: [...currentPath], subSegments: [...currentSubSegments]
                }); 
                if (ref.isEndStop) legIndex++;
            }
            currentStartId = s.id; 
            currentDist = 0; 
            currentPath = []; 
            currentSubSegments = [];
        }
    }

    if (currentStartId !== null && lastStopId !== null && lastStopId !== currentStartId) {
        segments.push({
            startId: currentStartId, endId: lastStopId, dist: currentDist,
            isEndStop: false, isTerminalWaypoint: true, legIndex, path: [...currentPath], subSegments: [...currentSubSegments]
        });
    }
    return segments;
}

function computeLegs(segments, segmentLoads, legBoardings) {
    const legsMap = new Map();
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (!legsMap.has(seg.legIndex)) {
            legsMap.set(seg.legIndex, {
                index: seg.legIndex, startId: seg.startId, endId: seg.endId,
                segmentIndices: [], distance: 0, peakLoad: 0, boardings: 0, stopIds: []
            });
        }
        const leg = legsMap.get(seg.legIndex);
        leg.segmentIndices.push(i);
        leg.endId = seg.endId;
        if (!seg.isTerminalWaypoint) {
            leg.distance += seg.dist;
            const load = segmentLoads[i] || 0;
            if (load > leg.peakLoad) leg.peakLoad = load;
            if (!leg.stopIds.includes(seg.startId)) leg.stopIds.push(seg.startId);
            if (!leg.stopIds.includes(seg.endId)) leg.stopIds.push(seg.endId);
        }
    }
    const legs = [...legsMap.values()].sort((a, b) => a.index - b.index);
    for (const leg of legs) leg.boardings = legBoardings[leg.index] || 0;
    return legs.filter(leg => leg.segmentIndices.some(i => !segments[i].isTerminalWaypoint));
}

export function getLegStopSequence(leg, segments) {
    if (!leg || !leg.segmentIndices || !segments) return [];
    const seq = [];
    for (const idx of leg.segmentIndices) {
        const seg = segments[idx];
        if (!seg || seg.isTerminalWaypoint) continue;
        if (seq.length === 0) seq.push(seg.startId);
        seq.push(seg.endId);
    }
    return seq;
}

function buildPlaceOfStop(places) {
    const map = {};
    for (const p of places) for (const sid of p.memberStopIds) map[sid] = p.id;
    return map;
}

function getLegStopLists(segments) {
    const legs = [];
    let current = null;
    for (const seg of segments) {
        if (seg.isTerminalWaypoint) continue;
        if (!current || current.legIndex !== seg.legIndex) {
            if (current) legs.push(current);
            current = { legIndex: seg.legIndex, stops: [seg.startId], segments: [] };
        }
        current.stops.push(seg.endId);
        current.segments.push(seg);
    }
    if (current) legs.push(current);
    return legs;
}

function largestRemainderRound(floatMap, target) {
    const keys = Object.keys(floatMap);
    const floors = {};
    let sumFloors = 0;
    const fractions = [];
    for (const k of keys) {
        const v = floatMap[k];
        const f = Math.floor(v);
        floors[k] = f;
        sumFloors += f;
        fractions.push({ k, rem: v - f });
    }
    let remainder = target - sumFloors;
    fractions.sort((a, b) => {
        if (b.rem !== a.rem) return b.rem - a.rem;
        return a.k.localeCompare(b.k);
    });
    for (let i = 0; i < remainder && i < fractions.length; i++) {
        floors[fractions[i].k]++;
    }
    return floors;
}


// ── 2.4.5 constrained reassignment ────────────────────────────────
//
// The owner's Wave 8 answers are the contract:
//   * a refused rider tries another route serving the SAME origin place -> destination place, or a
//     later departure of the same route, inside the SAME reporting period;
//   * walking to another place pair and transfers are not options in this wave;
//   * refusal is proportional, and physical seats + standing are the only limit;
//   * a rider with no departure before the period ends is REJECTED, and rejected demand is reported
//     per place pair because it is the network's unmet demand.
//
// A route's own later departures are already handled inside capacityLoads.perDepartureLoads() (the
// queue). This layer moves only the remainder between routes. It is iterative because a route that
// accepts riders can itself become full; the loop stops when no new refusal appears, when no
// candidate has room, or at the explicit cap. It never invents walking or a transfer.
const REASSIGNMENT_MAX_ITERATIONS = 12;

function flattenAlloc(entry) {
    const flat = {};
    for (const so in entry.allocFloat || {}) {
        for (const sd in entry.allocFloat[so]) {
            const flow = Number(entry.allocFloat[so][sd]) || 0;
            if (flow > 0) flat[so + '||' + sd] = flow;
        }
    }
    return flat;
}

function nestedFromFlat(flat) {
    const nested = {};
    for (const key in flat) {
        if (!(flat[key] > 0)) continue;
        const at = key.indexOf('||');
        const so = key.slice(0, at);
        const sd = key.slice(at + 2);
        if (!nested[so]) nested[so] = {};
        nested[so][sd] = flat[key];
    }
    return nested;
}

function rebuildRouteDerived(entry, struct) {
    const flat = flattenAlloc(entry);
    let total = 0;
    for (const key in flat) total += flat[key];
    const target = Math.round(total);
    const intMap = largestRemainderRound(flat, target);

    entry.allocFloat = nestedFromFlat(flat);
    entry.bestAlloc = {};
    for (const key in intMap) {
        const at = key.indexOf('||');
        const so = key.slice(0, at);
        const sd = key.slice(at + 2);
        if (!entry.bestAlloc[so]) entry.bestAlloc[so] = {};
        entry.bestAlloc[so][sd] = intMap[key];
    }
    entry.totalBoardings = target;
    entry.totalBoardingsFloat = total;

    // Per-stop boarding and alighting HEAD COUNTS are adjusted at the point a flow is removed or
    // added, not rebuilt from the flat cells. A loop route lists the same stop more than once and the
    // flat cell key cannot say which visit it belongs to; rebuilding would move those riders between
    // visits. Keep the solver's own per-leg assignment and change only the cells that changed.
    const legBoard = {};
    for (const leg of struct.legs) {
        const board = entry.stopBoardings && entry.stopBoardings[leg.legIndex] || {};
        const seen = new Set();
        let sum = 0;
        for (const sid of leg.stops || []) {
            if (seen.has(sid)) continue;
            seen.add(sid);
            sum += Number(board[sid]) || 0;
        }
        legBoard[leg.legIndex] = sum;
    }

    const segmentLoads = new Array(entry.segments.length).fill(0);
    for (const key in intMap) {
        const load = intMap[key];
        if (!(load > 0)) continue;
        const at = key.indexOf('||');
        const so = key.slice(0, at);
        const sd = key.slice(at + 2);
        let startIdx = -1;
        let endIdx = -1;
        for (let i = 0; i < entry.segments.length; i++) {
            const seg = entry.segments[i];
            if (seg.isTerminalWaypoint) continue;
            if (seg.startId === so && startIdx < 0) startIdx = i;
            if (startIdx >= 0 && seg.endId === sd) { endIdx = i; break; }
        }
        if (startIdx >= 0 && endIdx >= startIdx) {
            for (let k = startIdx; k <= endIdx; k++) segmentLoads[k] += load;
        }
    }
    entry.segmentLoads = segmentLoads;
    entry.legs = computeLegs(entry.segments, segmentLoads,
        struct.category === 'current' ? legBoard : {});
}

function routeBuiltLoads(routeKey, perRoute) {
    const entry = perRoute[routeKey];
    if (!entry || !Array.isArray(entry.legs) || !entry.legs.length) return null;
    if (!entry.capacityWindow || !Array.isArray(entry.departureMinutes) || !entry.departureMinutes.length) return null;
    const at = routeKey.indexOf('||');
    if (at < 0) return null;
    const opKey = routeKey.slice(0, at);
    const routeKey2 = routeKey.slice(at + 2);
    const built = buildRouteCapacity(opKey, routeKey2, entry, { loadsOnly: true });
    return built && built.available ? built : null;
}

// How many extra riders the route could carry between these two stops, summed over its departures.
// A departure's own queue already used the later runs, so this is the room left after that.
function pairFree(built, legIndex, so, sd, afterMinute = null) {
    const cap = built && built.loads ? built.loads.capacityPerRun : null;
    if (!(cap > 0)) return 0;
    let free = 0;
    for (const departure of built.loads.departures) {
        const leg = departure.legs.find(item => item.legIndex === legIndex);
        if (!leg) continue;
        const stops = leg.stops || [];
        let i = -1;
        let j = -1;
        for (let k = 0; k < stops.length; k++) if (stops[k].stopId === so) { i = k; break; }
        if (i < 0) continue;
        // The rider has been waiting at this stop since the first refusal. A competing route's
        // earlier bus cannot be caught, so only a departure STRICTLY after that clock minute
        // contributes room. A null minute means the route has no timed path; it stays eligible
        // rather than inventing a time, and the same-period window is still enforced above.
        if (afterMinute != null && Number.isFinite(stops[i].minute) && stops[i].minute < afterMinute) continue;
        for (let k = i + 1; k < stops.length; k++) if (stops[k].stopId === sd) { j = k; break; }
        if (j < 0) continue;
        let peak = 0;
        for (let k = i; k < j; k++) if (stops[k].onboard > peak) peak = stops[k].onboard;
        free += Math.max(0, cap - peak);
    }
    return free;
}

function constrainAllocations({ perRoute, routeStructs, pairCompetitors, placeOfStop, maxIterations = REASSIGNMENT_MAX_ITERATIONS }) {
    const pending = new Map();
    const rejected = new Map();
    const changed = new Set();
    let cache = new Map();
    let moved = 0;
    let unattributed = 0;
    // Wave 8's UI remainder: the same refusal must be readable at the STOP where it happened, not
    // only as a network total. A chunk can pool several stops with the same pair and clock, so the
    // chunk carries its own per-origin weights; every placement and every rejection is charged back
    // to those origins. This is presentation data only: it never changes which rider moves.
    const reassignedByOrigin = new Map();
    const rejectedByOrigin = new Map();
    let iterations = 0;
    let converged = true;

    function builtFor(routeKey) {
        if (cache.has(routeKey)) return cache.get(routeKey);
        const built = routeBuiltLoads(routeKey, perRoute);
        cache.set(routeKey, built);
        return built;
    }

    // One origin is one (route, leg, stop) refusal. JSON keeps arbitrary route names safe: the key is
    // parsed only when the UI asks for rows, never used as a display label.
    function originKey(routeKey, legIndex, stopId) {
        return JSON.stringify([routeKey, Number(legIndex), String(stopId)]);
    }

    function originMapToRows(map) {
        const rows = [];
        for (const [key, count] of map) {
            if (!(count > 1e-9)) continue;
            let routeKey, legIndex, stopId;
            try { [routeKey, legIndex, stopId] = JSON.parse(key); } catch (_) { continue; }
            rows.push({ routeKey, legIndex, stopId: String(stopId), count });
        }
        return rows.sort((a, b) => b.count - a.count);
    }

    function addToOrigin(map, key, amount) {
        if (!(amount > 1e-9)) return;
        map.set(key, (map.get(key) || 0) + amount);
    }

    // Remove `amount` from a chunk's origin weights, proportionally, and return what each origin gave.
    // Called on every placement so a partly-served chunk's remaining weights still describe the
    // riders who are actually left, not the original mix.
    function takeOrigins(chunk, amount) {
        const taken = new Map();
        let total = 0;
        for (const value of chunk.byOrigin.values()) total += value;
        if (!(total > 1e-9) || !(amount > 1e-9)) return taken;
        const entries = [...chunk.byOrigin.entries()];
        let remaining = Math.min(amount, total);
        for (let i = 0; i < entries.length; i++) {
            const [key, value] = entries[i];
            const share = i === entries.length - 1
                ? remaining
                : Math.min(value, amount * (value / total));
            if (!(share > 1e-9)) continue;
            const left = value - share;
            if (left > 1e-9) chunk.byOrigin.set(key, left);
            else chunk.byOrigin.delete(key);
            addToOrigin(taken, key, share);
            remaining -= share;
            if (!(remaining > 1e-9)) break;
        }
        return taken;
    }

    function addPending(from, oPlace, dPlace, amount, afterMinute = null, origin = null) {
        if (!(amount > 1e-9) || !oPlace || !dPlace || oPlace === dPlace) return;
        const clock = afterMinute == null ? '-' : String(Math.round(afterMinute * 1000) / 1000);
        const key = from + '|' + oPlace + '||' + dPlace + '|' + clock;
        const current = pending.get(key);
        if (current) {
            current.amount += amount;
            if (origin) current.byOrigin.set(origin, (current.byOrigin.get(origin) || 0) + amount);
        } else {
            const byOrigin = new Map();
            if (origin) byOrigin.set(origin, amount);
            pending.set(key, { from, oPlace, dPlace, amount, afterMinute, byOrigin });
        }
    }

    // Remove an amount from this origin's destination cells and return it SPLIT BY PLACE PAIR, so a
    // refusal can be reported per pair rather than as one anonymous route total. The queue's own
    // unmet counts are per stop; the destination split comes from the allocation cells behind them.
    function removeOrigin(routeKey, entry, leg, stopId, amount) {
        const order = new Map((leg.stopIds || []).map((id, i) => [id, i]));
        const i0 = order.get(stopId);
        const byPair = new Map();
        if (i0 == null || !(amount > 1e-9)) return { leftover: amount, removed: 0, byPair };
        const cells = [];
        let total = 0;
        const oPlace = placeOfStop[stopId];
        for (const sd in (entry.allocFloat[stopId] || {})) {
            const j = order.get(sd);
            if (j == null || j <= i0) continue;
            // A destination without a place cannot be named as a pair, so it cannot be reported
            // honestly. Leave it in the route and let the amount fall through as unattributed.
            if (!oPlace || !placeOfStop[sd] || placeOfStop[sd] === oPlace) continue;
            const flow = Number(entry.allocFloat[stopId][sd]) || 0;
            if (flow > 0) { cells.push({ sd, flow }); total += flow; }
        }
        if (!(total > 0)) return { leftover: amount, removed: 0, byPair };
        const take = Math.min(amount, total);
        for (const cell of cells) {
            const delta = take * (cell.flow / total);
            entry.allocFloat[stopId][cell.sd] -= delta;
            // The capacity readout walks these head counts, so they must lose exactly the riders
            // removed here. Clamp at zero: the solver's own rounding can leave a stop a hair below
            // the amount being taken, and a negative boarding would be worse than a one-head gap.
            const board = entry.stopBoardings && entry.stopBoardings[leg.index];
            if (board && board[stopId] != null) board[stopId] = Math.max(0, board[stopId] - delta);
            const alight = entry.stopAlightings && entry.stopAlightings[leg.index];
            if (alight && alight[cell.sd] != null) alight[cell.sd] = Math.max(0, alight[cell.sd] - delta);
            byPair.set(oPlace + '||' + placeOfStop[cell.sd],
                (byPair.get(oPlace + '||' + placeOfStop[cell.sd]) || 0) + delta);
        }
        return { leftover: amount - take, removed: take, byPair };
    }

    // A refusal is extracted exactly ONCE per route. Re-extracting it after another route accepts it
    // made the same rider ping-pong between routes for every round of the cap and inflated both
    // "reassigned" and "rejected" beyond the demand that existed.
    function lastClockForStop(built, legIndex, stopId) {
        for (let d = built.loads.departures.length - 1; d >= 0; d--) {
            const leg = built.loads.departures[d].legs.find(item => item.legIndex === legIndex);
            const row = leg && (leg.stops || []).find(stop => stop.stopId === stopId);
            if (row) return Number.isFinite(row.minute) ? row.minute : null;
        }
        return null;
    }

    function extractFromRoute(routeKey) {
        const built = builtFor(routeKey);
        if (!built || !built.loads || !built.loads.capacityKnown) return;
        const entry = perRoute[routeKey];
        let removed = 0;
        const walk = (list) => {
            for (const item of list || []) {
                const leg = entry.legs.find(candidate => candidate.index === item.legIndex);
                if (!leg) continue;
                const result = removeOrigin(routeKey, entry, leg, item.stopId, item.count);
                removed += result.removed;
                // These riders are standing at the stop from `sinceMinute` onwards. A competing
                // route whose only remaining room is on an earlier bus cannot carry them, and a bus
                // leaving in the same minute is already gone.
                const since = Number.isFinite(item.sinceMinute) ? item.sinceMinute : lastClockForStop(built, item.legIndex, item.stopId);
                const afterMinute = since == null ? null : since + 1e-6;
                const origin = originKey(routeKey, item.legIndex, item.stopId);
                for (const [pair, value] of result.byPair) {
                    const at = pair.indexOf('||');
                    addPending(routeKey, pair.slice(0, at), pair.slice(at + 2), value, afterMinute, origin);
                }
                if (result.leftover > 1e-9) unattributed += result.leftover;
            }
        };
        // Riders refused by a departure inside the window can wait for a later run of ANOTHER route
        // serving the same place pair. The window tail gets the same test, but only on departures
        // strictly after the last run that serves its stop: an earlier bus would board them before
        // they arrived. If nothing later exists, the pending demand is rejected by the loop below.
        walk(built.loads.unmetByStop);
        walk(built.loads.spillByStop);
        if (removed > 1e-9) changed.add(routeKey);
    }

    function rebuildChanged() {
        if (!changed.size) return;
        for (const routeKey of changed) {
            const struct = routeStructs[routeKey];
            if (struct) rebuildRouteDerived(perRoute[routeKey], struct);
        }
        changed.clear();
        cache = new Map();
    }

    // Extract the initial refusal once. Everything after this point is a MOVE of that fixed demand:
    // a route that accepts riders is not re-read for its own unmet, because those riders were already
    // taken out of its cells and are now either carried elsewhere or waiting in `pending`.
    for (const routeKey in perRoute) extractFromRoute(routeKey);
    rebuildChanged();
    let stalled = false;
    while (pending.size && iterations < maxIterations) {
        iterations += 1;
        let movedThisRound = 0;
        // Boardings added this round are not in the route total until the round ends, so keep a
        // running count and re-read the route's loads after every placement. Otherwise two chunks
        // in the same round would each see the same spare seat and both claim it.
        const addedByRoute = new Map();

        const roomFor = (option, afterMinute) => {
            const built = builtFor(option.routeKey);
            if (!built || !built.loads || !built.loads.capacityKnown) return 0;
            const pairRoom = pairFree(built, option.legIndex, option.so, option.sd, afterMinute);
            // A route's total physical capacity is also a ceiling. The pair spare can overstate it
            // when the stop profile leaves a departure under-filled; the total guard is what keeps
            // reassignment from printing more boardings than the buses have places.
            const departures = built.loads.departures.length;
            const capacityTotal = built.loads.capacityPerRun * departures;
            const routeRoom = Math.max(0, capacityTotal - perRoute[option.routeKey].totalBoardings
                - (addedByRoute.get(option.routeKey) || 0));
            return Math.min(pairRoom, routeRoom);
        };

        for (const [key, chunk] of pending) {
            const candidates = pairCompetitors[chunk.oPlace + '||' + chunk.dPlace] || [];
            const options = [];
            const seen = new Set();
            for (const candidate of candidates) {
                if (candidate.routeKey === chunk.from) continue;
                const built = builtFor(candidate.routeKey);
                if (!built || !built.loads || !built.loads.capacityKnown) continue;
                for (const pair of candidate.pairs || []) {
                    const dedupe = candidate.routeKey + '|' + pair.so + '||' + pair.sd;
                    if (seen.has(dedupe)) continue;
                    const option = { routeKey: candidate.routeKey, legIndex: candidate.legIndex, so: pair.so, sd: pair.sd };
                    const free = roomFor(option, chunk.afterMinute);
                    if (!(free > 1e-9)) continue;
                    seen.add(dedupe);
                    options.push({ ...option, free });
                }
            }
            const totalFree = options.reduce((sum, option) => sum + option.free, 0);
            if (!(totalFree > 1e-9)) continue;
            const place = Math.min(chunk.amount, totalFree);
            let placed = 0;
            for (const option of options) {
                const desired = place * (option.free / totalFree);
                if (!(desired > 1e-9)) continue;
                const add = Math.min(desired, roomFor(option, chunk.afterMinute));
                if (!(add > 1e-9)) continue;
                const entry = perRoute[option.routeKey];
                if (!entry.allocFloat[option.so]) entry.allocFloat[option.so] = {};
                entry.allocFloat[option.so][option.sd] = (entry.allocFloat[option.so][option.sd] || 0) + add;
                const board = entry.stopBoardings && entry.stopBoardings[option.legIndex];
                if (board) board[option.so] = (board[option.so] || 0) + add;
                const alight = entry.stopAlightings && entry.stopAlightings[option.legIndex];
                if (alight) alight[option.sd] = (alight[option.sd] || 0) + add;
                addedByRoute.set(option.routeKey, (addedByRoute.get(option.routeKey) || 0) + add);
                // The next option must see this placement in the route's load profile.
                cache.delete(option.routeKey);
                changed.add(option.routeKey);
                placed += add;
            }
            // Charge the move back to the stops that supplied it before reducing the chunk. The
            // placement loop may split one chunk over several routes, so this is done per chunk.
            const taken = takeOrigins(chunk, placed);
            for (const [origin, amount] of taken) addToOrigin(reassignedByOrigin, origin, amount);
            chunk.amount -= placed;
            moved += placed;
            movedThisRound += placed;
            if (chunk.amount <= 1e-9) pending.delete(key);
        }
        rebuildChanged();
        if (!movedThisRound) { stalled = true; break; }
    }
    // Settled means every refusal was either placed or proved impossible: either the queue
    // emptied, or a whole round found no candidate with room left. Reaching the cap while still
    // moving riders is NOT convergence — some demand is still in flight.
    converged = pending.size === 0 || stalled;

    // Whatever is still pending is genuinely rejected inside this period, whether it was proved
    // impossible by a stalled round or the cap stopped the search. This is the number the owner
    // asked to see per place pair: the network's unmet demand, not a pass-up a later bus absorbs.
    for (const chunk of pending.values()) {
        rejected.set(chunk.oPlace + '||' + chunk.dPlace,
            (rejected.get(chunk.oPlace + '||' + chunk.dPlace) || 0) + chunk.amount);
        for (const [origin, amount] of chunk.byOrigin) addToOrigin(rejectedByOrigin, origin, amount);
    }
    // `unattributed` is a data-quality signal: demand that could not be named as a place pair. It is
    // NOT added to the rejected total, because those riders were never removed from the route either;
    // adding it would subtract them from served demand twice.
    let rejectedTotal = 0;
    for (const value of rejected.values()) rejectedTotal += value;
    const byPair = {};
    for (const [pair, value] of rejected) byPair[pair] = value;

    return {
        maxIterations,
        iterations,
        converged,
        reassigned: moved,
        rejected: rejectedTotal,
        rejectedByPair: byPair,
        rejectedPairs: rejected.size,
        // Per-stop presentation of the same fixed demand. These rows are NOT used by the solver; they
        // let the Diagnostics view name the stop (and departure leg) that lost the riders, beside the
        // route-level "left by this route" figure and the per-departure pass-up in Capacity.
        reassignmentByStop: originMapToRows(reassignedByOrigin),
        rejectionByStop: originMapToRows(rejectedByOrigin),
        unattributed
    };
}

function pairWeight(so, sd) {
    const a = state.stopDatabase[so];
    const b = state.stopDatabase[sd];
    if (!a || !b) return 0;
    const popA = a.exclusivePopulation !== undefined ? a.exclusivePopulation : (a.population || 0);
    const popB = b.exclusivePopulation !== undefined ? b.exclusivePopulation : (b.population || 0);
    const massA = getAttractionMass(a);
    const massB = getAttractionMass(b);
    return (popA * massB) + (popB * massA);
}

function computeAllocationSig() {
    const rawSig = computeRawODSignature();
    const demandSig = getDemandWiringSignature(computePlaces());
    const parts = [];
    for (const op in state.operators) {
        for (const rte in state.operators[op].routes) {
            const route = state.operators[op].routes[rte];
            const refsSig = route.stopRefs.map(r => `${r.id}:${r.isEndStop ? 1 : 0}`).join(',');
            // 2.4.2 (c): waiting now comes from the route's own departures, so a service edit changes
            // the answer and MUST change the signature. Without this, editing a headway would silently
            // serve the previous window's allocation from the cache.
            const service = resolveService(route, state.activeDayTypeId).spec;
            // 2.4.5: capacity now decides who is refused and where they can go, so the vehicle on
            // the route is part of the answer. Without this, assigning a bigger bus would serve the
            // previous allocation from the cache and report successful reassignment that never ran.
            const vehicle = service ? findVehicle(state.vehicleLibrary, service.vehicleId) : null;
            const caps = vehicleCapacities(vehicle);
            const vehicleSig = vehicle ? `${caps.seated}+${caps.standing}+${caps.total}` : 'no-vehicle';
            const serviceSig = service
                ? `${service.mode}:${service.headwayMin}:${service.span[0]}-${service.span[1]}:${service.departures.length}:${service.fleetSize == null ? '-' : service.fleetSize}:${service.headwayBands.length}:${vehicleSig}`
                : 'none';
            parts.push(`${op}||${rte}||${route.category || 'current'}||${refsSig}||${serviceSig}`);
        }
    }
    parts.sort();
    const sens = state.allocationSensitivity ?? 5;
    const seg = state.segmentCacheVersion || 0;
    const mv = state.modelVersion || 0;   // v2.3.11.1 (A11) — makes bumpModelVersion meaningful
    return `${rawSig}|${parts.join('$')}|${sens}|${seg}|${mv}|demand=${demandSig}`;
}

function getActiveDemandMatrix(places, matrixOverride) {
    // 2.4.2: a period is the SAME day seen through one window, so the solver is handed that
    // window's matrix instead of re-deciding anything. Passing a matrix must not touch the
    // daily path at all, which is why the override is checked before the enable flag.
    if (matrixOverride) return { matrix: matrixOverride, source: 'demand-period' };
    const raw = computeRawOD();
    if (!isDemandModelEnabled()) {
        return { matrix: raw.matrix, source: 'coverage' };
    }
    const demand = getDemandPlaceOD({ places });
    if (!demand.ready) {
        console.warn('[Demand] enabled but unavailable; falling back to coverage:', demand.reason);
        return { matrix: raw.matrix, source: 'coverage-fallback', demand };
    }
    return { matrix: demand.matrix, source: 'demand', demand };
}

// A stop's boardings and alightings for one leg. Keyed the same way the dwell map is.
function addStopFlow(boardAt, alightAt, routeKey, legIndex, so, sd, flow) {
    if (!(flow > 0)) return;
    const bKey = `${routeKey}|${legIndex}|${so}`;
    const aKey = `${routeKey}|${legIndex}|${sd}`;
    boardAt[bKey] = (boardAt[bKey] || 0) + flow;
    alightAt[aKey] = (alightAt[aKey] || 0) + flow;
}

// Which departures actually run inside a window. ONE convention, used both to count runs (the
// divide-by for "per run") and to report the departures a capacity readout has to place riders on.
// Handles a window that wraps midnight (the night period does): a departure counts if it is inside,
// however the window is arranged on the clock.
export function departuresInWindowList(departures, window) {
    const list = Array.isArray(departures) ? departures : [];
    const start = Number(window && window.startMin);
    const length = Number(window && window.lengthMin);
    if (!Number.isFinite(start) || !(length > 0) || length >= MINUTES_PER_DAY) {
        return list.map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    }
    const end = start + length;
    const inside = [];
    for (const d of list) {
        const minute = Number(d);
        if (!Number.isFinite(minute)) continue;
        const shifted = minute < start ? minute + MINUTES_PER_DAY : minute;
        if (shifted >= start && shifted < end) inside.push(shifted);
    }
    return inside.sort((a, b) => a - b);
}

function departuresInWindow(departures, window) {
    return departuresInWindowList(departures, window).length;
}

// ── Which slice of the day the app is showing ────────────────────────────────────────
//
// The day is still computed once; a period is a WINDOW onto it. Selecting one hands the solver
// that window's matrix and that window's clock, so the same code produces the morning peak, the
// evening peak and the whole day. Nothing is scaled and nothing is recomputed from scratch, which
// is why selecting a period cannot move the daily total: the daily solve never sees the selection.
//
// 'daily' is the default and means exactly what it did before 2.4.2 shipped.

export function periodWindows() {
    const list = Array.isArray(state.periods) && state.periods.length ? state.periods : DEFAULT_PERIODS;
    return list.map(period => {
        const from = Number(period.from);
        const to = Number(period.to);
        const lengthMin = Number.isFinite(from) && Number.isFinite(to)
            ? (((to - from) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY || MINUTES_PER_DAY
            : MINUTES_PER_DAY;
        return { id: period.id, label: period.label, emoji: period.emoji, from, to, lengthMin };
    });
}

export function activePeriodId() {
    const id = state.period || 'daily';
    if (id === 'daily') return 'daily';
    return periodWindows().some(p => p.id === id) ? id : 'daily';
}

/**
 * The selected period's matrix and clock, or null for the whole day.
 * Reads the wiring's per-period matrices, which are written at the leg emission site and are NOT
 * scaled copies of the day (the two legs of a tour land in different windows when the profiles
 * differ, and each leg moves earlier by its own journey time).
 */
export function selectedPeriodSolve() {
    const id = activePeriodId();
    if (id === 'daily') return null;
    if (!isDemandModelEnabled()) return null;
    const demand = getDemandPlaceOD({ places: computePlaces() });
    if (!demand.ready || !Array.isArray(demand.periods)) return null;
    const period = demand.periods.find(p => p.id === id);
    if (!period) return null;
    const window = periodWindows().find(p => p.id === id);
    return {
        id,
        label: period.label,
        matrix: period.matrix,
        matrixSum: period.matrixSum,
        waitWindow: window && Number.isFinite(window.from)
            ? { startMin: window.from, lengthMin: window.lengthMin }
            : null
    };
}

/** Select the slice of the day the readouts describe. 'daily' restores the whole day. */
export function setPeriod(id) {
    const next = !id || String(id) === 'daily' ? 'daily' : String(id);
    if (state.period === next) return state.period;
    state.period = next;
    state.allocatedCache = null;
    _periodAllocCache = { sig: null, result: null };
    return state.period;
}

export function computeAllAllocations(matrixOverride = null, options = {}) {
    // Two passes, and the reason is the model, not convenience: dwell depends on how many people
    // board, and boarding depends on journey times, which now include dwell. Pass one solves with
    // the flat per-hop constant the model used before, pass two re-solves with dwell computed from
    // pass one's own stop counts. One refinement, not an iteration: the feedback (more riders ->
    // longer dwell -> fewer riders) is self-limiting, and pretending it converges by looping would
    // hide a non-convergence nobody measured.
    // A period is applied here, once, so every caller that asks for "the allocation" gets the
    // slice the app is showing. An explicit matrix always wins, and `ignorePeriod` is for the
    // callers that must always describe the whole day (the period report itself).
    if (!matrixOverride && !options.ignorePeriod) {
        const selected = selectedPeriodSolve();
        if (selected) {
            matrixOverride = selected.matrix;
            if (!options.waitWindow && selected.waitWindow) {
                options = { ...options, waitWindow: selected.waitWindow };
            }
        }
    }

    if (options.skipDwell) {
        const single = solveAllocations(matrixOverride, options);
        return { ...single, dwell: { applied: false, reason: 'skipped' } };
    }

    const first = solveAllocations(matrixOverride, options);
    const built = buildDwellMap(first, options);
    if (!built.map) return { ...first, dwell: built.report };

    const second = solveAllocations(matrixOverride, { ...options, dwellMap: built.map });
    return { ...second, dwell: built.report };
}

/**
 * Turn pass one's stop counts into per-stop dwell minutes.
 *
 * Per RUN, not per period: the divide-by is the departures that actually run in the window, which
 * is why a higher frequency automatically reduces dwell per departure. A route with no described
 * service keeps the flat constant and is counted, for the same reason waiting falls back there —
 * an undescribed proposal must not be punished for a missing field.
 */
export function buildDwellMap(first, options = {}) {
    const flows = first.stopFlows;
    if (!flows) return { map: null, report: { applied: false, reason: 'no stop flows' } };

    const map = {};
    const perRoute = {};
    let fallbacks = 0;

    for (const op in state.operators) {
        for (const rte in state.operators[op].routes) {
            const route = state.operators[op].routes[rte];
            const routeKey = `${op}||${rte}`;
            const spec = resolveService(route, state.activeDayTypeId).spec;
            const runs = flows.runsInWindow ? flows.runsInWindow[routeKey] : null;
            if (!spec || !(runs > 0)) { fallbacks += 1; continue; }

            const mode = normalizeFareCollection(route.fareCollection);
            // The arithmetic lives in dwellModel.js so the harness pins the same function the
            // solver uses; this function only gathers the route's service and fare mode.
            const built = dwellMapFromFlows({
                boardAt: flows.boardAt,
                alightAt: flows.alightAt,
                routeKey,
                mode,
                runs
            });
            if (!built) { fallbacks += 1; continue; }
            Object.assign(map, built.map);
            perRoute[routeKey] = {
                mode,
                runs,
                stops: built.stops,
                meanMinutes: built.meanMinutes,
                maxMinutes: built.maxMinutes
            };
        }
    }

    const stops = Object.keys(map).length;
    if (!stops) return { map: null, report: { applied: false, reason: 'no stop had a countable flow', fallbacks } };
    return {
        map,
        report: {
            applied: true,
            passes: 2,
            stops,
            fallbacks,
            perRoute
        }
    };
}

function solveAllocations(matrixOverride = null, options = {}) {
    const places = computePlaces();
    const active = getActiveDemandMatrix(places, matrixOverride);
    const demandOD = active.matrix;
    const placeOfStop = buildPlaceOfStop(places);

    // Value of time. ONE declaration, used by two decisions: which ROUTE a passenger takes
    // (the place-pair logit) and which STOP of a place they use when one route serves that
    // place more than once inside a leg (timePenalisedShares). A minute must cost the same
    // in both, or the model can prefer a route for being fast and then put its passengers
    // on that route's slow variant — which is exactly the spoon-route defect.
    const sensitivity = state.allocationSensitivity ?? 5;
    const beta = sensitivity * 0.03;

    // 2.4.2 (c), owner's ruling §8d(4): ROUTE choice varies by period, while destination choice
    // stays fixed for the day. The window is the reporting period being solved (`options.waitWindow`),
    // or null for the daily solve, where it is the route's own service span — the day is "arrivals
    // spread across the time the bus actually runs", not "arrivals at 4 a.m.".
    const waitWindow = options.waitWindow || null;

    const routeStructs = {};
    const pairCompetitors = {};
    const allocByCell = {};
    const rawByCell = {};
    const floatLegBoardings = {};
    // Waiting, per route, for this window. Reported because it is the thing that makes the peaks
    // differ, and a planner should be able to read the number the model charged.
    const waitPenalties = {};
    let waitFallbacks = 0;
    // Per-stop boardings and alightings for THIS solve, keyed `routeKey|legIndex|stopId`. This is
    // what dwell is built from: a stop nobody uses does not hold the bus up, and a stop where a
    // full bus unloads does (owner, 2026-02-19). Collected here because the solver already walks
    // every stop pair; asking again later would be the same work twice.
    const boardAt = {};
    const alightAt = {};
    // Departures per route in the window being solved: dwell is per RUN, and this is the divisor.
    const runsInWindow = {};
    // The same departures as MINUTES, plus the window they were counted in. 2.4.3 needs both to
    // place the window's riders on individual departures; counting runs alone cannot say WHERE in
    // the window a bus leaves. Recorded here, once, rather than expanded a second time by the
    // reporting code — one expansion, one departure list (AGENTS.md §8d D5).
    const departureMinutesInWindow = {};
    const windowUsed = {};

    const speedKmH = state.modelConstants?.speedKmH ?? 18.0;
    const waitTimeMin = state.modelConstants?.waitTimeMin ?? 1.5;
    // Second pass: a map of computed per-stop dwell minutes. Absent on the first pass, where every
    // hop keeps the flat constant, which is what the model did before dwell was modelled.
    const dwellMap = options.dwellMap || null;

    for (const op in state.operators) {
        for (const rte in state.operators[op].routes) {
            const route = state.operators[op].routes[rte];
            const routeKey = `${op}||${rte}`;
            // Waiting for THIS route in THIS window. A route with NO departures in the window is not
            // a choice, so it drops out of the choice set (§8d(4), owner's ruling: "a route with no
            // departures in that period drops out of the route choice set for that period — a
            // zero-frequency option is not a choice"). That covers a route with no service described,
            // a fleet route whose cycle cannot be derived, and a service that expands to nothing.
            //
            // It used to score 0 minutes instead: thought of as "not punishing a data gap", it made an
            // undescribed route the FASTEST option in the network, so it out-competed every route with
            // a real headway. On the baseline workspace route 3 (no service at all) captured 100% of
            // its potential and 71,823 riders/day, while the capacity panel correctly said it had no
            // service — the two screens contradicted each other and the diagnostics ladder could not
            // reconcile them. Infinity puts those pairs where they belong: `unservedNoService`, which
            // the diagnostics now reports by name.
            const serviceSpec = resolveService(route, state.activeDayTypeId).spec;
            let waitPenalty = Infinity;
            let waitState = 'no-service';
            // Waiting at one stop of this route. Full-route service keeps the route-wide number; a
            // boundary route replaces it per position below.
            let waitForPosition = () => waitPenalty;
            // True once any run of this route starts or ends off the route's own endpoints. Every
            // branch below keeps the ORIGINAL expression when it is false, so a boundary-free
            // workspace is not merely equal to the old numbers — it is computed by the old code.
            let spanActive = false;
            if (serviceSpec) {
                // A fleet-derived service has no timetable until it knows the cycle: the headway is
                // the cycle divided by the bus count. The cycle is a property of the route (lap +
                // standing), NOT of the departures. Before this, allocation called
                // expandDepartures() with no cycle, got zero departures, and dropped the route from
                // the choice set -- so a fleet route showed demand nowhere while the capacity panel
                // said it had buses (owner, 2026-02-20).
                //
                // And the cycle must be THE cycle, not a second opinion about it (R14, 2026-02-20):
                // routeCycleMinutes() is buildTrack's own number, the one the map drives and the
                // capacity panel prints. Deriving it here from buildRouteProfile().path.totalMinutes
                // + routeDwell() summed the typed links BEFORE the speed floor, which on the real
                // workspace is 103 min against buildTrack's 97.34 on route 3 and 13 against 14.88 on
                // "fleet test" -- so a fleet service expanded to one departure list in the assignment
                // and another in the report, and the headway a planner typed was not the headway the
                // riders were charged for.
                let cycleMinutes = options.cycleMinutes?.[routeKey];
                // Basic is fleet-derived too: its interval is cycle / fleet. Without the cycle the
                // expansion returns no departures and the route silently drops out of allocation,
                // which is why a route with a valid Basic service showed 0 boardings in Route
                // insights (owner, 2026-02-24).
                if ((serviceSpec.mode === 'fleet' || serviceSpec.mode === 'basic') && !(Number(cycleMinutes) > 0)) {
                    cycleMinutes = routeCycleMinutes(route);
                }
                const departureList = expandDepartures(serviceSpec, { cycleMinutes, rules: state.dutyRules || null });
                if (departureList.needsCycle) {
                    waitState = 'no-cycle';
                    waitFallbacks++;
                } else {
                    // A Basic blank end is a derived minute held in departureList.basic.span, not the
                    // stored placeholder. Price the day over the span the runs actually serve.
                    const servedSpan = departureList.basic && Array.isArray(departureList.basic.span)
                        ? departureList.basic.span
                        : serviceSpec.span;
                    const window = waitWindow || {
                        startMin: servedSpan[0],
                        lengthMin: Math.max(1, servedSpan[1] - servedSpan[0])
                    };
                    const penalty = waitPenaltyMinutes(departureList.out, { ...window, beta });
                    waitPenalty = Number.isFinite(penalty) ? penalty : Infinity;
                    waitState = Number.isFinite(penalty) ? (waitWindow ? 'period' : 'day') : 'no-departures';
                    // schema 22: waiting at a STOP is the waiting of the runs that actually call there.
                    // A run that enters service at a boundary has no bus for the stops before it, so it
                    // must not be priced into their choice set. The position is the route's own stopRefs
                    // position; legs share their boundary stop, so a run's span is compared once.
                    const startIds = Array.isArray(departureList.starts) ? departureList.starts : [];
                    const endIds = Array.isArray(departureList.ends) ? departureList.ends : [];
                    spanActive = startIds.some(Boolean) || endIds.some(Boolean);
                    const routeOrder = (Array.isArray(route.stopRefs) ? route.stopRefs : [])
                        .map(ref => ref && ref.id);
                    const positionOf = (id, last) => {
                        if (id == null) return null;
                        const at = last ? routeOrder.lastIndexOf(id) : routeOrder.indexOf(id);
                        return at >= 0 ? at : null;
                    };
                    const spanStarts = startIds.map(id => {
                        const at = positionOf(id, false);
                        return at == null ? 0 : at;
                    });
                    const spanEnds = endIds.map(id => {
                        const at = positionOf(id, true);
                        return at == null ? Infinity : at;
                    });
                    const waitAtStop = new Map();
                    waitForPosition = (index) => {
                        // No boundary anywhere is the old route-wide number, computed the old way, so a
                        // workspace that never used a boundary keeps byte-identical figures.
                        if (!spanActive) return waitPenalty;
                        if (waitAtStop.has(index)) return waitAtStop.get(index);
                        const serving = runsServingStop(spanStarts, spanEnds, index);
                        const minutes = serving.map(i => departureList.out[i]);
                        const penalty = waitPenaltyMinutes(minutes, { ...window, beta });
                        const value = Number.isFinite(penalty) ? penalty : Infinity;
                        waitAtStop.set(index, value);
                        return value;
                    };
                    runsInWindow[routeKey] = departuresInWindow(departureList.out, window);
                    departureMinutesInWindow[routeKey] = departuresInWindowList(departureList.out, window);
                    windowUsed[routeKey] = { startMin: window.startMin, lengthMin: window.lengthMin };
                }
            } else {
                waitFallbacks++;
            }
            waitPenalties[routeKey] = { minutes: waitPenalty, state: waitState };
            const segments = getValidSegments(route.stopRefs);
            const legStops = getLegStopLists(segments);

            allocByCell[routeKey] = {};
            rawByCell[routeKey] = {};
            floatLegBoardings[routeKey] = {};

            const legs = [];
            // The route position of a leg's first stop: legs share their boundary stop, so each
            // leg after the first starts where the previous one ended. This is what turns a leg
            // position into the route position a run's span is compared against.
            let positionBase = 0;
            for (let legIndex = 0; legIndex < legStops.length; legIndex++) {
                const leg = legStops[legIndex];
                const stops = leg.stops;
                // Time by POSITION, not by stop id. A route may visit the same stop twice (a loop
                // closes on its own terminus, an out-and-back starts and ends at Уфимский ДОК); a
                // map keyed by stop id keeps the LAST visit, so the pair terminus -> next stop got
                // a NEGATIVE journey time (-292 min on route 74). That negative cost made the loop
                // route the fastest option from its own terminus and starved every other route
                // serving it: route 167п got 6e-20 of the share and the matrix row read 0 (owner,
                // 2026-02-20). tAt keeps one time per position, so a pair is always forward.
                const legStopBase = positionBase;
                positionBase += Math.max(0, stops.length - 1);
                const stopWaitAt = index => waitForPosition(legStopBase + index);
                const tAt = new Array(stops.length);
                tAt[0] = 0;
                for (let i = 1; i < stops.length; i++) {
                    const seg = leg.segments[i - 1];
                    // Dwell at the stop the bus is LEAVING: a passenger who boards there sits through
                    // it, one who alights there does not. Absent a computed map this is the flat
                    // per-hop constant, which is exactly what the model did before.
                    const dwellKey = `${routeKey}|${leg.legIndex}|${stops[i - 1]}`;
                    const dwellMin = dwellMap && Number.isFinite(dwellMap[dwellKey])
                        ? dwellMap[dwellKey]
                        : waitTimeMin;
                    tAt[i] = tAt[i - 1] + (seg.dist / speedKmH) * 60.0 + dwellMin;
                }
                // Keep a first-visit view for callers that want "time at stop id"; it is NOT used
                // for pair costs, where only the position is unambiguous.
                const tStart = {};
                for (let i = 0; i < stops.length; i++) if (!(stops[i] in tStart)) tStart[stops[i]] = tAt[i];
                const pairsByPlacePair = {};
                for (let i = 0; i < stops.length; i++) {
                    const so = stops[i];
                    const soPlace = placeOfStop[so];
                    if (!soPlace) continue;
                    for (let j = i + 1; j < stops.length; j++) {
                        const sd = stops[j];
                        const sdPlace = placeOfStop[sd];
                        if (!sdPlace || sdPlace === soPlace) continue;
                        const T = tAt[j] - tAt[i];
                        const pk = `${soPlace}||${sdPlace}`;
                        if (!pairsByPlacePair[pk]) pairsByPlacePair[pk] = [];
                        // The waiting is the BOARDING stop's, not the route's best stop.
                        pairsByPlacePair[pk].push({ so, sd, T, wait: stopWaitAt(i) });
                    }
                }
                legs.push({ legIndex: leg.legIndex, stops, tStart, pairsByPlacePair });

                if (route.category === 'current') {
                    for (const pk in pairsByPlacePair) {
                        // Only pairs a bus actually calls at can carry anyone. A pair whose boarding
                        // stop is served by no run in the window is dropped, not priced at a wait
                        // the rider never experiences. The route's ONE utility is its best usable
                        // pair (ride plus that stop's wait), which is the old min-T rule when every
                        // run serves every stop.
                        let pairs = pairsByPlacePair[pk];
                        let entryT;
                        let entryWait;
                        if (spanActive) {
                            pairs = pairs.filter(p => Number.isFinite(p.wait));
                            let best = null;
                            for (const p of pairs) {
                                if (!best || p.T + p.wait < best.T + best.wait) best = p;
                            }
                            entryT = best ? best.T : NaN;
                            entryWait = best ? best.wait : Infinity;
                        } else {
                            entryT = Infinity;
                            for (const p of pairs) if (p.T < entryT) entryT = p.T;
                            entryWait = waitPenalty;
                        }
                        if (!pairCompetitors[pk]) pairCompetitors[pk] = [];
                        pairCompetitors[pk].push({
                            routeKey, legIndex: leg.legIndex,
                            T: entryT,
                            waitPenalty: entryWait,
                            // The route's span flag must travel WITH the competitor: the
                            // distribution below runs after the route loop has ended, so a local
                            // there would be out of scope (and threw "spanActive is not defined",
                            // taking the whole allocation and every readout built on it down).
                            spanActive,
                            pairs
                        });
                    }
                } else if (route.category === 'proposed') {
                    for (const pk in pairsByPlacePair) {
                        const [oPlace, dPlace] = pk.split('||');
                        const raw = demandOD[oPlace]?.[dPlace] || 0;
                        if (raw <= 0) continue;
                        const pairs = pairsByPlacePair[pk];
                        const shares = timePenalisedShares(
                            pairs.map(p => pairWeight(p.so, p.sd)),
                            pairs.map(p => p.T),
                            beta
                        );

                        floatLegBoardings[routeKey][leg.legIndex] = (floatLegBoardings[routeKey][leg.legIndex] || 0) + raw;

                        for (let i = 0; i < pairs.length; i++) {
                            const ck = `${pairs[i].so}||${pairs[i].sd}`;
                            rawByCell[routeKey][ck] = (rawByCell[routeKey][ck] || 0) + raw * shares[i];
                            const flow = raw * shares[i];
                            addStopFlow(boardAt, alightAt, routeKey, leg.legIndex, pairs[i].so, pairs[i].sd, flow);
                        }
                    }
                }
            }
            routeStructs[routeKey] = { legs, segments, category: route.category };
        }
    }

    let totalRawAll = 0, totalServed = 0, totalUnserved = 0;
    let unservedNoRoute = 0, unservedOneWay = 0, unservedNoService = 0;
    const servedPairs = new Set();

    for (const oPlace in demandOD) {
        for (const dPlace in demandOD[oPlace]) {
            const raw = demandOD[oPlace][dPlace];
            if (raw <= 0) continue;
            totalRawAll += raw;
            const pk = `${oPlace}||${dPlace}`;
            const allCompetitors = pairCompetitors[pk] || [];
            // A route with no departures reachable in this window is not a choice in this window:
            // its weight is zero, so the logit would give it nothing anyway. Dropping it explicitly
            // keeps the arithmetic finite and makes "the bus does not run then" visible as unserved
            // rather than as a very small number nobody can read.
            const competitors = allCompetitors.filter(c => Number.isFinite(c.waitPenalty));
            if (competitors.length === 0) {
                totalUnserved += raw;
                if (allCompetitors.length) unservedNoService += raw;
                else {
                    const reverseRaw = demandOD[dPlace]?.[oPlace] || 0;
                    const reverseServed = reverseRaw > 0 && (pairCompetitors[`${dPlace}||${oPlace}`]?.length > 0);
                    if (reverseServed) unservedOneWay += raw;
                    else unservedNoRoute += raw;
                }
                continue;
            }

            const probs = logitShares(competitors.map(c => c.T + c.waitPenalty), beta);

            for (let k = 0; k < competitors.length; k++) {
                const c = competitors[k];
                const routeShare = raw * probs[k];
                const pairs = c.pairs;
                // Within the route, the pair choice is ALSO stop-specific: a slower pair from a
                // stop the buses actually call at can beat a faster one from a stop they skip.
                const costs = stopPairCosts(pairs, c.spanActive);
                const shares = timePenalisedShares(
                    pairs.map(p => pairWeight(p.so, p.sd)),
                    costs,
                    beta
                );

                floatLegBoardings[c.routeKey][c.legIndex] = (floatLegBoardings[c.routeKey][c.legIndex] || 0) + routeShare;

                for (let i = 0; i < pairs.length; i++) {
                    const ck = `${pairs[i].so}||${pairs[i].sd}`;
                    const flow = routeShare * shares[i];
                    allocByCell[c.routeKey][ck] = (allocByCell[c.routeKey][ck] || 0) + flow;
                    rawByCell[c.routeKey][ck] = (rawByCell[c.routeKey][ck] || 0) + raw * shares[i];
                    addStopFlow(boardAt, alightAt, c.routeKey, c.legIndex, pairs[i].so, pairs[i].sd, flow);
                }
            }
            servedPairs.add(pk);
            totalServed += raw;
        }
    }

    const perRoute = {};
    for (const routeKey in routeStructs) {
        const struct = routeStructs[routeKey];
        const segments = struct.segments;
        const floatAlloc = allocByCell[routeKey];
        const floatRaw = rawByCell[routeKey];

        let targetAlloc = 0, targetRaw = 0;
        for (const ck in floatAlloc) targetAlloc += floatAlloc[ck];
        for (const ck in floatRaw) targetRaw += floatRaw[ck];
        targetAlloc = Math.round(targetAlloc);
        targetRaw = Math.round(targetRaw);

        const intAlloc = largestRemainderRound(floatAlloc, targetAlloc);
        const intRaw = largestRemainderRound(floatRaw, targetRaw);
        const intLegBoardings = largestRemainderRound(floatLegBoardings[routeKey] || {}, targetAlloc);

        const bestAlloc = {};
        const bestRaw = {};
        const allocFloatNested = {};
        const rawFloatNested = {};
        for (const ck in intAlloc) {
            const [so, sd] = ck.split('||');
            if (!bestAlloc[so]) bestAlloc[so] = {};
            bestAlloc[so][sd] = intAlloc[ck];
        }
        for (const ck in intRaw) {
            const [so, sd] = ck.split('||');
            if (!bestRaw[so]) bestRaw[so] = {};
            bestRaw[so][sd] = intRaw[ck];
        }
        for (const ck in floatAlloc) {
            const [so, sd] = ck.split('||');
            if (!allocFloatNested[so]) allocFloatNested[so] = {};
            allocFloatNested[so][sd] = floatAlloc[ck];
        }
        // The float twin of bestRaw. The Share view needs it: dividing two INDEPENDENTLY ROUNDED
        // integers produced 0% for a real few-percent share and >100% where the roundings crossed,
        // which is why a pair with a 96% leader showed 0 on the other routes (owner, 2026-02-20).
        for (const ck in floatRaw) {
            const [so, sd] = ck.split('||');
            if (!rawFloatNested[so]) rawFloatNested[so] = {};
            rawFloatNested[so][sd] = floatRaw[ck];
        }

        const orderedIds = [];
        const seenIds = new Set();
        const stopLeg = {};
        for (const leg of struct.legs) {
            for (const sid of leg.stops) {
                stopLeg[sid] = leg.legIndex;
                if (!seenIds.has(sid)) { seenIds.add(sid); orderedIds.push(sid); }
            }
        }

        const servedRoutePairs = new Set();
        for (const so in bestRaw) {
            const soPlace = placeOfStop[so];
            for (const sd in bestRaw[so]) {
                const sdPlace = placeOfStop[sd];
                if (soPlace && sdPlace && soPlace !== sdPlace) servedRoutePairs.add(`${soPlace}||${sdPlace}`);
            }
        }

        const segmentLoads = new Array(segments.length).fill(0);
        for (const ck in intAlloc) {
            const [so, sd] = ck.split('||');
            const load = intAlloc[ck];
            if (load === 0) continue;
            let startIdx = -1, endIdx = -1;
            for (let i = 0; i < segments.length; i++) {
                const seg = segments[i];
                if (seg.isTerminalWaypoint) continue;
                if (seg.startId === so && startIdx < 0) startIdx = i;
                if (startIdx >= 0 && seg.endId === sd) { endIdx = i; break; }
            }
            if (startIdx >= 0 && endIdx >= startIdx) {
                for (let k = startIdx; k <= endIdx; k++) segmentLoads[k] += load;
            }
        }

        const legBoardingsToUse = struct.category === 'current' ? intLegBoardings : {};
        const legsComputed = computeLegs(segments, segmentLoads, legBoardingsToUse);

        // Per stop, per leg, in HEAD COUNTS: who wanted to board and who wanted to alight in this
        // window. The capacity readout walks these to answer "how full was each departure, and who
        // did not fit". Kept out of `segmentLoads` on purpose: a segment load counts everyone whose
        // journey spans it, which is the right number for demand and the wrong one for boarding.
        const stopBoardings = {};
        const stopAlightings = {};
        for (const leg of struct.legs) {
            const board = {};
            const alight = {};
            for (const sid of leg.stops) {
                const key = `${routeKey}|${leg.legIndex}|${sid}`;
                // Assignment, not accumulation. `boardAt[key]` already aggregates every flow with
                // this origin in this leg, and a LOOP leg lists the same stop twice (route 74 has
                // 107 segments and many stops twice) — adding once per occurrence counted those
                // riders twice: 82,979 stop-flow riders against 81,733 allocated, so the capacity
                // panel showed 74 as more crowded than the solver says it is.
                board[sid] = boardAt[key] || 0;
                alight[sid] = alightAt[key] || 0;
            }
            stopBoardings[leg.legIndex] = board;
            stopAlightings[leg.legIndex] = alight;
        }

        let totalFloat = 0;
        for (const ck in floatAlloc) totalFloat += floatAlloc[ck];

        perRoute[routeKey] = {
            bestAlloc, bestRaw, allocFloat: allocFloatNested, rawFloat: rawFloatNested, placeOfStop, stopLeg,
            servedPlacePairs: servedRoutePairs,
            orderedIds, segments, segmentLoads,
            totalBoardings: targetAlloc,
            totalBoardingsFloat: totalFloat,
            legs: legsComputed,
            category: struct.category,
            // 2.4.3: the window these numbers describe, the departures it contains, and the stop
            // flows a capacity readout walks. All DERIVED for this solve; none of it is persisted.
            capacityWindow: windowUsed[routeKey] || null,
            departureMinutes: departureMinutesInWindow[routeKey] || null,
            runs: runsInWindow[routeKey] ?? null,
            stopBoardings,
            stopAlightings,
        };
    }

    // 2.4.5: the unconstrained solve above is the choice model. Capacity is applied once, at the
    // end, so a route's logit share is not silently re-weighted by the reassignment loop. A rider
    // who cannot be carried on any same-place-pair route inside this period is rejected here.
    // Coverage capture opts out: its "captured" rung is what COMPETITION took, and charging a full
    // bus to competition would mix the two losses the ladder exists to separate.
    const applyCapacity = options.constraints !== false;
    const constraints = applyCapacity
        ? constrainAllocations({ perRoute, routeStructs, pairCompetitors, placeOfStop })
        : { maxIterations: 0, iterations: 0, converged: true, reassigned: 0, rejected: 0,
            rejectedByPair: {}, rejectedPairs: 0, reassignmentByStop: [], rejectionByStop: [],
            unattributed: 0 };
    const servedAfterCapacity = Math.max(0, totalServed - constraints.rejected);

    return {
        perRoute,
        source: active.source,
        constraints,
        summary: {
            totalRawAll, totalServed: servedAfterCapacity, totalUnserved,
            rejected: constraints.rejected,
            rejectedByPair: constraints.rejectedByPair,
            rejectedPairs: constraints.rejectedPairs,
            reassigned: constraints.reassigned,
            // Demand the queue refused but whose origin cell had no named place pair to remove. It is
            // NOT in `rejected`, because the rider could not be subtracted from served demand honestly.
            unattributed: constraints.unattributed,
            // The gate is a visible one: a solve that hit the iteration cap is NOT "converged with
            // some rejection", it is a solve whose remaining riders were never fully tested.
            reassignmentConverged: constraints.converged,
            reassignmentIterations: constraints.iterations,
            unservedNoRoute, unservedOneWay, unservedNoService,
            servedPairs: servedPairs.size
        },
        wait: {
            window: waitWindow ? { ...waitWindow } : null,
            penalties: waitPenalties,
            fallbacks: waitFallbacks
        },
        // Feeds the dwell pass, and reported so the readout can show the busiest stop on a route.
        stopFlows: { boardAt, alightAt, runsInWindow }
    };
}

function getAllocationResult(op, rte) {
    const sig = computeAllocationSig();
    if (state.allocatedCache?.sig !== sig) {
        const result = computeAllAllocations();
        state.allocatedCache = { sig, source: result.source, perRoute: result.perRoute, summary: result.summary };
    }
    return state.allocatedCache.perRoute[`${op}||${rte}`] || null;
}

export function getAllocationSource() {
    const sig = computeAllocationSig();
    if (state.allocatedCache?.sig !== sig) {
        const result = computeAllAllocations();
        state.allocatedCache = { sig, source: result.source, perRoute: result.perRoute, summary: result.summary };
    }
    return state.allocatedCache?.source || 'coverage';
}

export function getNetworkSummary() {
    const sig = computeAllocationSig();
    if (state.allocatedCache?.sig !== sig) {
        const result = computeAllAllocations();
        state.allocatedCache = { sig, source: result.source, perRoute: result.perRoute, summary: result.summary };
    }
    return state.allocatedCache.summary;
}

const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * Coverage, captured by competition.
 *
 * Three quantities live in this tool and only one of them is a rider. This separates the other two,
 * because calling both of them "boardings" is how a coverage figure got reported as ridership:
 *
 *   potential  the raw OD summed over the place pairs this route serves, UNSHARED — the route's
 *              opportunity in a vacuum. Spatial information only: it must not move when headways,
 *              the period or the competing routes change.
 *   captured   that potential multiplied by the route's own share of each pair under the current
 *              logit (journey times, dwell, waiting in this window). potential - captured is what
 *              competition took: to another route, or to nobody. This is where a timetable earns or
 *              loses its catchment.
 *   riders     the demand model's output, from the trip-rate band. Not computed here.
 *
 * The shares behind `captured` are the same ones the rider assignment uses, so the two are directly
 * comparable and the step between them is "how many people there actually are".
 *
 * Always runs on the COVERAGE matrix, whatever the app is assigning with, so the figures stay in the
 * same unit as `potential`.
 */
export function computeCoverageCapture({ waitWindow = null, periods = false } = {}) {
    const raw = computeRawOD();
    if (!raw || !raw.matrix) return { ready: false, reason: 'no coverage matrix' };

    const describe = (result) => {
        const perRoute = {};
        for (const key in result.perRoute) {
            const entry = result.perRoute[key];
            let potential = 0;
            for (const pk of entry.servedPlacePairs || []) {
                const [o, d] = pk.split('||');
                potential += raw.matrix[o]?.[d] || 0;
            }
            const captured = entry.totalBoardingsFloat || 0;
            perRoute[key] = {
                potential,
                captured,
                lostToCompetition: Math.max(0, potential - captured),
                share: potential > 0 ? captured / potential : null
            };
        }
        return { perRoute, summary: result.summary, source: 'coverage' };
    };

    const daily = describe(computeAllAllocations(raw.matrix, { waitWindow, constraints: false }));
    if (!periods) return { ready: true, daily };

    const windows = [];
    for (const period of periodWindows()) {
        const from = Number(period.from);
        const to = Number(period.to);
        if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
        const lengthMin = (((to - from) % 1440) + 1440) % 1440 || 1440;
        const result = computeAllAllocations(raw.matrix, { waitWindow: { startMin: from, lengthMin }, constraints: false });
        windows.push({ id: period.id, label: period.label, window: { startMin: from, lengthMin }, ...describe(result) });
    }
    return { ready: true, daily, periods: windows };
}

function sumBoardingsFloat(perRoute) {
    let total = 0;
    for (const key in perRoute) total += perRoute[key].totalBoardingsFloat || 0;
    return total;
}

let _periodAllocCache = { sig: null, result: null };

/**
 * The day's route loads seen through each reporting period.
 *
 * The solver is volume-linear: which route and which stop variant a passenger uses depends on
 * journey times and place weights, never on how many people are travelling. So a period is the
 * same solve with a different volume matrix, and running it once per period is the honest way to
 * measure what periods cost before optimising anything — that cost is one of the 2.4.2 gates.
 *
 * Reports float boardings, not rounded ones: rounding happens per leg per period, so four rounded
 * numbers cannot add up to the rounded daily number. Use `boardingsFloat` to check conservation
 * and `routes[key].boardings` (the integer the readouts show) for display.
 */
export function getPeriodAllocations({ force = false } = {}) {
    if (!isDemandModelEnabled()) return { ready: false, reason: 'Demand model is disabled.' };
    const places = computePlaces();
    const demand = getDemandPlaceOD({ places });
    if (!demand.ready || !Array.isArray(demand.periods) || demand.periods.length === 0) {
        return { ready: false, reason: demand.reason || 'No period split available.' };
    }
    const sig = `${computeAllocationSig()}|periods=${demand.periods.map(p => p.id).join(',')}`;
    if (!force && _periodAllocCache.sig === sig) return _periodAllocCache.result;

    const dailyStart = nowMs();
    // Always the whole day, whatever the selector shows: this report exists to prove that the
    // periods add back up to it, and a period-shaped "daily" would make that proof vacuous.
    const daily = computeAllAllocations(null, { ignorePeriod: true });
    const dailyMs = nowMs() - dailyStart;
    const dailyFloat = sumBoardingsFloat(daily.perRoute);

    const periods = demand.periods.map(period => {
        const start = nowMs();
        // The period's own clock window: this is what makes the peaks differ. Waiting is measured
        // for arrivals spread across THIS window, from each route's own departures, so a corridor
        // can prefer one route in the morning and another in the evening (owner's ruling, §8d(4)).
        const fromMin = Number(period.from);
        const toMin = Number(period.to);
        const lengthMin = Number.isFinite(fromMin) && Number.isFinite(toMin)
            ? (((toMin - fromMin) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY || MINUTES_PER_DAY
            : MINUTES_PER_DAY;
        const waitWindow = Number.isFinite(fromMin) ? { startMin: fromMin, lengthMin } : null;
        const result = computeAllAllocations(period.matrix, { waitWindow });
        const ms = nowMs() - start;
        const routes = {};
        for (const key in result.perRoute) {
            const entry = result.perRoute[key];
            routes[key] = { boardings: entry.totalBoardings, boardingsFloat: entry.totalBoardingsFloat };
        }
        return {
            id: period.id,
            label: period.label,
            from: period.from,
            to: period.to,
            matrixSum: period.matrixSum,
            boardingsFloat: sumBoardingsFloat(result.perRoute),
            summary: result.summary,
            wait: result.wait,
            dwell: result.dwell,
            routes,
            ms
        };
    });

    const periodMs = periods.reduce((total, p) => total + p.ms, 0);
    const result = {
        ready: true,
        dailyFloat,
        dailyMs,
        periodMs,
        costRatio: dailyMs > 0 ? periodMs / dailyMs : null,
        dailyWait: daily.wait,
        dailyDwell: daily.dwell,
        periods
    };
    _periodAllocCache = { sig, result };
    return result;
}

export function getProposedMaximalDemand(op, rte) {
    const base = getAllocationResult(op, rte);
    if (!base) return 0;
    const { matrix: rawOD } = getActiveDemandMatrix(computePlaces());
    const pairs = new Set();
    for (const so in base.bestRaw) {
        const soPlace = base.placeOfStop[so];
        for (const sd in base.bestRaw[so]) {
            const sdPlace = base.placeOfStop[sd];
            if (soPlace && sdPlace && soPlace !== sdPlace) pairs.add(`${soPlace}||${sdPlace}`);
        }
    }
    let total = 0;
    for (const pk of pairs) {
        const [op_, dp_] = pk.split('||');
        total += rawOD[op_]?.[dp_] || 0;
    }
    return total;
}

export function computeRouteOD(op, rte, view = 'allocated') {
    return routeODFromBase(getAllocationResult(op, rte), view);
}

// The shape every caller reads, built from ONE solver entry. Shared by the active window and by
// a named period, so the two cannot produce different shapes.
function routeODFromBase(base, view = 'allocated') {
    if (!base) {
        return { orderedIds: [], segments: [], flowByOD: {}, segmentLoads: [], totalBoardings: 0, totalBoardingsFloat: 0, legs: [], bestAlloc: {}, bestRaw: {}, allocFloat: {}, rawFloat: {}, placeOfStop: {}, stopLeg: {}, servedPlacePairs: new Set(), category: null };
    }

    let flowByOD;
    if (view === 'allocated') {
        flowByOD = base.bestAlloc;
    } else if (view === 'raw') {
        flowByOD = base.bestRaw;
    } else if (view === 'share') {
        flowByOD = {};
        // Share from the FLOAT cells, not from the rounded integers. Integer division showed 0%
        // for a real 2% share and >100% when the two roundings crossed; the cap then hid the
        // overshoot and made the matrix look like a partition it was not. One decimal is enough
        // to see a small share without pretending to precision the demand does not have.
        const addShare = (so, sd) => {
            const raw = (base.rawFloat && base.rawFloat[so] ? base.rawFloat[so][sd] : 0) || 0;
            const alloc = (base.allocFloat && base.allocFloat[so] ? base.allocFloat[so][sd] : 0) || 0;
            if (!flowByOD[so]) flowByOD[so] = {};
            if (!(raw > 0)) { flowByOD[so][sd] = 0; return; }
            const pct = Math.min(100, Math.max(0, (alloc / raw) * 100));
            flowByOD[so][sd] = Math.round(pct * 10) / 10;
        };
        for (const so in (base.rawFloat || {})) for (const sd in base.rawFloat[so]) addShare(so, sd);
        for (const so in base.allocFloat) for (const sd in base.allocFloat[so]) {
            if (!flowByOD[so] || flowByOD[so][sd] === undefined) addShare(so, sd);
        }
    }

    return {
        orderedIds: base.orderedIds,
        segments: base.segments,
        flowByOD,
        segmentLoads: base.segmentLoads,
        totalBoardings: base.totalBoardings,
        totalBoardingsFloat: base.totalBoardingsFloat,
        legs: base.legs,
        bestAlloc: base.bestAlloc,
        bestRaw: base.bestRaw,
        allocFloat: base.allocFloat,
        rawFloat: base.rawFloat || {},
        placeOfStop: base.placeOfStop,
        stopLeg: base.stopLeg,
        servedPlacePairs: base.servedPlacePairs,
        category: base.category,
        // The capacity readout's inputs: this window's stop flows and its departures.
        capacityWindow: base.capacityWindow || null,
        departureMinutes: base.departureMinutes || null,
        runs: base.runs ?? null,
        stopBoardings: base.stopBoardings || {},
        stopAlightings: base.stopAlightings || {},
    };
}

// ── A named window's own solve, without moving the period selector ─────────────────
// Every period is a SEPARATE solve with its own volume matrix (getPeriodAllocations relies on
// exactly this), so a period's OD cells are that period's own allocation, not a share of the
// day's. The chart asks for a window here; state.period is not touched.
const _routeWindowCache = new Map();
const ROUTE_WINDOW_CACHE_LIMIT = 4;

function perRouteForWindow(id) {
    // Resolve the window first: its bounds and label are part of what the cached
    // solve was computed FROM. computeAllocationSig already carries the bounds
    // (periodSignature's id@from-to), but the label travelled in the cached
    // entry alone, so a relabel would have served the old name. The demand
    // lookup itself is cached upstream, so resolving here costs no solve.
    let period = null;
    if (id !== 'daily' && isDemandModelEnabled()) {
        const demand = getDemandPlaceOD({ places: computePlaces() });
        period = demand.ready && Array.isArray(demand.periods)
            ? demand.periods.find(p => p.id === id) : null;
    }
    const windowKey = id === 'daily'
        ? 'daily'
        : period ? `${id}@${period.from}-${period.to}:${period.label || id}` : id;
    const sig = `${computeAllocationSig()}|window=${windowKey}`;
    const hit = _routeWindowCache.get(sig);
    if (hit) return hit;
    let solved = null;
    if (id === 'daily') {
        solved = { perRoute: computeAllAllocations(null, { ignorePeriod: true }).perRoute, label: null };
    } else if (period) {
        const fromMin = Number(period.from);
        const toMin = Number(period.to);
        const lengthMin = Number.isFinite(fromMin) && Number.isFinite(toMin)
            ? (((toMin - fromMin) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY || MINUTES_PER_DAY
            : MINUTES_PER_DAY;
        const waitWindow = Number.isFinite(fromMin) ? { startMin: fromMin, lengthMin } : null;
        solved = {
            perRoute: computeAllAllocations(period.matrix, { waitWindow }).perRoute,
            label: period.label || id
        };
    }
    if (!solved) return null;
    if (_routeWindowCache.size >= ROUTE_WINDOW_CACHE_LIMIT) _routeWindowCache.clear();
    _routeWindowCache.set(sig, solved);
    return solved;
}

/**
 * One route's allocated OD for a named window, WITHOUT switching the app's period selector.
 * 'daily' is the whole-day solve; a period id is that period's own solve. When the window is
 * already the active one, the active result is returned, so no second solve is paid for.
 */
export function computeRouteODInPeriod(op, rte, periodId) {
    const id = !periodId || String(periodId) === 'daily' ? 'daily' : String(periodId);
    if (id === activePeriodId()) return computeRouteOD(op, rte);
    const solved = perRouteForWindow(id);
    const od = routeODFromBase(solved ? solved.perRoute[`${op}||${rte}`] : null);
    // The report labels its window from this, not from the app's selector: the OD here is the
    // asked-for window, and a label of "Whole day" over a 07:00–10:00 window is the exact bug the
    // panel already fixed once.
    od.windowLabel = id === 'daily' ? null : (solved ? solved.label : null);
    return od;
}

export { computeLegs };

if (typeof window !== 'undefined') {
    window.getCoverageCapture = computeCoverageCapture;
    window.setPeriod = setPeriod;
    window.activePeriodId = activePeriodId;
    window.periodWindows = periodWindows;
    // Read by the period selector and by cost measurement; the daily readouts never need it.
    window.getPeriodAllocations = getPeriodAllocations;
}