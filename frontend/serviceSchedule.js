// serviceSchedule.js — three ways to describe a route's service, one departure list.
//
// The department has detailed timetables for some routes and headway rules for the
// rest, so mixing is the normal case (AGENTS.md §8d D5). All three modes therefore
// expand into the SAME internal departure list, and every downstream number —
// waiting time, capacity, span, vehicles needed — is computed one way regardless of
// how the route was described. Divergence between the cheap path and the detailed
// path is the classic rot in tools like this; a single expansion is the defence.
//
// Modes:
//   'headway'    a single headway across the span — simple circulation
//   'timetable'  explicit departure minutes
// A headway service may also carry `headwayBands` (different headway in AM peak,
// interpeak, PM peak, night), which is how most real "simplistic" operations are
// actually described. Bands expand into the same departure list as everything else.
//
// Waiting time is COMPUTED from the resulting departures, not assumed (D9):
// for a passenger arriving at a random moment within the span,
//     E[wait] = Σ gap² / (2 × span)
// which equals headway/2 for perfectly regular service and is WORSE for bunched or
// irregular service. A headway-only model cannot see that, which is the point.
//
// Everything here is pure schedule arithmetic. Nothing in this module knows about
// demand, capacity levels or the map.

import { timeToMinutes, minutesToTime, snapMinutes, MINUTES_PER_DAY, DEFAULT_FLAT_WINDOW } from './demandProfiles.js';
import { endStopIds } from './stopDwell.js';

export const SERVICE_MODES = ['headway', 'timetable', 'fleet', 'basic'];
export const DEFAULT_SERVICE_SPAN = [DEFAULT_FLAT_WINDOW[0], DEFAULT_FLAT_WINDOW[1]];
// Basic is the owner's default planning mode: a first-shift start, an optional last-shift end and a
// vehicle count. The end being blank means "derive it from the shift rules", and this fallback is
// only a finite placeholder for code that needs a number before the rules are known; generation
// replaces it with the rule-derived end.
export const BASIC_DEFAULT_START = 7 * 60;
export const BASIC_OPEN_END_FALLBACK = BASIC_DEFAULT_START + 540;
// A guard against a mistyped headway ("0.01 min") generating an absurd departure list.
export const MAX_DEPARTURES_PER_DIRECTION = 2000;
export const MIN_HEADWAY_MIN = 1;
// schema 23: two independent sets, each with the owner's ceiling of five. A stop can be both a
// starting and an ending boundary; the marks mean different garage movements.
export const MAX_START_BOUNDARIES = 5;
export const MAX_END_BOUNDARIES = 5;
// Kept as an alias for callers that only know the v22 cap name.
export const MAX_BLOCK_BOUNDARIES = MAX_START_BOUNDARIES;

const BOUNDARY_KEYS = Object.freeze({
    start: 'startBoundaries',
    end: 'endBoundaries'
});

export function boundaryKey(kind) {
    return BOUNDARY_KEYS[kind] || null;
}

// The ONE cap message, so the stop-list toggle, the importer and the harness cannot disagree about
// why a sixth mark was refused. Returns null when the stop may be added (already declared is a
// removal, not an addition). The first/last stops are ordinary candidates once the planner has
// explicitly marked them; a removal may always remove the last mark, and generation then reports
// that it has no boundary to start from rather than silently inventing one.
export function boundaryRefusal(route, stopId, kind = 'start') {
    const key = boundaryKey(kind);
    if (!key) return 'unknown boundary kind';
    const list = Array.isArray(route && route[key]) ? route[key] : [];
    if (list.includes(stopId)) return null;
    const cap = kind === 'start' ? MAX_START_BOUNDARIES : MAX_END_BOUNDARIES;
    if (list.length >= cap) {
        return `this route already has ${cap} ${kind === 'start' ? 'starting' : 'ending'} boundaries; remove one before adding another`;
    }
    return null;
}

// The set a generated run uses when the planner has declared more than one: the first starting
// boundary in route order and the last ending boundary in route order. These are the route's
// operational garage ends; the other marks are choices for a hand-written timetable.
export function primaryStartBoundary(route) {
    const refs = Array.isArray(route && route.stopRefs) ? route.stopRefs : [];
    const order = new Map();
    refs.forEach((ref, index) => { if (ref && ref.id && !order.has(ref.id)) order.set(ref.id, index); });
    const list = Array.isArray(route && route.startBoundaries) ? route.startBoundaries : [];
    let best = null;
    let bestIndex = Infinity;
    for (const id of list) {
        const index = order.get(id);
        if (index == null || index >= bestIndex) continue;
        best = id;
        bestIndex = index;
    }
    return best;
}

export function primaryEndBoundary(route) {
    const refs = Array.isArray(route && route.stopRefs) ? route.stopRefs : [];
    const order = new Map();
    refs.forEach((ref, index) => { if (ref && ref.id) order.set(ref.id, index); });
    const list = Array.isArray(route && route.endBoundaries) ? route.endBoundaries : [];
    let best = null;
    let bestIndex = -Infinity;
    for (const id of list) {
        const index = order.get(id);
        if (index == null || index <= bestIndex) continue;
        best = id;
        bestIndex = index;
    }
    return best;
}

// A service day may run past midnight: 05:00 to 01:00 means the next morning, i.e. 05:00 to 25:00
// in minutes. The end is therefore allowed above 1440 (up to two days), an end EARLIER than the start
// is wrapped onto the next day, and the whole day is capped at 24 hours. An end EQUAL to the start is
// left as it is - a zero-length day is invalid, and `validateService()` says so on the raw values
// instead of quietly replacing it with a default.
export const MAX_SPAN_END = MINUTES_PER_DAY * 2;

function clampSpan(from, to) {
    const f = Math.max(0, Math.min(MINUTES_PER_DAY, Number.isFinite(from) ? from : DEFAULT_SERVICE_SPAN[0]));
    let t = Math.max(0, Math.min(MAX_SPAN_END, Number.isFinite(to) ? to : DEFAULT_SERVICE_SPAN[1]));
    if (t < f) t += MINUTES_PER_DAY;
    t = Math.min(t, f + MINUTES_PER_DAY);
    return [Math.floor(f), Math.ceil(t)];
}

// Snap a list of departure minutes: on the 15-minute grid would be too coarse for a
// real timetable, so departures keep exact minutes and are only clamped/sorted/deduped.
// The slot grid governs DEMAND blocks, not schedules (AGENTS.md §8d D7).
function normalizeDepartureList(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of list) {
        const n = typeof raw === 'number' ? raw : timeToMinutes(raw);
        if (!Number.isFinite(n)) continue;
        const minute = Math.round(Math.max(0, Math.min(MAX_SPAN_END, n)));
        if (seen.has(minute)) continue;
        seen.add(minute);
        out.push(minute);
    }
    out.sort((a, b) => a - b);
    return out.slice(0, MAX_DEPARTURES_PER_DIRECTION);
}

// schema 22: a run is a SLOT minute at the route's first stop, plus an optional start and end
// boundary. The three persisted arrays are normalised as ONE list of records BEFORE dedupe/sort, so
// a start can never drift onto another run's minute. A boundary is a stop id (or null = the route's
// own first/last stop); this function has no route, so it aligns and orders but does not decide
// whether an id is a declared boundary — workspaceMigrations.repairRouteBoundaries() does that with
// the route in hand, and the UI refuses before saving.
function normalizeDepartureRecords(svc) {
    const rawDepartures = Array.isArray(svc.departures) ? svc.departures : [];
    const rawStarts = Array.isArray(svc.departureStarts) ? svc.departureStarts : [];
    const rawEnds = Array.isArray(svc.departureEnds) ? svc.departureEnds : [];
    const records = [];
    for (let i = 0; i < rawDepartures.length; i++) {
        const raw = rawDepartures[i];
        const n = typeof raw === 'number' ? raw : timeToMinutes(raw);
        if (!Number.isFinite(n)) continue;
        const minute = Math.round(Math.max(0, Math.min(MAX_SPAN_END, n)));
        records.push({
            minute,
            start: boundaryId(rawStarts[i]),
            end: boundaryId(rawEnds[i])
        });
    }
    records.sort((a, b) => a.minute - b.minute);
    const seen = new Set();
    const out = [];
    for (const record of records) {
        if (seen.has(record.minute)) continue;
        seen.add(record.minute);
        out.push(record);
        if (out.length >= MAX_DEPARTURES_PER_DIRECTION) break;
    }
    const minutes = out.map(record => record.minute);
    const starts = out.map(record => record.start);
    const ends = out.map(record => record.end);
    const any = starts.some(Boolean) || ends.some(Boolean);
    return {
        minutes,
        starts: any ? starts : [],
        ends: any ? ends : []
    };
}

