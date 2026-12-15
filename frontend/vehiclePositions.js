// vehiclePositions.js — every vehicle on a route, at every minute, from the timetable alone.
//
// This is the ENGINE of 2.4.6, and it is deliberately the whole of the engine: a track is the
// route's geometry plus the schedule of its runs, and a minute of the day is an index into that
// track. The renderer (animationLayer.js) does no arithmetic, so a dot can never disagree with the
// timetable that produced it. The scrubber UI is 2.4.7 and mounts this; nothing here touches the
// DOM, the map, or `app.js`.
//
// WHY THIS ENGINE, AND NOT THE SECOND ONE (Wave 4B, 2026-02-20)
//
// busKinematics.js used to carry a second position model (busStateAt/busesOnRoute/positionAtKm).
// Measured before deleting it, on the real 426-stop / 14-route workspace, same minute and same
// departure: 726 stop timestamps and 63,968 per-departure stop comparisons differed; every route disagreed.
// On 9 routes the second engine was 5.00 min ahead because it had no interior end-stop pause; on
// the other 5 the gap was the speed floor alone (0.35–4.22 min). The worst same-minute position gap
// was 3,078 m (route 226, 91 stops, 10.26 min); Автомиг · 167п was 2,395 m and 7.98 min ahead,
// route 74 1,265 m and 4.22 min ahead on clamping alone. The missing standing time was the real
// defect: the dot and the fleet disagreed about where the bus waits. The rule now lives here
// (dwellPauses), so positions, the stop clock, the fleet cycle and the capacity rows read one pause
// list; the second engine's position functions are gone. buildRoutePath/routeFleet remain here-to-
// stay geometry and fleet helpers, not a second clock.
//
// WHAT A POSITION MEANS
//
// A dot says "a vehicle is here at this minute". It does NOT say how many people are on it, and this
// module still computes no loads: simulationBuses.js attaches the capacity layer's per-stop head
// count to the position it gets from here, so boardings and unmet demand stay a different question.
// What is easy to get wrong is invented idling. A bus exists on the road from its scheduled
// departure until it reaches its last stop, and then it is gone. It is not clamped to a terminus,
// not wrapped round to the next run, and not held at a stop it has passed.
//
// MOTION IS SCHEDULE + KINEMATICS, NOTHING ELSE
//
// Each link between two stops has a time: the planner's typed figure where there is one
// (segmentTimes.js, shared by every route over that link), otherwise link length ÷ speed. The
// departure minute plus the sum of the links so far is when the bus reaches each stop; between two
// stops the position is linear along the link. That linear motion is not an assumption about
// driving style, it is the only interpolation the data supports.
//
// A BUS CANNOT BEAT ITS OWN SPEED LIMIT. A typed link time is a whole minute (segmentTimes.js);
// length ÷ speed is not. When the planner's minute is faster than the stated speed, the link is
// impossible and the engine takes the EXACT minimum, not a rounded one: 1.3 km at 18 km/h is 4.33
// min, and a whole-minute floor of 4 would draw 19.5 km/h while a floor of 5 would run the bus a
// minute late on every such link. The exact minimum is the only figure that both obeys the speed
// limit and adds nothing beyond what physics requires. Derived links use the same exact figure, so
// no link ever outruns the speed. Arrival minutes can therefore carry a fraction; the screens round
// them for display, and the measurement table keeps the fraction because that is where it matters.
//
// DWELL IS THE SCHEDULE'S RULE, NOT A CALLER'S CHOICE. By default buildTrack() asks
// stopDwell.dwellPauses(route) where the vehicle stands: one pause per end stop, and only where it
// falls inside the run. Passing { dwell: false } asks for the bare driving clock (a check can use
// that to isolate the clamp); { dwell: fn } or { dwell: minutes } overrides it for a test. The cycle a fleet-described service divides by is travel + the pauses that fall OUTSIDE
// the run, so the run's clock and the fleet cannot count the layover twice.
//
// GEOMETRY: THE CACHED POLYLINE, OR AN HONEST STRAIGHT LINE
//
// A link with a cached OSM polyline in `state.segmentCache` is interpolated ALONG that polyline —
// a bus follows the road it actually drives, not the chord between two stops. A link with no
// cached path falls back to a straight line between its stops and every position on it is labelled
// `geometry: 'straight'`, so the UI can say "3 of 19 links are straight lines, not roads" instead
// of implying the whole route was measured. Missing geometry is never fatal and never NaN.
//
// RUN IDENTITY IS PROVISIONAL
//
// `runIndex` identifies a RUN — one traversal of the stop list, i.e. one departure — and its index
// is stable across windows because it is the index in the route's full departure list. It is NOT a
// vehicle identity. Which physical bus works which run is 2.5.0 (duties/blocks), and until those
// land the honest statement is "run 17 of route 39", never "bus 4". Anything that draws a vehicle
// label must say so.
//
// PURE, AND READ-ONLY OVER state
//
// The module reads `state.stopDatabase`, `state.segmentCache`, `state.segmentOverrides`,
// `state.segmentTimes` and `state.modelConstants.speedKmH`, and writes nothing anywhere. Tracks are
// cached in a module-level map keyed by a signature of the route, the service and the state it was
// built from, so an edit to a stop, a speed, a typed link time or a cached polyline rebuilds the
// track instead of silently drawing the old one.

import { state } from './state.js';
import { buildRoutePath } from './busKinematics.js';
import { expandDepartures, runsServingStop } from './serviceSchedule.js';
import { roundSegmentMinutes } from './segmentTimes.js';
import { dwellPauses, endStopIds } from './stopDwell.js';
import { MINUTES_PER_DAY } from './demandProfiles.js';
import { getDistance } from './geo.js';

// The speed used only when neither the route nor the workspace states one. Same 18 km/h the rest of
// the model falls back to (AGENTS.md, 2.4 data-owed list) — repeated here rather than imported so
// this module stays free of the demand chain.
export const DEFAULT_SPEED_KMH = 18;

// Stated tolerance for the speed invariant. A vehicle never advances more than speed/60 km of ROUTE
// per minute; this is the float slack allowed when measuring that, not a licence to exceed the
// speed.
export const SPEED_EPSILON_KMH = 1e-6;

// Measuring the same movement as a great-circle chord between two positions carries a second, larger
// error, and it belongs to the measurement rather than to the motion: the polyline interpolates
// linearly in lat/lon while `getDistance` measures on a sphere, so the two disagree by about 2e-5 at
// a one-minute step on the fabricated fixture. This bound (0.1% of the speed) is stated so a check
// can assert the coordinate speed too without pretending the geodesic is linear.
export const MEASURE_EPSILON_KMH = 1e-3;

// Arrival instants are compared with this slack because link times are sums of fractional minutes.
// It decides only whether a minute is "at the stop" or "on the link"; it never moves a position.
export const ARRIVAL_EPSILON_MIN = 1e-9;

// How many tracks are kept. One per (route, service, window, state signature). Two windows per route
// is the normal worst case — the panel's visible window plus the full day that `positionsAt` builds
// when it is asked for a minute outside it — so the cap is twice the plausible network size and then
// some: a cache that evicts a track it is about to need rebuilds 171 routes every frame, which is the
// one failure this cache exists to prevent. Eviction is oldest-first, which is fine for a cache that
// can always rebuild.
export const MAX_CACHED_TRACKS = 512;

const trackCache = new Map();      // signature string -> track
// Prefix (route + service + state, without the window) -> the signatures built for it. One route can
// legitimately hold several windows at once, and this is what keeps the per-frame lookup from being
// a scan of the whole cache.
const trackIndex = new Map();
const trackPrefixes = new Map();   // signature -> prefix, so eviction can keep the index honest
const routeIds = new WeakMap();    // route object -> stable id for signatures
let nextRouteId = 1;

// The polyline, indexed by distance once instead of once per vehicle.
//
// The deleted busKinematics.positionAtKm walked the route from its FIRST vertex to find a distance,
// which is fine for one bus in a preview and ruinous for 600 buses at 60 frames a second: a
// 200-vertex route became 200 great-circle calls per vehicle per frame. The arithmetic here is
// identical — linear between the same two vertices, `getDistance` between the same points — so the
// answer is the same position; only the search differs, a bisection over cumulative distance.
function buildPathIndex(path) {
    const points = (path && Array.isArray(path.points)) ? path.points : [];
    const cumulative = new Float64Array(points.length);
    for (let i = 1; i < points.length; i++) {
        cumulative[i] = cumulative[i - 1] + getDistance(
            points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]
        );
    }
    return {
        points,
        cumulative,
        totalKm: points.length ? cumulative[points.length - 1] : 0
    };
}

function pointAtKm(index, km) {
    const points = index.points;
    if (!points.length) return null;
    if (points.length === 1 || !(km > 0)) return { lat: points[0][0], lon: points[0][1] };
    const cumulative = index.cumulative;
    // First vertex at or beyond `km`.
    let low = 1;
    let high = points.length - 1;
    if (cumulative[high] <= km) {
        const last = points[points.length - 1];
        return { lat: last[0], lon: last[1] };
    }
    while (low < high) {
        const mid = (low + high) >> 1;
        if (cumulative[mid] < km) low = mid + 1;
        else high = mid;
    }
    const from = points[low - 1];
    const to = points[low];
    const step = cumulative[low] - cumulative[low - 1];
    const t = step > 0 ? (km - cumulative[low - 1]) / step : 0;
    const clamped = t < 0 ? 0 : (t > 1 ? 1 : t);
    return {
        lat: from[0] + (to[0] - from[0]) * clamped,
        lon: from[1] + (to[1] - from[1]) * clamped
    };
}

// ─────────────────────────────────────────────────────────────
// Small, boring helpers.
// ─────────────────────────────────────────────────────────────