function boundaryId(raw) {
    if (raw == null) return null;
    if (typeof raw !== 'string') return null;
    const id = raw.trim();
    return id || null;
}

// MANUAL DUTIES (precise mode). A duty is a list of runs, and each run is a departure minute at a
// FROM point plus a TO point. The precise timetable is the UNION of every duty's run minutes, so a
// duty written in the Shifts panel is what the Route service table shows. `minute` is a slot at the
// route's first stop, converted from the typed clock at the FROM stop by the editor.
function normalizeDutyRuns(raw) {
    const out = [];
    const seen = new Set();
    for (const rawRun of Array.isArray(raw) ? raw : []) {
        if (!rawRun || typeof rawRun !== 'object') continue;
        const n = typeof rawRun.minute === 'number' ? rawRun.minute : timeToMinutes(rawRun.minute);
        if (!Number.isFinite(n)) continue;
        const minute = Math.round(Math.max(0, Math.min(MAX_SPAN_END, n)));
        const from = boundaryId(rawRun.from);
        const to = boundaryId(rawRun.to);
        const key = `${minute}\u0000${from || ''}\u0000${to || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ minute, from, to });
        if (out.length >= MAX_DEPARTURES_PER_DIRECTION) break;
    }
    out.sort((a, b) => a.minute - b.minute);
    return out;
}

export function normalizeManualDuties(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    raw.slice(0, MAX_DEPARTURES_PER_DIRECTION).forEach((duty, index) => {
        const id = duty && typeof duty.id === 'string' && duty.id.trim() ? duty.id.trim() : `D${index + 1}`;
        out.push({ id, runs: normalizeDutyRuns(duty && duty.runs) });
    });
    return out;
}

// The timetable a set of duties describes: every run, in time order. A duty with no runs adds
// nothing, which is how an empty table means an empty timetable rather than an old one.
//
// A DEPARTURE IS A RUN, NOT A MINUTE (owner, 2026-12-11). Two buses that leave at the same minute
// from DIFFERENT stops are two departures on the route; keying the dedupe on the minute alone
// dropped one of them, and a copied generated day silently lost a service that way. Only an exact
// repeat (same minute, same FROM, same TO) is one departure.
function recordsFromDuties(duties) {
    const list = [];
    for (const duty of duties) for (const run of duty.runs) list.push(run);
    list.sort((a, b) => a.minute - b.minute);
    const seen = new Set();
    const minutes = [];
    const starts = [];
    const ends = [];
    for (const run of list) {
        const key = `${run.minute}\u0000${run.from || ''}\u0000${run.to || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        minutes.push(run.minute);
        starts.push(run.from);
        ends.push(run.to);
    }
    const any = starts.some(Boolean) || ends.some(Boolean);
    return { minutes, starts: any ? starts : [], ends: any ? ends : [] };
}

// THE ONE conversion pair between a slot (minutes at the route's first stop) and the clock at a stop.
// `offsetMinutes` comes from vehiclePositions.stopOffsetsOfRoute().offsets — never from a second
// arithmetic path, because a typed time and a displayed time must round-trip to the same slot.
export function departureSlotOf(timeAtStop, offsetMinutes) {
    const n = typeof timeAtStop === 'number' ? timeAtStop : timeToMinutes(timeAtStop);
    const offset = Number(offsetMinutes);
    if (!Number.isFinite(n) || !Number.isFinite(offset)) return null;
    return Math.round(Math.max(0, Math.min(MAX_SPAN_END, n - offset)));
}

export function timeAtStopOf(slot, offsetMinutes) {
    const minute = Number(slot);
    const offset = Number(offsetMinutes);
    if (!Number.isFinite(minute) || !Number.isFinite(offset)) return null;
    return minute + offset;
}

// Which runs serve a zero-based stop position. `starts` and `ends` are parallel to the run list and
// hold NUMERIC stop positions (resolve a boundary id to its position first); null/absent means the
// route's first/last stop. ONE helper, so capacity, loads, observations, the animation and duties
// cannot each invent their own comparison.
export function runsServingStop(starts, ends, stopIndex) {
    const index = Number(stopIndex);
    if (!Number.isFinite(index) || index < 0) return [];
    const startList = Array.isArray(starts) ? starts : [];
    const endList = Array.isArray(ends) ? ends : [];
    const count = Math.max(startList.length, endList.length);
    const out = [];
    for (let i = 0; i < count; i++) {
        const rawStart = startList[i];
        const rawEnd = endList[i];
        const start = rawStart == null || !Number.isFinite(Number(rawStart)) ? 0 : Number(rawStart);
        const end = rawEnd == null || !Number.isFinite(Number(rawEnd)) ? Infinity : Number(rawEnd);
        if (index >= start && index <= end) out.push(i);
    }
    return out;
}

export function normalizeService(raw) {
    const svc = (raw && typeof raw === 'object') ? raw : {};
    const mode = SERVICE_MODES.includes(svc.mode) ? svc.mode : 'headway';

    // Do NOT map a null end through Number(): Number(null) is 0, which would turn "blank" into a
    // finite 00:00 and make the open-end flag look false to everything downstream.
    const rawSpan = Array.isArray(svc.span) && svc.span.length === 2
        ? [Number(svc.span[0]), svc.span[1] == null ? null : Number(svc.span[1])]
        : null;
    const basicOpenEnd = mode === 'basic' && (!rawSpan || rawSpan[1] == null || !Number.isFinite(rawSpan[1]));
    let span = rawSpan
        ? clampSpan(rawSpan[0], rawSpan[1])
        : DEFAULT_SERVICE_SPAN.slice();
    if (!(span[1] > span[0])) {
        if (mode === 'basic') {
            span = [Number.isFinite(span[0]) ? span[0] : BASIC_DEFAULT_START, BASIC_OPEN_END_FALLBACK];
        } else {
            span = DEFAULT_SERVICE_SPAN.slice();
        }
    }
    // A Basic day with an empty end is stored with a finite placeholder, and the flag is what the
    // generator and the editor act on. Normalising again must not turn the open end into a promise.
    const spanEndOpen = mode === 'basic' && (basicOpenEnd || svc.spanEndOpen === true);

    const headwayExplicit = Number.isFinite(Number(svc.headwayMin)) && Number(svc.headwayMin) >= MIN_HEADWAY_MIN
    const headwayMin = headwayExplicit ? Number(svc.headwayMin) : 15;

    // headwayExplicit is true only when the owner typed headwayMin; defaulted 15 otherwise.
    // basicPlan uses this to decide whether to derive headway from span/fleet.
    // 'fleet' mode: no target headway, just how many buses the depot can give this route. The
    // headway is then whatever those buses can sustain, which is cycle time / buses — see
    // fleetHeadwayMinutes. Kept as the raw count so a travel-time edit re-derives the frequency
    // instead of leaving a stale one behind. Basic uses the same count as its exact vehicle fleet.
    const fleetSize = Number.isFinite(Number(svc.fleetSize)) && Number(svc.fleetSize) >= 1
        ? Math.floor(Number(svc.fleetSize))
        : null;

    // Band headways: each band is [from, to) with its own headway. The declared span is KEPT:
    // the bands are exceptions inside the service day, not its definition. Setting an AM band must
    // never shorten a 07:00-23:00 route to 07:00-09:00; uncovered hours run at the all-day headway.
    const bands = [];
    if (Array.isArray(svc.headwayBands)) {
        for (const raw of svc.headwayBands) {
            if (!raw || typeof raw !== 'object') continue;
            // A band sits inside the service day, which may itself run past midnight, so its minutes
            // may too (a 23:30-00:30 peak on a 05:00-01:00 day is 1410-1470).
            const from = Math.round(Math.max(0, Math.min(MAX_SPAN_END, Number(raw.from))));
            const to = Math.round(Math.max(0, Math.min(MAX_SPAN_END, Number(raw.to))));
            const h = Number(raw.headwayMin);
            if (!Number.isFinite(from) || !Number.isFinite(to) || !(to > from)) continue;
            if (!Number.isFinite(h) || h < MIN_HEADWAY_MIN) continue;
            bands.push({ from, to, headwayMin: h });
        }
        bands.sort((a, b) => a.from - b.from);
    }
    // When a legacy band-only service declared no span, the bands ARE its day. A service that does
    // declare a span keeps it (the owner's correction): bands are exceptions, never a span rewrite.
    if (!rawSpan && bands.length && mode !== 'basic') {
        span = clampSpan(bands[0].from, bands[bands.length - 1].to);
    }
    const peakBands = [];
    if (Array.isArray(svc.peakBands)) {
        for (const raw of svc.peakBands) {
            if (!raw || typeof raw !== 'object') continue;
            const from = Math.round(Math.max(0, Math.min(MAX_SPAN_END, Number(raw.from))));
            const to = Math.round(Math.max(0, Math.min(MAX_SPAN_END, Number(raw.to))));
            const h = Number(raw.headwayMin);
            if (!Number.isFinite(from) || !Number.isFinite(to) || !(to > from)) continue;
            if (!Number.isFinite(h) || h < MIN_HEADWAY_MIN) continue;
            peakBands.push({
                from, to, headwayMin: h,
                legKey: typeof raw.legKey === 'string' && raw.legKey.trim() ? raw.legKey.trim() : null
            });
        }
        peakBands.sort((a, b) => a.from - b.from);
    }

    const departures = normalizeDepartureList(svc.departures);
    // A DAY WITH NO SERVICE. A day-type override may say the route does not run that day (weekend
    // routes). The flag is explicit so the timetable is not read as "forgot to type times", and it
    // forces the departure list empty whatever else the four fields hold.
    const noService = svc.noService === true;
    // PRECISE MODE DUTIES. `dutiesMode` marks a service whose timetable is WRITTEN by its duties
    // rather than read from `departures`. The flag is stored on the normalised service, so
    // normalising a normalised timetable a second time keeps its departures instead of reading a
    // duty list as "no runs" and wiping them.
    const duties = mode === 'timetable' && !noService ? normalizeManualDuties(svc.duties) : [];
    const dutiesMode = !noService && mode === 'timetable'
        && (svc.dutiesMode === true || (Array.isArray(svc.duties) && svc.dutiesMode !== false));
    const records = noService
        ? { minutes: [], starts: [], ends: [] }
        : (dutiesMode
            ? recordsFromDuties(duties)
            : (mode === 'timetable'
                ? normalizeDepartureRecords(svc)
                : { minutes: departures, starts: [], ends: [] }));
    const rawReturn = normalizeDepartureList(svc.departuresReturn);

    const result = {
        mode,
        vehicleId: (typeof svc.vehicleId === 'string' && svc.vehicleId) ? svc.vehicleId : null,
        span,
        spanEndOpen,
        headwayMin,
        fleetSize: mode === 'basic' && !fleetSize ? 1 : fleetSize,
        headwayBands: bands,
        peakBands,
        departures: records.minutes,
        departureStarts: records.starts,
        departureEnds: records.ends,
        departuresReturn: rawReturn,
        // True when the return direction was not described separately and is assumed to
        // mirror the outbound list. The UI must show this rather than imply measurement.
        assumedReturn: rawReturn.length === 0,
        headwayExplicit: headwayExplicit
    };
    // The duty fields are written ONLY when the input carried them or when the service is genuinely
    // driven by its duties. A plain headway/basic/timetable service therefore normalises to exactly
    // the shape it always had, so saving it cannot change an old workspace's payload.
    if (mode === 'timetable' && (dutiesMode || Array.isArray(svc.duties))) {
        result.duties = duties;
        result.dutiesMode = dutiesMode;
    }
    if (noService) result.noService = true;
    return result;
}

// The headway a given fleet can sustain: the cycle is one lap out and back plus the standing time
// at the ends, and every extra bus cuts the gap. Deliberately NOT a target — the department says
// how many buses it has, and the tool works out what that means rather than the reverse.
export function fleetHeadwayMinutes(fleetSize, cycleMinutes) {
    const buses = Number(fleetSize);
    const cycle = Number(cycleMinutes);
    if (!(buses >= 1) || !(cycle > 0)) return null;
    return cycle / buses;
}

function departuresFromFleet(service, context = {}) {
    const headway = fleetHeadwayMinutes(service.fleetSize, context.cycleMinutes);
    if (headway == null) return [];
    const { span } = normalizeService(service);
    const out = [];
    // k * headway rather than repeated addition, so a fractional headway cannot drift
    // (17.5 minutes repeated 40 times is not the same as 40 x 17.5).
    for (let k = 0; out.length < MAX_DEPARTURES_PER_DIRECTION; k++) {
        const minute = span[0] + k * headway;
        // The epsilon matters: 960 min ÷ (64/3) is exactly 45 departures, but in floating point the
        // 45th lands at 1379.9999999999998 and would squeeze in a 46th departure at the closing
        // minute. A span boundary is not a departure.
        if (minute >= span[1] - 1e-9) break;
        out.push(Math.round(minute));
    }
    return normalizeDepartureList(out);
}

// Basic is a fleet-constrained circulation. The fleet is the INPUT: N vehicles on a cycle of C
// minutes cannot run more often than every C/N minutes at any moment, so that is the lowest interval
// it can honestly promise. Peak-heavy bands may ask for a stronger interval; the request is clamped
// to C/N and reported, rather than met by quietly putting extra buses on the road.
export function basicCycleHeadway(service, cycleMinutes) {
    const svc = normalizeService(service);
    const buses = svc.fleetSize || 1;
    const cycle = Number(cycleMinutes);
    if (!(cycle > 0)) return null;
    return cycle / buses;
}

// The wall-clock day a Basic service can cover when the end is blank. A driver's shift clock
// excludes the meal, so the last bus can be out for maxShift plus one meal. This is the same
// promise the duty engine judges; the exact last run is still read back from dutyReport().
export function basicWallMinutes(rules = {}) {
    const maxShift = Number(rules.maxShiftMin) > 0 ? Number(rules.maxShiftMin) : 600;
    const lunch = Number(rules.lunchMinMin) > 0 ? Number(rules.lunchMinMin) : 30;
    const threshold = Number(rules.lunchThresholdMin) > 0 ? Number(rules.lunchThresholdMin) : 240;
    return maxShift + (maxShift > threshold ? lunch : 0);
}

function basicEffectiveSpan(service, context = {}) {
    const svc = normalizeService(service);
    const start = svc.span[0];
    if (!svc.spanEndOpen) return svc.span.slice();
    const wall = basicWallMinutes(context.rules || {});
    // A derived end must never fall inside a declared time band. The owner's rule: at least the
    // end of the latest band (and then to the first ending boundary after it, which buildRuns
    // applies). If the shift rules cannot cover that spread, basicPlan warns; the planner may need
    // a rest period or a designated relief stop. The day is not silently shortened under the band.
    const latestBandEnd = svc.peakBands.length ? Math.max(...svc.peakBands.map(band => band.to)) : 0;
    const wallEnd = start + wall;
    const end = Math.max(wallEnd, latestBandEnd);
    return [start, Math.min(start + MINUTES_PER_DAY, end)];
}

function basicTargetHeadway(service, minute, baseHeadway) {
    const svc = normalizeService(service);
    for (const band of svc.peakBands) {
        // A segment band is NOT a whole-route promise. It is served by short-turn runs at the
        // segment (duties.js), while every other section keeps the base interval. Applying it to
        // every departure would demand the whole route's fleet at the peak interval -- exactly the
        // reading the owner corrected.
        if (band.legKey) continue;
        if (minute >= band.from && minute < band.to) return Math.max(baseHeadway, band.headwayMin);
    }
    return baseHeadway;
}

// ── STAGGERED FLEET WAVES ───────────────────────────────────────
//
// A service day longer than one legal shift cannot be worked by N buses that all leave at the first
// departure and all come home at the last: that is one illegal day per bus, the evening trips are the
// ones with nobody left to drive, and the report shows 40 buses filling only 34. THE FLEET IS
// STAGGERED IN WAVES INSTEAD (owner, 2026-12-06): the day splits into W = ceil(daySpan / legalShift)
// waves, each one legal shift long, the first opening at the first service minute and the last
// closing at the service end. The fleet is dealt evenly across the waves (40 buses over 2 waves is
// 20 + 20), and each wave runs at cycle / busesInWave - the interval ITS OWN buses can hold - instead
// of assuming all N buses run simultaneously for 18 hours.
//
// With a designated relief stop, or a day that fits inside one shift, nothing is staggered and the
// interval stays cycle / fleetSize: a driver may hand over, or one shift covers the day.
function legalShiftMinutes(rules) {    const limits = rules || {};
    const shift = Number(limits.maxShiftMin) > 0 ? Number(limits.maxShiftMin) : 600;
    const driving = Number(limits.maxDailyDrivingMin) > 0 ? Number(limits.maxDailyDrivingMin) : 540;
    return Math.max(1, Math.min(shift, driving));
}

// The wall-clock minutes a wave's bus owes OUTSIDE its shift clock. A shift clock excludes the
// meal, so a bus that can legally drive its laps still needs room to eat them; sizing the window to
// `laps x cycle` alone left a 3-lap day no room for the lunches it owes (route 74: 3 x 221 = 663).
// On the real 05:00-00:43 day that short window forced a THIRD wave and a 17-min interval, while
// the 723 min a 3-lap duty actually needs makes two waves of 19 at 11.6. The meal rule is the duty
// engine's own (duties.js `lunchesForSpan`): the second lunch appears once the shift's driving
// passes `secondLunchAfterMin`, and each lunch is at least `lunchMinMin`. Only the OWED minimum is
// reserved - the planner may grow a lunch from a stand the timetable already gives, and a window
// that always reserved `lunchMaxMin` would invent slack the day does not have.
function owedMealMinutes(shiftClockMin, rules = {}) {
    const lunch = Number(rules.lunchMinMin) > 0 ? Number(rules.lunchMinMin) : 30;
    const special = Number(rules.specialBreakMin) > 0 ? Number(rules.specialBreakMin) : 45;
    // THE MEAL THE ENGINE ACTUALLY PLACES. A stand only counts as the meal from
    // `max(lunchMinMin, specialBreakMin)` up, so that is the time the bus is off the road; reserving
    // the bare `lunchMinMin` promised 30 min of lunch and then took 45, and the fleet came up short.
    const meal = Math.max(lunch, special);
    const threshold = Number(rules.lunchThresholdMin) > 0 ? Number(rules.lunchThresholdMin) : 240;
    const second = Number(rules.secondLunchAfterMin) > 0 ? Number(rules.secondLunchAfterMin) : 480;
    const meals = shiftClockMin > second + meal ? 2 : (shiftClockMin > threshold ? 1 : 0);
    return meals * meal;
}

function evenSplit(total, groups) {
    const out = [];
    const base = Math.floor(total / groups);
    const remainder = total - base * groups;
    for (let i = 0; i < groups; i++) out.push(base + (i < remainder ? 1 : 0));
    return out;
}

export function staggeredFleetPlan(service, context = {}) {
    const svc = normalizeService(service);
    const span = basicEffectiveSpan(svc, context);
    const rules = context.rules || {};
    const buses = Math.max(1, Math.floor(Number(svc.fleetSize) || 1));
    const ceiling = Math.max(1, basicWallMinutes(rules));
    const daySpan = Math.max(0, span[1] - span[0]);
    const legalShift = legalShiftMinutes(rules);
    const reliefStops = Array.isArray(rules.reliefStops) ? rules.reliefStops : [];
    const quiet = {
        span, shifts: [], busesPerWave: [], ceilingMin: ceiling, holes: [],
        buses, lengthMin: Math.round(daySpan), staggered: false, waves: 1
    };
    if (!(daySpan > 0)) return quiet;
    // A relief stop lets one bus's day be handed to a second driver, so the fleet does not have to be
    // split across the day. A day inside one shift needs one wave. A derived end is already the shift
    // rule's own longest day.
    // The wave trigger is the SHIFT WALL (maxShiftMin + the meal it owes), not the tighter daily
    // driving limit: a day that fits inside one legal shift keeps the uniform timetable, and only a
    // day that genuinely outruns a driver's day is split into waves (owner, 2026-12-06).
    const wall = Math.max(1, basicWallMinutes(rules));
    if (buses === 1 || reliefStops.length || daySpan <= wall + 1e-9
        || (svc.mode === 'basic' && svc.spanEndOpen)) {
        return quiet;
    }
    const cycle = Number(context.cycleMinutes) > 0 ? Number(context.cycleMinutes) : 0;
    // Every wave is ONE LEGAL SHIFT long, and consecutive waves OVERLAP BY AT LEAST ONE CYCLE so the
    // handover itself is never a hole: on one shared grid the change of bus is invisible in the
    // timetable. The first wave opens the day, the last closes it.
    //
    // A wave is as long as the bus can legally WORK, not as long as its driving limit: with 720-min
    // shifts and a 660-min driving day, a 221-min lap lets one bus do THREE laps (663 min of clock,
    // 648 of driving). Sizing the window to the tighter driving limit cut every bus to two laps and
    // left a third of the fleet in the garage (route 74: 35 of 38 buses, 68 runs).
    const shiftWall = Number(rules.maxShiftMin) > 0 ? Number(rules.maxShiftMin) : 600;
    const lapsPerBus = cycle > 0 ? Math.max(1, Math.floor(shiftWall / cycle - 1e-9)) : 1;
    // The window is the bus's WALL clock: the laps it can drive plus the meals those laps owe. The
    // shift CLOCK a duty is judged on stays laps x cycle (the meal is excluded there), so this adds
    // no work to the day - it only gives a 3-lap duty somewhere to eat without its third lap being
    // pushed out of its own window.
    const owedMeals = owedMealMinutes(lapsPerBus * cycle, rules);
    const length = Math.min(daySpan, Math.max(legalShift, Math.min(shiftWall, lapsPerBus * cycle) + owedMeals));
    const step = cycle > 0 && length - cycle > 0 ? length - cycle : length;
    let waves = Math.max(2, Math.ceil((daySpan - length) / step - 1e-9) + 1);
    waves = Math.min(waves, buses);
    if (waves < 2) return quiet;
    const perWave = evenSplit(buses, waves);
    const shifts = [];
    // RETURN TO THE ROAD AT THE EVENING PEAK, NOT THIRTY MINUTES INTO IT (owner, 2026-12-09): the
    // even step puts a returning wave wherever the arithmetic lands, and a wave that opens at 16:30
    // leaves the first half hour of the evening peak to the previous wave alone. When a returning
    // wave's raw start sits within an hour of the evening peak start, snap THAT wave to the peak
    // start — but only where the geometry still holds: starts stay ordered, coverage stays
    // continuous on both sides (the previous wave still covers the snapped start, the next wave
    // still opens before the snapped wave ends, and the last wave still closes the day). One wave
    // moves, by at most an hour; everything else keeps its even step.
    const EVENING_PEAK_START = Number(context.eveningPeakStartMin) > 0
        ? Number(context.eveningPeakStartMin) : 960;
    const rawStart = (w) => (w === waves - 1 ? span[1] - length : span[0] + w * step);
    let snapWave = -1;
    if (EVENING_PEAK_START > span[0] && EVENING_PEAK_START < span[1]) {
        let bestDelta = Infinity;
        for (let w = 1; w < waves; w++) {
            const raw = rawStart(w);
            const delta = Math.abs(raw - EVENING_PEAK_START);
            if (!(delta <= 60) || delta >= bestDelta) continue;
            const prevStart = rawStart(w - 1);
            if (EVENING_PEAK_START < prevStart - 1e-9) continue;
            // Coverage stays continuous into the snapped start...
            if (EVENING_PEAK_START > prevStart + length + 1e-9) continue;
            if (w === waves - 1) {
                // ...and the last wave still closes the day: it may only start LATER than its raw
                // start, never earlier (an earlier start would leave the tail past its end bare).
                if (EVENING_PEAK_START < raw - 1e-9) continue;
            } else if (rawStart(w + 1) > EVENING_PEAK_START + length + 1e-9) {
                // The next wave must still open before this one ends.
                continue;
            }
            if (w < waves - 1 && EVENING_PEAK_START > rawStart(w + 1) + 1e-9) continue;
            snapWave = w;
            bestDelta = delta;
        }
    }
    for (let w = 0; w < waves; w++) {
        const raw = w === snapWave ? EVENING_PEAK_START
            : (w === waves - 1 ? span[1] - length : span[0] + w * step);
        // The cap is the day's last legal start — except for a snapped LAST wave, which may start
        // at the peak start past that cap: its end clamps to the service end either way, so the
        // window only shortens, never lengthens past one legal shift.
        const cap = w === snapWave ? Math.max(span[1] - length, EVENING_PEAK_START) : span[1] - length;
        const start = Math.min(Math.max(raw, w === 0 ? span[0] : shifts[w - 1].start), cap);
        shifts.push({
            index: w,
            start: Math.round(start),
            end: Math.round(Math.min(span[1], start + length)),
            lengthMin: Math.round(length),
            buses: perWave[w]
        });
    }
    // The minutes no wave covers: only possible when W waves of one shift each cannot reach across
    // the day, which the ceiling above makes impossible, but the interval must stay honest.
    const steps = Math.ceil(daySpan) + 1;
    const cover = new Float64Array(steps);
    for (const shift of shifts) {
        const from = Math.max(0, Math.round(shift.start - span[0]));
        const to = Math.min(steps, from + Math.round(length));
        for (let i = from; i < to; i++) cover[i] += 1;
    }
    const holes = [];
    let holeFrom = null;
    for (let i = 0; i < steps; i++) {
        const bare = cover[i] < 0.5;
        const minute = span[0] + i;
        if (bare && holeFrom == null) holeFrom = minute;
        if (!bare && holeFrom != null) {
            if (minute - holeFrom >= 1) holes.push({ from: holeFrom, to: minute });
            holeFrom = null;
        }
    }
    if (holeFrom != null && span[1] - holeFrom >= 1) holes.push({ from: holeFrom, to: span[1] });
    // The interval the staggered day actually runs at: the widest wave's buses, each on a cycle.
    // `lowestHeadway` (cycle / fleet) is the interval ALL the buses running at once would give, which
    // a staggered day never runs - the panel must show the one the plan really uses.
    // The interval the staggered day really runs at, meals included: the cycle each bus must cover
    // grows by the meal minutes it owes per lap, and the widest wave's buses share that cycle.
    const widestWave = Math.max(1, ...perWave);
    const mealPerLap = cycle > 0 ? owedMealMinutes(lapsPerBus * cycle, rules) / lapsPerBus : 0;
    const servedHeadway = cycle > 0 ? (cycle + mealPerLap) / widestWave : null;
    return {
        span, shifts, busesPerWave: perWave, ceilingMin: ceiling, holes,
        buses, lengthMin: Math.round(length), staggered: true, waves,
        lapsPerBus, servedHeadway
    };
}

// ONE SHARED GRID for the whole day. The interval is cycle / the buses of the largest wave - the
// most any one shift can hold - and every slot on it is given to a free bus whose own shift window
// covers it start to finish. So wave 1 takes the early slots and finishes in the afternoon, wave 2
// takes the next ones through the service end, and because both read the same grid the handover is
// invisible: no 60/20 bunching, one steady interval from the first departure to the last.
function staggeredDepartures(plan, cycleMinutes, service, options = {}) {
    const svc = service || {};
    const { span, shifts, busesPerWave } = plan;
    const cycle = Number(cycleMinutes);
    if (!(cycle > 0) || !Array.isArray(shifts) || !shifts.length) return [];
    const widestWave = Math.max(1, ...(Array.isArray(busesPerWave) ? busesPerWave : []).map(n => Number(n) || 1));
    // A LUNCH IS TIME THE FLEET DOES NOT HAVE (owner, 2026-12-09). `cycle / buses` assumes every bus
    // is on the road from its first departure to its last, but a bus that owes `M` minutes of meal in
    // a day of `L` laps is off the road `M / L` minutes in every cycle. The grid is laid on THAT
    // cycle, so the interval it promises is one the fleet can drive WITH its meals: a 12-min beat
    // that a lunch turns into a 44-min hole and a 0-min pair is not a promise, it is a wish.
    const laps = Math.max(1, Number(plan.lapsPerBus) || 1);
    const mealPerLap = owedMealMinutes(laps * cycle, options.rules || {}) / laps;
    const headway = Math.max(MIN_HEADWAY_MIN, (cycle + mealPerLap) / widestWave);
    // THE OUTBOUND LEG. A bus whose wave is ending does not have to come all the way back: it can
    // drive the leg it starts and pull in from the far terminus. The grid needs the leg's own length
    // to offer that last departure (owner, 2026-12-07). A caller that knows the route's first leg
    // passes it in; otherwise half a cycle is the honest estimate, since a turn-around sits at both
    // ends and the two legs differ only by their own running time.
    const firstLeg = Number(options.firstLegMinutes) > 0 ? Number(options.firstLegMinutes) : cycle / 2;
    const hands = [];
    shifts.forEach((shift, index) => {
        const count = Math.max(1, Number(Array.isArray(busesPerWave) ? busesPerWave[index] : 1) || 1);
        for (let seat = 0; seat < count; seat++) {
            hands.push({
                index,
                start: Number(shift.start),
                end: Number(shift.end),
                freeAt: Number(shift.start),
                runs: 0
            });
        }
    });
    const out = [];
    for (let at = span[0]; at + cycle <= span[1] + 1e-9; ) {
        if (out.length >= MAX_DEPARTURES_PER_DIRECTION) break;
        // A slot needs a bus of the wave whose shift covers the trip — or at least the leg it starts,
        // for the bus whose window is closing. Hands are balanced, so a wave spreads its turns over
        // all of its buses instead of loading the first one.
        let best = null;
        for (const hand of hands) {
            if (at < hand.start - 1e-9) continue;
            if (hand.freeAt > at + 1e-9) continue;
            const whole = at + cycle <= hand.end + 1e-9;
            const legOnly = at + firstLeg <= hand.end + 1e-9;
            if (!whole && !legOnly) continue;
            if (!best) { best = { hand, whole }; continue; }
            // A bus that can finish the WHOLE trip always wins: a pull-in from the far terminus is the
            // fallback, not the plan. Then the window that ends SOONEST, because a wave that is about
            // to go home must take its turns now — balancing first gave the overlap's slots to the
            // late wave, and the early one went home without using its last cycle, which is how a
            // dense overlap left a hole behind it. Turns break ties.
            if (whole !== best.whole) { if (whole) best = { hand, whole }; continue; }
            if (hand.end < best.hand.end - 1e-9
                || (Math.abs(hand.end - best.hand.end) <= 1e-9 && hand.runs < best.hand.runs)) best = { hand, whole };
        }
        if (best) {
            out.push(Math.round(at));
            best.hand.runs++;
            // A hand that could only finish the leg ends its day at the far terminus, so it may not
            // be counted as available again: the dealer would refuse the next slot (the bus is at the
            // wrong stop) and the departure would come back as unserved.
            best.hand.freeAt = best.whole ? at + cycle : Number.POSITIVE_INFINITY;
        }
        // THE PACE IS THE BUSES ON DUTY HERE (owner, 2026-12-07). A wave overlap puts both waves on
        // the road at once, and stepping at cycle / widest wave all day left the second wave paid but
        // idle while the day ran at a single-wave interval. Step at cycle / the buses whose own shift
        // can hold a WHOLE trip from here — the rhythm their cycles can actually sustain — never
        // longer than the band's own target: the overlap tightens and the tail relaxes back to
        // cycle / widest wave. A hand that could only finish the leg is not counted, because it buys
        // one departure, not a rotation, and pacing on it starves the day a cycle later.
        const able = hands.reduce((count, hand) => (at >= hand.start - 1e-9 && at + cycle <= hand.end + 1e-9 ? count + 1 : count), 0);
        const base = Math.max(MIN_HEADWAY_MIN, basicTargetHeadway(svc, Math.round(at), headway));
        // The buses on duty here owe their meals too: an overlap does not make a lunch free, so the
        // tighter overlap beat is read off the same meal-aware cycle as the grid.
        const pace = able > 0 ? (cycle + mealPerLap) / able : base;
        at += Math.max(MIN_HEADWAY_MIN, Math.min(base, pace));
    }
    return normalizeDepartureList(out);
}

function uniformBasicDepartures(svc, span, base) {
    const out = [];
    if (!(span[1] > span[0])) return out;
    let minute = span[0];
    for (let guard = 0; guard < MAX_DEPARTURES_PER_DIRECTION && minute < span[1] - 1e-9; guard++) {
        out.push(Math.round(minute));
        const h = Math.max(MIN_HEADWAY_MIN, basicTargetHeadway(svc, minute, base));
        minute += h;
    }
    return normalizeDepartureList(out);
}

export function basicPlan(service, context = {}) {
    const svc = normalizeService(service);
    const plan = staggeredFleetPlan(svc, context);
    const span = plan.span;
    const cycle = Number(context.cycleMinutes);
    const lowest = basicCycleHeadway(svc, cycle);
    const spanMinutes = Number.isFinite(svc.span[0]) && Number.isFinite(svc.span[1])
        ? svc.span[1] - svc.span[0] : 0;
    const fleet = Number.isFinite(svc.fleetSize) && svc.fleetSize >= 1 ? svc.fleetSize : 1;
    const baseWhenNoCycle = Math.max(MIN_HEADWAY_MIN, Math.round(spanMinutes / fleet / 5));
    // A one-shift day keeps the bare `cycle / fleet` geometry: there the interval is also the
    // feasibility contract (N vehicles on a C-min cycle cannot beat C/N), and the owner's verdicts are
    // read off it. Only the STAGGERED plan widens its beat for the meals a committed wave owes
    // (owner, 2026-12-09); see staggeredDepartures().
    const base = lowest == null ? (svc.headwayExplicit ? Math.max(MIN_HEADWAY_MIN, svc.headwayMin) : baseWhenNoCycle) : lowest;
    const warnings = [];
    if (svc.mode === 'basic' && !(cycle > 0)) {
        warnings.push('The route cycle time is not known yet, so the interval cannot be tied to the vehicle count.');
    }
    for (const band of svc.peakBands) {
        // A segment band is served by a short-turn run AT the segment (duties.js). It does NOT
        // promise the whole route that interval, so the old "add N buses to cover every trip"
        // warning is wrong there. Keep it only for a whole-route band.
        if (band.legKey) continue;
        const need = lowest == null ? null : Math.ceil(cycle / Math.max(MIN_HEADWAY_MIN, band.headwayMin) - 1e-9);
        if (need != null && need > (svc.fleetSize || 1)) {
            const from = minutesToTime(band.from);
            const to = minutesToTime(band.to);
            warnings.push(`${from}-${to} asks for every ${band.headwayMin} min on the whole route, but ${svc.fleetSize || 1} vehicle${(svc.fleetSize || 1) === 1 ? '' : 's'} on a ${Math.round(cycle)}-min cycle cannot beat ${lowest.toFixed(1)} min. Add ${need - (svc.fleetSize || 1)} vehicle${need - (svc.fleetSize || 1) === 1 ? '' : 's'} to run it.`);
        }
    }
    // The old "the latest end this fleet can reach is …" warning is retired: under the default-1 +
    // report model the feasibility verdict names the binding constraint and the manual "derive" button
    // sets the end. basicPlan no longer guesses a reachable end here.
    const wallEnd = span[0] + basicWallMinutes(context.rules || {});
    // A blank end is derived, not requested. It must at least reach the end of the latest time
    // band. If the shift rules stop the day sooner, say so ONCE, here, instead of pretending the
    // derived minute was a value the planner typed.
    const latestBandEnd = svc.peakBands.length ? Math.max(...svc.peakBands.map(band => band.to)) : null;
    if (svc.spanEndOpen && latestBandEnd != null && latestBandEnd > wallEnd + 1e-9) {
        warnings.push(`The latest time band ends at ${minutesToTime(latestBandEnd)}, but the shift rules from ${minutesToTime(span[0])} allow only until ${minutesToTime(Math.round(wallEnd))}. The day is planned past the shift-rule end so the last band and its following E-boundary call are served; the duty report will show the shift overrun. Apply a rest period or designate a relief stop if the band must be served to ${minutesToTime(latestBandEnd)}.`);
    }
    // A day that fits one shift, or a one-bus route, keeps the uniform timetable: only a day that
    // genuinely needs several staggered shifts is planned from windows.
    const out = plan.staggered && cycle > 0
        ? staggeredDepartures(plan, cycle, svc, context)
        : uniformBasicDepartures(svc, span, base);
    return {
        span,
        departures: out,
        baseHeadway: base,
        // What the day is actually served at. Basic with one shift is cycle / fleet; a staggered day
        // is cycle / the buses of the widest wave, because the fleet is split across waves.
        lowestHeadway: plan.staggered && plan.servedHeadway != null ? plan.servedHeadway : lowest,
        warnings,
        openEnd: svc.spanEndOpen,
        // The staggered windows the day is planned around: one per bus, in clock order. `holes` are
        // the minutes no bus covers (only possible when N x the shift ceiling is shorter than the
        // day); the assignment never invents work for a bus outside its window. Empty on a day that
        // fits one shift, which keeps the uniform plan.
        shifts: plan.staggered ? plan.shifts : null,
        // How many buses each staggered wave works (40 buses over 2 waves is 20 + 20). Null when the
        // day is not staggered, so the assignment keeps the old fleet-wide plan.
        busesPerWave: plan.staggered ? plan.busesPerWave : null,
        waves: plan.waves || 1,
        ceilingMin: plan.ceilingMin,
        lengthMin: plan.lengthMin,
        holes: plan.holes
    };
}

function departuresFromBasic(service, context = {}) {
    return basicPlan(service, context).departures;
}

// The generated modes expand DEPARTURE SLOTS from span[0]. The upper span is the last ARRIVAL,
// and buildRuns() drops a slot whose journey would arrive after it; this function deliberately does
// not know the running time, so a band's `to` stays a departure bound until that trim.
function departuresFromHeadway(service) {
    const { headwayMin, span, headwayBands } = service;
    const out = [];
    if (headwayBands.length) {
        // A band is an explicit exception INSIDE the declared service day: before the first band,
        // between bands and after the last one, the route runs at its all-day headway. The span is
        // never rewritten to the first/last band, because a 07:00-23:00 route with an AM peak
        // still serves the other fourteen hours.
        let cursor = span[0];
        for (const band of headwayBands) {
            const bandFrom = Math.max(span[0], band.from);
            const bandTo = Math.min(span[1], band.to);
            if (bandTo <= cursor) continue;
            if (bandFrom > cursor) {
                for (let m = cursor; m < bandFrom && out.length < MAX_DEPARTURES_PER_DIRECTION; m += headwayMin) {
                    out.push(Math.round(m));
                }
            }
            const from = Math.max(cursor, bandFrom);
            for (let m = from; m < bandTo && out.length < MAX_DEPARTURES_PER_DIRECTION; m += band.headwayMin) {
                out.push(Math.round(m));
            }
            cursor = Math.max(cursor, bandTo);
        }
        for (let m = cursor; m < span[1] && out.length < MAX_DEPARTURES_PER_DIRECTION; m += headwayMin) {
            out.push(Math.round(m));
        }
    } else {
        for (let m = span[0]; m < span[1] && out.length < MAX_DEPARTURES_PER_DIRECTION; m += headwayMin) {
            out.push(Math.round(m));
        }
    }
    return normalizeDepartureList(out);
}

// The single expansion every downstream number is computed from.
export function expandDepartures(service, context = {}) {
    const svc = normalizeService(service);
    let out;
    let shifts = null;
    let busesPerWave = null;
    let holes = null;
    let ceilingMin = null;
    let basic = null;
    if (svc.mode === 'timetable') {
        out = svc.departures;
    } else if (svc.mode === 'basic') {
        basic = basicPlan(svc, context);
        out = basic.departures;
        shifts = basic.shifts;
        busesPerWave = basic.busesPerWave;
        holes = basic.holes;
        ceilingMin = basic.ceilingMin;
    } else if (svc.mode === 'fleet') {
        // Legacy fleet mode keeps its one uniform fleet-derived headway: it is a read-out of what
        // the depot's buses can sustain on the full cycle, not a shift plan. Staggering is the Basic
        // (and visible) mode's job.
        out = departuresFromFleet(svc, context);
        ceilingMin = null;
    } else {
        out = departuresFromHeadway(svc);
    }
    // ONE list of departures from the FIRST stop. A route's stop list already contains the way back
    // where there is one, so there is no second direction to expand (owner, 2026-02-19: "buses must
    // simply follow the stops of the route, there's no such thing as mirroring that you need to
    // draw"). A loop worked both ways is two routes.
    //
    // `ret` is still returned, but it is the SAME list and `assumedReturn` says so, so a caller that
    // plots a "return direction" can see it was never separate data. Drawing it as a second set of
    // vehicles was the mistake: it put invented buses on the map.
    //
    // schema 22: `starts`/`ends` are parallel to `out`; null means the route's first/last stop, and
    // an empty list means every run is full-route (which is what headway/fleet always store). A
    // caller that needs numeric positions resolves the ids against its own route.
    const timetable = svc.mode === 'timetable';
    return {
        out,
        starts: timetable && Array.isArray(svc.departureStarts) ? svc.departureStarts : [],
        ends: timetable && Array.isArray(svc.departureEnds) ? svc.departureEnds : [],
        ret: out,
        assumedReturn: true,
        needsCycle: (svc.mode === 'fleet' || svc.mode === 'basic') && !(Number(context.cycleMinutes) > 0),
        basic,
        // The staggered shift waves every generated fleet day is planned around (one window per wave,
        // with the buses each wave works), and the minutes no bus covers. Null for a hand-written
        // timetable, whose shifts are the plan.
        shifts,
        busesPerWave,
        holes,
        ceilingMin
    };
}

// E[wait] = Σ gap² / (2 × T) over the gaps BETWEEN SUCCESSIVE DEPARTURES, with T = last − first.
// For perfectly regular service this is exactly headway/2; irregular service scores worse, correctly.
//
// The dead time between the last departure and the end of the span is NOT one of those gaps (owner,
// 2026-12-05). The span ends at the last ARRIVAL, so on a long day that is hours after the last
// departure: counting it as one giant gap is what made a Basic 50-bus 18-hour day report a 26-min
// average wait beside a 9-min worst gap - an average can never exceed the worst gap it is built
// from. `gapStats()` (the panel's Worst gap) already measures departure-to-departure, and the two
// figures sit in the same strip, so they must share one frame.
export function expectedWaitMinutes(departures, span) {
    const from = Number.isFinite(span && span[0]) ? span[0] : -Infinity;
    const to = Number.isFinite(span && span[1]) ? span[1] : Infinity;
    const list = (Array.isArray(departures) ? departures : [])
        .map(Number)
        .filter(d => Number.isFinite(d) && d >= from && d <= to)
        .sort((a, b) => a - b);
    if (list.length < 2) return null;
    const first = list[0];
    const last = list[list.length - 1];
    const spanLength = last - first;
    if (!(spanLength > 0)) return null;
    let sumSquares = 0;
    let prev = first;
    for (const d of list) {
        const gap = d - prev;
        sumSquares += gap * gap;
        prev = d;
    }
    return sumSquares / (2 * spanLength);
}

// ── Waiting as a route-choice weight ─────────────────────────────
//
// The route logit weights a route by exp(-beta * T). Waiting is part of T for the passenger, but
// it is a DISTRIBUTION, not a number: the same route is a 1-minute wait for one rider and an
// 18-minute wait for the next. Averaging the wait and then exponentiating biases against
// infrequent routes (exp is convex: E[share(w)] >= share(E[w])), which at the app's default
// sensitivity costs a 20-minute route about six points of share against a 10-minute one.
//
// So what the logit needs is the WEIGHT ITSELF, E[exp(-beta * wait)]. It depends only on the
// route's departures and the window being looked at — never on where the rider is going — so it
// is ONE number per route per window, and no per-pair work appears anywhere.
//
// Waiting is allowed to cross the window boundary: the last arrivals of a period wait for the
// first bus of the next one (or of the next day). Pretending otherwise would make the last
// departure of a period free.
export function waitWeight(departures, { startMin = 0, lengthMin = MINUTES_PER_DAY, beta = 0.15 } = {}) {
    const span = Number(lengthMin);
    const b = Number(beta);
    if (!(span > 0) || !(b > 0)) return 0;
    const list = (Array.isArray(departures) ? departures : [])
        .map(Number)
        .filter(d => Number.isFinite(d) && d >= 0)
        // An overnight service schedules 01:00 as 1500 minutes. To a rider it is one o'clock, so it
        // belongs in the day's own window at 60: a departure past midnight is wrapped into [0, 1440).
        .map(d => d >= MINUTES_PER_DAY ? d - MINUTES_PER_DAY : d)
        .sort((x, y) => x - y);
    if (!list.length) return 0;

    const start = Number(startMin) || 0;
    const end = start + span;
    // Departures inside the window, plus a copy of every departure a day later, so an arrival after
    // the last bus still finds one. A route that does not run at all after this window therefore
    // scores a vanishing weight rather than an infinite one — the logit prices it out by itself.
    const extended = [];
    for (const d of list) if (d >= start) extended.push(d);
    for (const d of list) extended.push(d + MINUTES_PER_DAY);
    extended.sort((x, y) => x - y);

    let total = 0;
    let prev = start;
    for (const d of extended) {
        if (d <= start) continue;
        const hi = Math.min(d, end);
        if (hi > prev) {
            // Arrivals t in [prev, hi] all wait for THIS departure: integral of exp(-b*(d-t)) dt.
            total += (Math.exp(-b * (d - hi)) - Math.exp(-b * (d - prev))) / b;
            prev = hi;
        }
        if (prev >= end) break;
    }
    const weight = total / span;
    return weight > 0 ? Math.min(1, weight) : 0;
}

/**
 * The minutes of wait that reproduce the exact weight inside an exp(-beta * T) logit.
 *
 * exp(-beta * (T + p)) = exp(-beta * T) * weight, so `p = -ln(weight) / beta`. It is always at
 * least the mean wait (Jensen), which is the price of charging one number and the reason the
 * number must not be the mean itself.
 *
 * Returns Infinity when the route has no departure that can be reached at all — the caller then
 * drops it from that window's choice set, since a zero-frequency option is not a choice.
 */
export function waitPenaltyMinutes(departures, options = {}) {
    const b = Number(options.beta);
    if (!(b > 0)) return 0;
    const weight = waitWeight(departures, options);
    if (!(weight > 0)) return Infinity;
    return -Math.log(weight) / b;
}

function gapStats(departures, span) {
    const list = Array.isArray(departures) ? departures.slice().sort((a, b) => a - b) : [];
    if (!list.length) return { maxGap: null, meanHeadway: null, maxGapFrom: null, maxGapTo: null };
    // A HEADWAY IS THE INTERVAL BETWEEN TWO DEPARTURES (owner, 2026-12-07). The wait from the span
    // start to the first departure and the gap from the last departure to the span end are not
    // headways: counting the leading one made "Worst gap" disagree with the runs list, which shows
    // departures only.
    let maxGap = list.length > 1 ? 0 : null;
    let maxFrom = null;
    let maxTo = null;
    for (let i = 1; i < list.length; i++) {
        const gap = list[i] - list[i - 1];
        if (maxGap == null || gap > maxGap) { maxGap = gap; maxFrom = list[i - 1]; maxTo = list[i]; }
    }
    const spanLength = (Number.isFinite(span && span[1]) ? span[1] : list[list.length - 1]) -
        (Number.isFinite(span && span[0]) ? span[0] : list[0]);
    return {
        maxGap,
        meanHeadway: list.length > 1 || spanLength > 0
            ? (spanLength > 0 ? spanLength / list.length : null)
            : null,
        maxGapFrom: maxFrom,
        maxGapTo: maxTo
    };
}

export function serviceStats(service, context = {}) {
    const svc = normalizeService(service);
    const { out, ret, assumedReturn, basic } = expandDepartures(svc, context);
    const effectiveSpan = basic ? basic.span : svc.span;
    const outGaps = gapStats(out, effectiveSpan);
    const retGaps = gapStats(ret, effectiveSpan);
    const spanMinutes = Math.max(0, effectiveSpan[1] - effectiveSpan[0]);
    return {
        mode: svc.mode,
        span: effectiveSpan,
        spanEndOpen: svc.spanEndOpen,
        basicWarnings: basic ? basic.warnings : [],
        spanHours: spanMinutes / 60,
        vehicleId: svc.vehicleId,
        departures: out.length,
        returnDepartures: ret.length,
        assumedReturn,
        departuresPerHour: spanMinutes > 0 ? out.length / (spanMinutes / 60) : null,
        meanHeadway: outGaps.meanHeadway,
         maxGap: outGaps.maxGap,
         maxGapFrom: outGaps.maxGapFrom,
         maxGapTo: outGaps.maxGapTo,
         returnMaxGap: retGaps.maxGap,
         returnMaxGapFrom: retGaps.maxGapFrom,
         returnMaxGapTo: retGaps.maxGapTo,
        expectedWaitOut: expectedWaitMinutes(out, effectiveSpan),
        expectedWaitReturn: expectedWaitMinutes(ret, effectiveSpan)
    };
}

export function validateService(service, context = {}) {
    const errors = [];
    const svc = normalizeService(service);
    // "No service on this day" is a complete, legal description. It is not an empty timetable
    // someone forgot to fill in, so the empty-list rule below does not apply to it.
    if (svc.noService === true) return { ok: true, errors };
    if (!SERVICE_MODES.includes((service && service.mode) || 'headway')) {
        errors.push(`unknown mode "${service && service.mode}"`);
    }
    if (!(svc.span[1] > svc.span[0])) errors.push('service span is empty');
    // The RAW values, before clamping: an end equal to the start is a zero-length day and a day over
    // 24 hours is a multi-day timetable — both are refused here, because normalization would
    // otherwise replace them with the default day and the planner would never be told.
    const rawSpan = Array.isArray(service && service.span) ? service.span : null;
    if (rawSpan && rawSpan[1] != null && !(service && service.spanEndOpen === true)) {
        const rawFrom = Number(rawSpan[0]);
        const rawTo = Number(rawSpan[1]);
        if (Number.isFinite(rawFrom) && Number.isFinite(rawTo)) {
            if (rawTo === rawFrom) errors.push('the service end must be a different time from its start');
            const length = rawTo > rawFrom
                ? rawTo - rawFrom
                : (rawTo === rawFrom ? 0 : rawTo + MINUTES_PER_DAY - rawFrom);
            if (length > MINUTES_PER_DAY + 1e-9) {
                errors.push('a service day cannot be longer than 24 hours (the latest end is the start time again)');
            }
        }
    }
    if (svc.mode === 'headway') {
        if (svc.headwayBands.length) {
            for (const [i, band] of svc.headwayBands.entries()) {
                if (band.headwayMin < MIN_HEADWAY_MIN) errors.push(`headway band ${i + 1} is faster than ${MIN_HEADWAY_MIN} min`);
            }
        } else if (!(svc.headwayMin >= MIN_HEADWAY_MIN)) {
            errors.push(`headway must be at least ${MIN_HEADWAY_MIN} min`);
        }
    }
    if (svc.mode === 'timetable' && svc.departures.length === 0) {
        errors.push('timetable mode has no departures');
    }
    if (svc.mode === 'basic') {
        if (!(svc.fleetSize >= 1)) errors.push('basic mode needs at least one vehicle');
        for (const [i, band] of svc.peakBands.entries()) {
            if (band.headwayMin < MIN_HEADWAY_MIN) errors.push(`peak band ${i + 1} is faster than ${MIN_HEADWAY_MIN} min`);
        }
    }
    // schema 22: a start/end is checked ONLY when the caller supplied the route. Without a route
    // there is nothing to check against, and guessing a boundary list would be worse than silence.
    const route = context.route;
    if (svc.mode === 'timetable' && route && typeof route === 'object'
        && (svc.departureStarts.length || svc.departureEnds.length)) {
        const refs = Array.isArray(route.stopRefs) ? route.stopRefs.filter(ref => ref && ref.id) : [];
        const ids = refs.map(ref => ref.id);
        const position = new Map();
        ids.forEach((id, index) => { if (!position.has(id)) position.set(id, index); });
        const startSet = new Set((Array.isArray(route.startBoundaries) ? route.startBoundaries : [])
            .map(id => String(id || '')).filter(id => position.has(id)));
        const endSet = new Set((Array.isArray(route.endBoundaries) ? route.endBoundaries : [])
            .map(id => String(id || '')).filter(id => position.has(id)));
        // A run may start or finish at any designated END STOP without a boundary mark. End stops
        // are where the route turns; boundaries are where a bus enters or leaves service.
        const ends = new Set(endStopIds(route).filter(id => position.has(id)));
        const allowedStart = (id) => id === ids[0] || ends.has(id) || startSet.has(id);
        const allowedEnd = (id) => id === ids[ids.length - 1] || ends.has(id) || endSet.has(id);
        for (let i = 0; i < svc.departures.length; i++) {
            const minute = minutesToTime(svc.departures[i]);
            const start = svc.departureStarts[i] || null;
            const end = svc.departureEnds[i] || null;
            if (start != null && !allowedStart(start)) {
                errors.push(`the run at ${minute} starts at ${start}, which is not an end stop, the route's first stop or a declared starting boundary`);
            }
            if (end != null && !allowedEnd(end)) {
                errors.push(`the run at ${minute} ends at ${end}, which is not an end stop, the route's last stop or a declared ending boundary`);
            }
            if (start != null && end != null && position.has(start) && position.has(end)) {
                const from = position.get(start);
                // The END may be a loop terminus that occurs twice: the run reaches the LAST copy.
                const to = ids.lastIndexOf(end);
                if (to < from) {
                    errors.push(`the run at ${minute} ends upstream of where it starts (${end} comes before ${start} on the route)`);
                } else if (to === from) {
                    errors.push(`the run at ${minute} starts and ends at ${start}, so it has no journey`);
                }
            }
        }
    }
    if (svc.mode === 'fleet') {
        // Fleet-derived service is a promise that the depots can be trusted: the headway is not a
        // target, it is the consequence of the cycle time and the buses given. Say so when either
        // is missing rather than inventing a frequency.
        const cycle = Number(context.cycleMinutes);
        if (!svc.fleetSize) {
            errors.push('fleet mode needs the number of buses assigned to the route');
        } else if (!(cycle > 0)) {
            errors.push('fleet mode needs the route\u2019s cycle time (travel out, turn around, travel back)');
        } else {
            const headway = fleetHeadwayMinutes(svc.fleetSize, cycle);
            if (headway < MIN_HEADWAY_MIN) {
                errors.push(`${svc.fleetSize} buses on a ${Math.round(cycle)}-minute cycle means a headway of ${headway.toFixed(1)} min, faster than the ${MIN_HEADWAY_MIN}-minute floor`);
            }
            if (svc.span[1] > svc.span[0] && headway > 0 && (svc.span[1] - svc.span[0]) / headway > MAX_DEPARTURES_PER_DIRECTION) {
                errors.push(`${svc.fleetSize} buses would run more than ${MAX_DEPARTURES_PER_DIRECTION} departures in this span`);
            }
        }
    }
    if (svc.departuresReturn.length && svc.departuresReturn.length !== svc.departures.length) {
        // Not an error, but worth reporting: asymmetric service is how many networks
        // actually run, so accept it and let the reader see the numbers.
    }
    if (!svc.vehicleId) errors.push('no vehicle assigned');
    return { ok: errors.length === 0, errors, stats: serviceStats(svc, context) };
}

// Round-trip helper for the editors: take whatever the UI produced, normalise, and
// give back exactly what will be persisted.
export function roundTripService(service, context = {}) {
    const svc = normalizeService(service);
    return { ...svc, stats: serviceStats(svc, context) };
}

// Convenience for the editors and tests: a simple circulation service.
export function headwayService(headwayMin, span = DEFAULT_SERVICE_SPAN, vehicleId = null) {
    return normalizeService({ mode: 'headway', headwayMin, span, vehicleId });
}

// Convenience for the editors and tests: as many buses as the depot has, headway derived.
export function fleetService(fleetSize, span = DEFAULT_SERVICE_SPAN, vehicleId = null) {
    return normalizeService({ mode: 'fleet', fleetSize, span, vehicleId });
}

// Departures snapped to whole minutes within a span, for tests and previews.
export function spanMinutes(service) {
    const svc = normalizeService(service);
    return { from: svc.span[0], to: svc.span[1], length: svc.span[1] - svc.span[0] };
}

export { snapMinutes };