function finiteOr(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function stopIdsOf(route) {
    const refs = Array.isArray(route && route.stopRefs) ? route.stopRefs : [];
    return refs.map(ref => ref && ref.id).filter(Boolean);
}

function getStop(id) {
    if (!id) return null;
    const stop = state.stopDatabase ? state.stopDatabase[id] : null;
    return stop && Number.isFinite(Number(stop.lat)) && Number.isFinite(Number(stop.lon)) ? stop : null;
}

// The stored geometry for one link. Same precedence as api.getSegmentGeometry(): a drawn override
// wins over the cached OSM path. Duplicated here so this module reads state directly instead of
// pulling api.js (and its grid plumbing) into the animation's import graph.
function getSegmentPath(fromStopId, toStopId) {
    if (!fromStopId || !toStopId) return null;
    const key = `${fromStopId}||${toStopId}`;
    const override = state.segmentOverrides ? state.segmentOverrides[key] : null;
    if (override && Array.isArray(override.path)) return override.path;
    const cached = state.segmentCache ? state.segmentCache[key] : null;
    return Array.isArray(cached) ? cached : null;
}

// The rule busKinematics.buildRoutePath uses to decide whether a cached polyline is usable. Kept
// identical on purpose: a link must be labelled 'path' here exactly when that polyline was used, or
// the UI would claim road geometry for a straight line (or the reverse).
function hasUsablePath(path) {
    return Array.isArray(path) && path.length >= 2 && Array.isArray(path[0]) && Number.isFinite(path[0][0]);
}

// The dwell figure for a stop, in whole minutes. `dwell` may be:
//   undefined / 0        no standing time at all (the default: nothing is invented)
//   a number             that many minutes at every INTERMEDIATE stop
//   a function           (stopId, stopIndex) -> minutes
//   an object            { defaultMinutes, byStopId } — e.g. a route's end-stop figures
//
// END STOPS ARE NOT PADDED. The origin is where the run starts, so standing time before departure is
// the headway (or the previous run's layover) and belongs to the cycle, not to this run; the last
// stop is where the run ends, so padding it would put a vehicle on the map after its work is done.
// Both were invented idling when an earlier draft applied dwell everywhere, and both are why the
// default here is zero.
function dwellResolverFor(dwell) {
    if (typeof dwell === 'function') {
        return (stopId, index) => Math.max(0, finiteOr(dwell(stopId, index), 0));
    }
    const n = Number(dwell);
    if (dwell != null && dwell !== '' && Number.isFinite(n)) {
        const minutes = Math.max(0, n);
        return () => minutes;
    }
    if (dwell && typeof dwell === 'object') {
        const byStopId = dwell.byStopId && typeof dwell.byStopId === 'object' ? dwell.byStopId : {};
        const fallback = Math.max(0, finiteOr(dwell.defaultMinutes, 0));
        return (stopId) => {
            const own = Number(byStopId[stopId]);
            return Number.isFinite(own) && own > 0 ? own : fallback;
        };
    }
    return () => 0;
}

// A stable id for a caller-supplied resolver, so two different functions on the same route cannot
// share a cached track. Object/number overrides are hashed from their value.
const customDwellKeys = new WeakMap();
let nextCustomDwellKey = 1;

// The dwell rule this build uses, its total, and the key that keeps the cache honest.
//
// totalMinutes is the CYCLE figure (pauses inside AND outside the run); buildTrack subtracts the
// pauses it actually put in the run before adding the rest to the cycle. For a caller-supplied
// resolver without an explicit total, the total is taken to be the inside figure, so the cycle is
// the driving time — the old code added the inside minutes to a travel time that already contained
// them, and a fleet-described service on such a route would have expanded to too few departures.
function dwellConfigFor(route, options = {}) {
    if (options.dwell === false) {
        return { resolve: () => 0, totalMinutes: 0, key: 'dwell:off', fromSchedule: false };
    }
    if (options.dwell != null && options.dwell !== '') {
        let key;
        if (typeof options.dwell === 'function') {
            key = customDwellKeys.get(options.dwell);
            if (!key) {
                key = 'fn' + nextCustomDwellKey++;
                customDwellKeys.set(options.dwell, key);
            }
        } else if (typeof options.dwell === 'object') {
            key = 'obj:' + JSON.stringify(options.dwell);
        } else {
            key = 'n:' + String(Number(options.dwell));
        }
        const stated = Number(options.dwellTotalMinutes);
        return {
            resolve: dwellResolverFor(options.dwell),
            totalMinutes: Number.isFinite(stated) ? Math.max(0, stated) : null,
            key: 'dwell:' + key + '|' + (Number.isFinite(stated) ? stated : 'inside'),
            fromSchedule: false
        };
    }
    const plan = dwellPauses(route);
    return { resolve: plan.resolve, totalMinutes: plan.totalMinutes, key: plan.key, fromSchedule: true };
}

// Service specs reach this module either bare or wrapped by resolveService(). Both are accepted; a
// route with NO service yields no departures at all, because inventing a default headway would put
// buses on the map that nobody scheduled. That distinction is the whole of the "no guessed bus"
// rule, and it is pinned by a check.
function serviceSpecOf(service) {
    if (!service || typeof service !== 'object') return null;
    if ('spec' in service) return service.spec && typeof service.spec === 'object' ? service.spec : null;
    return service;
}

// ─────────────────────────────────────────────────────────────
// Cache signatures.
// ─────────────────────────────────────────────────────────────

function hashNumber(hash, value) {
    // Quantised to 1e-6 (about 10 cm of latitude): finer than any coordinate the app stores, and it
    // keeps float noise from rebuilding a track on every frame.
    const n = Math.round(finiteOr(value, 0) * 1e6) | 0;
    let h = hash >>> 0;
    for (let shift = 0; shift < 32; shift += 8) {
        h = Math.imul(h ^ ((n >>> shift) & 0xff), 0x01000193) >>> 0;
    }
    return h;
}

function hashString(hash, text) {
    let h = hash >>> 0;
    const s = String(text);
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
    return h;
}

const serviceHashes = new WeakMap();

// A service spec is edited far less often than a frame is drawn, so its hash is computed once per
// object. Normalising first means two spellings of the same service share a track.
function serviceSignature(service) {
    const spec = serviceSpecOf(service);
    if (!spec) return 'none';
    const cached = serviceHashes.get(spec);
    if (cached) return cached;
    let h = 2166136261 >>> 0;
    const mode = String(spec.mode || '');
    const span = Array.isArray(spec.span) ? spec.span : [];
    const bands = Array.isArray(spec.headwayBands) ? spec.headwayBands : [];
    const departures = Array.isArray(spec.departures) ? spec.departures : [];
    const starts = Array.isArray(spec.departureStarts) ? spec.departureStarts : [];
    const ends = Array.isArray(spec.departureEnds) ? spec.departureEnds : [];
    h = hashString(h, mode);
    h = hashNumber(h, span[0]);
    h = hashNumber(h, span[1]);
    h = hashNumber(h, spec.headwayMin);
    h = hashNumber(h, spec.fleetSize);
    h = hashNumber(h, bands.length);
    for (const band of bands) {
        h = hashNumber(h, band && band.from);
        h = hashNumber(h, band && band.to);
        h = hashNumber(h, band && band.headwayMin);
    }
    h = hashNumber(h, departures.length);
    for (const minute of departures) h = hashNumber(h, minute);
    // schema 22: a start or end change is a different track, not a repainted one. A null and an
    // absent array both hash the same way, so an all-full-route service keeps its old signature.
    h = hashNumber(h, starts.length + ends.length);
    for (const id of starts) h = hashString(h, id == null ? '' : String(id));
    for (const id of ends) h = hashString(h, id == null ? '' : String(id));
    const signature = h >>> 0;
    serviceHashes.set(spec, signature);
    return signature;
}

// Everything about the workspace that this track depends on, in one number: the cached geometry
// version, the speed, each stop's coordinates, and each link's typed time and path. A stop dragged,
// a link retyped or a polyline re-fetched therefore builds a new track rather than drawing the old
// one — a stale cache is exactly the failure this module must not have.
function stateSignature(ids, speedKmH, overrides) {
    let h = 2166136261 >>> 0;
    h = hashNumber(h, state.segmentCacheVersion || 0);
    h = hashNumber(h, speedKmH);
    for (const id of ids) {
        h = hashString(h, id);
        const stop = getStop(id);
        h = hashNumber(h, stop ? stop.lat : NaN);
        h = hashNumber(h, stop ? stop.lon : NaN);
    }
    for (let i = 1; i < ids.length; i++) {
        const fromId = ids[i - 1];
        const toId = ids[i];
        const typed = Number(overrides ? overrides[`${fromId}||${toId}`] : NaN);
        h = hashNumber(h, Number.isFinite(typed) ? typed : 0);
        const path = getSegmentPath(fromId, toId);
        h = hashNumber(h, path ? path.length : 0);
        const first = path && Array.isArray(path[0]) ? path[0] : null;
        h = hashNumber(h, first ? first[0] : NaN);
        h = hashNumber(h, first ? first[1] : NaN);
    }
    return h >>> 0;
}

function routeIdOf(route) {
    if (!route || typeof route !== 'object') return 0;
    let id = routeIds.get(route);
    if (!id) { id = nextRouteId++; routeIds.set(route, id); }
    return id;
}

function rememberTrack(signature, track, prefix) {
    trackCache.set(signature, track);
    trackPrefixes.set(signature, prefix);
    let bucket = trackIndex.get(prefix);
    if (!bucket) { bucket = new Set(); trackIndex.set(prefix, bucket); }
    bucket.add(signature);
    while (trackCache.size > MAX_CACHED_TRACKS) {
        const oldest = trackCache.keys().next();
        if (oldest.done) break;
        const key = oldest.value;
        trackCache.delete(key);
        // Keep the index honest: a dropped signature must not look cacheable, or a lookup would
        // return undefined for a track that is simply gone (it must rebuild instead).
        const owner = trackPrefixes.get(key);
        trackPrefixes.delete(key);
        const ownerBucket = trackIndex.get(owner);
        if (!ownerBucket) continue;
        ownerBucket.delete(key);
        if (!ownerBucket.size) trackIndex.delete(owner);
    }
}

// ─────────────────────────────────────────────────────────────
// buildTrack — geometry + run schedule, built once.
// ─────────────────────────────────────────────────────────────

// The effective speed, and where it came from, so the UI can mark an unsourced figure as a
// placeholder rather than presenting 18 km/h as measured.
export function effectiveSpeed(route, options = {}) {
    const own = Number(options.speedKmH);
    if (Number.isFinite(own) && own > 0) return { speedKmH: own, sourced: 'option' };
    const perRoute = Number(route && route.speedKmH);
    if (Number.isFinite(perRoute) && perRoute > 0) return { speedKmH: perRoute, sourced: 'route' };
    const global = Number(state.modelConstants ? state.modelConstants.speedKmH : NaN);
    if (Number.isFinite(global) && global > 0) return { speedKmH: global, sourced: 'global' };
    return { speedKmH: DEFAULT_SPEED_KMH, sourced: 'default' };
}

// The route's OWN clock and stop order, with no service involved: the offsets a planner's typed
// time is converted against. It is buildTrack itself (default dwell), so the offset at every stop is
// the departure clock the map, the capacity table and the departure editor already print — there is
// no second arithmetic path to drift. Returns null when fewer than two stops are drivable.
export function stopOffsetsOfRoute(route) {
    if (!route || typeof route !== 'object') return null;
    const track = buildTrack(route, null);
    if (!track || track.stops.length < 2) return null;
    return {
        stopIds: track.stops.map(stop => stop.id),
        offsets: track.schedule.depart.slice(),
        travelMinutes: track.travelMinutes
    };
}

// Build the track for one route.
//
//   buildTrack(route, service, { fromMin, toMin, segmentTimes, dwell, dwellTotalMinutes, speedKmH })
//
// fromMin/toMin  the window of RUNS to keep, in minutes past midnight. A run is kept when it is on
//                the road at some minute of the window, so a run that departed before fromMin and is
//                still out is included — that is a real vehicle, not a guess — while a run that
//                finished before fromMin is not.
// segmentTimes   typed link times, keyed "fromStopId||toStopId". Defaults to state.segmentTimes.
// dwell          false for bare driving, a number/function/object to override, or omitted for the
//                route's own end-stop rule (stopDwell.dwellPauses — the default).
// dwellTotalMinutes  the cycle's standing time when a custom dwell resolver is supplied.
// speedKmH       overrides the route's / the workspace's speed.
export function buildTrack(route, service, options = {}) {
    const fromMin = Math.max(0, finiteOr(options.fromMin, 0));
    const toMin = Math.min(MINUTES_PER_DAY, finiteOr(options.toMin, MINUTES_PER_DAY));
    const window = { fromMin, toMin };
    const { speedKmH, sourced } = effectiveSpeed(route, options);
    const ids = stopIdsOf(route);
    const overrides = options.segmentTimes && typeof options.segmentTimes === 'object'
        ? options.segmentTimes
        : (state.segmentTimes || {});
    const dwellConfig = dwellConfigFor(route, options);
    const dwellFor = dwellConfig.resolve;

    // The dwell key is part of the prefix: a track built with no standing time is a different track
    // from the schedule's own clock, and handing one to the other's caller is exactly the stale
    // cache this signature exists to prevent.
    const prefix = `${routeIdOf(route)}:${serviceSignature(service)}:${stateSignature(ids, speedKmH, overrides)}:${dwellConfig.key}:`;
    const signature = `${prefix}${fromMin}:${toMin}`;

    const path = buildRoutePath(
        ids,
        getStop,
        (fromId, toId) => getSegmentPath(fromId, toId),
        // Every link gets a time: the planner's rounded figure if there is one, otherwise length ÷
        // speed exactly. The clamp to the kinematic minimum happens below, once.
        (fromId, toId, km) => {
            const typed = Number(overrides[`${fromId}||${toId}`]);
            if (Number.isFinite(typed) && typed > 0) return { minutes: roundSegmentMinutes(typed), source: 'manual' };
            return { minutes: speedKmH > 0 ? (km / speedKmH) * 60 : 0, source: 'derived' };
        }
    );

    const stops = path.stopOffsets.map(offset => ({
        id: offset.stopId,
        km: offset.km,
        arriveMin: 0,
        departMin: 0,
        dwellMinutes: 0,
        lat: 0,
        lon: 0
    }));
    for (const stop of stops) {
        const record = getStop(stop.id);
        stop.lat = record ? Number(record.lat) : NaN;
        stop.lon = record ? Number(record.lon) : NaN;
    }

    const links = [];
    let straightLinks = 0;
    let clampedLinks = 0;
    for (const raw of path.links) {
        const km = Math.max(0, finiteOr(raw.km, 0));
        // The fastest the vehicle may cross this link, in exact minutes. Rounding this floor to a
        // whole minute would either draw the bus above its stated speed (round down: 1.3 km in 4 min
        // is 19.5 km/h at 18) or make it late (round up). The typed figure stays whole; only an
        // impossible typed time is replaced by the exact minimum, and describeTrack counts it.
        const kinematicMinutes = speedKmH > 0 ? (km / speedKmH) * 60 : 0;
        const stated = Number(raw.minutes);
        const statedMinutes = Number.isFinite(stated) && stated > 0 ? stated : kinematicMinutes;
        const minutes = Math.max(statedMinutes, kinematicMinutes);
        if (Number.isFinite(stated) && stated > 0 && stated < kinematicMinutes - 1e-12) clampedLinks++;
        const geometry = hasUsablePath(getSegmentPath(raw.fromStopId, raw.toStopId)) ? 'path' : 'straight';
        if (geometry === 'straight') straightLinks++;
        links.push({
            fromStopId: raw.fromStopId,
            toStopId: raw.toStopId,
            km,
            startKm: Math.max(0, finiteOr(raw.startKm, 0)),
            minutes,
            statedMinutes,
            timeSource: raw.source === 'manual' ? 'manual' : 'derived',
            geometry
        });
    }

    // The run's clock, in minutes since departure. Identical for every run of a route, because a run
    // differs from its neighbour only by the minute it starts. `departMin[i]` is when the vehicle
    // leaves stop i, which is after any standing time there.
    const arriveMin = new Array(stops.length).fill(0);
    const departMin = new Array(stops.length).fill(0);
    let dwellMinutes = 0;
    for (let i = 0; i < links.length; i++) {
        const standing = i === 0 ? 0 : dwellFor(stops[i].id, i);
        departMin[i] = arriveMin[i] + standing;
        if (i > 0) {
            stops[i].dwellMinutes = standing;
            dwellMinutes += standing;
        }
        arriveMin[i + 1] = departMin[i] + links[i].minutes;
    }
    if (stops.length) departMin[stops.length - 1] = arriveMin[stops.length - 1];
    stops.forEach((stop, i) => {
        stop.arriveMin = arriveMin[i];
        stop.departMin = departMin[i];
    });

    const travelMinutes = stops.length ? arriveMin[stops.length - 1] : 0;

    // buildRoutePath summed the UNCLAMPED link times. Everything downstream of the track must see
    // the clock the track actually drives (exact speed floors, dwell included in travelMinutes), or
    // the preview's "one-way trip" and the dots would describe two different runs.
    path.totalMinutes = Math.max(0, travelMinutes - dwellMinutes);
    path.stopOffsets.forEach((offset, i) => { offset.minutes = arriveMin[i]; });

    // Runs. The cycle is one lap plus the standing time that is NOT already inside the run — the
    // wait at the origin and the layover at the terminus. Adding the inside minutes again (the old
    // travelMinutes + dwellMinutes) is a double count: on A…B…A it made the cycle long by B's pause,
    // and a fleet-described route then expanded to too few departures.
    const statedDwellTotal = Number(options.dwellTotalMinutes);
    const cycleDwellMinutes = Number.isFinite(statedDwellTotal)
        ? Math.max(0, statedDwellTotal)
        : (dwellConfig.totalMinutes == null ? dwellMinutes : dwellConfig.totalMinutes);
    const outsideDwell = Math.max(0, cycleDwellMinutes - dwellMinutes);
    const cycleMinutes = travelMinutes + outsideDwell;

    // A route needs two stops to have a journey at all; with fewer there is nothing to run.
    const spec = stops.length >= 2 ? serviceSpecOf(service) : null;
    let departures = [];
    let starts = [];
    let ends = [];
    if (spec) {
        try {
            const expanded = expandDepartures(spec, { cycleMinutes });
            departures = expanded.out || [];
            starts = expanded.starts || [];
            ends = expanded.ends || [];
        } catch (e) {
            departures = [];
            starts = [];
            ends = [];
        }
    }
    // A run is ONE SLOT at the route's first stop. The boundary only chooses the first and last stop
    // it is drawn at; its clock is the route clock plus the same slot, so two slots ten minutes apart
    // stay ten minutes apart at every stop they share. No downstream time is shifted.
    const stopIds = stops.map(stop => stop.id);
    const startIndexFor = (id) => {
        if (id == null) return 0;
        const at = stopIds.indexOf(String(id));
        return at >= 0 ? at : 0;
    };
    const endIndexFor = (id) => {
        if (id == null) return stops.length - 1;
        const at = stopIds.lastIndexOf(String(id));
        return at >= 0 ? at : stops.length - 1;
    };
    const runs = [];
    departures.forEach((departure, index) => {
        const startIndex = startIndexFor(starts[index]);
        const endIndex = endIndexFor(ends[index]);
        // No backwards or zero-length run can be drawn, whatever a hand-written service says.
        if (!(endIndex > startIndex)) return;
        const departureMinute = departure + departMin[startIndex];
        // A run ENDS when it arrives at its last stop: standing time there is the bus waiting after
        // it has left service, not a call a passenger can catch it at. At the route's own last stop
        // arrive and depart are the same minute anyway, so a full-route run is unchanged.
        const arrivalMinute = departure + arriveMin[endIndex];
        if (!(departureMinute <= toMin + ARRIVAL_EPSILON_MIN)) return;
        if (arrivalMinute < fromMin - ARRIVAL_EPSILON_MIN) return;
        runs.push({
            runIndex: index,
            slotMinute: departure,
            departureMinute,
            arrivalMinute,
            startIndex,
            endIndex
        });
    });
    // Runs are looked up by ACTUAL departure minute below; a later slot at a downstream boundary can
    // leave before an earlier slot at the first stop, so slot order is not travel order.
    runs.sort((a, b) => a.departureMinute - b.departureMinute || a.runIndex - b.runIndex);

    const track = {
        // Geometry and the polyline the positions interpolate along. `path.points` is [lat, lon];
        // `pathIndex` is the same polyline with cumulative distance, so a position is a bisection.
        path,
        pathIndex: buildPathIndex(path),
        stopIds: ids,
        stops,
        links,
        runs,
        schedule: { arrive: arriveMin, depart: departMin },
        speedKmH,
        speedSourced: sourced,
        totalKm: path.totalKm,
        travelMinutes,
        dwellMinutes,
        cycleDwellMinutes,
        cycleMinutes,
        straightLinks,
        clampedLinks,
        serviceSource: spec ? 'service' : 'none',
        departures: departures.length,
        window,
        fromMin,
        toMin,
        // Stated so a caller never has to guess: a run index is a run, not a bus.
        identity: 'runIndex',
        identityNote: 'Run identity only. Which vehicle works which run is 2.5.0 (duties); until then a label must say "run N", never "bus N".'
    };

    rememberTrack(signature, track, prefix);
    return track;
}

// ─────────────────────────────────────────────────────────────
// positionsAt — the minute-by-minute answer.
// ─────────────────────────────────────────────────────────────

function atStop(track, index, minute) {
    const stop = track.stops[index];
    const geometry = index > 0
        ? (track.links[index - 1] ? track.links[index - 1].geometry : 'straight')
        : (track.links[0] ? track.links[0].geometry : 'straight');
    return {
        lon: stop.lon,
        lat: stop.lat,
        runIndex: 0,
        stopIndex: index,
        phase: 'dwelling',
        minute,
        geometry,
        stopId: stop.id,
        km: stop.km,
        progress: track.totalKm > 0 ? Math.min(1, stop.km / track.totalKm) : 0
    };
}

// Where one run is at one minute, or null when the run is not on the road then. A mid-route run
// exists ONLY between its start and end stops: before its start and after its end it is absent, and
// it is never drawn idling at a stop it does not serve.
function runPositionAt(track, run, minute) {
    const stops = track.stops;
    const n = stops.length;
    if (n < 2) return null;
    const startIndex = Number.isFinite(Number(run.startIndex)) ? Number(run.startIndex) : 0;
    const endIndex = Number.isFinite(Number(run.endIndex)) ? Number(run.endIndex) : n - 1;
    if (!(endIndex > startIndex)) return null;
    const arrive = track.schedule.arrive;
    const depart = track.schedule.depart;
    // `elapsed` is the route clock from the slot, so the schedule arrays can be compared directly;
    // the run's own departure is the same slot plus the start stop's offset.
    const elapsed = minute - run.slotMinute;
    const start = depart[startIndex];
    const end = arrive[endIndex];
    if (!(elapsed >= start - ARRIVAL_EPSILON_MIN) || elapsed > end + ARRIVAL_EPSILON_MIN) return null;
    if (elapsed <= start + ARRIVAL_EPSILON_MIN) return finish(atStop(track, startIndex, minute), run);

    // The last stop reached at or before `elapsed`, never before the run's own start.
    let index = startIndex + 1;
    while (index <= endIndex && elapsed >= arrive[index] - ARRIVAL_EPSILON_MIN) index++;
    const reached = Math.max(startIndex, index - 1);

    // An arrival instant is the stop it reached. With no standing time that instant is
    // instantaneous — it is a moment, not a dwell, and no idling is claimed for it.
    if (elapsed <= arrive[reached] + ARRIVAL_EPSILON_MIN) return finish(atStop(track, reached, minute), run);

    // Standing at the stop between arrival and departure, when dwell was configured. The last stop
    // of the run is its end, not a place to wait after it.
    if (reached < endIndex && elapsed < depart[reached] - ARRIVAL_EPSILON_MIN) {
        return finish(atStop(track, reached, minute), run);
    }

    // Moving along the link that leaves the stop it has reached.
    const link = track.links[reached];
    if (!link || reached >= endIndex) return finish(atStop(track, endIndex, minute), run);
    const linkStart = depart[reached];
    const linkMinutes = arrive[reached + 1] - linkStart;
    const fraction = linkMinutes > 0
        ? Math.max(0, Math.min(1, (elapsed - linkStart) / linkMinutes))
        : 0;
    const km = Math.max(0, Math.min(track.path.totalKm, link.startKm + link.km * fraction));
    // The cached polyline (or the straight fallback that buildRoutePath substituted for it) decides
    // where along the road that distance is. Linear between vertices: the polyline IS the road.
    const point = pointAtKm(track.pathIndex, km);
    const stop = stops[reached + 1];
    return finish({
        lon: point ? point.lon : stop.lon,
        lat: point ? point.lat : stop.lat,
        runIndex: run.runIndex,
        stopIndex: reached + 1,
        phase: 'moving',
        minute,
        geometry: link.geometry,
        stopId: stop.id,
        km,
        progress: track.totalKm > 0 ? km / track.totalKm : 0
    }, run);
}

function finish(position, run) {
    position.runIndex = run.runIndex;
    // The slot is the load table's join key (a capacity row is keyed by the departure minute at the
    // route's first stop); departureMinute is the clock the bus actually leaves its start stop.
    position.slotMinute = run.slotMinute;
    position.departureMinute = run.departureMinute;
    position.arrivalMinute = run.arrivalMinute;
    return position;
}

// First index in an ascending run list whose departure is at or after `minute`. Binary search
// because a minute only needs the handful of runs that are ON THE ROAD then: a day of headway-15
// service over a 100-minute route is 64 runs per route, and scanning all of them per route per frame
// is the difference between a 60 fps scrub and a slideshow.
function firstRunFrom(runs, minute) {
    let low = 0;
    let high = runs.length;
    while (low < high) {
        const mid = (low + high) >> 1;
        if (runs[mid].departureMinute < minute) low = mid + 1;
        else high = mid;
    }
    return low;
}

// Every vehicle of the track at this minute, in departure order. Outside the built window the track
// says nothing: an empty list there is "not asked", never "no vehicles".
export function trackPositions(track, minute) {
    if (!track || !Array.isArray(track.runs) || !track.runs.length) return [];
    const m = Number(minute);
    if (!Number.isFinite(m)) return [];
    if (m < track.fromMin - ARRIVAL_EPSILON_MIN || m > track.toMin + ARRIVAL_EPSILON_MIN) return [];
    const runs = track.runs;
    const out = [];
    const start = firstRunFrom(runs, m - track.travelMinutes - ARRIVAL_EPSILON_MIN);
    for (let i = start; i < runs.length; i++) {
        const run = runs[i];
        if (run.departureMinute > m + ARRIVAL_EPSILON_MIN) break;
        const position = runPositionAt(track, run, m);
        if (!position) continue;
        if (!Number.isFinite(position.lon) || !Number.isFinite(position.lat)) continue;
        out.push(position);
    }
    return out;
}

// The cached track for this route and service that covers `minute`, or null.
function cachedTrackFor(route, service, minute, dwellKey) {
    const ids = stopIdsOf(route);
    const { speedKmH } = effectiveSpeed(route, {});
    const overrides = state.segmentTimes || {};
    const routeId = routeIdOf(route);
    const serviceHash = serviceSignature(service);
    const stateHash = stateSignature(ids, speedKmH, overrides);
    const prefix = `${routeId}:${serviceHash}:${stateHash}:${dwellKey}:`;
    const bucket = trackIndex.get(prefix);
    if (!bucket) return null;
    for (const signature of bucket) {
        const track = trackCache.get(signature);
        if (track && minute >= track.fromMin && minute <= track.toMin) return track;
    }
    return null;
}

// The positions of one route's vehicles at one minute of the day.
//
//   positionsAt(route, service, minute, options)
//
// options are buildTrack's (dwell/speed/segmentTimes), and the cached track is looked up under the
// same dwell key, so a caller asking for the schedule's clock cannot be given a bare-driving track.
// Returns [] when there is no service, when no run is on the road, or when the route has no usable
// geometry — never a guessed vehicle and never a NaN coordinate. The same minute twice returns the
// same array: nothing here reads a clock or a random number.
export function positionsAt(route, service, minute, options = {}) {
    const m = Number(minute);
    if (!Number.isFinite(m)) return [];
    const dwellKey = dwellConfigFor(route, options).key;
    const track = cachedTrackFor(route, service, m, dwellKey) || buildTrack(route, service, options);
    return trackPositions(track, m);
}

// ─────────────────────────────────────────────────────────────
// Reporting.
// ─────────────────────────────────────────────────────────────

// The numbers that keep the animation honest about itself. A caller shows these rather than
// implying that a dot is a measurement.
export function describeTrack(track) {
    if (!track) {
        return {
            stops: 0, links: 0, runs: 0, window: null, totalKm: 0, travelMinutes: 0, speedKmH: 0,
            speedSourced: 'none', straightLinks: 0, clampedLinks: 0, dwellMinutes: 0,
            serviceSource: 'none', identity: 'runIndex',
            assumptions: ['no service described, so no vehicles', 'no loads, no boardings']
        };
    }
    const assumptions = [
        'constant speed on a link, linear along the link geometry',
        'no congestion beyond typed link times',
        track.dwellMinutes > 0 ? `${track.dwellMinutes} min of standing time inside the run` : 'no standing time inside the run',
        track.cycleDwellMinutes > track.dwellMinutes
            ? `${track.cycleDwellMinutes - track.dwellMinutes} min of standing at the run ends is in the fleet cycle, not in the run`
            : 'the fleet cycle adds no standing time outside the run',
        'no loads and no boardings here: simulationBuses attaches the capacity layer\'s head count'
    ];
    if (track.straightLinks > 0) assumptions.push(`${track.straightLinks} of ${track.links.length} links are straight lines, not cached road geometry`);
    if (track.clampedLinks > 0) assumptions.push(`${track.clampedLinks} typed link times were faster than the stated speed and were lengthened to the exact kinematic minimum`);
    return {
        stops: track.stops.length,
        links: track.links.length,
        runs: track.runs.length,
        departures: track.departures,
        window: { ...track.window },
        totalKm: track.totalKm,
        travelMinutes: track.travelMinutes,
        speedKmH: track.speedKmH,
        speedSourced: track.speedSourced,
        straightLinks: track.straightLinks,
        clampedLinks: track.clampedLinks,
        dwellMinutes: track.dwellMinutes,
        cycleDwellMinutes: track.cycleDwellMinutes,
        cycleMinutes: track.cycleMinutes,
        serviceSource: track.serviceSource,
        identity: track.identity,
        identityNote: track.identityNote,
        assumptions
    };
}

// The route's own run clock, with no service involved: how many minutes after leaving the first
// stop the vehicle is AT each stop, and when it leaves. This is what the capacity load table and the
// route-insights panel need to put a departure time on a stop, and it is the same arithmetic the map
// markers use — one run clock, so a load minute and a dot minute cannot disagree.
//
// The dummy departure at minute 0 exists only because buildTrack is organised around runs; it is
// always inside the full-day window, and nothing in the returned clock depends on it.
function runClockTrack(route, options = {}) {
    return buildTrack(
        route,
        { mode: 'timetable', departures: [0], span: [0, MINUTES_PER_DAY] },
        { ...options, fromMin: 0, toMin: MINUTES_PER_DAY }
    );
}

export function routeRunClock(route, options = {}) {
    try {
        return runClockTrack(route, options).stops.map(stop => ({
            stopId: stop.id,
            arriveMin: stop.arriveMin,
            departMin: stop.departMin
        }));
    } catch (e) {
        return [];
    }
}

// The cycle a fleet-derived service divides by: the lap plus the pauses that fall OUTSIDE the run,
// from the SAME clock the map drives and the capacity table prints (2.4.7, owner's ruling R14).
//
// Why this is exported and not recomputed by the caller: the solver used to derive the cycle from
// buildRouteProfile's path total plus routeDwell(), which sums the TYPED link times BEFORE the speed
// floor, while the capacity panel derived it from buildTrack(), which applies the floor and the
// end-stop rule. The two disagreed on the real workspace (route 3: 103 min vs 97.34 min; the
// "fleet test" route 13 vs 14.88), so a fleet-derived service expanded to a DIFFERENT departure list
// in the assignment than in the report: on route 3 at 2 buses the solver charged a wait for 19
// departures while the panel printed 20, and on "fleet test" at 3 buses the panel printed 194
// departures/day beside 222 in the window — more departures in the window than in the day. One
// service, two timetables, and the headway a planner changed was not the headway the riders were
// charged for. buildTrack is the one clock (2.4.6); this makes the cycle one number too.
export function routeCycleMinutes(route, options = {}) {
    try {
        const track = runClockTrack(route, options);
        const cycle = Number(track && track.cycleMinutes);
        return Number.isFinite(cycle) && cycle > 0 ? cycle : null;
    } catch (e) {
        return null;
    }
}

// "SERVICE FROM … TO …" — when a route's service actually begins and, above all, when it ENDS.
//
// The owner's report (2026-02-20): the read-out's "to" is the last DEPARTURE at the first end stop, so
// it is systematically early by one run. It is not a rounding error, it is a category error: the
// span's upper bound is the last minute a bus may LEAVE the first stop, and that bus is still out
// there reaching the far end of its block. The end of the service is the LAST ARRIVAL of the LAST run,
// in the clock a passenger reads — i.e. the one clock the map drives (buildTrack), the same one the
// capacity rows and the markers print. Anything else would be a second timetable.
//
// Returns null (never 0) when there is nothing to describe — no drivable path, no departures — so the
// caller prints an em dash with a reason instead of a service that appears to start at midnight.
export function serviceDayWindow(route, service, options = {}) {
    try {
        const track = buildTrack(route, service, { ...options, fromMin: 0, toMin: MINUTES_PER_DAY });
        const stops = track && Array.isArray(track.stops) ? track.stops : [];
        if (stops.length < 2) return null;
        // A generated service's upper span is the last ARRIVAL. The track still expands departure
        // slots up to that minute, so drop a slot whose journey would finish later; otherwise the
        // read-out can say "back at 22:51" while also printing a 23:55 call from a run that should
        // not exist. A full timetable is the planner's list and is never trimmed here.
        const span = Array.isArray(service && service.span) ? service.span : null;
        const endLimit = service && service.mode !== 'timetable' && span && Number.isFinite(Number(span[1]))
            ? Number(span[1])
            : null;
        const runs = (track.runs || []).filter(run => Number.isFinite(run.slotMinute)
            && (endLimit == null || Number(run.arrivalMinute) <= endLimit + 1e-9));
        if (!runs.length) return null;
        const travelMinutes = Math.max(0, Number(track.travelMinutes) || 0);
        if (!(travelMinutes > 0)) return null;
        // A run's span is its SLOT at the route's first stop plus its actual start/end offsets. The
        // departure span keeps using the slot (the first stop's clock); the end of service is the
        // latest ACTUAL arrival, which a mid-route run may reach before a full-route one.
        const firstDeparture = Math.min(...runs.map(run => run.slotMinute));
        const lastDeparture = Math.max(...runs.map(run => run.slotMinute));
        const lastArrival = Math.max(...runs.map(run => Number(run.arrivalMinute)));
        // The ONE end stop of the run itself: the last stop of the stop list, whatever it is called.
        // On a loop this is the stop the bus returns to; on a one-way run it is the far terminus.
        const endStopId = stops[stops.length - 1].id;
        // Every end stop the route marks, at its LAST call among the runs that actually serve it —
        // the time a passenger at that stop sees. A run that ended upstream of the stop is not a
        // service there, so it may not set the clock.
        const startIndexes = runs.map(run => run.startIndex);
        const endIndexes = runs.map(run => run.endIndex);
        const ends = [];
        for (const stopId of endStopIds(route)) {
            let at = -1;
            stops.forEach((stop, index) => { if (stop.id === stopId) at = index; });
            if (at < 0) continue;
            const serving = runsServingStop(startIndexes, endIndexes, at);
            if (!serving.length) continue;
            let last = null;
            for (const runIndex of serving) {
                const run = runs[runIndex];
                if (!last || run.slotMinute > last.slotMinute) last = run;
            }
            if (!last) continue;
            ends.push({
                stopId,
                arriveMin: last.slotMinute + stops[at].arriveMin,
                departMin: last.slotMinute + stops[at].departMin,
                standMinutes: Math.max(0, stops[at].departMin - stops[at].arriveMin)
            });
        }
        return {
            firstDeparture,
            lastDeparture,
            lastArrival,
            travelMinutes,
            runCount: runs.length,
            firstStopId: stops[0].id,
            endStopId,
            endStops: ends
        };
    } catch (e) {
        return null;
    }
}

// Drop every cached track. The panel calls this when the workspace is replaced; the signature check
// covers ordinary edits, so this is only needed when memory should be released outright.
export function clearTrackCache() {
    trackCache.clear();
    trackIndex.clear();
    trackPrefixes.clear();
}

// How many tracks are cached, for reporting. Not part of the drawing path.
export function cachedTrackCount() {
    return trackCache.size;
}
