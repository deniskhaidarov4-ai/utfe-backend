// duties.js — which bus works which run, and whether a driver can legally drive it.
//
// 2.5.0 asks two questions nothing else in the model answers: which VEHICLE works which run of a
// route, and whether that work can be given to a DRIVER without breaking a limit. Nothing here
// touches demand. A run's times come from the route's own travel profile (routeProfile.js), its own
// standing time (stopDwell.js) and its own departures (serviceSchedule.js); the limits that make work
// legal come from the caller, never from a constant buried in this file.
//
// THREE LAYERS, ONE DIRECTION:
//
//   buildRuns()      every departure -> service legs: the first from the block's starting boundary S
//                    to the first end stop, then end-stop-to-end-stop legs, and the last into the
//                    ending boundary E. A generated S->E run is NEVER invented for a departure.
//   assignBlocks()   legs -> blocks, by interval chaining: a leg joins a block only when it starts
//                    where that block's bus is standing and the gap covers the turnaround.
//   buildDuties()    blocks -> duties (driver shifts): one duty per block, then the block is split
//                    at a stand the shift rules allow, and consecutive blocks are welded into one
//                    shift while the rules permit it. A generated block may also turn a shift at a
//                    stop carrying BOTH S and E, without a relief designation.
//
// A BLOCK IS A VEHICLE'S DAY; A DUTY IS A DRIVER SHIFT. With the block cap retired there is no
// vehicle-side time rule left, so a block is exactly the work one bus does, and `vehicles` in the
// report counts the same distinct buses `blocks` counts. S and E bound the BLOCK: they trim its
// first and last run and never slice every departure. A shift is bounded only by the owner's rules:
// maxShiftMin, maxDailyDrivingMin, the continuous-driving clock and the lunches.
//
// THE ONE-WAY RULE (owner). A run that ends somewhere other than where it started cannot hand the bus
// to anything else — the bus disappears when the run ends. So every one-directional run is a
// STANDALONE block, and a route whose stop list closes back on its start is the only case in which runs
// chain into one vehicle's day of work. This is deliberately NOT "minimum fleet": busKinematics.routeFleet()
// already answers the peak-overlap question, and a second fleet count is the duplicate this project
// keeps having to delete.
//
// THE THREE TIMES, because they are easy to confuse:
//   startMinute        departure from the run's first stop.
//   endMinute          arrival at the run's last stop, including any standing the run pays for at end
//                      stops strictly INSIDE it (an A–B–A run stands at B before it returns).
//   turnaroundMinutes  standing at the stop the run ENDS at — the pause before this bus could leave
//                      again. It is NOT inside endMinute; assignBlocks() requires it as part of the gap.
// All three come from stopDwell.routeDwell(), so a route with no marked end stops stands nowhere and
// has a turnaround of zero. No minutes are invented to fill a gap.
//
// BREAKS AND RELIEF, and where the model forces or refuses instead of assuming:
//   * CONTINUOUS DRIVING is the clock a SHORT stand does not stop: only a stand or lunch of at least
//     CONTINUOUS_RESET_MIN (10 min) resets it. After `maxContinuousDrivingMin` without such a reset
//     the driver owes the `specialBreakMin` (45-min) special break before more driving; the engine
//     uses the stand the timetable already gives and names the minutes still owed when there is none.
//     A lunch is never relabelled as this break.
//   * A LUNCH is required once the span passes `lunchThresholdMin`, and a SECOND once the SHIFT
//     passes `secondLunchAfterMin` after at least the minimum first lunch. The scheduler CHOOSES a
//     stand the timetable gives and clamps its length into `lunchMinMin`..`lunchMaxMin`; when no
//     stand can be the lunch, the owed minutes are said.
//   * A DRIVER CHANGE (relief) COSTS NO MINUTES OF ITS OWN. It happens at a stand the timetable already
//     gives, and it may happen ONLY during one of three things: a LUNCH (`lunchMinMin`-`lunchMaxMin`),
//     the SPECIAL BREAK (a stand of at least `specialBreakMin`, owed after `maxContinuousDrivingMin` of
//     driving), or the MAX REST between the parts of a split shift (at most `maxRestBetweenPartsMin`).
//     A stand that is none of those cannot host a change; the refusal says how many minutes short it
//     is, and nothing is invented.
//   * A change also needs a STOP. `reliefStops` is the list of designated relief points; a change of
//     driver may only be placed there. An empty list means no relief point has been declared, so a
//     shift that needs one cannot hand the bus over: the block is split into TWO VEHICLES by
//     splitBlocksForRelief(), because one block is one vehicle. A driver who stays with the SAME bus
//     needs no relief point at all. A stop carrying BOTH S and E is a block endpoint, never an implicit
//     relief point.
//
// THE RULES AS THE OWNER RESTATED THEM (2026-02-20 — these REPLACE the driving/spread pair and the
// block/duty/gap split, which described limits the department never had):
//
//   * MAX SHIFT bounds one shift, first on-duty minute to last arrival: 600 min. A 720-min (12-hour
//     urban) shift exists ONLY where the workspace has opted in with `allow12hUrban`; a workspace
//     that has not opted in can never be given one, and the report says which ceiling is in force.
//   * MAX CONTINUOUS DRIVING is 270 min. It resets at ANY stand or lunch of at least 10 minutes
//     (CONTINUOUS_RESET_MIN) and a shorter stand does NOT stop it. After 270 min without such a reset
//     the driver owes the 45-min special break before more driving.
//   * MAX DAILY DRIVING is 540 min: the total driving inside one shift, whatever the breaks and
//     however the shift is split. Breaks do not reduce it.
//   * MAX REST BETWEEN PARTS is 180 min, and a shift takes ONE of them: a longer gap between its
//     parts, or a second long gap, is TWO duties, not one shift - whatever the seat, because the
//     pause itself is what the rule caps (owner, 2026-12-05). The engine reports two duties rather
//     than silently joining them, and the shift clock does not count the one rest it may take.
//   * LUNCH: a span longer than `lunchThresholdMin` (240) needs a lunch of `lunchMinMin`-`lunchMaxMin`
//     (30-120) minutes, and a shift with more than `secondLunchAfterMin` (480) minutes of DRIVING
//     after at least the minimum first lunch needs a SECOND lunch. A lunch is at most two hours long:
//     a longer stand hosts the meal for its first `lunchMaxMin` minutes and the rest is a stand. The
//     lunch is reported as a lunch — never relabelled as the special break.
//   * RELIEF: a change of driver happens during a stand the timetable already gives and nowhere else,
//     so it may only sit at a designated relief stop, during a lunch, the special break, or the rest
//     between parts. It costs no extra minutes beyond that stand. A change of DRIVER needs a designated
//     relief stop AND a stand at least `lunchMinMin` long; the verdict names the stand it used and its
//     kind, or the minutes short when there is none. A stop carrying both S and E is only a block
//     endpoint: without a designated relief stop a day that needs two drivers becomes two vehicles.
//
// Every number is a SETTING: it is applied by normalizeRules(), printed with its verdict by
// dutyRuleTable(), and -- from schema 21 -- SAVED in the workspace's dutyRules block, so the planner
// can change it and find it again after a reload. The panel prints the value the engine resolved.
//
//     { maxShiftMin: 600, allow12hUrban: false, maxContinuousDrivingMin: 270, specialBreakMin: 45,
//       maxDailyDrivingMin: 540, maxRestBetweenPartsMin: 180, lunchThresholdMin: 240,
//       lunchMinMin: 30, lunchMaxMin: 120, secondLunchAfterMin: 480, reliefStops: [] }
//
// THREE KEYS ARE RETIRED AS OF SCHEMA 21 and are neither applied nor stored: `maxBlockMin` (the
// vehicle-side block cap), `blockStops` (its second stop selector) and `reliefStandMin` (the 10-minute
// placeholder a handover used to cost). A change of driver now costs no minutes of its own, and a
// block has no time cap, so each of the three had become a number with no rule behind it.
// workspaceMigrations.normalizeDutyRules() DROPS them, so a v20 payload loses them on load (said out
// loud in the migration comment, not hidden). `maxDutyMin`, `breakMin`, `breakAfterMin` and
// `maxGapMin` were retired the same way at schema 20 and are still tolerated in a raw object;
// normalizeRules() echoes all seven so an old in-memory block or a harness fixture cannot throw, and
// nothing applies any of them.
//
// `turnaroundMin` is the one OPTIONAL key: when it is absent, the turnaround is the route's own
// end-stop standing time, which is what the department already enters in Route service. Setting it
// overrides that figure for every run, and the report says which source was used.
//
// API
//   DEFAULT_DUTY_RULES
//        The STATUTORY driver-hours limits — the law's numbers, applied whenever a workspace has
//        not saved its own. They are not a placeholder and not a calibration: 600-min shift (720
//        only under the urban 12-hour opt-in), 270 min continuous driving, 540 min daily driving, a
//        45-min special break, 30-120 min lunches, 180 min rest between parts. Frozen;
//        normalizeRules() copies. A workspace that saves dutyRules overrides any of them there.
//   normalizeRules(raw) -> the applied rules, defaults filled in, junk dropped. Never throws.
//        Fields: maxShiftMin, allow12hUrban, maxContinuousDrivingMin, specialBreakMin,
//        maxDailyDrivingMin, maxRestBetweenPartsMin, lunchThresholdMin, lunchMinMin, lunchMaxMin,
//        secondLunchAfterMin, reliefStops, turnaroundMin.
//        TOLERATED but NOT applied and NOT stored: maxDutyMin, breakMin, breakAfterMin, maxGapMin
//        (retired at schema 20) and maxBlockMin, blockStops, reliefStandMin (retired at schema 21).
//        `allow12hUrban` also accepts the owner's `allow_12h_urban` spelling, and a shift limit above
//        the ceiling is clamped to it (600, or 720 when the opt-in is on). The lunch window is clamped
//        into LUNCH_RANGE (30-120) with min <= max.
//   dutyRuleTable(raw) -> { rules, rows: [{ key, label, unit, value, default, what, verdict }] }
//        The ONE reader of the settings: the values are normalizeRules()' output, and each row's
//        `verdict` says what the engine does with that number in the workspace at hand (so the
//        12-hour opt-in and a clamped shift limit are stated, never implied).
//   (no reliefStand(): a driver change costs no minutes of its own. The stand it uses is the
//    timetable's own lunch, special break or rest between parts, and buildDuties() records which
//    one in `duty.handover.kind`.)
//   buildRuns(route, service, { window, dayTypeId })
//        -> { runs, travelMinutes, standingMinutes, turnaroundMinutes, cycleMinutes, window,
//             serviceSource, departuresPerDay, reason }
//        Each run also carries `stopTimes` (when the bus reaches every stop of the list, with the
//        standing it pays for there) and `legMinutes`, so a duty can be handed over BETWEEN two
//        stops of a run instead of only at its ends, when a designated relief stop and a long
//        enough stand coincide there.
//        A generated service produces SEVERAL legs per departure: S -> first end stop, then
//        end-stop -> end-stop, ending at E. A full timetable produces one run per stored row, sliced
//        by that row's own start/end. `service` may be a bare service spec or the route's stored
//        { base, byDayType } wrapper (omitted entirely it is read from route.service). `window` is
//        { startMin, lengthMin } (or { startMin, endMin }); a run must START inside it. `reason` is
//        non-null only when no runs could be built, and then `runs` is empty.
//   assignBlocks(runs, rules) -> blocks
//        [{ id, busId, runs, startStopId, endStopId, startMinute, endMinute, driveMinutes,
//           standingMinutes, turnaroundMinutes, spreadMinutes }]
//        Every run belongs to exactly one block. Stable order by start minute. A block is a VEHICLE
//        blueprint with no time cap: chaining continues while the bus is standing at the stop the
//        next run starts from, so a block is the bus's own day and `vehicles` equals `blocks`.
//   buildDuties(blocks, rules, options) -> { duties, violations, verdict: { ok, reasons, notes } }
//        duties: [{ id, block, blockIds, busIds, runIds, parts, rests, timeline, startStopId,
//                   endStopId, startMinute, endMinute, drivingMin, longestStintMin,
//                   longestContinuousMin, spanMin, spreadMin, paidMin, lunches, lunchRequired,
//                   lunchMinutes, lunchOwed, breaks, breakMinutes, breakOwed, handoverMin,
//                   handover, gapMin, restMin, split, forcedWaitMin }]
//        `handover` is null or { stopId, atMinute, minutes, kind }, where `kind` is 'lunch',
//        'special' or 'rest' (the stand the change used) and `minutes` is that stand's length;
//        `handoverMin` is 0, because a change costs no minutes beyond the stand.
//        A duty is a list of PARTS, not of runs: one run appears once, unless a driver change was
//        placed inside it, and then its two halves belong to two duties. `lunches` are the chosen
//        lunch stands; `breaks` entries carry `kind: 'lunch' | 'special'`, so a lunch is never
//        relabelled as the special break. `verdict.notes` carries what the engine did that a planner
//        has to know even when nothing is illegal (a lunch chosen, a gap that is two duties), and
//        `verdict.reasons` what is illegal, in minutes.
//        violations: [{ reason, block, duty, constraint, value, limit }]
//        `constraint` is the SETTING the duty broke (`maxShiftMin`, `maxDailyDrivingMin`,
//        `maxContinuousDrivingMin`, `lunch`), with the figure and the limit it was judged against,
//        so a caller can group the cascade without parsing English.
//   dutyReport(route, service, rules, { window, dayTypeId })
//        -> { ok, runs, blocks, duties, vehicles, drivers, paidHours, drivenHours, violations,
//             rules, ruleTable, longestContinuousMin, longestStintMin, longestShiftMin,
//             lunchCount, lunchMinutes, forcedWaitMin, turnaroundMinutes, window, verdict, provenance,
//             feasibility }
//        `feasibility` is the ONE verdict object: which constraint binds, what else is broken, and
//        the ranked escapes. There is deliberately no second entry point for it —
//        `serviceSchedule.basicPlan()` builds the timetable, this builds the plan, and the verdict
//        belongs to the plan, so it rides on this report rather than on a sibling function.
//   basicPlan(route, service, rules, options)
//        The same report, under the name the planner panel reads. Its contract is that the report
//        always carries `feasibility`, so a caller who wants "is this day possible, and what do I
//        change" reads one object instead of walking `violations`, `basicWarnings` and `notes` in
//        parallel and deciding for itself which sentence matters.
//
//
// PURE: reads the workspace only through the modules that already own it (routeProfile.js reads the
// stop database and the link times), writes nothing, and calls no clock or random source. The same
// input always produces the same report, and the same report always lists the same runs in the same
// order.

import { state } from './state.js';
import { resolveService } from './operatingModel.js';
import { expandDepartures, normalizeService, primaryStartBoundary, primaryEndBoundary, MIN_HEADWAY_MIN } from './serviceSchedule.js';
import { buildRouteProfile } from './routeProfile.js';
import { routeDwell, endStopIds } from './stopDwell.js';

export const DEFAULT_DUTY_RULES = Object.freeze({
    // THE STATUTORY SHIFT RULE SET. Every number is a SETTING: it is applied by normalizeRules() and
    // printed, with its verdict, by dutyRuleTable(). These are the LAW'S driver-hours limits, not a
    // calibration and not a placeholder; a workspace may override any of them for itself. There is
    // no vehicle-side time cap among them: the block limit was retired with schema 21.
    maxShiftMin: 600,
    allow12hUrban: false,
    maxContinuousDrivingMin: 270,
    // The owner's legal-exception tolerance (2026-02-23): a duty may run up to this many minutes
    // past a time limit and is then reported YELLOW as using the legal exception, not red. Beyond
    // the tolerance it is a violation. 60 is the default; it is a setting, not a constant.
    shiftToleranceMin: 60,
    specialBreakMin: 45,
    maxDailyDrivingMin: 540,
    // One rest between the parts of a split shift (owner, 2026-12-05). The brief's 300-min
    // ceiling is this 180 plus a lunch stand, which the shift clock excludes separately.
    maxRestBetweenPartsMin: 180,
    lunchThresholdMin: 240,
    lunchMinMin: 30,
    lunchMaxMin: 120,
    secondLunchAfterMin: 480,
    // Relief stops are where a DRIVER may change buses. This list is the ONLY stop rule left: the
    // block-boundary list went with the block cap, because a block now runs for the bus's whole day.
    reliefStops: Object.freeze([]),
    // REST stops are where a split shift may take its rest between parts. `null` means the route's
    // own end stops (the owner's default); an explicit array (including an empty one) is the list a
    // planner chose. A rest stop is also a place a driver may hand the bus over, because the rest is
    // the stand a change uses - but a change still needs `lunchMinMin` minutes AND a gap no longer
    // than `maxRestBetweenPartsMin` - and a shift takes only one rest between its parts, on the same
    // bus as much as across a change of driver.
    restStops: null,
    // RETIRED, and NO LONGER PERSISTED (schema 19 carried them; schema 20 drops them). normalizeRules()
    // still fills them so the returned shape stays total for a caller that hands in an old in-memory
    // block, but nothing applies them and normalizeDutyRules() does not write them out.
    maxDutyMin: 600,
    breakMin: 30,
    breakAfterMin: 240,
    maxGapMin: null
});

// The continuous-driving clock is not a shift setting: it is the legal definition of "continuous".
// The owner (2026-02-24) restated it as ANY stand or lunch of 10 minutes or more resetting the clock,
// including an end-stop stand. It is deliberately NOT persisted: a department that changes it changes
// this constant, and an old payload cannot carry a stale copy of it. The 45-min special break stays a
// separate obligation owed after 270 continuous minutes when no 10-min reset occurred.
export const CONTINUOUS_RESET_MIN = 10;

// The two shift ceilings. 600 is the default and the ONLY ceiling until a workspace opts in to the
// 12-hour urban shift; 720 is reachable only through `allow12hUrban`.
export const MAX_SHIFT_MIN = DEFAULT_DUTY_RULES.maxShiftMin;
export const MAX_SHIFT_12H_MIN = 720;

// The lunch window's legal range: a lunch is 30-120 minutes. normalizeRules() clamps into it and the
// editor refuses a figure outside it, so the range is enforced ONCE, in the engine's normaliser,
// instead of being trusted to whichever surface last wrote the block. Clamped rather than refused
// here for the same reason the shift ceiling is: a payload that cannot be read must still load, and
// the verdict text says a figure was moved.
// The bounds ARE the defaults (the law's numbers), read from one place: a default moved outside this
// range would be clamped on every load and reported as a reduction nobody asked for.
export const LUNCH_RANGE = Object.freeze({
    min: DEFAULT_DUTY_RULES.lunchMinMin,
    max: DEFAULT_DUTY_RULES.lunchMaxMin
});


// How much of a duty's spread is paid. The engine has no pay rules from the department, so it reports
// the one figure it can derive: first departure to last arrival, breaks included. Stated in the
// report's provenance rather than left for a reader to guess.
export const PAID_TIME_BASIS = 'duty spread (first departure to last arrival), breaks included';

function asMinutes(value, fallback, min) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < min) return fallback;
    return n;
}

// Keep a number inside a legal range. Used for the lunch window, whose ends are both bounded.
function clampBetween(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

/**
 * A rule whose legal value includes "unset". Absent, null, an empty string and junk all come back
 * as `null`; a real number (>= min) comes back as itself. Used by maxGapMin, the one remaining
 * v18/v19 slot, so it cannot acquire a number nobody typed.
 */
function optionalMinutes(value, min) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < min) return null;
    return n;
}

/**
 * The applied rules: defaults filled in, junk dropped, relief stops deduped.
 * Every field returned here appears in dutyReport().rules, so a verdict can always be read against
 * the numbers that produced it.
 */
export function normalizeRules(raw) {
    const src = (raw && typeof raw === 'object') ? raw : {};
    const allow12hUrban = src.allow12hUrban === true || src.allow_12h_urban === true;
    const shiftCeiling = allow12hUrban ? MAX_SHIFT_12H_MIN : MAX_SHIFT_MIN;
    const rules = {
        // The owner's shift limits. The shift ceiling is the only number that depends on another
        // setting: 720 is reachable only with the opt-in, and a larger ask is clamped rather than
        // silently applied.
        maxShiftMin: Math.min(asMinutes(src.maxShiftMin, shiftCeiling, 1), shiftCeiling),
        allow12hUrban,
        maxContinuousDrivingMin: asMinutes(src.maxContinuousDrivingMin, DEFAULT_DUTY_RULES.maxContinuousDrivingMin, 1),
        shiftToleranceMin: asMinutes(src.shiftToleranceMin, DEFAULT_DUTY_RULES.shiftToleranceMin, 0),
        specialBreakMin: asMinutes(src.specialBreakMin, DEFAULT_DUTY_RULES.specialBreakMin, 1),
        maxDailyDrivingMin: asMinutes(src.maxDailyDrivingMin, DEFAULT_DUTY_RULES.maxDailyDrivingMin, 1),
        maxRestBetweenPartsMin: asMinutes(src.maxRestBetweenPartsMin, DEFAULT_DUTY_RULES.maxRestBetweenPartsMin, 0),
        lunchThresholdMin: asMinutes(src.lunchThresholdMin, DEFAULT_DUTY_RULES.lunchThresholdMin, 0),
        // The lunch window is the ONE setting with BOTH ends bounded: 30-120 minutes (LUNCH_RANGE).
        // Clamped here, like the shift ceiling, so no loader can carry a lunch the department's rule
        // set does not contain.
        lunchMinMin: clampBetween(asMinutes(src.lunchMinMin, DEFAULT_DUTY_RULES.lunchMinMin, 1), LUNCH_RANGE.min, LUNCH_RANGE.max),
        // Filled below, because the max may never be below the min: a range that cannot contain a
        // lunch is not a range, and swapping one of the two silently would apply a figure nobody
        // typed.
        lunchMaxMin: DEFAULT_DUTY_RULES.lunchMaxMin,
        secondLunchAfterMin: asMinutes(src.secondLunchAfterMin, DEFAULT_DUTY_RULES.secondLunchAfterMin, 0),
        // The only stop rule left: where a DRIVER may change. There is no block-boundary list any
        // more, because a block has no time cap to cut it.
        reliefStops: [],
        // Where a split shift may rest. `null` means the route's end stops, resolved by
        // restStopsInForce(); an array is the planner's own list, including an empty one.
        restStops: null,
        turnaroundMin: null,
        // RETIRED, TOLERATED, NOT APPLIED (schema 20 does not store them): a raw object that still
        // carries them does not crash and keeps its own figures, because an old in-memory block or a
        // harness fixture may. Nothing reads them and normalizeDutyRules() drops them.
        maxDutyMin: asMinutes(src.maxDutyMin, DEFAULT_DUTY_RULES.maxDutyMin, 1),
        breakMin: asMinutes(src.breakMin, DEFAULT_DUTY_RULES.breakMin, 0),
        breakAfterMin: asMinutes(src.breakAfterMin, DEFAULT_DUTY_RULES.breakAfterMin, 0),
        maxGapMin: optionalMinutes(src.maxGapMin, 0)
    };
    rules.lunchMaxMin = clampBetween(
        Math.max(rules.lunchMinMin,
            asMinutes(src.lunchMaxMin, DEFAULT_DUTY_RULES.lunchMaxMin, rules.lunchMinMin)),
        rules.lunchMinMin, LUNCH_RANGE.max);
    // One list, deduped, in the order the planner chose: a relief stop is where a DRIVER may change,
    // and it is the only stop rule the engine has.
    if (Array.isArray(src.reliefStops)) {
        for (const raw of src.reliefStops) {
            const id = typeof raw === 'string' ? raw.trim() : '';
            if (id && !rules.reliefStops.includes(id)) rules.reliefStops.push(id);
        }
    }
    const restList = (list) => {
        const out = [];
        for (const raw of Array.isArray(list) ? list : []) {
            const id = typeof raw === 'string' ? raw.trim() : '';
            if (id && !out.includes(id)) out.push(id);
        }
        return out;
    };
    if (Array.isArray(src.restStops)) {
        // A flat list is the legacy/global form: it applies to every route.
        rules.restStops = restList(src.restStops);
    } else if (src.restStops && typeof src.restStops === 'object') {
        // Per-route form: { "op||route": ["stop", ...] }. An ABSENT route key means the owner's
        // default (that route's end stops); an EMPTY array means the planner chose none.
        rules.restStops = {};
        for (const key of Object.keys(src.restStops)) {
            if (Array.isArray(src.restStops[key])) rules.restStops[String(key)] = restList(src.restStops[key]);
        }
    }
    if (src.turnaroundMin !== null && src.turnaroundMin !== undefined && src.turnaroundMin !== '') {
        const turnaround = Number(src.turnaroundMin);
        if (Number.isFinite(turnaround) && turnaround >= 0) rules.turnaroundMin = turnaround;
    }
    return rules;
}

/**
 * The REST stops in force for one route. `rules.restStops === null` is the owner's default: every
 * end stop of the route, where the bus already stands and a driver can be relieved without moving
 * the timetable. An explicit array is the planner's list (possibly empty).
 */
export function restStopsInForce(route, raw = DEFAULT_DUTY_RULES, routeKey = null) {
    const rules = normalizeRules(raw);
    if (Array.isArray(rules.restStops)) return rules.restStops.slice();
    if (rules.restStops && typeof rules.restStops === 'object' && routeKey
        && Object.prototype.hasOwnProperty.call(rules.restStops, String(routeKey))) {
        return rules.restStops[String(routeKey)].slice();
    }
    return route ? endStopIds(route).map(String) : [];
}

/**
 * The owner's rule table, in reading order. This is the ONE list of settings; dutyRuleTable()
 * resolves each row's value from normalizeRules() and asks the row's own verdict() what the engine
 * does with it. Nothing may print a limit from anywhere else: a table built here cannot show a
 * number the engine does not apply, and the engine cannot apply a number that is not here.
 */
export const DUTY_RULE_SETTINGS = Object.freeze([
    {
        key: 'maxShiftMin', label: 'Max shift', unit: 'min', floor: 1,
        what: 'the longest a duty (one driver shift) may run, first on-duty minute to last arrival',
        verdict: (rules, raw) => {
            if (rules.allow12hUrban) {
                return rules.maxShiftMin + ' min - 12-hour urban shifts are opted in (allow_12h_urban is on), so a shift may run up to ' + MAX_SHIFT_12H_MIN + '.';
            }
            const asked = Number(raw && raw.maxShiftMin);
            const clamped = Number.isFinite(asked) && asked > MAX_SHIFT_MIN
                ? ' A ' + asked + '-min ask was reduced to ' + rules.maxShiftMin + ': allow_12h_urban is off.'
                : '';
            return rules.maxShiftMin + ' min - 12-hour (' + MAX_SHIFT_12H_MIN + '-min) urban shifts are NOT opted in, so no duty in this workspace can exceed ' + MAX_SHIFT_MIN + ' min.' + clamped;
        }
    },
    {
        key: 'allow12hUrban', label: '12-hour urban shift', unit: 'opt-in', floor: 0,
        what: 'the opt-in for the 720-min urban shift; off unless a workspace turns it on',
        verdict: (rules) => rules.allow12hUrban
            ? 'on - a shift may run up to ' + MAX_SHIFT_12H_MIN + ' min.'
            : 'off - the ceiling is ' + MAX_SHIFT_MIN + ' min and the engine never produces a ' + MAX_SHIFT_12H_MIN + '-min shift.'
    },
    {
        key: 'maxContinuousDrivingMin', label: 'Max continuous driving', unit: 'min', floor: 1,
        what: 'driving since the last stand or lunch of 10 min or more',
        verdict: (rules) => rules.maxContinuousDrivingMin + ' min; ANY stand or lunch of ' + CONTINUOUS_RESET_MIN + ' min or more resets the clock. If no such stand occurs, the ' + rules.specialBreakMin + '-min special break is owed before more driving.'
    },
    {
        key: 'shiftToleranceMin', label: 'Legal exception tolerance', unit: 'min', floor: 0,
        what: 'how far past a time limit a duty may run and still be legal under the exception',
        verdict: (rules) => 'a duty up to ' + rules.shiftToleranceMin + ' min past the continuous-driving limit is flagged YELLOW as using the legal exception; beyond that it is a RED violation unless the final run can be cut at the last compliant ending boundary. The same tolerance turns the shift and daily-driving limits yellow before they are red.'
    },
    {
        key: 'specialBreakMin', label: 'Special break', unit: 'min', floor: 1,
        what: 'the length of the special break owed after the continuous-driving limit is passed without a reset',
        verdict: (rules) => rules.specialBreakMin + ' min once the continuous clock passes ' + rules.maxContinuousDrivingMin + ' min; this is the break OWED, not the reset threshold - any stand or lunch of ' + CONTINUOUS_RESET_MIN + ' min or more resets the clock first.'
    },
    {
        key: 'maxDailyDrivingMin', label: 'Max daily driving', unit: 'min', floor: 1,
        what: 'total driving inside one shift, whatever the breaks',
        verdict: (rules) => rules.maxDailyDrivingMin + ' min of driving inside one shift, whatever the breaks; splitting the day does not reduce the total.'
    },
    {
        key: 'maxRestBetweenPartsMin', label: 'Max rest between parts', unit: 'min', floor: 0,
        what: 'the longest rest between the parts of one split shift, and a shift takes only ONE of them',
        verdict: (rules) => rules.maxRestBetweenPartsMin + ' min - a longer gap is not joined, so the engine reports two duties instead '
            + 'of welding them, and the same holds for a SECOND long gap. It applies to the same bus as much as to a '
            + 'change of driver: the pause itself is what the rule caps. The one rest is off-duty, so the shift '
            + 'clock does not count it; a cut day that cannot fit inside one such rest is reported, not papered over.'
    },
    {
        key: 'lunchThresholdMin', label: 'Lunch threshold', unit: 'min', floor: 0,
        what: 'a shift longer than this needs a lunch',
        verdict: (rules) => 'a shift longer than ' + rules.lunchThresholdMin + ' min needs a lunch.'
    },
    {
        key: 'lunchMinMin', label: 'Lunch minimum', unit: 'min', floor: 1,
        what: 'the shortest lunch the scheduler may choose (a lunch is 30-120 min)',
        verdict: (rules, raw) => {
            const asked = Number(raw && raw.lunchMinMin);
            const raised = Number.isFinite(asked) && asked < LUNCH_RANGE.min
                ? ' A ' + asked + '-min ask was raised to ' + LUNCH_RANGE.min + ': a lunch is ' + LUNCH_RANGE.min + '-' + LUNCH_RANGE.max + ' min.'
                : '';
            return rules.lunchMinMin + ' min is the shortest lunch; the scheduler chooses inside ' + rules.lunchMinMin + '-' + rules.lunchMaxMin + ' min from a stand the timetable gives.' + raised;
        }
    },
    {
        key: 'lunchMaxMin', label: 'Lunch maximum', unit: 'min', floor: 1,
        what: 'the longest lunch the scheduler may choose (a lunch is 30-120 min)',
        verdict: (rules, raw) => {
            const asked = Number(raw && raw.lunchMaxMin);
            const reduced = Number.isFinite(asked) && asked > LUNCH_RANGE.max
                ? ' A ' + asked + '-min ask was reduced to ' + LUNCH_RANGE.max + ': a lunch is ' + LUNCH_RANGE.min + '-' + LUNCH_RANGE.max + ' min.'
                : '';
            return rules.lunchMaxMin + ' min is the longest lunch, and a stand longer than that is still a ' + rules.lunchMaxMin + '-min lunch.' + reduced;
        }
    },
    {
        key: 'secondLunchAfterMin', label: 'Second lunch after', unit: 'min', floor: 0,
        what: 'a shift with more DRIVING than this needs a second lunch',
        verdict: (rules) => 'a shift with more than ' + rules.secondLunchAfterMin + ' min of DRIVING needs a second lunch, '
            + 'from a different stand; up to ' + rules.secondLunchAfterMin + ' min of driving keeps at most one.'
    },
    {
        key: 'relief', label: 'Driver change (relief)', unit: 'rule', floor: 0,
        what: 'a change of driver rides on a stand the timetable already gives: a lunch, the special break, or the rest between parts',
        verdict: (rules) => {
            const stops = rules.reliefStops.length
                ? rules.reliefStops.length + ' relief point' + (rules.reliefStops.length === 1 ? '' : 's') + ' declared'
                : 'no relief point is declared, so a change of driver is refused';
            return 'a change costs no minutes of its own. It needs a designated relief stop - a designated end stop or a starting/ending boundary - and a stand the '
                + 'timetable already gives: a lunch (' + rules.lunchMinMin + '-' + rules.lunchMaxMin
                + ' min), the ' + rules.specialBreakMin + '-min special break owed after '
                + rules.maxContinuousDrivingMin + ' min of driving, or the rest between parts (at most '
                + rules.maxRestBetweenPartsMin + ' min) - so at least ' + rules.lunchMinMin + ' min at a '
                + 'relief point. A day too long for one driver is split at such a stand. ' + stops + '.';
        }
    },
    {
        key: 'rest', label: 'Rest stops (split shift)', unit: 'rule', floor: 0,
        what: 'where a driver may take the rest between the parts of one split shift',
        verdict: (rules) => {
            const list = Array.isArray(rules.restStops)
                ? rules.restStops.length + ' stop' + (rules.restStops.length === 1 ? '' : 's') + ' chosen for every route'
                : rules.restStops && typeof rules.restStops === 'object'
                    ? Object.keys(rules.restStops).length + ' route' + (Object.keys(rules.restStops).length === 1 ? '' : 's') + ' with a chosen list; other routes use their end stops'
                    : 'the end stops of each route (default)';
            return 'a driver may rest ONCE for up to ' + rules.maxRestBetweenPartsMin
                + ' min at a rest stop and then continue the same shift; the rest is off-duty time, so it does not count towards the '
                + rules.maxShiftMin + '-min shift, while a lunch and every other stand still do. Rest stops: ' + list + '.';
        }
    }
]);

/**
 * Resolve the settings into the table every reader prints: the applied values, their defaults, and
 * each setting's verdict in this workspace. `rows` is derived from DUTY_RULE_SETTINGS, so the panel
 * cannot drift from the engine.
 */
export function dutyRuleTable(raw = DEFAULT_DUTY_RULES) {
    const source = (raw && typeof raw === 'object') ? raw : {};
    const rules = normalizeRules(source);
    return {
        rules,
        rows: DUTY_RULE_SETTINGS.map(setting => ({
            key: setting.key,
            label: setting.label,
            unit: setting.unit,
            // A `unit: 'rule'` row is a rule, not a number: it has no value to print in the numeric
            // column, and `text` is what the panel shows there instead. Everything else is the
            // applied number itself.
            value: setting.unit === 'rule' ? null : rules[setting.key],
            text: setting.unit === 'rule' ? 'stand only' : null,
            default: setting.unit === 'rule' ? null : DEFAULT_DUTY_RULES[setting.key],
            what: setting.what,
            verdict: setting.verdict(rules, source)
        }))
    };
}

// ── Runs ─────────────────────────────────────────────────────────

function normalizeWindow(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const startMin = Number(raw.startMin);
    if (!Number.isFinite(startMin)) return null;
    const lengthMin = Number(raw.lengthMin);
    if (Number.isFinite(lengthMin) && lengthMin > 0) {
        return { startMin, endMin: startMin + lengthMin, lengthMin };
    }
    const endMin = Number(raw.endMin);
    if (Number.isFinite(endMin) && endMin > startMin) {
        return { startMin, endMin, lengthMin: endMin - startMin };
    }
    return null;
}

/**
 * Standing paid INSIDE one run: the pauses at end stops strictly between the first and the last stop.
 *
 * The same rule as routeCapacity.stopClockOffsets(), which aligns the run's clock with the solver's
 * legs: the stop a run departs from is stood at BEFORE the departure and the stop it arrives at is
 * stood at AFTER the arrival, so neither moves a time inside the run. A stop visited twice (A–B–A
 * closes on A) contributes one pause, because routeDwell() gives every end stop exactly one pause per
 * run by the owner's rule.
 */
function standingInsideRun(route, refs) {
    const rows = routeDwell(route).rows;
    const pause = new Map();
    for (const row of rows) {
        if (row.appliedCount > 0 && Number.isFinite(row.minutes) && row.minutes > 0) pause.set(row.stopId, row.minutes);
    }
    if (!pause.size) return 0;
    const last = refs.length - 1;
    const used = new Set();
    let total = 0;
    refs.forEach((ref, index) => {
        const id = ref && ref.id;
        if (!id || index === 0 || index === last) return;
        if (!ref.isEndStop || used.has(id) || !pause.has(id)) return;
        used.add(id);
        total += pause.get(id);
    });
    return total;
}

/**
 * The pause at the stop a run ends at: how long the bus stands there before it could leave again.
 * Zero when that stop is not marked as an end stop, because routeDwell() then says the route stands
 * nowhere — the model does not invent a turnaround the planner did not describe.
 */
function turnaroundFor(route, refs) {
    const lastId = refs.length ? (refs[refs.length - 1] || {}).id : null;
    return turnaroundAt(route, lastId);
}

// The stand at the stop a run actually ends at. A mid-route end that is a designated end stop
// keeps its own turnaround; an end that is not one has none, exactly as the full-route rule does.
function turnaroundAt(route, stopId) {
    if (!stopId) return 0;
    const row = routeDwell(route).rows.find(r => r.stopId === stopId);
    if (!row || !(row.appliedCount > 0) || !(row.minutes > 0)) return 0;
    return row.minutes;
}

function emptyRuns(reason, window) {
    return {
        runs: [],
        travelMinutes: null,
        standingMinutes: null,
        turnaroundMinutes: null,
        cycleMinutes: null,
        window,
        serviceSource: null,
        serviceMode: null,
        departuresPerDay: 0,
        serviceSpan: null,
        reason
    };
}

function clockText(minute) {
    const m = Math.round(Number(minute) || 0);
    return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
}

/**
 * Peak-heavy Basic bands: the selected segment is the segment the planner wants served BEST, not
 * the worst-served one. The base interval still runs the whole route; this helper fills the gaps
 * AT that segment with short-turn runs between the enclosing starting and ending boundaries.
 *
 * A short-turn is only proposed from a declared S boundary to a declared E boundary, never from an
 * ordinary end stop: a block may not begin where no starting boundary exists (the owner's earlier
 * rule). When the marks cannot enclose the segment, the helper says which marks are missing rather
 * than inventing an illegal shift.
 */
function basicPeakShortTurns(spec, entries, timeline, refs, options = {}) {
    const svc = normalizeService(spec);
    const out = { bands: [], warnings: [] };
    if (svc.mode !== 'basic' || !svc.peakBands.length) return out;
    const span = options.span;
    if (!Array.isArray(span) || !Number.isFinite(span[0]) || !Number.isFinite(span[1])) return out;
    const lastRef = refs.length - 1;
    const baseDepart = Number(timeline[0].departMinute);
    const endOffset = Number(timeline[lastRef].arriveMinute) - baseDepart;
    for (let index = 0; index < svc.peakBands.length; index++) {
        const band = svc.peakBands[index];
        const summary = {
            index, from: band.from, to: band.to, headwayMin: band.headwayMin,
            legKey: band.legKey, fromStopId: null, toStopId: null, reTimed: 0
        };
        out.bands.push(summary);
        if (!band.legKey) continue;
        const [focusFrom, focusTo] = String(band.legKey).split('||');
        let focusIndex = -1;
        for (let i = 0; i < lastRef; i++) {
            if (String(refs[i].id) === focusFrom && String(refs[i + 1].id) === focusTo) { focusIndex = i; break; }
        }
        if (focusIndex < 0) {
            out.warnings.push('Peak period ' + clockText(band.from) + '-' + clockText(band.to)
                + ': the selected segment is not in this route any more, so it cannot be re-timed.');
            continue;
        }
        summary.fromStopId = focusFrom;
        summary.toStopId = focusTo;
        const focusOffset = Number(timeline[focusIndex].departMinute) - baseDepart;
        const headway = Math.max(MIN_HEADWAY_MIN, Number(band.headwayMin) || MIN_HEADWAY_MIN);
        // The target grid: a passage through the focus segment every `headway` minutes across the band.
        const grid = [];
        for (let g = band.from; g < band.to - 1e-9; g += headway) grid.push(g);
        if (!grid.length) continue;
        // Re-time WHOLE trips (never add runs): choose a contiguous run of existing departures and
        // move each so its focus passage lands on the grid. Earlier runs may be delayed, later runs
        // shortened toward a zero stand — bounded by no overtaking and the service span.
        const order = entries
            .map((entry, i) => ({ entry, i, minute: Number(entry.minute) }))
            .sort((a, b) => a.minute - b.minute);
        let best = null;
        for (let a = 0; a + grid.length <= order.length; a++) {
            const newMinutes = grid.map(g => g - focusOffset);
            if (newMinutes[0] < span[0] - 1e-9) continue;
            if (newMinutes[newMinutes.length - 1] + endOffset > span[1] + 1e-9) continue;
            if (a > 0 && newMinutes[0] <= order[a - 1].minute + 1e-9) continue;
            if (a + grid.length < order.length && newMinutes[newMinutes.length - 1] >= order[a + grid.length].minute - 1e-9) continue;
            let cost = 0;
            for (let k = 0; k < grid.length; k++) cost += Math.abs(newMinutes[k] - order[a + k].minute);
            if (!best || cost < best.cost) best = { a, newMinutes, cost };
        }
        if (!best) {
            out.warnings.push('Peak period ' + clockText(band.from) + '-' + clockText(band.to)
                + ': the ' + headway + '-min headway on ' + focusFrom + ' → ' + focusTo
                + ' cannot be met by re-timing the existing runs within the service span, so the base interval is kept.');
            continue;
        }
        for (let k = 0; k < grid.length; k++) {
            order[best.a + k].entry.minute = best.newMinutes[k];
            summary.reTimed++;
        }
    }
    return out;
}

/**
 * One run per departure, timed from the route's own profile and standing time.
 *
 * Pure: `route` and `service` are read, `state` is never written. A route that cannot be timed, or a
 * service that resolves to no departures, returns `runs: []` and a `reason` a planner can act on —
 * never a run with invented times.
 */
export function buildRuns(route, service, options = {}) {
    const window = normalizeWindow(options.window);
    if (!route || typeof route !== 'object') return emptyRuns('no route given, so there are no runs', window);

    const refs = Array.isArray(route.stopRefs) ? route.stopRefs.filter(ref => ref && ref.id) : [];
    if (refs.length < 2) return emptyRuns('this route has fewer than two stops, so a run has nowhere to go', window);

    const profile = buildRouteProfile(route);
    const travelMinutes = Number(profile.path && profile.path.totalMinutes);
    if (!Number.isFinite(travelMinutes) || !(travelMinutes > 0)) {
        return emptyRuns('this route has no drivable path, so its runs have no travel time', window);
    }
    // THE OUTBOUND LEG's minutes: from the route's first stop to the first end stop after it. The
    // departure grid uses it to let the bus whose wave is closing finish the leg it starts instead of
    // losing the whole trip because the return lap would pass its window (owner, 2026-12-07).
    const firstEndIndex = refs.findIndex((ref, index) => index > 0 && ref && ref.isEndStop);
    const firstLegMinutes = firstEndIndex > 0
        ? (Array.isArray(profile.links) ? profile.links : [])
            .slice(0, firstEndIndex)
            .reduce((sum, link) => sum + (Number(link.minutes) || 0), 0)
        : null;

    const dwell = routeDwell(route);
    const cycleMinutes = travelMinutes + dwell.totalMinutes;

    // The service may be the bare spec or the route's stored { base, byDayType } wrapper. Resolving
    // through the one resolver the rest of the app uses stops a wrapper from being normalised as if it
    // were a headway spec — which would invent departures the route never described.
    const rawService = (service && typeof service === 'object') ? service : route.service;
    const dayTypeId = options.dayTypeId || state.activeDayTypeId;
    const resolved = resolveService({ service: rawService }, dayTypeId);
    if (!resolved.spec) {
        const on = dayTypeId ? ` on day type "${dayTypeId}"` : '';
        return emptyRuns(`no service is described for this route${on}, so it has no runs`, window);
    }

    const expanded = expandDepartures(resolved.spec, {
        cycleMinutes,
        rules: options.rules || null,
        firstLegMinutes
    });
    if (expanded.needsCycle) return emptyRuns('fleet-derived service needs a cycle, and this route has none yet', window);

    // Keep the stored start/end aligned with each expansion entry, then apply the window to the SLOT
    // minute (the run's departure at the route's first stop), exactly as a hand-typed timetable is
    // read. A boundary id is resolved against THIS route's stop list; a stale one would have been
    // dropped on load, but a hand-supplied service can still carry one, and then the run is refused
    // rather than silently made full-route.
    // A GENERATED service is not a list of garage-to-garage runs. Its departures build the bus's day,
    // and the DAY is what the boundary marks bound: a block begins at a starting boundary and ends at
    // an ending boundary. Between those ends the bus turns at the route's END STOPS, so one departure
    // becomes one leg per end-stop-to-end-stop span, not one slice from S to E. An empty boundary set
    // is a real answer: report it rather than fall back to the first/last stop.
    const generated = resolved.spec.mode !== 'timetable';
    if (generated) {
        if (!primaryStartBoundary(route)) return emptyRuns('this route has no starting boundary, so a generated block has no garage to leave from', window);
        if (!primaryEndBoundary(route)) return emptyRuns('this route has no ending boundary, so a generated block has no garage to return to', window);
    }
    const entries = expanded.out.map((minute, index) => ({
        minute,
        startId: generated ? null : (expanded.starts[index] || null),
        endId: generated ? null : (expanded.ends[index] || null)
    }));
    let chosen = entries.filter(entry => !window || (entry.minute >= window.startMin && entry.minute < window.endMin));
    if (!chosen.length) {
        return emptyRuns(window ? 'this route has no departure inside the window' : 'this service expands to no departures', window);
    }

    const standingMinutes = standingInsideRun(route, refs);
    const turnaroundMinutes = turnaroundFor(route, refs);
    const startStopId = refs[0].id;
    const endStopId = refs[refs.length - 1].id;

    // WHERE the bus is at every stop of the list. The standing that a run pays for inside itself is
    // the same one standingInsideRun() counts (one pause per end stop, never at the first or last
    // stop of the list), so the last entry's minute is exactly the endMinute below — and a driver
    // change can be placed at any stop in between with the times the plan already implies.
    const pauseByIndex = new Map();
    const seenPause = new Set();
    const lastIndex = refs.length - 1;
    for (let i = 1; i < lastIndex; i++) {
        const ref = refs[i];
        if (!ref || !ref.isEndStop || seenPause.has(ref.id)) continue;
        const row = dwell.rows.find(r => r.stopId === ref.id);
        if (!row || !(row.appliedCount > 0) || !(row.minutes > 0)) continue;
        seenPause.add(ref.id);
        pauseByIndex.set(i, row.minutes);
    }
    const legMinutes = profile.links.map(link => Number(link.minutes) || 0);
    // The profile's own link lengths, in the same order as legMinutes. Summed per leg, never
    // recomputed from a straight line: the printed block distance is the route the bus actually runs.
    const legKm = profile.links.map(link => Number(link.km) || 0);

    const timelineFor = (departureMinute) => {
        let minute = departureMinute;
        const times = [{ index: 0, stopId: refs[0].id, arriveMinute: minute, dwellMin: 0, departMinute: minute }];
        for (let i = 1; i < refs.length; i++) {
            minute += legMinutes[i - 1] || 0;
            const dwellMin = pauseByIndex.get(i) || 0;
            times.push({
                index: i,
                stopId: refs[i].id,
                arriveMinute: minute,
                dwellMin,
                departMinute: minute + dwellMin
            });
            minute += dwellMin;
        }
        return times;
    };

    // A TIMETABLE may still slice a slot at its own From/To stops: the planner typed those rows.
    // A GENERATED service ignores those marks for runs. Its runs turn at END STOPS, because that is
    // where a bus actually turns around; the boundary sets are applied to the first and last run of
    // the assembled BLOCK, below. This is what stops two adjacent S/E marks from becoming a 3-minute
    // "run": they no longer cut a run at all.
    // For a GENERATED service the upper span bound is the last ARRIVAL at the ending boundary.
    // expandDepartures() can only walk departure slots, so the final slot that comes back after
    // the upper bound is dropped here. Without this a route whose "to" is 23:00 departed at 23:00
    // and arrived at 01:06 — a service hour the planner never set.
    // Basic may have an open end: its generator owns the rule-derived span. Every other mode keeps
    // reading the stored span, which is first departure and last arrival.
    const serviceSpan = expanded.basic && Array.isArray(expanded.basic.span)
        ? expanded.basic.span.map(Number).filter(Number.isFinite)
        : (Array.isArray(resolved.spec.span)
            ? resolved.spec.span.map(Number).filter(Number.isFinite)
            : null);
    // The stored span ends at the LAST ARRIVAL AT AN ENDING BOUNDARY, not at the route's last
    // stop: a route a→b→c→b→a with E at b must keep the 07:05 call at b even though the bus could
    // continue to a. Find that index once, from the primary ending boundary.
    const serviceEndId = generated ? primaryEndBoundary(route) : null;
    let serviceEndIndex = refs.length - 1;
    if (serviceEndId != null) {
        for (let i = refs.length - 1; i >= 0; i--) {
            if (String(refs[i].id) === String(serviceEndId)) { serviceEndIndex = i; break; }
        }
    }
    // A blank Basic end reaches the end of the latest band, then one more real E-boundary call:
    // the owner's rule is "at least the E-boundary that comes first after the latest band". The
    // band minute alone can cut the last call that would have arrived there, so extend the span to
    // the first primary-ending-boundary arrival at or after it. A shift-rule shortfall is still
    // only a warning (basicPlan), never a silent shortening.
    if (generated && serviceSpan && Number.isFinite(serviceSpan[1])
        && resolved.spec.mode === 'basic' && resolved.spec.spanEndOpen) {
        const bandEnds = (resolved.spec.peakBands || []).map(band => Number(band.to)).filter(Number.isFinite);
        const bandEnd = bandEnds.length ? Math.max(...bandEnds) : null;
        if (bandEnd != null && serviceEndIndex > 0) {
            const endOffset = timelineFor(0)[serviceEndIndex].arriveMinute;
            const nextSlot = expanded.out.find(minute => minute + endOffset >= bandEnd - 1e-9);
            if (Number.isFinite(nextSlot)) {
                serviceSpan[1] = Math.max(serviceSpan[1], nextSlot + endOffset);
            }
        }
    }
    if (generated && serviceSpan && Number.isFinite(serviceSpan[1])) {
        const endLimit = serviceSpan[1];
        const fitting = chosen.filter((entry) => {
            const times = timelineFor(entry.minute);
            return times[serviceEndIndex].arriveMinute <= endLimit + 1e-9;
        });
        if (!fitting.length) {
            return emptyRuns('the service window ends before the route can complete a run, so there is no last arrival inside it', window);
        }
        chosen = fitting;
    }
    const indexOfStop = new Map();
    refs.forEach((ref, index) => { if (!indexOfStop.has(ref.id)) indexOfStop.set(ref.id, index); });
    const lastIndexOfStop = new Map();
    refs.forEach((ref, index) => lastIndexOfStop.set(ref.id, index));
    const controlIndices = [];
    if (generated) {
        const controls = new Set([0, refs.length - 1]);
        refs.forEach((ref, index) => { if (ref && ref.isEndStop) controls.add(index); });
        controlIndices.push(...[...controls].sort((a, b) => a - b));
    }
    const runs = [];
    const baseTimeline = timelineFor(0);
    // PEAK FOCUS RE-TIMING. A segment band is a promise about THAT segment, not the whole route.
    // Re-time the existing runs that traverse it (never add runs) so they pass the focus segment at
    // the band headway; runs stay end-stop → end-stop, and a band the fleet cannot meet within the
    // service span is reported, not fabricated. This runs BEFORE the base runs are built so the
    // re-timed departure minutes are the ones the runs are made from.
    const peak = basicPeakShortTurns(resolved.spec, chosen, baseTimeline, refs, {
        route,
        span: serviceSpan
    });
    const makeRun = (times, startIndex, endIndex, tripIndex, extra = {}) => {
        if (!times.length || !(endIndex > startIndex)) return null;
        // Exclude the dwell at the run's own end stop: that stand is the turnaround, exactly as it
        // is for a full-route run, not minutes inside the journey.
        const runStanding = times.slice(1, -1).reduce((sum, stop) => sum + (Number(stop.dwellMin) || 0), 0);
        const runLegs = legMinutes.slice(startIndex, endIndex);
        const runKm = legKm.slice(startIndex, endIndex);
        const runTravel = runLegs.reduce((sum, minutes) => sum + (Number(minutes) || 0), 0);
        const run = {
            id: `R${runs.length + 1}`,
            // A departure is ONE trip, even when the route turns it into several legs. Basic's
            // fleet is dealt whole trips, never half-trips that would start a bus at the far end.
            tripIndex,
            startStopId: times[0].stopId,
            endStopId: times[times.length - 1].stopId,
            startMinute: times[0].departMinute,
            // The bus reaches its end stop after this run's own path and standing. It does not
            // include the stand at that end stop: that is turnaroundMinutes.
            endMinute: times[times.length - 1].arriveMinute,
            driveMinutes: runTravel,
            // Distance is the sum of the profile links this leg covers. It is a RUN figure so a
            // block, a duty and a vehicle can all be read without a second route calculation.
            distanceKm: runKm.reduce((sum, km) => sum + (Number(km) || 0), 0),
            standingMinutes: runStanding,
            turnaroundMinutes: turnaroundAt(route, times[times.length - 1].stopId),
            stopTimes: times,
            legMinutes: runLegs,
            legKm: runKm,
            ...extra
        };
        runs.push(run);
        return run;
    };
    chosen.forEach((entry, tripIndex) => {
        const full = timelineFor(entry.minute);
        const spans = generated
            ? controlIndices.slice(0, -1).map((from, i) => [from, controlIndices[i + 1]])
            : [[entry.startId == null ? 0 : indexOfStop.get(entry.startId),
                entry.endId == null ? refs.length - 1 : lastIndexOfStop.get(entry.endId)]];
        for (const [startIndex, endIndex] of spans) {
            if (startIndex == null || endIndex == null) continue;
            if (!(endIndex > startIndex)) continue;
            // CLONE the stop times. Adjacent legs share the route clock's boundary stop object; without
            // this, shifting a later leg for a lunch also moves the earlier leg's last stop, so the
            // run's endMinute and its own stop list disagree and the stand disappears from the duty.
            const times = full.slice(startIndex, endIndex + 1).map(stop => ({ ...stop }));
            // A hand-written timetable may start or finish a run away from the route's own first
            // and last stop. That is a partial run the planner typed, and the timeline must say so.
            const partial = !generated && (startIndex > 0 || endIndex < refs.length - 1);
            makeRun(times, startIndex, endIndex, tripIndex, partial ? { partial: true } : {});
        }
    });
    if (!runs.length) return emptyRuns('every run ends at or before the stop it starts from, so none has a journey', window);

    // The fleet the planner typed, for any mode that has one. Basic defaults it to ONE bus; a
    // timetable defaults it to nothing and the chaining decides.
    const storedFleet = Number(resolved.spec.fleetSize) >= 1 ? Math.floor(Number(resolved.spec.fleetSize)) : null;

    return {
        runs,
        travelMinutes,
        standingMinutes,
        turnaroundMinutes,
        cycleMinutes,
        window,
        serviceSource: resolved.source,
        // The pattern provenance (base/dayType) is NOT the service mode. The break planner must
        // know whether departures are generated (headway/fleet) or hand-written (timetable).
        serviceMode: resolved.spec.mode || null,
        departuresPerDay: expanded.out.length,
        serviceSpan,
        serviceSpanOpen: resolved.spec.mode === 'basic' && resolved.spec.spanEndOpen === true,
        // Basic is the one mode whose vehicle count is an INPUT, not the block count that falls out
        // of chaining. The report carries it so a plan that cannot use exactly that many buses can
        // say so instead of quietly parking one or adding a spare.
        basicFleetSize: resolved.spec.mode === 'basic' ? (resolved.spec.fleetSize || 1) : null,
        // Legacy fleet mode is the same promise: the depot gave N buses, so schedule around N.
        // Basic is the visible mode for this; fleet survives only in older saved workspaces.
        // EVERY generated service is planned around a fleet (owner, 2026-12-04): a stored fleetSize
        // is honoured, and a route that never had one — every route saved before Basic existed is
        // `headway` with no fleet — is planned with the default of ONE bus. A trip that this fleet
        // cannot reach without overlapping another is NOT quietly given a vehicle of its own (that is
        // how a 15-min legacy route used to be planned as 62 buses); it is left unserved and named.
        // A PRECISE day may name its fleet too (owner, 2026-12-11): the typed timetables are dealt
        // across that many buses instead of as many as the chaining would need. Blank stays derived.
        exactFleetSize: storedFleet || (resolved.spec.mode === 'timetable' ? null : 1),
        // True when the fleet above is the engine's default rather than a number the planner typed,
        // so the report can say so instead of pretending a vehicle count was asked for.
        fleetDefaulted: !(storedFleet >= 1),
        // The service-plan warnings (peak asked for more than the fleet) belong to the route-service
        // panel that owns those inputs. The shift plan adds only what IT had to do, so merging the
        // two lists cannot print the same peak warning twice at two rounded cycle lengths.
        basicWarnings: [],
        basicPeakBands: peak.bands,
        basicPeakWarnings: peak.warnings,
        // The staggered shift windows the departures above were derived from: one per bus, in clock
        // order, with the minutes no bus covers. The assignment may not put a trip outside its bus's
        // window, so a bus never works past its own shift.
        fleetWindows: Array.isArray(expanded.shifts) ? expanded.shifts : null,
        fleetBusesPerWave: Array.isArray(expanded.busesPerWave) ? expanded.busesPerWave : null,
        fleetWindowCeilingMin: expanded.ceilingMin || null,
        fleetWindowHoles: Array.isArray(expanded.holes) ? expanded.holes : [],
        reason: null
    };
}

// ── Blocks ───────────────────────────────────────────────────────

function compareIds(a, b) {
    const left = String(a == null ? '' : a);
    const right = String(b == null ? '' : b);
    if (left === right) return 0;
    return left < right ? -1 : 1;
}

// THE BIGGEST HEADWAY IN THE DAYTIME WINDOW (owner, 2026-12-04): "just simply tell the biggest
// headway during daytime." A headway is only a headway at ONE stop, so departures are grouped by the
// stop they leave and the answer is the widest gap between two successive departures there, inside
// the daytime window, across every bus the day runs. The window is the shipped Daytime period
// (periods.js DEFAULT_PERIODS: 10:00–16:00); no trailing gap to 16:00 counts, because the service is
// allowed to end.
const DAYTIME_WINDOW = Object.freeze({ fromMinute: 10 * 60, toMinute: 16 * 60 });

function daytimeHeadway(runs, window = DAYTIME_WINDOW) {
    const byStop = new Map();
    for (const run of Array.isArray(runs) ? runs : []) {
        // A garage run is not a departure: the bus passes S at a clock minute that no passenger boards.
        if (run.garage) continue;
        const stopId = String(run.startStopId || run.fromStopId || '');
        const at = Math.round(Number(run.startMinute));
        if (!stopId || !Number.isFinite(at)) continue;
        if (at < window.fromMinute || at > window.toMinute) continue;
        if (!byStop.has(stopId)) byStop.set(stopId, []);
        byStop.get(stopId).push(at);
    }
    let best = null;
    for (const [stopId, times] of byStop) {
        times.sort((a, b) => a - b);
        for (let i = 1; i < times.length; i++) {
            const gap = times[i] - times[i - 1];
            if (!best || gap > best.minutes) {
                best = { minutes: gap, stopId, fromMinute: times[i - 1], toMinute: times[i] };
            }
        }
    }
    return best;
}

// A HOLE IS A HEADWAY THE DAY DID NOT INTEND (owner, 2026-12-07). One number cannot say whether a
// timetable is even: the widest gap says nothing about how many there are, and a day with one 90-min
// hole reads the same as a day with six of them. A hole is a gap wider than one and a half times the
// plan's OWN interval, measured per LEG between successive departures the plan makes (garage runs
// are not departures), and the interval is the median gap of the finished plan — the rhythm it
// actually runs at, not the one the spec asked for.
const HEADWAY_HOLE_FACTOR = 1.5;

function medianOf(list) {
    const sorted = list.slice().sort((a, b) => a - b);
    if (!sorted.length) return null;
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function headwayPicture(runs) {
    // A HOLE IS A GAP ON A LEG, NOT AT A STOP (owner, 2026-12-08). A stop id alone mixes departures
    // that go to DIFFERENT places: route 39 leaves stop_15 for stop_47 (the whole circuit) AND for
    // stop_90 (a short branch), so a stop_15->stop_90 run was read as service on the
    // stop_15->stop_47 stream — a real gap could hide behind it and a phantom 0-min gap could appear.
    // A leg is the stop pair a run connects, the same unit the timeline colours a run by, so each
    // direction and each branch is read on its own. `stopId` stays on every entry as the DEPARTURE
    // stop, because that is what a reader names first.
    // A CUT RUN IS NOT A SERVICE DEPARTURE (owner, 2026-12-09). A trimmed run is where the shift
    // clock, a meal or the service end cut a bus's last lap short: it starts on the grid but stops
    // mid-route, so its minute is a planning edge, not a headway the route promises. Route 39's four
    // cut laps (986, 1286, 1298, 1310 from stop_15) made a leg of their own and read as a 300-min
    // hole. Trimmed runs neither set the interval nor open, close or fill a gap. A short turn and a
    // hand-typed partial run are real service and stay.
    const byLeg = new Map();
    for (const run of Array.isArray(runs) ? runs : []) {
        if (run.garage) continue;
        if (run.startTrimmed === true || run.endTrimmed === true) continue;
        const fromStopId = String(run.startStopId || run.fromStopId || '');
        const toStopId = String(run.endStopId || run.toStopId || '');
        const at = Math.round(Number(run.startMinute));
        if (!fromStopId || !Number.isFinite(at)) continue;
        const legKey = fromStopId + '||' + toStopId;
        if (!byLeg.has(legKey)) byLeg.set(legKey, { legKey, fromStopId, toStopId, times: [] });
        byLeg.get(legKey).times.push(at);
    }
    const gaps = [];
    const legs = [];
    let worst = null;
    for (const { legKey, fromStopId, toStopId, times } of byLeg.values()) {
        times.sort((a, b) => a - b);
        let legWorst = null;
        for (let i = 1; i < times.length; i++) {
            const minutes = times[i] - times[i - 1];
            gaps.push(minutes);
            const gap = {
                minutes, legKey, stopId: fromStopId, fromStopId, toStopId,
                fromMinute: times[i - 1], toMinute: times[i]
            };
            if (!legWorst || gap.minutes > legWorst.minutes) legWorst = gap;
            if (!worst || gap.minutes > worst.minutes) worst = gap;
        }
        legs.push({
            legKey,
            stopId: fromStopId,
            fromStopId,
            toStopId,
            departures: times.length,
            firstMinute: times[0],
            lastMinute: times[times.length - 1],
            worstGapMin: legWorst ? legWorst.minutes : null,
            fromMinute: legWorst ? legWorst.fromMinute : null,
            toMinute: legWorst ? legWorst.toMinute : null
        });
    }
    const intervalMin = medianOf(gaps);
    const holes = [];
    if (intervalMin != null) {
        for (const { legKey, fromStopId, toStopId, times } of byLeg.values()) {
            for (let i = 1; i < times.length; i++) {
                const minutes = times[i] - times[i - 1];
                if (minutes > intervalMin * HEADWAY_HOLE_FACTOR + 1e-9) {
                    holes.push({
                        legKey, stopId: fromStopId, fromStopId, toStopId,
                        fromMinute: times[i - 1], toMinute: times[i], minutes
                    });
                }
            }
        }
        holes.sort((a, b) => b.minutes - a.minutes);
    }
    legs.sort((a, b) => (b.worstGapMin || 0) - (a.worstGapMin || 0));
    return {
        // The rhythm the plan actually runs at (median headway on a leg), and the holes it opens
        // against it, one entry per leg.
        intervalMin,
        departures: legs.reduce((sum, leg) => sum + leg.departures, 0),
        legCount: legs.length,
        // Done-and-gone name: an older reader of the per-stop list would find it empty.
        stopCount: legs.length,
        worst,
        holes,
        holeCount: holes.length,
        holeMinutes: holes.reduce((sum, hole) => sum + Math.max(0, hole.minutes - intervalMin), 0),
        legs
    };
}

function runOrder(a, b) {
    return (a.startMinute - b.startMinute)
        || (a.endMinute - b.endMinute)
        || compareIds(a.id, b.id);
}

/**
 * Interval chaining: runs -> blocks (one block per BUS's day).
 *
 * A run joins the block whose bus is standing at exactly the stop the run starts from, provided the
 * bus has finished its turnaround by then. Among the blocks waiting there, the one that became free
 * LAST is used (tightest fit), which keeps a block compact instead of letting an early bus idle all
 * day. Nothing else joins runs: two departures from the same stop are not one bus's work unless the
 * first one came back — and a one-directional run never comes back, so it is a standalone block.
 *
 * There is NO time cap on a block any more: the owner retired the 180-min block limit at schema 21,
 * because it cut a bus's day into stints that were really one bus's work. So a block is the bus's
 * whole day, and `vehicles` (distinct buses) equals `blocks` (stints). What bounds a DRIVER is the
 * shift rule set in buildDuties(), not anything here.
 *
 * Sorting inside the function makes the result independent of the order the caller supplied.
 */
/**
 * Deal whole trips to a fixed fleet without ever putting overlapping trips on one bus.
 *
 * A bus drives one trip per cycle, so a time window staffed by `perWindow = ceil(cycle / interval)`
 * buses sustains the base interval with no overlap. The day splits into `W = ceil(daySpan / shiftCeiling)`
 * contiguous time windows; if `fleet >= W * perWindow` each window gets its own `perWindow` buses and
 * the LAST window ends at the day's last arrival = the service end (late-anchored shifts).
 *
 * Otherwise the trips are dealt greedily to the buses that are actually free, in time order. A trip
 * no bus can take is returned as UNSERVED: it is never overlapped onto a busy bus and never given a
 * vehicle the fleet does not have. That distinction is the whole point of the default-one-bus rule —
 * the plan is what this fleet can drive, and the report names the departures it cannot.
 *
 * Returns `{ blocks, unserved, minimumFleet }`, where `blocks` is the list of per-bus run lists.
 */
export function dealTripsToFleet(trips, fleet, limits, options) {
    const n = trips.length;
    if (!n) return { blocks: [], unserved: [], minimumFleet: Math.max(1, fleet), windows: [], meals: [] };
    const cycle = Number(options && options.cycleMinutes) > 0 ? Number(options.cycleMinutes) : 0;
    // How many buses a window needs is a CONCURRENCY question, not a gap one: measure how many trips
    // (including the turnaround each bus owes after arriving) are on the road at the same moment. A
    // min-gap reading of the same timetable breaks the moment two departures sit 2 or 3 minutes
    // apart after rounding, and then under-counts the buses a window needs.
    const tripTurnaround = (trip) => {
        const last = trip[trip.length - 1];
        return limits.turnaroundMin != null ? Number(limits.turnaroundMin) : (Number(last.turnaroundMinutes) || 0);
    };
    const perWindow = (() => {
        const events = [];
        for (const trip of trips) {
            const start = Number(trip[0].startMinute);
            const end = Number(trip[trip.length - 1].endMinute) + tripTurnaround(trip);
            if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
            events.push([start, 1], [end, -1]);
        }
        // A bus freed at minute m can take a departure at m, so an end is processed before a start.
        events.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
        let live = 0;
        let peak = 0;
        for (const [, delta] of events) {
            live += delta;
            if (live > peak) peak = live;
        }
        return Math.max(1, peak);
    })();
    const maxShift = Number(limits.maxShiftMin) > 0 ? Number(limits.maxShiftMin) : DEFAULT_DUTY_RULES.maxShiftMin;
    const lunch = Number(limits.lunchMinMin) > 0 ? Number(limits.lunchMinMin) : DEFAULT_DUTY_RULES.lunchMinMin;
    const threshold = Number(limits.lunchThresholdMin) > 0 ? Number(limits.lunchThresholdMin) : DEFAULT_DUTY_RULES.lunchThresholdMin;
    const spanCeiling = maxShift + (maxShift > threshold ? lunch : 0);
    const dayStart = Number(trips[0][0].startMinute);
    const dayEnd = Number(trips[n - 1][trips[n - 1].length - 1].endMinute);
    const windows = Math.max(1, Math.ceil((dayEnd - dayStart) / spanCeiling - 1e-9));
    const needed = windows * perWindow;
    // A whole trip is an out-and-back: it may only be handed to a bus standing at the stop it leaves
    // from. An older one-way route has no way back in its leg list, so a bus can drive one of its
    // trips and nothing after it — the greedy deal below discovers that instead of pretending.
    const loopTrips = trips.every(trip => String(trip[0].startStopId) === String(trip[trip.length - 1].endStopId));

    // The no-window fallback below needs this: the smallest fleet that drives every trip, used to
    // name a real number when a plan leaves departures unserved.
    // The meal's own arithmetic, shared by both deal paths below: the stand the engine actually places,
    // the stops it may sit at, and the driving clock that makes it due.
    const mealStand = (() => {
        const stops = Array.isArray(options && options.restStops) ? options.restStops : null;
        if (!stops || !stops.length) return 0;
        const lunch = Number(limits.lunchMinMin) > 0 ? Number(limits.lunchMinMin) : DEFAULT_DUTY_RULES.lunchMinMin;
        const special = Number(limits.specialBreakMin) > 0
            ? Number(limits.specialBreakMin) : DEFAULT_DUTY_RULES.specialBreakMin;
        return Math.max(lunch, special);
    })();
    const restStops = mealStand > 0 ? new Set((options.restStops || []).map(String)) : null;
    const secondMealAfter = Number(limits.secondLunchAfterMin) > 0
        ? Number(limits.secondLunchAfterMin) : DEFAULT_DUTY_RULES.secondLunchAfterMin;
    // Where in the bus's own day the meal goes: the middle of its day, held back by the statutory
    // clock so the stand is still the meal the rules owe. A meal taken as early as the clock allows
    // leaves a long tail behind it, and that tail is what walks off the grid.
    // Peak windows are the APP's periods when the caller supplies them (options.peakWindows as
    // [from,to] pairs or {from,to} objects), falling back to the usual morning/evening peaks.
    // Hardcoding them here in two places meant the guard silently did nothing when they differed.
    const peakWindows = (() => {
        const raw = options && Array.isArray(options.peakWindows) ? options.peakWindows : null;
        if (!raw || !raw.length) return [[420, 540], [960, 1140]];
        const out = [];
        for (const w of raw) {
            const a = Array.isArray(w) ? Number(w[0]) : Number(w && (w.from != null ? w.from : w.fromMin));
            const b = Array.isArray(w) ? Number(w[1]) : Number(w && (w.to != null ? w.to : w.toMin));
            if (Number.isFinite(a) && Number.isFinite(b) && b > a) out.push([a, b]);
        }
        return out.length ? out : [[420, 540], [960, 1140]];
    })();
    const overlapPeak = (start, end) => {
        let total = 0;
        for (const [a,b] of peakWindows) {
            const lo = Math.max(start, a), hi = Math.min(end, b);
            if (hi > lo) total += hi - lo;
        }
        return total;
    };
    // PEAK-AWARE MEAL (owner, 2026-12-09): a meal overlapped by more than 15 min of peak is
    // not booked in the deal; the bus works the peak and the meal pass places or reports it
    // off-peak. One predicate for both deal paths and the meal pass's own recognition.
    const mealHitsPeak = (start, stand) => overlapPeak(start, start + stand) > 15;
    const mealDue = (hand, atEnd, windowEnd) => {
        if (!restStops || hand.mealsTaken >= 2) return 0;
        if (!restStops.has(String(hand.lastStopId))) return 0;
        if (windowEnd != null && atEnd + mealStand > windowEnd + 1e-9) return 0;
        const clock = atEnd - (hand.workStart == null ? atEnd : hand.workStart) - hand.mealsTaken * mealStand;
        const legal = hand.mealsTaken === 0 ? clock > threshold : clock > secondMealAfter;
        if (!legal) return 0;
        // Peak-aware: more than 15 min of the meal inside a peak defers it to the next turn.
        if (mealHitsPeak(atEnd, mealStand)) return 0;
        return mealStand;
    };
    const greedy = (size) => {
        const hands = Array.from({ length: Math.max(1, size) }, () => ({
            runs: [], freeAt: -Infinity, freeAtNoMeal: -Infinity, atStopId: null,
            lastStopId: null, workStart: null, mealsTaken: 0, mealUntil: -Infinity
        }));
        const unserved = [];
        
        for (let ti = 0; ti < trips.length; ti++) {
            let trip = trips[ti];
            const first = trip[0];
            const startsAt = String(first.startStopId); 
            let start = Number(first.startMinute);    
            let hand = null;

            // Try up to 2 times: original time, then delayed time
            for (let attempt = 0; attempt < 2; attempt++) {
                let best = null;
                let loose = null;
                for (const h of hands) {
                    if (h.atStopId != null && h.atStopId !== startsAt) continue;
                    const busy = h.freeAt > start + 1e-9;
                    const inMeal = busy && h.freeAtNoMeal <= start + 1e-9 && h.mealUntil > start + 1e-9;
                    if (busy && !inMeal) continue;
                    if (inMeal) { if (!loose || h.freeAt > loose.freeAt) loose = h; continue; }
                    if (!best || h.freeAt > best.freeAt) best = h;
                }
                hand = best || loose;

                if (!hand && attempt === 0) {
                    // Soft re-time (generated trips only — a hand-written timetable never
                    // reaches this deal): the earliest-freeing bus STANDING AT THIS STOP.
                    // A bus at another stop cannot be teleported onto the trip.
                    let soonest = null;
                    for (const h of hands) {
                        if (h.atStopId != null && h.atStopId !== startsAt) continue;
                        if (h.freeAt <= start + 1e-9) continue;
                        if (!soonest || h.freeAt < soonest.freeAt) soonest = h;
                    }
                    if (soonest) {
                        const delay = Math.ceil(soonest.freeAt - start - 1e-9);
                        if (delay >= 1 && delay <= 15) {
                            // Clone trip to avoid mutating the original array
                            trip = trip.map(leg => ({
                                ...leg,
                                startMinute: leg.startMinute + delay,
                                endMinute: leg.endMinute + delay
                            }));
                            start = Number(trip[0].startMinute);
                            continue; // Retry with delayed time
                        }
                    }
                }
                break; // Exit attempt loop if assigned or failed
            }

            if (!hand) {
                // No bus can legally drive this trip: name it unserved (the report and the
                // feasibility verdict read the list), never overlap it onto a busy bus.
                unserved.push(trips[ti]);
                continue;
            }

            if (hand.freeAt > start + 1e-9 && hand.freeAtNoMeal <= start + 1e-9 && hand.mealUntil > start + 1e-9) {
                hand.mealsTaken = Math.max(0, hand.mealsTaken - 1);
                hand.mealUntil = -Infinity;
            }

            hand.runs.push(...trip);
            if (hand.workStart == null) hand.workStart = start;
            const lastTaken = trip[trip.length - 1];
            const atEnd = Number(lastTaken.endMinute);
            const turn = tripTurnaround(trip);
            
            const meal = mealDue({ ...hand, lastStopId: String(lastTaken.endStopId) }, atEnd, dayEnd);
            hand.freeAtNoMeal = atEnd + turn;
            hand.freeAt = atEnd + Math.max(turn, meal);
            
            if (meal > 0) {
                hand.mealsTaken += 1;
                hand.mealUntil = hand.freeAt;
            }
            hand.atStopId = String(lastTaken.endStopId);
            hand.lastStopId = String(lastTaken.endStopId);
        }
        return { blocks: hands.map(hand => hand.runs).filter(list => list.length), unserved };
    };

    // STAGGERED WINDOWS (owner, 2026-12-06). The service generator lays the fleet out as one shift
    // per bus - the first at the first departure, the last ending at the service end - and derived
    // the departures from how many of those buses are on the road at each minute. The trips are dealt
    // inside those windows here: a trip goes only to a bus whose window covers it AND whose shift
    // ends late enough to finish it, preferring the window that ends soonest so the late-anchored
    // shifts stay free for the late trips. No bus is ever given work outside its own shift.
    const shifts = Array.isArray(options && options.fleetWindows) ? options.fleetWindows : null;
    const perWave = Array.isArray(options && options.fleetBusesPerWave) ? options.fleetBusesPerWave : null;
    if (loopTrips && shifts && shifts.length) {
        // ONE BUS PER SEAT IN ITS WAVE: wave w is worked by perWave[w] buses, all inside that wave's
        // own legal shift window. Every bus in the fleet gets one seat, so no bus is left in the
        // garage and none works the whole day.
        const hands = [];
        shifts.forEach((shift, index) => {
            const count = Math.max(1, Math.floor(Number(perWave && perWave[index]) || 1));
            for (let seat = 0; seat < count; seat++) {
                hands.push({
                    runs: [],
                    freeAt: -Infinity,
                    atStopId: null,
                    // The bus's own day: when it started, how many meals it has booked, and the stand
                    // the last one is holding. `freeAtNoMeal` is the tail it would have without that
                    // stand, so a trip with no other bus can still be dealt by giving the meal way.
                    workStart: null,
                    mealsTaken: 0,
                    mealUntil: -Infinity,
                    freeAtNoMeal: -Infinity,
                    // WHEN THIS SEAT EATS. Every bus of a wave shares one window, so booking them all
                    // at the same share of it made a whole wave eat in one clump again - the defect the
                    // cover rule of 2026-12-08 was bought to end. The window is fanned out across the
                    // wave's seats, so the crews eat one after another, an interval or two apart.
                    mealShare: 0.34 + 0.32 * (count > 1 ? seat / (count - 1) : 0.5),
                    window: { index, start: Number(shift.start), end: Number(shift.end) }
                });
            }
        });
        const unserved = [];
        // TWO CREWS MUST NOT EAT AT ONE STOP IN ONE BEAT (owner, 2026-12-08). Booking a stand per bus
        // put the meals of a wave back into a clump unless the deal itself keeps them apart: a booked
        // meal is placed only when no other crew is already eating at that stop within the beat the
        // wave runs at. If the stop is taken, the bus tries again at its next turn.
        const bookedMeals = [];
        const beatMinutes = cycle > 0
            ? cycle / Math.max(1, ...(Array.isArray(perWave) && perWave.length ? perWave : [1]))
            : 0;
        const mealTakenAt = (stopId, minute) => bookedMeals.some(entry => entry.stopId === stopId
            && Math.abs(entry.minute - minute) < beatMinutes - 1e-9);
        const prefer = (candidate, current) => {
            if (!current) return true;
            if (candidate.whole !== current.whole) return candidate.whole;
            if (candidate.fit !== current.fit) return candidate.fit > current.fit;
            // THE SAME ORDER THE GRID USED, or the two disagree and a departure comes back
            // unserved: the window that ends SOONEST takes the turn (a wave about to go home must
            // use its last cycle), and turns break ties. This mirrors staggeredDepartures().
            if (candidate.hand.window.end < current.hand.window.end - 1e-9) return true;
            if (Math.abs(candidate.hand.window.end - current.hand.window.end) > 1e-9) return false;
            return candidate.hand.runs.length < current.hand.runs.length;
        };
        for (const originalTrip of trips) {
            let trip = originalTrip;

            // Try up to 2 times: original time, then delayed time
            for (let attempt = 0; attempt < 2; attempt++) {
                const first = trip[0];
                const startsAt = String(first.startStopId);
                const start = Number(first.startMinute);
                let best = null;
                let loose = null;

                for (const hand of hands) {
                    if (start < hand.window.start - 1e-9) continue;
                    if (hand.atStopId != null && hand.atStopId !== startsAt) continue;
                    const busy = hand.freeAt > start + 1e-9;
                    const inMeal = busy && hand.freeAtNoMeal <= start + 1e-9 && hand.mealUntil > start + 1e-9;
                    if (busy && !inMeal) continue;
                    
                    let fit = 0;
                    for (const leg of trip) {
                        if (Number(leg.endMinute) > hand.window.end + 1e-9) break;
                        fit += 1;
                    }
                    if (!fit) continue;
                    
                    const candidate = { hand, fit, whole: fit === trip.length, inMeal };
                    if (inMeal) {
                        if (prefer(candidate, loose)) loose = candidate;
                        continue;
                    }
                    if (prefer(candidate, best)) best = candidate;
                }
                if (!best) best = loose;

                if (!best) {
                    if (attempt === 0) {
                        // Soft re-time: earliest-freeing bus at this stop whose window still
                        // fits the delayed trip (whole, or at least its first leg).
                        let soonest = null;
                        let soonestDelay = 0;
                        for (const h of hands) {
                            if (h.atStopId != null && h.atStopId !== startsAt) continue;
                            if (h.freeAt <= start + 1e-9) continue;
                            const delay = Math.ceil(h.freeAt - start - 1e-9);
                            if (delay < 1 || delay > 15) continue;
                            if (start + delay < h.window.start - 1e-9) continue;
                            let fit = 0;
                            for (const leg of trip) {
                                if (Number(leg.endMinute) + delay > h.window.end + 1e-9) break;
                                fit += 1;
                            }
                            if (!fit) continue;
                            if (!soonest || h.freeAt < soonest.freeAt) { soonest = h; soonestDelay = delay; }
                        }
                        if (soonest) {
                            trip = trip.map(leg => ({
                                ...leg,
                                startMinute: leg.startMinute + soonestDelay,
                                endMinute: leg.endMinute + soonestDelay
                            }));
                            continue;
                        }
                    }

                    // No bus can legally drive this trip inside its window: name it
                    // unserved (undelayed), never overlap it onto a busy bus.
                    unserved.push(originalTrip);
                    break;
                }

                // SUCCESS: Assign the trip
                const taken = best.whole ? trip : trip.slice(0, best.fit);
                const hand = best.hand;
                hand.runs.push(...taken);
                
                const lastTaken = taken[taken.length - 1];
                const turn = best.whole
                    ? tripTurnaround(trip)
                    : (limits.turnaroundMin != null ? Number(limits.turnaroundMin) : (Number(lastTaken.turnaroundMinutes) || 0));
                const atEnd = Number(lastTaken.endMinute);
                if (hand.workStart == null) hand.workStart = start;
                
                if (best.inMeal) {
                    hand.mealsTaken = Math.max(0, hand.mealsTaken - 1);
                    hand.mealUntil = -Infinity;
                }

                let stand = turn;
                let booked = false;
                if (restStops && hand.mealsTaken < 2 && restStops.has(String(lastTaken.endStopId))
                    && atEnd + mealStand <= hand.window.end + 1e-9) {
                    const clock = atEnd - hand.workStart - hand.mealsTaken * mealStand;
                    const span = hand.window.end - hand.window.start;
                    const share = hand.mealsTaken === 0
                        ? hand.mealShare
                        : Math.min(0.95, hand.mealShare + 0.33);
                    const notBefore = hand.window.start + span * share;
                    const legal = hand.mealsTaken === 0 ? clock > threshold : clock > secondMealAfter;
                    
                    // PEAK PROTECTION: do not book a meal overlapped by >15 min of peak
                    // (the function's own peakWindows, from the app's periods when supplied).
                    const isPeak = mealHitsPeak(atEnd, mealStand);

                    if (legal && atEnd >= notBefore - 1e-9 
                        && !(beatMinutes > 0 && mealTakenAt(String(lastTaken.endStopId), atEnd))
                        && !isPeak) { 
                        stand = Math.max(turn, mealStand);
                        booked = true;
                    }
                }
                hand.freeAtNoMeal = atEnd + turn;
                hand.freeAt = atEnd + stand;
                if (booked) {
                    hand.mealsTaken += 1;
                    hand.mealUntil = hand.freeAt;
                    bookedMeals.push({ stopId: String(lastTaken.endStopId), minute: atEnd, hand });
                }
                hand.atStopId = String(lastTaken.endStopId);
                break; // Exit the attempt loop
            }
        }

        const blocks = [];
        const windows = [];
        const meals = [];
        for (const hand of hands) {
            if (!hand.runs.length) continue;
            blocks.push(hand.runs);
            windows.push(hand.window);
            // The meals this bus booked are handed to the block, so the meal pass can keep its own
            // plantings out of another crew's meal beat.
            meals.push(bookedMeals.filter(entry => entry.hand === hand)
                .map(entry => ({ stopId: entry.stopId, minute: entry.minute })));
        }
        let minimumFleet = Math.max(1, fleet);
        if (unserved.length) {
            for (let size = Math.max(1, fleet) + 1; size <= n; size++) {
                if (!greedy(size).unserved.length) { minimumFleet = size; break; }
            }
        }
        return { blocks, unserved, minimumFleet, windows, meals };
    }

    // No staggered windows (a hand-typed headway with a fleet, or a timetable): keep the late-anchored
    // contiguous windows the owner asked for on 2026-12-06, so a day longer than one shift is worked
    // by successive crews rather than one bus spanning all of it.
    if (loopTrips && fleet >= needed && windows > 1) {
        const blocks = [];
        const cuts = [];
        for (let w = 1; w < windows; w++) cuts.push(dayStart + (dayEnd - dayStart) * w / windows);
        let cutIndex = 0;
        let current = [];
        const grouped = [];
        for (const trip of trips) {
            const start = Number(trip[0].startMinute);
            while (cutIndex < cuts.length && start >= cuts[cutIndex] && current.length) {
                grouped.push(current);
                current = [];
                cutIndex++;
            }
            current.push(trip);
        }
        if (current.length) grouped.push(current);
        for (let w = 0; w < grouped.length; w++) {
            const spare = Math.max(0, fleet - perWindow * windows);
            const perWindowExtra = Math.floor(spare / Math.max(1, grouped.length));
            const remainder = spare - perWindowExtra * grouped.length;
            const handsCount = perWindow + perWindowExtra + (w >= grouped.length - remainder ? 1 : 0);
            const hands = Array.from({ length: handsCount }, () => []);
            grouped[w].forEach((trip, index) => hands[index % handsCount].push(...trip));
            for (const hand of hands) if (hand.length) blocks.push(hand);
        }
        return { blocks, unserved: [], minimumFleet: fleet, windows: null, meals: [] };
    }

    const dealt = greedy(fleet);
    let minimumFleet = Math.max(1, fleet);
    if (dealt.unserved.length) {
        // The smallest fleet that would serve every trip, so an escape can name a real number instead
        // of a guess. Bounded by the trip count: one vehicle per trip always serves them all.
        for (let size = Math.max(1, fleet) + 1; size <= n; size++) {
            if (!greedy(size).unserved.length) { minimumFleet = size; break; }
        }
    }
    return { blocks: dealt.blocks, unserved: dealt.unserved, minimumFleet, windows: null, meals: [] };
}

export function assignBlocks(runs, rules = {}, options = {}) {
    const limits = normalizeRules(rules);
    // A generated service's upper span is the LAST ARRIVAL at the ending boundary, not a last
    // departure. A block may not be chained past it, and a block that would need a meal to reach
    // that late may not be chained either: the meal only exists by moving the block's later runs,
    // which is exactly how a 23:00 service used to end at 03:38. Splitting the tail into its own
    // short block is the honest answer (one more bus, no invented time).
    const latestEnd = options.latestEndMinute != null && Number.isFinite(Number(options.latestEndMinute))
        ? Number(options.latestEndMinute)
        : null;
    const sorted = (Array.isArray(runs) ? runs : [])
        .filter(run => run && Number.isFinite(run.startMinute) && Number.isFinite(run.endMinute))
        .slice()
        .sort(runOrder);

    // Basic's vehicle count is an INPUT, not an answer. Whole trips are dealt to exactly that many
    // buses WITHOUT ever overlapping one bus's trips (a bus drives one trip per cycle). When the day
    // is longer than one shift the fleet is staggered into contiguous time windows so the LAST shift
    // ends at the service end (late-anchored), not every bus starting in the morning. A fleet too
    // small to cover the day leaves the excess trips unserved (reported), never on a bus already out.
    if (options.exactFleet != null && Number(options.exactFleet) >= 1) {
        const fleet = Math.floor(Number(options.exactFleet));
        // A hand-written timetable is not a generated trip list: no re-timing, no meal booking and no
        // staggering, so it has its own deal (below).
        if (options.serviceMode === 'timetable') return dealTimetableToFleet(sorted, fleet, limits);
        const trips = new Map();
        for (const run of sorted) {
            const key = run.tripIndex == null ? `single:${run.id}` : `trip:${run.tripIndex}`;
            if (!trips.has(key)) trips.set(key, []);
            trips.get(key).push(run);
        }
        const ordered = [...trips.values()]
            .map(list => list.slice().sort(runOrder))
            .sort((a, b) => runOrder(a[0], b[0]));
        const dealt = dealTripsToFleet(ordered, fleet, limits, options);
        const bussed = dealt.blocks
            .map((list, index) => {
                const block = blockFromRuns(list, `V${index + 1}`);
                const window = dealt.windows && dealt.windows[index];
                if (window) {
                    block.shiftStart = window.start;
                    block.shiftEnd = window.end;
                }
                if (dealt.meals && dealt.meals[index]) block.bookedMeals = dealt.meals[index];
                return block;
            })
            .sort((a, b) => runOrder(a.runs[0], b.runs[0]));
        bussed.forEach((block, index) => { block.id = `B${index + 1}`; });
        // Trips this fleet cannot drive are part of the answer, not something to hide behind a spare
        // bus: the report reads these lists and names the departures.
        bussed.unservedTrips = dealt.unserved;
        bussed.unservedFleet = dealt.minimumFleet;
        // The staggered windows actually worked, in the same order as the blocks.
        bussed.fleetShifts = dealt.windows || null;
        return bussed;
    }

    const blocks = [];
    // One bus, one block: with no block cap there is no case in which the same bus starts a second
    // block, so `vehicles` (distinct buses) and `blocks` (stints) are the same count.
    let vehicleSequence = 0;
    const nextBusId = () => `V${++vehicleSequence}`;
    const waiting = new Map();   // stopId -> blocks whose bus is standing there
    const park = (block) => {
        if (!block.endStopId) return;
        if (!waiting.has(block.endStopId)) waiting.set(block.endStopId, []);
        waiting.get(block.endStopId).push(block);
    };
    const unpark = (block, stopId) => {
        const list = waiting.get(stopId);
        if (!list) return;
        const at = list.indexOf(block);
        if (at >= 0) list.splice(at, 1);
    };

    for (const run of sorted) {
        const turnaround = limits.turnaroundMin == null
            ? Math.max(0, Number(run.turnaroundMinutes) || 0)
            : limits.turnaroundMin;
        const candidates = run.startStopId ? (waiting.get(run.startStopId) || []) : [];

        let chosen = null;
        for (const block of candidates) {
            if (block.endMinute + block.turnaroundMinutes > run.startMinute) continue;
            if (latestEnd != null && run.endMinute > latestEnd + 20 + 1e-9) continue;
            if (!chosen || block.endMinute > chosen.endMinute) chosen = block;
        }

        if (chosen) {
            unpark(chosen, chosen.endStopId);
            chosen.runs.push(run);
            chosen.endStopId = run.endStopId;
            chosen.endMinute = run.endMinute;
            chosen.turnaroundMinutes = turnaround;
            chosen.driveMinutes += run.driveMinutes;
            chosen.distanceKm += Number(run.distanceKm) || 0;
            chosen.standingMinutes += run.standingMinutes + turnaround;
            chosen.spreadMinutes = chosen.endMinute - chosen.startMinute;
            park(chosen);
        } else {
            const block = {
                id: '',
                busId: nextBusId(),
                runs: [run],
                startStopId: run.startStopId,
                endStopId: run.endStopId,
                startMinute: run.startMinute,
                endMinute: run.endMinute,
                driveMinutes: run.driveMinutes,
                distanceKm: Number(run.distanceKm) || 0,
                standingMinutes: run.standingMinutes + turnaround,
                turnaroundMinutes: turnaround,
                spreadMinutes: run.endMinute - run.startMinute
            };
            blocks.push(block);
            park(block);
        }
    }

    blocks.sort((a, b) => runOrder(a.runs[0], b.runs[0]));
    blocks.forEach((block, index) => {
        block.id = `B${index + 1}`;
        block.blockMinutes = Math.max(0, block.endMinute - block.startMinute);
    });
    return blocks;
}

// A PRECISE day with a fleet (owner, 2026-12-11). The departures are typed, so this deal never
// re-times one, never books a meal and never staggers: it only decides WHICH bus drives which trip.
// The bus standing at the stop, free at that minute, with the FEWEST runs so far takes the trip, so
// a fleet larger than the day needs is spread over all of it. A trip no bus can drive is named in
// `unservedTrips`, exactly as a generated day names it — never overlapped onto a busy bus, never
// given a spare vehicle. With no fleet stored the mode keeps the plain chaining above.
function dealTimetableToFleet(runs, fleet, limits) {
    const byTrip = new Map();
    for (const run of runs) {
        const key = run.tripIndex == null ? `single:${run.id}` : `trip:${run.tripIndex}`;
        if (!byTrip.has(key)) byTrip.set(key, []);
        byTrip.get(key).push(run);
    }
    const trips = [...byTrip.values()].map(list => list.slice().sort(runOrder));
    trips.sort((a, b) => runOrder(a[0], b[0]));
    const hands = Array.from({ length: Math.max(1, fleet) }, (_, index) => ({
        id: `V${index + 1}`, runs: [], atStopId: null, freeAt: -Infinity
    }));
    const unserved = [];
    for (const trip of trips) {
        const first = trip[0];
        const last = trip[trip.length - 1];
        const startsAt = String(first.startStopId);
        const start = Number(first.startMinute);
        const ready = hands.filter(hand => (hand.atStopId == null || hand.atStopId === startsAt)
            && hand.freeAt <= start + 1e-9);
        if (!ready.length) {
            unserved.push(trip);
            continue;
        }
        ready.sort((a, b) => a.runs.length - b.runs.length || a.freeAt - b.freeAt);
        const hand = ready[0];
        hand.runs.push(...trip);
        hand.atStopId = String(last.endStopId);
        const turnaround = limits.turnaroundMin == null
            ? Math.max(0, Number(last.turnaroundMinutes) || 0)
            : limits.turnaroundMin;
        hand.freeAt = Number(last.endMinute) + turnaround;
    }
    const blocks = [];
    for (const hand of hands) {
        if (!hand.runs.length) continue;
        blocks.push(blockFromRuns(hand.runs, hand.id));
    }
    blocks.sort((a, b) => runOrder(a.runs[0], b.runs[0]));
    blocks.forEach((block, index) => {
        block.id = `B${index + 1}`;
    });
    blocks.unservedTrips = unserved;
    return blocks;
}


// ── Generated block boundaries ───────────────────────────────────
//
// A boundary belongs to a BLOCK, not to a run. buildRuns() has already turned one departure into
// end-stop-to-end-stop legs; these helpers move the FIRST kept run to a starting boundary and the
// LAST kept run to an ending boundary, never slicing every run between S and E. That distinction is
// the whole fix: two boundaries next to each other can no longer manufacture a three-minute run.

function boundaryIndexSet(route, key) {
    const ids = new Set((Array.isArray(route && route[key]) ? route[key] : []).map(String));
    const out = new Set();
    const refs = Array.isArray(route && route.stopRefs) ? route.stopRefs : [];
    refs.forEach((ref, index) => { if (ref && ids.has(String(ref.id))) out.add(index); });
    return out;
}

function runStanding(times) {
    return times.slice(1, -1).reduce((sum, stop) => sum + (Number(stop.dwellMin) || 0), 0);
}

function trimRunStart(run, atIndex) {
    const times = run.stopTimes.slice(atIndex);
    const legs = run.legMinutes.slice(atIndex);
    const km = (Array.isArray(run.legKm) ? run.legKm : []).slice(atIndex);
    // A boundary cut is the ONLY reason a run is painted yellow on the timeline: record it on the
    // run itself, so a run that happens to start mid-route for another reason is not called
    // "shortened". (A generated leg of a loop starts at an end stop, not at S, and is a full run.)
    run.startTrimmed = true;
    run.stopTimes = times;
    run.legMinutes = legs;
    run.legKm = km;
    run.startStopId = times[0].stopId;
    run.startMinute = times[0].departMinute;
    run.driveMinutes = legs.reduce((sum, minutes) => sum + (Number(minutes) || 0), 0);
    run.distanceKm = km.reduce((sum, value) => sum + (Number(value) || 0), 0);
    run.standingMinutes = runStanding(times);
}

function trimRunEnd(run, atIndex, route) {
    const times = run.stopTimes.slice(0, atIndex + 1);
    const legs = run.legMinutes.slice(0, atIndex);
    const km = (Array.isArray(run.legKm) ? run.legKm : []).slice(0, atIndex);
    run.endTrimmed = true;
    run.stopTimes = times;
    run.legMinutes = legs;
    run.legKm = km;
    run.endStopId = times[times.length - 1].stopId;
    run.endMinute = times[times.length - 1].arriveMinute;
    run.driveMinutes = legs.reduce((sum, minutes) => sum + (Number(minutes) || 0), 0);
    run.distanceKm = km.reduce((sum, value) => sum + (Number(value) || 0), 0);
    run.standingMinutes = runStanding(times);
    run.turnaroundMinutes = turnaroundAt(route, run.endStopId);
}

/** One block object from an ordered run list. Used when a vehicle's day is split into two buses,
 *  so the tail is a real block with its own totals rather than a bag of runs. */
function blockFromRuns(runs, busId) {
    const list = (Array.isArray(runs) ? runs : []).slice();
    const first = list[0];
    const last = list[list.length - 1];
    return {
        id: '',
        busId: busId || '',
        runs: list,
        startStopId: first.startStopId,
        endStopId: last.endStopId,
        startMinute: first.startMinute,
        endMinute: last.endMinute,
        driveMinutes: list.reduce((sum, run) => sum + (Number(run.driveMinutes) || 0), 0),
        distanceKm: list.reduce((sum, run) => sum + (Number(run.distanceKm) || 0), 0),
        standingMinutes: list.reduce((sum, run) => sum + (Number(run.standingMinutes) || 0)
            + (Number(run.turnaroundMinutes) || 0), 0),
        turnaroundMinutes: Number(last.turnaroundMinutes) || 0,
        spreadMinutes: last.endMinute - first.startMinute,
        blockMinutes: Math.max(0, last.endMinute - first.startMinute)
    };
}

function recomputeBlock(block, route) {
    const runs = block.runs;
    const first = runs[0];
    const last = runs[runs.length - 1];
    block.startStopId = first.startStopId;
    block.startMinute = first.startMinute;
    block.endStopId = last.endStopId;
    block.endMinute = last.endMinute;
    block.driveMinutes = runs.reduce((sum, run) => sum + (Number(run.driveMinutes) || 0), 0);
    block.distanceKm = runs.reduce((sum, run) => sum + (Number(run.distanceKm) || 0), 0);
    block.turnaroundMinutes = Number(last.turnaroundMinutes) || 0;
    block.standingMinutes = runs.reduce((sum, run) => sum + (Number(run.standingMinutes) || 0)
        + (Number(run.turnaroundMinutes) || 0), 0);
    block.spreadMinutes = block.endMinute - block.startMinute;
    block.blockMinutes = Math.max(0, block.spreadMinutes);
}

let garageSequence = 0;

/**
 * One DEADHEAD run: the bus travels along the loop from one stop index to another with no passengers
 * and no timetable slot, so a block can begin at S and finish at E without a passenger leg being cut.
 *
 * Forward only, along the stop list (wrapping at its duplicated last stop), because that is the
 * direction the route's own link times describe. Returns null when the walk is not possible (an
 * open route whose target lies behind the start), and the caller then keeps the old trim.
 */
function garageRun(route, profile, refs, fromIndex, toIndex, tag) {
    if (!Array.isArray(refs) || refs.length < 3 || fromIndex == null || toIndex == null) return null;
    if (!(fromIndex >= 0) || !(toIndex >= 0)) return null;
    const linkCount = refs.length - 1;
    const closed = String(refs[0].id) === String(refs[refs.length - 1].id);
    const target = Number(toIndex) >= linkCount ? 0 : Number(toIndex);
    let i = Number(fromIndex) >= linkCount ? 0 : Number(fromIndex);
    if (!closed && target <= i) return null;
    const times = [{ index: i, stopId: refs[i].id, arriveMinute: 0, dwellMin: 0, departMinute: 0 }];
    const legMinutes = [];
    const legKm = [];
    let minute = 0;
    let guard = 0;
    while (i !== target && guard++ < linkCount) {
        const link = profile && Array.isArray(profile.links) ? profile.links[i % linkCount] : null;
        const minutes = Number(link && link.minutes) || 0;
        const km = Number(link && link.km) || 0;
        legMinutes.push(minutes);
        legKm.push(km);
        minute += minutes;
        i = (i + 1) % linkCount;
        times.push({ index: i, stopId: refs[i].id, arriveMinute: minute, dwellMin: 0, departMinute: minute });
    }
    if (!legMinutes.length || i !== target) return null;
    return {
        id: `G${++garageSequence}`,
        // A garage run carries nobody and serves no stop: it is the bus going to and from the depot.
        garage: true,
        garageTag: tag,
        tripIndex: null,
        startStopId: times[0].stopId,
        endStopId: times[times.length - 1].stopId,
        startMinute: times[0].departMinute,
        endMinute: times[times.length - 1].arriveMinute,
        driveMinutes: legMinutes.reduce((sum, value) => sum + value, 0),
        distanceKm: legKm.reduce((sum, value) => sum + value, 0),
        standingMinutes: 0,
        turnaroundMinutes: turnaroundAt(route, times[times.length - 1].stopId),
        stopTimes: times,
        legMinutes,
        legKm
    };
}

function refIndexOf(refs, stopId) {
    if (stopId == null || !Array.isArray(refs)) return -1;
    return refs.findIndex(ref => String(ref && ref.id) === String(stopId));
}

/**
 * The first run of a block that passes one of `indices`, and where in that run it happens.
 *
 * `times[i].index` is the stop's place in the route's own list, so a route that lists its terminus
 * twice (a bidirectional route typed as a loop) is answered by index, not by stop id.
 */
function firstBoundaryCrossing(runs, indices) {
    for (let r = 0; r < runs.length; r++) {
        const times = Array.isArray(runs[r] && runs[r].stopTimes) ? runs[r].stopTimes : [];
        for (let i = 0; i < times.length - 1; i++) {
            if (indices.has(times[i].index)) return { run: r, at: i };
        }
    }
    return null;
}

/**
 * The last run that passes one of `indices` after the bus has begun its day, and where.
 *
 * The `afterMinute` guard stops an ending mark being cut back to (or before) the starting mark,
 * which would turn E into a zero-minute run.
 */
function lastBoundaryCrossing(runs, indices, afterMinute) {
    for (let r = runs.length - 1; r >= 0; r--) {
        const times = Array.isArray(runs[r] && runs[r].stopTimes) ? runs[r].stopTimes : [];
        for (let i = times.length - 1; i > 0; i--) {
            if (!indices.has(times[i].index)) continue;
            if ((Number(times[i].arriveMinute) || 0) <= afterMinute) continue;
            return { run: r, at: i };
        }
    }
    return null;
}

/**
 * Apply the route's declared starting/ending boundaries to an assembled generated block.
 *
 * A boundary belongs to the bus's DAY, so it must not delete work the fleet dealt to that bus. The
 * head either trims the block's OWN first run at S (nothing is lost but the part before the mark) or,
 * when whole legs sit before S, sends a GARAGE RUN from S to the first departure so every leg is
 * driven whole. The tail finishes the block's legs and drives home to E when it still reaches E inside
 * the service end; only what cannot fit is cut at the ending mark.
 *
 * A block that cannot be walked round from S (an open route, or no S/E in its stop list) keeps the
 * plain trim, so no block ever begins in the middle of the route.
 */
export function applyGeneratedBlockBoundaries(blocks, route, options = {}) {
    const starts = boundaryIndexSet(route, 'startBoundaries');
    const ends = boundaryIndexSet(route, 'endBoundaries');
    // With no explicit endBoundaries the route's own end stops are the endings.
    const endIndices = ends.size ? ends : new Set(
        (Array.isArray(route && route.stopRefs) ? route.stopRefs : [])
            .filter(ref => ref && ref.isEndStop && ref.id).map(ref => String(ref.id))
    );
    if (!starts.size && !endIndices.size) return blocks;

    const refs = Array.isArray(route && route.stopRefs) ? route.stopRefs : [];
    const sAt = refIndexOf(refs, primaryStartBoundary(route));
    const eAt = refIndexOf(refs, primaryEndBoundary(route));
    const serviceEnd = options && options.latestEndMinute != null && Number.isFinite(Number(options.latestEndMinute))
        ? Number(options.latestEndMinute)
        : null;
    const canDeadhead = refs.length > 2 && sAt >= 0 && eAt >= 0;
    let profile = null;
    const deadhead = (from, to, tag) => {
        if (!canDeadhead || !(from >= 0) || !(to >= 0)) return null;
        if (profile == null) profile = buildRouteProfile(route);
        return garageRun(route, profile, refs, from, to, tag);
    };

    for (const block of blocks) {
        const original = block.runs.slice();

        // ── HEAD: the bus leaves the depot at S ────────────────────────────────────────────────
        // A crossing inside the block's own first run costs only the part before S, so that run is
        // trimmed. A crossing further in means whole legs sit before S; the bus deadheads to the start
        // of the first one instead, because slicing them off is how a three-trip block became a
        // two-trip one with two half-legs and two half-driven departures (Route 39, 2026-12-07).
        const head = starts.size ? firstBoundaryCrossing(block.runs, starts) : null;
        if (head && head.run > 0) {
            const first = block.runs[0];
            const pull = deadhead(sAt, refIndexOf(refs, first.startStopId), 'pull-out');
            if (pull) {
                shiftRunLater(pull, (Number(first.startMinute) || 0) - pull.endMinute);
                block.runs.unshift(pull);
                block.startStopId = pull.startStopId;
                block.startMinute = pull.startMinute;
            } else {
                block.runs = block.runs.slice(head.run);
                if (head.at > 0) trimRunStart(block.runs[0], head.at);
            }
        } else if (head && head.at > 0) {
            // S IS A MID-ROUTE LAUNCH POINT (owner, 2026-12-09). A start boundary is the stop nearest
            // the garage, so a bus's shift can begin there: a run that would leave its previous stop
            // at 04:42 reaches S at 05:00, and those 18 minutes are not passenger service. The run is
            // trimmed forward to S, which drops only that part — every stop time the plan gave a rider
            // stays as it was. This is deliberate: several S marks let the blocks of one wave launch at
            // the same clock minute at DIFFERENT stops, so their far-end departures differ too.
            trimRunStart(block.runs[head.run], head.at);
        }

        // ── TAIL: the bus reaches E ────────────────────────────────────────────────────────────
        const tail = endIndices.size
            ? lastBoundaryCrossing(block.runs, endIndices, Number(block.startMinute) || 0)
            : null;
        let tailPlaced = false;
        if (tail && tail.run < block.runs.length - 1) {
            const crossingRun = block.runs[tail.run];
            if (tail.at >= (crossingRun.stopTimes ? crossingRun.stopTimes.length - 1 : 0)) {
                // The crossing run ENDS at E: the day reached E cleanly at a run boundary, and the
                // legs after it are whole dealt legs starting at E — a wave finishing its last leg at
                // the far terminus. Slicing them off here made the answer depend on the ORDER the
                // passes ran in: where the service-end trim popped the late return first (the plain
                // path), the finishing leg survived; where boundaries ran again after that trim (the
                // shift-cut path), it was sliced away with the runs behind it. Route 39 lost four
                // evening departures that way (146 runs in the checks, 142 in the panels). Keep the
                // legs; the service-end trim still bounds the service itself.
                tailPlaced = true;
            } else {
                // Ending on E here would delete whole legs. Finish them and drive home instead, provided
                // the bus still gets back inside the service end: that end bounds SERVICE, but a day that
                // runs well past the requested finish is not an answer either.
                const lastRun = block.runs[block.runs.length - 1];
                const lastAt = refIndexOf(refs, lastRun.endStopId);
                const closesLoop = lastAt === 0 || lastAt === refs.length - 1;
                const home = closesLoop ? deadhead(lastAt, eAt, 'pull-in') : null;
                const homeEnd = home ? (Number(lastRun.endMinute) || 0) + home.driveMinutes : Infinity;
                if (home && homeEnd <= (serviceEnd == null ? Infinity : serviceEnd) + 1e-9) {
                    shiftRunLater(home, (Number(lastRun.endMinute) || 0) - home.startMinute);
                    block.runs.push(home);
                    tailPlaced = true;
                }
            }
        }
        if (!tailPlaced && tail) {
            block.runs = block.runs.slice(0, tail.run + 1);
            const cutRun = block.runs[tail.run];
            if (tail.at < cutRun.stopTimes.length - 1) trimRunEnd(cutRun, tail.at, route);
            tailPlaced = true;
        }
        if (!tailPlaced && block.runs.length) {
            // No run of this block crosses E at all: drive home from where it finishes.
            const lastRun = block.runs[block.runs.length - 1];
            const home = deadhead(refIndexOf(refs, lastRun.endStopId), eAt, 'pull-in');
            if (home) {
                shiftRunLater(home, (Number(lastRun.endMinute) || 0) - home.startMinute);
                block.runs.push(home);
            }
        }

        if (!block.runs.length) block.runs = original;
        recomputeBlock(block, route);
    }
    return blocks;
}

// ── Duties ───────────────────────────────────────────────────────

function reliefNote(limits, label = (id) => id) {
    if (!limits.reliefStops.length) {
        return 'no relief point has been declared (rules.reliefStops is empty)';
    }
    return `the relief points are ${limits.reliefStops.map(id => label(id)).join(', ')}`;
}

function isReliefStop(stopId, limits) {
    return Boolean(stopId) && limits.reliefStops.includes(stopId);
}

/**
 * The driving inside one piece, split at the stands the bus actually makes.
 *
 * Every stop with a non-zero dwell is a stand: the bus is on the stand, so the max-driving stretch is
 * back to zero there. That is why a run is NOT one stretch of driving just because it is one part —
 * an A–B–C–B–A run that waits at C stands at C, and the longest stretch is the 20 minutes on
 * either side of it, not the 40 in total. The SHIFT judgement does not use this figure: it walks
 * `timeline`, where a stand shorter than CONTINUOUS_RESET_MIN leaves the continuous clock running.
 */
function driveStretches(run, fromIndex, toIndex) {
    const times = Array.isArray(run && run.stopTimes) ? run.stopTimes : [];
    const legs = Array.isArray(run && run.legMinutes) ? run.legMinutes : [];
    const last = Math.min(Number.isFinite(toIndex) ? toIndex : times.length - 1, times.length - 1);
    let stretch = 0;
    let longestDrive = 0;
    for (let i = Math.max(0, fromIndex); i < last; i++) {
        const leg = Number(legs[i]) || 0;
        stretch += leg;
        longestDrive = Math.max(longestDrive, stretch);
        const next = times[i + 1];
        const dwell = Number(next && next.dwellMin) || 0;
        // A stand ends the max-driving stretch, however short it is.
        if (dwell > 0) stretch = 0;
    }
    return { longestDrive };
}

/**
 * One contiguous piece of a run, timed from the run's own stop list.
 *
 * A whole run is the normal case. A piece exists because R12 lets a block START or FINISH at any
 * stop of the route, so a driver change can be placed between two stops of a run: the driver who
 * arrives there ends, the one who takes over starts, and the run is not cut out of the timetable —
 * the bus keeps its own clock.
 */
function partOf(run, fromIndex, toIndex, options = {}) {
    const times = Array.isArray(run && run.stopTimes) ? run.stopTimes : [];
    if (!times.length) {
        // A caller-supplied run with no timeline (a check, or an older caller): one stretch.
        const driveMinutes = Number(run.driveMinutes) || 0;
        return {
            id: run.id,
            runId: run.id,
            fromIndex: 0,
            toIndex: 0,
            fromStopId: run.startStopId,
            toStopId: run.endStopId,
            startMinute: run.startMinute,
            endMinute: run.endMinute,
            driveMinutes,
            longestDriveMin: driveMinutes,
            standBeforeMin: 0,
            timeline: [{ type: 'drive', minutes: driveMinutes, atMinute: run.startMinute, stopId: run.startStopId, toStopId: run.endStopId }]
        };
    }
    const from = times[fromIndex] || times[0];
    const to = times[toIndex] || times[times.length - 1];
    // A whole run starts at its DEPARTURE minute. `times[0].arriveMinute` is the arrival before the
    // turnaround dwell, so using it would hide that stand from the shift clock and from any change
    // there. A piece cut inside a run still starts at the arrival, with `standBeforeMin` carrying the
    // dwell during which the driver changes.
    const startsAfterStand = fromIndex > 0 && options.afterStand === true;
    const startMinute = fromIndex === 0 && Number.isFinite(Number(run.startMinute))
        ? Number(run.startMinute)
        : startsAfterStand
            ? (Number.isFinite(Number(from.departMinute))
                ? Number(from.departMinute)
                : Number(from.arriveMinute) + (Number(from.dwellMin) || 0))
            : from.arriveMinute;
    const legs = Array.isArray(run.legMinutes) ? run.legMinutes : [];
    let driveMinutes = 0;
    for (let i = fromIndex; i < toIndex; i++) driveMinutes += Number(legs[i]) || 0;
    const stretches = driveStretches(run, fromIndex, toIndex);
    // The piece as a sequence of drive/stand events, which is what the shift clock is judged on.
    // A stand at the piece's LAST stop is the turnaround that follows it, not part of it (endMinute
    // excludes it, exactly as the run model does), so it is not added here: the next part, or the
    // next block of the same bus, owns it.
    const timeline = [];
    for (let i = fromIndex; i < toIndex; i++) {
        const stop = times[i];
        const nextStop = times[i + 1];
        if (!stop || !nextStop) break;
        const leg = Number(legs[i]) || 0;
        timeline.push({ type: 'drive', minutes: leg, atMinute: i === fromIndex ? startMinute : stop.arriveMinute, stopId: stop.stopId, toStopId: nextStop.stopId });
        const dwell = Number(nextStop.dwellMin) || 0;
        if (i + 1 < toIndex && dwell > 0) {
            timeline.push({ type: 'stand', minutes: dwell, atMinute: nextStop.arriveMinute, stopId: nextStop.stopId });
        }
    }
    return {
        id: run.id,
        runId: run.id,
        fromIndex,
        toIndex,
        fromStopId: from.stopId,
        toStopId: to.stopId,
        startMinute,
        endMinute: to.arriveMinute,
        driveMinutes,
        // The old per-piece audit figures stay (other callers and the old checks read them); the
        // shift judgement below uses `timeline`, not these, because it needs the stands themselves.
        longestDriveMin: stretches.longestDrive,
        // The bus's own stand at the stop this piece starts from, when the piece starts INSIDE a
        // run. A handover there happens during that stand, not after a run boundary.
        standBeforeMin: fromIndex > 0 && !startsAfterStand ? (Number(from.dwellMin) || 0) : 0,
        // The stand is at the ARRIVAL, even when the piece itself starts after it (a mid-route
        // rest: the first part ends at the arrival and the second leaves after the rest).
        restAtMinute: fromIndex > 0 ? from.arriveMinute : null,
        // Yellow is a CUT, not a shape: a part is shortened only when the run under it was cut at a
        // boundary (or when the run is a peak short turn / a hand-written partial run). A generated
        // leg of a loop that starts at an end stop is a whole run and keeps its leg colour.
        startTrimmed: fromIndex === 0 && run.startTrimmed === true,
        endTrimmed: toIndex === times.length - 1 && run.endTrimmed === true,
        shortTurn: run.shortTurn === true,
        partial: run.partial === true,
        timeline
    };
}

/**
 * A block's runs as timed pieces, cut where a driver could actually change.
 *
 * A run is one piece unless the timetable stands the bus long enough at a designated relief stop
 * INSIDE the run: then the run is cut there, because that is the far terminus of a loop and the
 * place a driver really does hand over. The cut costs nothing - the stand is already in the
 * timetable - so a run with no such stop stays one piece.
 */
function blockPieces(block, limits) {
    const pieces = [];
    for (const run of block.runs) {
        const times = Array.isArray(run && run.stopTimes) ? run.stopTimes : [];
        const last = times.length ? times.length - 1 : 0;
        const cuts = [];
        if (limits && last > 0) {
            for (let i = 1; i < last; i++) {
                const stop = times[i] || {};
                const dwell = Number(stop.dwellMin) || 0;
                if (dwell > 0 && isReliefStop(stop.stopId, limits)
                    && Math.round(dwell * 60) >= Math.round(limits.lunchMinMin * 60)) {
                    cuts.push(i);
                }
            }
        }
        let from = 0;
        for (const cut of cuts) {
            pieces.push(partOf(run, from, cut));
            from = cut;
        }
        pieces.push(partOf(run, from, last));
    }
    return pieces;
}

/** The stand before a piece: the gap since the previous piece, plus a stand inside the same run. */
function pieceRest(pieces, index) {
    if (index <= 0) return 0;
    return Math.max(0, pieces[index].startMinute - pieces[index - 1].endMinute)
        + (Number(pieces[index].standBeforeMin) || 0);
}

function runStartIndex(run) {
    const times = Array.isArray(run && run.stopTimes) ? run.stopTimes : [];
    return times.length ? Number(times[0].index) : NaN;
}
function runEndIndex(run) {
    const times = Array.isArray(run && run.stopTimes) ? run.stopTimes : [];
    return times.length ? Number(times[times.length - 1].index) : NaN;
}

/**
 * Cut positions that make a real VEHICLE boundary: the new bus starts at a declared starting
 * boundary and the old bus finishes at a declared ending boundary. A block split anywhere else
 * makes a duty begin at an ordinary end stop, which is the mechanic the owner rejected. Returns
 * null when the route declares no boundaries (nothing to align to), or an array of run indices.
 */
function boundaryCutCandidates(runs, route) {
    const starts = boundaryIndexSet(route, 'startBoundaries');
    const ends = boundaryIndexSet(route, 'endBoundaries');
    if (!starts.size && !ends.size) return null;
    const out = [];
    for (let i = 2; i <= runs.length - 2; i++) {
        if (starts.size && !starts.has(runStartIndex(runs[i]))) continue;
        if (ends.size && !ends.has(runEndIndex(runs[i - 1]))) continue;
        out.push(i);
    }
    return out;
}

/** Nearest legal vehicle boundary to a proposed cut. `after` is used when the cut is driven by
 *  the service end (take the next boundary); the default is the latest boundary at or before it. */
function nearestBoundaryCut(runs, around, route, prefer = 'before') {
    const candidates = boundaryCutCandidates(runs, route);
    if (candidates === null) return around;
    if (!candidates.length) return null;
    if (prefer === 'after') {
        for (const index of candidates) if (index >= around) return index;
        return candidates[candidates.length - 1];
    }
    let chosen = null;
    for (const index of candidates) if (index <= around) chosen = index;
    return chosen == null ? candidates[0] : chosen;
}

/**
 * Split a generated block into separate VEHICLES when one driver cannot do its day and no designated
 * relief stop can host the change.
 *
 * The owner's rule (2026-02-24): one block is one vehicle. Handing the same bus to a second driver is
 * only legal at a nominated relief stop with a stand long enough to be a change; when there is no such
 * point the day must become two blocks and two buses. The split happens at the first run the first
 * driver may not take, so the head is inside the shift and daily-driving limits and the tail starts at
 * that run's stop. The tail is a real block with its own busId, not a duty on the same bus.
 *
 * A full timetable is the planner's own text: it is judged, never re-partitioned here.
 */
export function splitBlocksForRelief(blocks, rules = {}, options = {}) {
    const limits = normalizeRules(rules);
    const list = (Array.isArray(blocks) ? blocks : []).filter(block => block && Array.isArray(block.runs) && block.runs.length);
    const mode = options.serviceMode;
    const generated = mode !== 'timetable';
    const mealAware = options.mealAware === true;
    // A split creates a NEW vehicle, so its day must begin at a declared start boundary and the
    // previous vehicle's day must end at an ending boundary. Cutting at the first over-long run
    // would otherwise start the tail at whatever end stop that run leaves from - visibly a duty
    // beginning mid-route. Boundary marks belong to the vehicle's day, not to each run.
    const route = options.route || null;
    // A REST stop is not a handover point, but it IS a place the same driver can pause. Cutting a
    // run there lets this fit check exclude the rest from the shift clock instead of counting it as
    // work and buying a second bus the owner does not need. `hosted` below still tests only the
    // designated relief list, so a rest-only stand never authorises a second driver.
    const cutLimits = options.cutStops && options.cutStops.length
        ? { ...limits, reliefStops: options.cutStops }
        : limits;
    if (!generated) return { blocks: list, notes: [], splits: 0 };
    // Basic has an exact fleet: the planner puts N vehicles on the route and works around that
    // number. A split here would add an (N+1)th bus behind the planner's back, so Basic reports the
    // constraint instead and leaves the block whole.
    if (options.allowSplits === false) return { blocks: list, notes: [], splits: 0 };
    const seconds = (minutes) => Math.round((Number(minutes) || 0) * 60);
    const stopLabel = typeof options.stopLabel === 'function' ? options.stopLabel : (id) => id;
    const out = [];
    const splitHeads = [];
    for (const block of list) {
        const bounded = boundaryCutCandidates(block.runs, route) !== null;
        let rest = block.runs.slice();
        let guard = 0;
        while (rest.length && guard++ < 1000) {
            const segment = blockFromRuns(rest, block.busId);
            const pieces = blockPieces(segment, cutLimits);
            let drive = 0;
            let work = 0;
            let meals = 0;
            let clock = 0;
            let end = 0;
            while (end < pieces.length) {
                const piece = pieces[end];
                const gap = end > 0 ? Math.max(0, Number(piece.startMinute) - Number(pieces[end - 1].endMinute)) : 0;
                const nextDrive = drive + (Number(piece.driveMinutes) || 0);
                const nextWork = work + (piece.timeline || []).reduce((sum, event) => sum + (Number(event.minutes) || 0), 0)
                    + (seconds(gap) > seconds(CONTINUOUS_RESET_MIN) ? 0 : gap);
                let nextMeals = meals + (seconds(gap) >= seconds(limits.lunchMinMin) ? 1 : 0);
                let nextClock = seconds(gap) >= seconds(CONTINUOUS_RESET_MIN) ? 0 : clock;
                let badClock = false;
                for (const event of piece.timeline || []) {
                    if (event.type === 'drive') {
                        nextClock += Number(event.minutes) || 0;
                        if (seconds(nextClock) > seconds(limits.maxContinuousDrivingMin + limits.shiftToleranceMin)) badClock = true;
                    } else if (event.type === 'stand'
                        && seconds(event.minutes) >= seconds(CONTINUOUS_RESET_MIN)) {
                        nextClock = 0;
                        if (seconds(event.minutes) >= seconds(limits.lunchMinMin)) nextMeals += 1;
                    }
                }
                const measured = mealAware ? nextWork : piece.endMinute - pieces[0].startMinute;
                if (end > 0 && (seconds(measured) > seconds(limits.maxShiftMin)
                    || seconds(nextDrive) > seconds(limits.maxDailyDrivingMin)
                    || (mealAware && (badClock
                        || lunchesForSpan(nextWork, limits) > nextMeals)))) break;
                drive = nextDrive;
                work = nextWork;
                meals = nextMeals;
                clock = nextClock;
                end++;
            }
            if (end >= pieces.length) {
                out.push(segment);
                break;
            }
            // A change at any point before the overrun would be legal? Then leave the block whole:
            // buildDuties() will split the same bus at that relief stop, which is exactly the owner's
            // other legal case.
            let hosted = false;
            for (let b = end; b > 0; b--) {
                if (isReliefStop(pieces[b].fromStopId, limits)
                    && seconds(pieceRest(pieces, b)) >= seconds(limits.lunchMinMin)) {
                    hosted = true;
                    break;
                }
            }
            if (hosted) {
                out.push(segment);
                break;
            }
            const cutRunId = pieces[end].runId;
            let cutAt = segment.runs.findIndex(run => run.id === cutRunId);
            // A piece boundary inside one run can only be a relief stand, which would have been
            // hosted above. If it is not, the block cannot be cut safely; leave it for the report.
            if (cutAt <= 0) {
                out.push(segment);
                break;
            }
            // A cut at the last run leaves a one-run tail, which is not a driver's day. Move the cut
            // back to the last boundary that still leaves at least two runs on each side; the head
            // must still fit the shift and daily-driving limits. If it cannot, keep the legal cut.
            if (bounded) {
                // Only a cut where the new bus can leave S and the old bus can reach E is a real
                // vehicle boundary. Prefer the latest such cut at or before the overrun, so the
                // head keeps as much legal work as possible and the tail is not needlessly long.
                const aligned = nearestBoundaryCut(segment.runs, cutAt, route, 'before');
                if (aligned == null) {
                    out.push(segment);
                    break;
                }
                cutAt = aligned;
            }
            if (!bounded && segment.runs.length >= 4) {
                const safeCut = Math.max(2, Math.min(cutAt, segment.runs.length - 2));
                if (safeCut !== cutAt) {
                    const candidate = blockFromRuns(segment.runs.slice(0, safeCut), block.busId);
                    let fits = seconds(candidate.endMinute - candidate.startMinute) <= seconds(limits.maxShiftMin)
                        && seconds(candidate.driveMinutes) <= seconds(limits.maxDailyDrivingMin);
                    if (fits && mealAware) {
                        // Moving the cut BACK to avoid a one-run tail is only safe if the shorter head
                        // is still one driver's legal day. Two 160-min runs with no lunch stand are
                        // not, even though their 330-min span is under the shift ceiling.
                        const candidatePieces = blockPieces(candidate, cutLimits);
                        let worked = 0;
                        let stands = 0;
                        for (let i = 0; i < candidatePieces.length; i++) {
                            const piece = candidatePieces[i];
                            const gap = i > 0 ? Math.max(0, Number(piece.startMinute) - Number(candidatePieces[i - 1].endMinute)) : 0;
                            worked += (piece.timeline || []).reduce((sum, event) => sum + (Number(event.minutes) || 0), 0)
                                + (seconds(gap) > seconds(CONTINUOUS_RESET_MIN) ? 0 : gap);
                            stands += seconds(gap) >= seconds(limits.lunchMinMin) ? 1 : 0;
                            for (const event of piece.timeline || []) {
                                if (event.type === 'stand'
                                    && seconds(event.minutes) >= seconds(limits.lunchMinMin)) stands += 1;
                            }
                            if (seconds(worked) > seconds(limits.maxShiftMin)
                                || lunchesForSpan(worked, limits) > stands) {
                                fits = false;
                                break;
                            }
                        }
                    }
                    if (fits) cutAt = safeCut;
                }
            }
            const head = blockFromRuns(segment.runs.slice(0, cutAt), block.busId);
            out.push(head);
            splitHeads.push({ head, stopId: segment.runs[cutAt].startStopId });
            rest = segment.runs.slice(cutAt);
        }
    }
    if (!splitHeads.length) return { blocks: list, notes: [], splits: 0 };
    // B/V numbers stay dense and chronological after a split. They are assigned here, before any duty
    // is built, so every duty's block and bus id names a block that exists.
    out.sort((a, b) => runOrder(a.runs[0], b.runs[0]));
    out.forEach((block, index) => {
        block.id = 'B' + (index + 1);
        block.busId = 'V' + (index + 1);
    });
    const notes = splitHeads.map(({ head, stopId }) => {
        const at = out.indexOf(head);
        const next = at >= 0 ? out[at + 1] : null;
        return 'a vehicle day needs more than one driver, but no designated relief stop can host a '
            + 'driver change at or before ' + stopLabel(stopId) + ', so it is split into '
            + head.id + (next ? ' and ' + next.id : '') + ' at ' + stopLabel(stopId)
            + '; one block is one vehicle, so a second bus works the tail.';
    });
    return { blocks: out, notes, splits: splitHeads.length };
}

/**
 * A generated block may not END after the service's upper span. Meals are what push it: a block
 * that starts in the afternoon and runs to the last departure can gain 45 or 90 min of stand and
 * finish after midnight for a route whose service says 23:00. Splitting the tail into its own
 * short block BEFORE the meal planner runs keeps the last arrival inside the window, and because
 * the tail is under the lunch threshold it owes no meal of its own. Every piece keeps at least two
 * runs; a one-run tail is never invented.
 */
function splitBlocksForServiceEnd(blocks, limits, latestEndMinute, route) {
    const endLimit = Number(latestEndMinute);
    if (!Number.isFinite(endLimit)) return { blocks: Array.isArray(blocks) ? blocks : [], splits: 0, notes: [] };
    const maxMealFreeSpan = Number(limits.lunchThresholdMin) || 240;
    const mealStand = Math.max(Number(limits.lunchMinMin) || 0, Number(limits.specialBreakMin) || 0);
    const out = [];
    const notes = [];
    let splits = 0;
    for (const block of Array.isArray(blocks) ? blocks : []) {
        const span = block.endMinute - block.startMinute;
        const projectedMeal = lunchesForSpan(span, limits) * mealStand;
        if (block.endMinute + projectedMeal <= endLimit + 1e-9 || block.runs.length < 4) {
            out.push(block);
            continue;
        }
        let cutAt = null;
        for (let cut = 1; cut <= block.runs.length - 2; cut++) {
            if (block.runs[cut].startMinute >= endLimit - maxMealFreeSpan) { cutAt = cut; break; }
        }
        if (cutAt == null) {
            out.push(block);
            continue;
        }
        // The late tail is a second vehicle, so its first run must also leave a starting boundary.
        // If no such cut exists, keep the block whole and let the report name the overrun rather
        // than print a duty that begins in the middle of the route.
        const aligned = nearestBoundaryCut(block.runs, cutAt, route, 'after');
        if (aligned == null) {
            out.push(block);
            continue;
        }
        cutAt = aligned;
        out.push(blockFromRuns(block.runs.slice(0, cutAt), block.busId));
        out.push(blockFromRuns(block.runs.slice(cutAt), block.busId));
        splits++;
        notes.push('a vehicle day ran past the service window, so its late tail became its own bus: '
            + 'the last arrival stays inside the hours the planner set, and one block is one vehicle.');
    }
    if (splits) {
        out.sort((a, b) => runOrder(a.runs[0], b.runs[0]));
        out.forEach((block, index) => {
            block.id = 'B' + (index + 1);
            block.busId = 'V' + (index + 1);
        });
    }
    return { blocks: out, splits, notes };
}

/**
 * A block that owes TWO lunches but has only ONE end stop inside its day can never be made legal by
 * moving a departure: a second lunch must sit at a different stand. The only legal answer under the
 * owner's one-block-one-vehicle rule is a second bus, so the block is split at the last end-stop
 * boundary whose head still needs only one lunch (at or before the second-lunch threshold). The tail
 * is re-planned on the next pass. Returns the input untouched when no split is needed or no boundary
 * can carry it.
 */
// A generated departure that cannot finish inside the service window after the lunch moves have
// been placed is not invented: it is removed together with the leg that would leave the bus at an
// internal end stop. The loop always ends at a declared ENDING boundary, so a block never finishes
// mid-route, and a block left with one run is removed rather than becoming a one-run duty.
function trimBlocksAtServiceEnd(blocks, latestEndMinute, route, options = {}) {
    const endLimit = Number(latestEndMinute);
    // Basic owns a FIXED fleet: it may not drop a bus because the last E-boundary call lands one
    // minute past the requested end. In that mode the trim stops at the latest end STOP inside the
    // limit and the report names the boundary it could not reach; the block survives with its bus.
    const allowAnyEndStop = options.allowAnyEndStop === true;
    if (!Number.isFinite(endLimit)) return { blocks: Array.isArray(blocks) ? blocks : [], runs: 0, blocksRemoved: 0, notes: [] };
    const endIds = new Set((Array.isArray(route && route.endBoundaries) ? route.endBoundaries : []).map(String));
    if (!endIds.size) {
        const refs = Array.isArray(route && route.stopRefs) ? route.stopRefs : [];
        const last = refs[refs.length - 1];
        if (last && last.id) endIds.add(String(last.id));
    }
    const out = [];
    let runs = 0;
    let blocksRemoved = 0;
    for (const block of Array.isArray(blocks) ? blocks : []) {
        let kept = block.runs.slice();
        const trimming = kept.length > 0 && kept[kept.length - 1].endMinute > endLimit + 1e-9;
        if (!trimming) {
            out.push(block);
            continue;
        }
        while (kept.length) {
            const last = kept[kept.length - 1];
            // A trailing garage run is the bus going home, not a departure. The service end bounds
            // SERVICE, so the deadhead may finish after it; dropping it would leave the block ending
            // at an internal end stop instead of its E boundary.
            if (last.garage) break;
            const wrongEnd = !allowAnyEndStop && endIds.size > 0 && !endIds.has(String(last.endStopId));
            if (last.endMinute <= endLimit + 1e-9 && !wrongEnd) break;
            kept.pop();
            runs++;
        }
        if (kept.length < 2) {
            runs += kept.length;
            blocksRemoved++;
            continue;
        }
        if (kept.length !== block.runs.length) {
            block.runs = kept;
            recomputeBlock(block, route);
        }
        out.push(block);
    }
    const notes = [];
    if (runs) {
        notes.push('a generated run whose arrival would pass the service end after its lunch moves was removed, '
            + 'with the leg that would have left the bus at an internal end stop; a block left with one run was removed too, '
            + 'because one block is one vehicle and a one-run duty is not a shift.');
    }
    return { blocks: out, runs, blocksRemoved, notes };
}
function splitBlocksForLunch(blocks, route, limits) {
    const list = (Array.isArray(blocks) ? blocks : []).filter(block => block && Array.isArray(block.runs) && block.runs.length);
    const endStops = new Set((Array.isArray(route && route.stopRefs) ? route.stopRefs : [])
        .filter(ref => ref && ref.id && ref.isEndStop).map(ref => String(ref.id)));
    if (!endStops.size) return { blocks: list, splits: 0 };
    const out = [];
    let splits = 0;
    for (const block of list) {
        const duration = block.endMinute - block.startMinute;
        if (lunchesForSpan(duration, limits) < 2) { out.push(block); continue; }
        // What the planner ACTUALLY placed is the first authority: two lunches at the same end
        // stop are not two lunches, even if another stand exists elsewhere in the day. When the
        // block carries no such record, fall back to counting usable stands. A loop calls at its
        // start/end boundary between runs, but a 5-minute turn-around is not a meal; a stand counts
        // only when it is long enough to be a lunch after the planner has had its say.
        const plannedStops = Array.isArray(block.lunchStops)
            ? [...new Set(block.lunchStops.filter(Boolean).map(String))]
            : null;
        if (plannedStops && plannedStops.length >= 2) { out.push(block); continue; }
        if (!plannedStops) {
            const internal = new Set();
            for (let i = 1; i < block.runs.length; i++) {
                const standStop = block.runs[i - 1].endStopId;
                if (!endStops.has(String(standStop))) continue;
                const stand = (Number(block.runs[i].startMinute) || 0) - (Number(block.runs[i - 1].endMinute) || 0);
                if (stand >= limits.lunchMinMin) internal.add(String(standStop));
            }
            if (internal.size >= 2) { out.push(block); continue; }
        }
        // The head must still owe at most ONE lunch: its span is measured from the block start to the
        // run that starts the tail, and it may not exceed the second-lunch threshold.
        const ceiling = limits.secondLunchAfterMin + limits.lunchMinMin;
        let cut = -1;
        for (let i = 1; i < block.runs.length; i++) {
            if (block.runs[i].startMinute - block.startMinute <= ceiling) cut = i;
            else break;
        }
        if (cut <= 0 || cut >= block.runs.length) { out.push(block); continue; }
        // Do not manufacture a one-run tail (or head): a short half-loop is not a driver's day. Move
        // the cut inward while keeping the head inside the second-lunch ceiling where possible.
        if (block.runs.length >= 4) {
            const safeCut = Math.max(2, Math.min(cut, block.runs.length - 2));
            if (safeCut !== cut && block.runs[safeCut].startMinute - block.startMinute <= ceiling) cut = safeCut;
            else if (block.runs.length - cut < 2) cut = Math.max(2, block.runs.length - 2);
        }
        // This split also creates a vehicle, not a handover: keep both halves on declared boundaries.
        const aligned = nearestBoundaryCut(block.runs, cut, route, 'before');
        if (aligned == null) { out.push(block); continue; }
        cut = aligned;
        out.push(blockFromRuns(block.runs.slice(0, cut), block.busId));
        out.push(blockFromRuns(block.runs.slice(cut), block.busId));
        splits += 1;
    }
    if (!splits) return { blocks: list, splits: 0 };
    out.sort((a, b) => runOrder(a.runs[0], b.runs[0]));
    out.forEach((block, index) => {
        block.id = 'B' + (index + 1);
        block.busId = 'V' + (index + 1);
    });
    return { blocks: out, splits };
}

/**
 * Blocks -> duties (driver shifts). A BLOCK is one vehicle's day and a DUTY is one driver's shift. With
 * no block cap (schema 21) the two start out as the same object; they separate only when the SHIFT rules
 * forbid one driver doing the whole block, and then a change of bus at a relief stop starts a second duty.
 *
 * Consecutive duties are welded into one shift while:
 *   * joining them would not put a gap longer than `maxRestBetweenPartsMin` (180) in front of a change
 *     of driver/bus - a longer gap there is TWO duties, and the report says so. A gap INSIDE one bus's
 *     day (the same driver resting with the same vehicle, including the hole a shift cut leaves) is a
 *     rest at any length: it is off-duty, so the shift clock does not count it;
 *   * the whole shift stays inside `maxShiftMin` (600, or 720 only with `allow12hUrban`);
 *   * the whole shift stays inside `maxDailyDrivingMin` (540);
 *   * a change of DRIVER happens at a designated RELIEF stop AND the stand at the junction is at least
 *     `lunchMinMin` long. A shorter stand cannot host a change and the refusal names the minutes it is
 *     short. The stand is the timetable's own lunch, special break or rest between parts: a change adds
 *     no minutes of its own, so `handoverMin` is always 0. No relief stop means no change: the block is
 *     split into two vehicles instead.
 *
 * Then the legality judgement, per duty, on a drive/stand timeline: continuous driving (270) resets
 * at any stand or lunch of at least CONTINUOUS_RESET_MIN (10); a shift over `lunchThresholdMin` (240) needs a
 * lunch of `lunchMinMin`-`lunchMaxMin` (30-120) chosen from a stand the timetable gives, and a shift
 * with more than `secondLunchAfterMin` (480) minutes of DRIVING needs a second lunch.
 *
 * Nothing is forced and no minute is invented: when a rule cannot be met the report names the
 * minutes and the stop, and the verdict is not ok.
 *
 * Comparisons are made to the SECOND (Math.round(minutes * 60)), never to a rounded minute: 270.4
 * minutes of continuous driving is over a 270-minute limit even though it prints as 270.
 */
export function buildDuties(blocks, rules = {}, options = {}) {
    const limits = normalizeRules(rules);
    const stopLabel = typeof options.stopLabel === 'function' ? options.stopLabel : (id) => id;
    // A lunch may only sit at a designated REST stop (owner, 2026-12-02). An END stop is where a bus
    // can park and where a short stand or a special break may happen, but it is not necessarily a
    // place with meal accommodation; the rest-stop list is the planner's answer to that, and its
    // default (restStopsInForce) is the route's end stops. A boundary with neither mark is a garage
    // movement, not a turn-around, so it cannot host a meal even when a stand exists there.
    const lunchStops = options.route
        ? new Set(restStopsInForce(options.route, limits, options.routeKey))
        : null;
    // A generated block is bounded by S and E when it is assembled. That is a boundary of the BUS's
    // day, not a licence to change DRIVER: a change still needs a designated relief stop (owner,
    // 2026-02-24). With no such stop the day is split into two vehicles before this function runs.
    const generated = options.route
        ? options.serviceMode !== 'timetable'
        : options.serviceMode === 'headway' || options.serviceMode === 'fleet';
    // THE REST-AWARE PLAN (owner, 2026-02-24). A generated service is planned from its RUNS, not
    // block by block: a driver may work a run of one bus, rest at a rest stop, and continue on the
    // SAME bus. Continuing on ANOTHER bus is a driver RELIEF: it additionally needs a designated
    // relief stop and a stand at least `lunchMinMin` long. That is what lets the engine prefer a
    // daytime rest over inventing a short evening shift, and it is why one block can stay one
    // vehicle while its driver changes.
    const restStopSet = new Set(restStopsInForce(options.route, limits, options.routeKey));
    const optimizeRest = generated && options.optimizeRest !== false && restStopSet.size > 0;
    const list = (Array.isArray(blocks) ? blocks : [])
        .filter(block => block && Array.isArray(block.runs) && block.runs.length)
        .slice()
        .sort((a, b) => (Number(a.startMinute) - Number(b.startMinute)) || compareIds(a.id, b.id));

    const duties = [];
    const violations = [];
    const exceptions = [];
    const notes = [];
    let sequence = 0;

    const seconds = (minutes) => Math.round((Number(minutes) || 0) * 60);
    const exceeds = (value, limit) => seconds(value) > seconds(limit);
    // ONE GAP REST PER SHIFT (owner, 2026-12-05). A stand longer than a lunch is the rest between
    // the parts of a split shift, and a split shift takes only ONE of those - no longer than
    // `maxRestBetweenPartsMin` (three hours). A second long gap is another driver's day, not one
    // shift; counting it here is what keeps two purple 'gap rest' stands out of one duty.
    const gapRestCount = (duty, extraMinutes = 0) => {
        let count = 0;
        for (const rest of (duty && duty.rests) || []) {
            if (seconds(rest.minutes) > seconds(limits.lunchMaxMin)) count += 1;
        }
        if (seconds(extraMinutes) > seconds(limits.lunchMaxMin)) count += 1;
        return count;
    };
    const mins = (value) => {
        const n = Math.round((Number(value) || 0) * 10) / 10;
        return Number.isInteger(n) ? String(n) : n.toFixed(1);
    };

    function newDuty(block) {
        const duty = {
            id: 'D' + (++sequence),
            block: block.id,
            blockIds: [block.id],
            busIds: block.busId ? [block.busId] : [],
            spans: [],
            split: false,
            gapMin: 0,
            restMin: 0,
            restBetweenPartsMin: 0,
            rests: [],
            parts: [],
            timeline: [],
            runIds: [],
            breaks: [],
            lunches: [],
            lunchRequired: 0,
            lunchMinutes: 0,
            lunchOwed: false,
            breakMinutes: 0,
            breakOwed: false,
            forcedWaitMin: 0,
            forcedStands: 0,
            handover: null,
            handoverMin: 0,
            drivingMin: 0,
            standingMinutes: 0,
            blockMinutes: 0,
            dutyMinutes: 0,
            spanMin: 0,
            spreadMin: 0,
            paidMin: 0,
            continuousMin: 0,
            longestContinuousMin: 0,
            longestWithoutBreakMin: 0,
            longestStintMin: 0,
            startMinute: 0,
            endMinute: 0,
            startStopId: '',
            endStopId: ''
        };
        duties.push(duty);
        return duty;
    }

    function absorb(duty, block, piece, restMinutes) {
        if (!duty.parts.length) {
            duty.startMinute = piece.startMinute;
            duty.startStopId = piece.fromStopId;
        } else {
            const rest = Math.max(0, Number(restMinutes) || 0);
            const restAt = piece.restAtMinute != null ? piece.restAtMinute : piece.startMinute;
            duty.rests.push({ atMinute: restAt, afterStopId: duty.endStopId, minutes: rest });
            duty.timeline.push({ type: 'stand', minutes: rest, atMinute: restAt, stopId: piece.fromStopId, betweenParts: true });
            duty.standingMinutes += rest;
        }
        duty.parts.push(piece);
        for (const event of piece.timeline || []) duty.timeline.push(event);
        if (!duty.runIds.includes(piece.runId)) duty.runIds.push(piece.runId);
        if (!duty.blockIds.includes(block.id)) duty.blockIds.push(block.id);
        if (block.busId && !duty.busIds.includes(block.busId)) duty.busIds.push(block.busId);
        let span = duty.spans.find(entry => entry.blockId === block.id);
        if (!span) {
            span = { blockId: block.id, start: piece.startMinute, end: piece.endMinute };
            duty.spans.push(span);
        } else {
            span.end = piece.endMinute;
        }
        duty.drivingMin += piece.driveMinutes;
        duty.endMinute = piece.endMinute;
        duty.endStopId = piece.toStopId;
        return duty;
    }

    // 1a. REST-AWARE DUTY PLAN. The old pass below starts from one block and only ever welds
    //     ADJACENT duties, so a daytime gap with a short duty in between was invisible and the
    //     evening always became a new short shift. This pass plans from the runs themselves: a
    //     driver may take any run that starts where the previous one ended, after a rest of up to
    //     maxRestBetweenPartsMin at a rest stop. Staying on the same bus is a rest; moving to another
    //     bus is a relief and needs a designated relief stop and a lunch-length stand. Rest is
    //     off-duty time; the shift clock counts the parts and the ordinary stands, not the rest.
    if (optimizeRest) {
        const rows = [];
        for (const block of list) {
            for (const run of block.runs) {
                const times = Array.isArray(run.stopTimes) ? run.stopTimes : [];
                const last = times.length ? times.length - 1 : 0;
                // A MID-ROUTE REST STOP CUTS THE RUN. At a loop's far terminus (or any nominated
                // stop inside the run) the bus already stands; if that stand is non-zero, the run is
                // two shortened pieces - end stop -> rest stop and rest stop -> end stop - separated
                // by the scheduled stand. The bus and the timetable do not move: only the driver's
                // part ends and the next part (possibly another driver's) starts after the rest.
                const cuts = [];
                for (let i = 1; i < last; i++) {
                    const stop = times[i] || {};
                    if (!restStopSet.has(String(stop.stopId))) continue;
                    if (Math.round((Number(stop.dwellMin) || 0) * 60) > 0) cuts.push(i);
                }
                const bounds = [0, ...cuts, last];
                for (let b = 0; b + 1 < bounds.length; b++) {
                    const piece = partOf(run, bounds[b], bounds[b + 1], { afterStand: bounds[b] > 0 });
                    // Which bus this part belongs to, so a zero-minute join cannot move a driver
                    // from one vehicle to another at the same clock minute.
                    piece.blockId = block.id;
                    const work = (piece.timeline || []).reduce((sum, event) => sum + (Number(event.minutes) || 0), 0);
                    rows.push({ run, block, piece, work });
                }
            }
        }
        rows.sort((a, b) => (Number(a.piece.startMinute) - Number(b.piece.startMinute))
            || (Number(a.piece.endMinute) - Number(b.piece.endMinute))
            || compareIds(a.run.id, b.run.id));
        const planned = [];
        // A driver cannot take two lunches from the SAME stand, but two separate stands at one
        // end stop are two lunches: a bus can call at the same terminus twice in a day. Count the
        // qualifying stands, not the stop ids, so a legitimate second call is not refused as if it
        // were the first one used twice.
        const mealStandsFor = (duty, gapMinutes) => {
            let stands = 0;
            for (const rest of duty.rests || []) {
                if (seconds(rest.minutes) >= seconds(limits.lunchMinMin)) stands += 1;
            }
            if (seconds(gapMinutes) >= seconds(limits.lunchMinMin)) stands += 1;
            return stands;
        };
        const rowKey = (piece) => `${piece.runId}#${piece.fromIndex}-${piece.toIndex}`;
        const rowByPart = new Map(rows.map(row => [rowKey(row.piece), row]));
        const buildFromRows = (listRows) => {
            const duty = newDuty(listRows[0].block);
            duty.workMin = 0;
            for (const row of listRows) {
                const gap = duty.parts.length ? Number(row.piece.startMinute) - Number(duty.endMinute) : 0;
                absorb(duty, row.block, row.piece, gap);
                duty.workMin += row.work + (seconds(gap) > seconds(CONTINUOUS_RESET_MIN) ? 0 : gap);
            }
            return duty;
        };
        // A driver cannot step off one bus and onto another at the same minute. A zero gap is
        // legal only when the parts are the SAME vehicle (the bus stands between two runs).
        const zeroCrossBlock = (duty) => {
            for (let i = 1; i < duty.parts.length; i++) {
                const previous = duty.parts[i - 1];
                const part = duty.parts[i];
                if (Number(part.startMinute) === Number(previous.endMinute)
                    && part.blockId && previous.blockId && part.blockId !== previous.blockId) return true;
            }
            return false;
        };
        // Continuing on ANOTHER bus is a driver RELIEF, not an ordinary rest: it needs a
        // designated relief stop and a stand at least as long as a lunch. Resting and staying on
        // the SAME bus is the rest-stop case and needs neither. The distinction matters because a
        // rest stop is wherever a split shift may pause, while a relief point is where a driver may
        // actually hand a bus over.
        const busChangeLegal = (previous, part, gap) => {
            if (!previous || !previous.blockId || !part.blockId || previous.blockId === part.blockId) return true;
            return isReliefStop(part.fromStopId, limits)
                && seconds(gap) >= seconds(limits.lunchMinMin);
        };
        const crossBusIllegal = (duty) => {
            for (let i = 1; i < duty.parts.length; i++) {
                const previous = duty.parts[i - 1];
                const part = duty.parts[i];
                const gap = Number(part.startMinute) - Number(previous.endMinute);
                if (!busChangeLegal(previous, part, gap)) return true;
            }
            return false;
        };
        // The continuous-driving clock is judged while the duty is being built, not only after it.
        // A plan that joins two legal runs with a 5-min gap can pass every other limit and still be
        // red at 330 min; that join must be refused and the next driver opened instead.
        const continuousOver = (timeline) => {
            let clock = 0;
            for (const event of timeline) {
                if (event.type === 'drive') {
                    clock += Number(event.minutes) || 0;
                    if (exceeds(clock, limits.maxContinuousDrivingMin + limits.shiftToleranceMin)) return true;
                } else if (event.type === 'stand' && seconds(event.minutes) >= seconds(CONTINUOUS_RESET_MIN)) {
                    clock = 0;
                }
            }
            return false;
        };
        const legalDuty = (duty) => !exceeds(duty.drivingMin, limits.maxDailyDrivingMin)
            && !exceeds(duty.workMin, limits.maxShiftMin)
            && lunchesForSpan(duty.workMin, limits, duty.drivingMin) <= mealStandsFor(duty, 0)
            && !zeroCrossBlock(duty)
            && !crossBusIllegal(duty)
            && !continuousOver(duty.timeline);
        for (const row of rows) {
            const run = row.run;
            let best = null;
            for (const duty of planned) {
                if (duty.endStopId !== row.piece.fromStopId) continue;
                const gap = Number(row.piece.startMinute) - Number(duty.endMinute);
                if (gap < 0 || exceeds(gap, limits.maxRestBetweenPartsMin)) continue;
                if (gapRestCount(duty, gap) > 1) continue;
                const previous = duty.parts[duty.parts.length - 1];
                if (!busChangeLegal(previous, row.piece, gap)) continue;
                if (continuousOver(duty.timeline.concat([{ type: 'stand', minutes: gap }], row.piece.timeline || []))) continue;
                if (exceeds(duty.drivingMin + (Number(row.piece.driveMinutes) || 0), limits.maxDailyDrivingMin)) continue;
                const nextWork = (Number(duty.workMin) || 0) + row.work
                    + (seconds(gap) > seconds(CONTINUOUS_RESET_MIN) ? 0 : gap);
                if (exceeds(nextWork, limits.maxShiftMin)) continue;
                if (lunchesForSpan(nextWork, limits, duty.drivingMin + (Number(row.piece.driveMinutes) || 0)) > mealStandsFor(duty, gap)) continue;
                // Prefer the driver who has ALREADY driven the most (best fit, so the day needs as
                // few duties as possible), then the one who finishes latest. The first choice is
                // the owner's minimisation: fill an existing shift before opening a new one. The
                // tie keeps the rest short and the driver's own parts close together.
                if (!best || duty.drivingMin > best.drivingMin
                    || (duty.drivingMin === best.drivingMin && duty.endMinute > best.endMinute)) {
                    best = duty;
                }
            }
            if (!best) {
                // With no designated relief point, a driver cannot hand this bus over. Opening a
                // second duty on the SAME block is the fault the owner reported (multiple duties in
                // one block with no relief stop). Keep the run on the block's existing duty and let
                // the overrun show in the verdict; the only legal alternative is another vehicle,
                // which splitBlocksForRelief() has already decided before this pass.
                // …but never across a gap that ENDS a shift: a pause longer than the rest cap, or
                // a second gap rest, is the next driver's day even with no relief point to name.
                if (limits.reliefStops.length === 0) {
                    // One block is one VEHICLE and, with no relief point, one DRIVER's day: the run
                    // never opens a second duty on a block that already has one. A long layover is
                    // kept inside the same driver's duty (and reported), rather than handing the bus
                    // to another driver at an un-nominated stop.
                    const sameBlockDuties = planned.filter(duty => duty.blockIds.includes(row.block.id));
                    if (sameBlockDuties.length) {
                        best = sameBlockDuties.reduce((latest, duty) =>
                            Number(duty.endMinute) > Number(latest.endMinute) ? duty : latest);
                    }
                }
                if (!best) {
                    best = newDuty(row.block);
                    best.workMin = 0;
                    planned.push(best);
                }
            }
            const gap = best.parts.length ? Number(row.piece.startMinute) - Number(best.endMinute) : 0;
            absorb(best, row.block, row.piece, gap);
            best.workMin = (Number(best.workMin) || 0) + row.work
                + (seconds(gap) > seconds(CONTINUOUS_RESET_MIN) ? 0 : gap);
        }
        // A run no other driver could take must not be printed as a one-run duty: that is a bus
        // nobody can work, not a shift. Try once more to append such a run to a finished duty; the
        // same stop, rest, driving, shift and meal tests apply. If even that is impossible the
        // run stays visible as its own duty and the verdict names why - dropping service to make
        // the rota look tidy is never an option.
        let mergedSingleton = true;
        while (mergedSingleton) {
            mergedSingleton = false;
            for (let i = 0; i < planned.length && !mergedSingleton; i++) {
                const single = planned[i];
                if (single.parts.length !== 1) continue;
                let placed = false;
                for (const duty of planned) {
                    if (duty === single || duty.endStopId !== single.startStopId) continue;
                    const gap = Number(single.startMinute) - Number(duty.endMinute);
                    if (gap < 0 || exceeds(gap, limits.maxRestBetweenPartsMin)) continue;
                    if (gapRestCount(duty, gap) > 1) continue;
                    const previous = duty.parts[duty.parts.length - 1];
                    if (!busChangeLegal(previous, single.parts[0], gap)) continue;
                    if (continuousOver(duty.timeline.concat([{ type: 'stand', minutes: gap }], single.parts[0].timeline || []))) continue;
                    if (exceeds(duty.drivingMin + single.drivingMin, limits.maxDailyDrivingMin)) continue;
                    const nextWork = (Number(duty.workMin) || 0) + (Number(single.workMin) || 0)
                        + (seconds(gap) > seconds(CONTINUOUS_RESET_MIN) ? 0 : gap);
                    if (exceeds(nextWork, limits.maxShiftMin)) continue;
                    if (lunchesForSpan(nextWork, limits, duty.drivingMin + single.drivingMin) > mealStandsFor(duty, gap)) continue;
                    const sourceBlock = list.find(block => block.id === single.block);
                    if (!sourceBlock) continue;
                    absorb(duty, sourceBlock, single.parts[0], gap);
                    duty.workMin = nextWork;
                    duties.splice(duties.indexOf(single), 1);
                    planned.splice(i, 1);
                    mergedSingleton = true;
                    placed = true;
                    break;
                }
                if (!placed) {
                    // Rebalance rather than print a one-run duty: give the singleton the candidate's
                    // last run and rebuild BOTH duties from their pieces. A 7-run duty that cannot
                    // take the tail because that would owe a second lunch becomes 6 runs, and the
                    // tail becomes a legal 2-run duty. No run is dropped and no block is cut.
                    for (const duty of planned) {
                        if (duty === single || duty.runIds.length < 3) continue;
                        const candidateRows = duty.parts.map(part => rowByPart.get(rowKey(part))).filter(Boolean);
                        const singleRow = rowByPart.get(rowKey(single.parts[0]));
                        if (!singleRow || candidateRows.length < 3) continue;
                        const lastRow = candidateRows.pop();
                        const rebuiltA = buildFromRows(candidateRows);
                        const rebuiltB = buildFromRows([lastRow, singleRow]);
                        if (!legalDuty(rebuiltA) || !legalDuty(rebuiltB)) {
                            duties.splice(duties.indexOf(rebuiltA), 1);
                            duties.splice(duties.indexOf(rebuiltB), 1);
                            continue;
                        }
                        duties.splice(duties.indexOf(duty), 1);
                        duties.splice(duties.indexOf(single), 1);
                        planned.splice(planned.indexOf(duty), 1);
                        planned.splice(planned.indexOf(single), 1);
                        planned.push(rebuiltA, rebuiltB);
                        mergedSingleton = true;
                        placed = true;
                        break;
                    }
                }
            }
        }
        // A later duty can carry the stand that LEGALISES an earlier, short duty: the incremental
        // candidate loop decides one run at a time and cannot see a future lunch. Merge any two
        // non-overlapping duties whose COMBINED day passes every rule, not only one-run duties.
        // This is what keeps a block with no legal handover to ONE driver when the whole day fits:
        // the planner no longer leaves a morning and an afternoon duty on the same bus just because
        // the afternoon one owns the lunch stand.
        let mergedPair = true;
        while (mergedPair) {
            mergedPair = false;
            outer: for (let i = 0; i < planned.length; i++) {
                for (let j = i + 1; j < planned.length; j++) {
                    const first = planned[i];
                    const second = planned[j];
                    if (!first.parts.length || !second.parts.length) continue;
                    if (Number(second.startMinute) < Number(first.endMinute)) continue;
                    if (first.endStopId !== second.startStopId) continue;
                    const gap = Number(second.startMinute) - Number(first.endMinute);
                    if (gap < 0 || exceeds(gap, limits.maxRestBetweenPartsMin)) continue;
                    if (gapRestCount(first, gap) > 1) continue;
                    const firstRows = first.parts.map(part => rowByPart.get(rowKey(part))).filter(Boolean);
                    const secondRows = second.parts.map(part => rowByPart.get(rowKey(part))).filter(Boolean);
                    if (firstRows.length !== first.parts.length || secondRows.length !== second.parts.length) continue;
                    const combined = buildFromRows([...firstRows, ...secondRows]);
                    if (!legalDuty(combined)) {
                        duties.splice(duties.indexOf(combined), 1);
                        continue;
                    }
                    duties.splice(duties.indexOf(first), 1);
                    duties.splice(duties.indexOf(second), 1);
                    planned.splice(planned.indexOf(first), 1);
                    planned.splice(planned.indexOf(second), 1);
                    planned.push(combined);
                    mergedPair = true;
                    break outer;
                }
            }
        }
    } else {
    // 1. One block is one duty - the whole of the bus's day - UNTIL one driver can no longer do it.
    //    A day that breaks the shift limit or the daily driving limit is split at the stand the
    //    timetable already gives: the driver hands over during a lunch, the special break or the rest
    //    between parts, and the next one takes the SAME bus. The split is placed at the LAST such stand
    //    the first driver can still reach, so no minute is invented and no driver is cut short early.
    //    When no stand can host a change the day is left whole and step 3 names the overrun in minutes,
    //    so the refusal is visible instead of being papered over.
    const canHostChange = (pieces, index) => {
        if (index <= 0) return false;
        const from = pieces[index].fromStopId;
        // A change of DRIVER needs a nominated relief stop and a stand long enough for the change.
        // A stop that merely carries both S and E is not a relief point: otherwise unticking the
        // only relief stop would still hand the bus over there. No relief point means the block is
        // split into two VEHICLES by splitBlocksForRelief(), not two drivers on one bus.
        return isReliefStop(from, limits)
            && seconds(pieceRest(pieces, index)) >= seconds(limits.lunchMinMin);
    };

    for (const block of list) {
        const pieces = blockPieces(block, limits);
        let start = 0;
        while (start < pieces.length) {
            let drive = 0;
            let end = start;
            let overrun = null;
            while (end < pieces.length) {
                const span = pieces[end].endMinute - pieces[start].startMinute;
                const nextDrive = drive + (Number(pieces[end].driveMinutes) || 0);
                if (end > start && (exceeds(span, limits.maxShiftMin) || exceeds(nextDrive, limits.maxDailyDrivingMin))) {
                    overrun = exceeds(span, limits.maxShiftMin)
                        ? { limit: 'shift', by: span - limits.maxShiftMin }
                        : { limit: 'driving', by: nextDrive - limits.maxDailyDrivingMin };
                    break;
                }
                drive = nextDrive;
                end++;
            }
            // `end` is the first piece this driver may NOT take; the change belongs to that piece.
            let split = -1;
            if (overrun) {
                for (let b = end; b > start; b--) {
                    if (canHostChange(pieces, b)) { split = b; break; }
                }
                if (split < 0) {
                    const atEnd = end >= pieces.length;
                    const rest = atEnd ? 0 : pieceRest(pieces, end);
                    const why = atEnd
                        ? 'the day ends before any designated relief stop'
                        : generated && !isReliefStop(pieces[end].fromStopId, limits)
                            ? 'it is not a designated relief stop or a stop carrying both an ending and a starting boundary'
                            : !isReliefStop(pieces[end].fromStopId, limits)
                                ? 'it is not a designated relief stop'
                                : 'the stand there is ' + mins(rest) + ' min and a change needs ' + limits.lunchMinMin + ' min';
                    notes.push('block ' + block.id + ': one driver cannot do the whole day ('
                        + (overrun.limit === 'shift'
                            ? 'the shift would pass the ' + limits.maxShiftMin + '-min limit by ' + mins(overrun.by) + ' min'
                            : 'the wheels would pass the ' + limits.maxDailyDrivingMin + '-min daily limit by ' + mins(overrun.by) + ' min')
                        + '), and ' + (atEnd ? 'the end of the day' : stopLabel(pieces[end].fromStopId))
                        + ' cannot host a change because ' + why
                        + '; the day is reported whole rather than split');
                }
            }
            const stopAt = split > 0 ? split : pieces.length;
            const duty = newDuty(block);
            for (let i = start; i < stopAt; i++) {
                const rest = pieceRest(pieces, i);
                if (i === start && start > 0) {
                    // The first piece of a relief duty: the stand before it is the change itself,
                    // so it is classified with the shift's other stands and resets the clock.
                    absorb(duty, block, pieces[i], 0);
                    if (rest > 0) {
                        duty.timeline.unshift({ type: 'stand', minutes: rest, atMinute: pieces[i].startMinute, stopId: pieces[i].fromStopId, betweenParts: true });
                        duty.standingMinutes += rest;
                        duty.rests.push({ atMinute: pieces[i].startMinute, afterStopId: pieces[i].fromStopId, minutes: rest });
                        duty.handover = {
                            stopId: pieces[i].fromStopId,
                            atMinute: pieces[i].startMinute,
                            minutes: rest,
                            kind: null
                        };
                    }
                } else if (i === start) {
                    absorb(duty, block, pieces[i], 0);
                } else {
                    absorb(duty, block, pieces[i], rest);
                }
            }
            if (split > 0) start = split; else break;
        }
    }

    // 2. The shift: weld consecutive duties into one so long as every shift rule allows it. A driver
    //    who stays with the SAME bus needs no relief stop (it is the same seat). A change of bus needs
    //    a designated relief stop AND a stand at the junction at least the lunch minimum; the
    //    stand is the timetable's own, so the change adds no minutes of its own.
    for (let i = 0; i < duties.length - 1;) {
        const current = duties[i];
        const next = duties[i + 1];
        const rawGap = next.startMinute - current.endMinute;
        const sameBus = next.busIds.some(id => current.busIds.includes(id));
        const sameBlock = current.blockIds.length === 1 && next.blockIds.length === 1
            && current.blockIds[0] === next.blockIds[0];
        if (sameBlock) {
            // Two drivers of ONE bus, split because one driver could not do the whole day. Welding
            // them back would recreate the day the split just refused.
            i++;
            continue;
        }
        const rest = rawGap + (Number(next.parts[0] && next.parts[0].standBeforeMin) || 0);
        const combinedSpan = next.endMinute - current.startMinute;
        const combinedDrive = current.drivingMin + next.drivingMin;
        const blockers = [];
        if (rawGap < 0) blockers.push('overlap');
        // ONE GAP REST, AT MOST THREE HOURS, WHATEVER THE SEAT (owner, 2026-12-05). A split shift
        // takes one rest between its parts of up to maxRestBetweenPartsMin. A longer gap is not one
        // shift even when the same bus stands at the stop, and neither is a second long gap: that is
        // the next driver's day (the old same-bus exemption is what put two purple stands in one duty).
        else if (exceeds(rest, limits.maxRestBetweenPartsMin)) blockers.push('rest');
        else if (seconds(rest) > seconds(limits.lunchMaxMin) && gapRestCount(current) >= 1) blockers.push('restCount');
        if (exceeds(combinedSpan, limits.maxShiftMin)) blockers.push('shift');
        if (exceeds(combinedDrive, limits.maxDailyDrivingMin)) blockers.push('driving');
        if (!sameBus) {
            if (!isReliefStop(next.startStopId, limits)) blockers.push('reliefStop');
            // The stand has to be long enough to BE one of the three stands a change may use. The
            // shortest of them under the owner's rules is a lunch, so the gate is the lunch minimum;
            // a 20-min gap is refused, and the note below says by how many minutes. The gate is in
            // seconds, like every other comparison in this engine.
            else if (seconds(rest) < seconds(limits.lunchMinMin)) blockers.push('shortStand');
        }

        if (!blockers.length) {
            // One shift: append the rest and the next duty's own timeline, and close the day.
            const gapStand = Math.max(0, rest);
            current.rests.push({ atMinute: next.startMinute, afterStopId: current.endStopId, minutes: gapStand });
            current.timeline.push({ type: 'stand', minutes: gapStand, atMinute: next.startMinute, stopId: next.startStopId, betweenParts: true });
            current.parts.push(...next.parts);
            for (const event of next.timeline) current.timeline.push(event);
            current.blockIds.push(...next.blockIds);
            for (const id of next.busIds) if (!current.busIds.includes(id)) current.busIds.push(id);
            current.spans.push(...next.spans);
            for (const id of next.runIds) if (!current.runIds.includes(id)) current.runIds.push(id);
            current.drivingMin += next.drivingMin;
            current.standingMinutes += next.standingMinutes + gapStand;
            current.split = true;
            current.gapMin = Math.max(current.gapMin, gapStand);
            if (!sameBus) {
                // The stand the change rides on. `kind` is filled once the stands are classified
                // below ('lunch' / 'special' / 'rest'); `minutes` is the stand's own length, and
                // `handoverMin` stays 0 because the change adds nothing to it.
                current.handover = {
                    stopId: next.startStopId,
                    atMinute: next.startMinute,
                    minutes: gapStand,
                    kind: null
                };
            }
            current.endMinute = next.endMinute;
            current.endStopId = next.endStopId;
            duties.splice(i + 1, 1);
            continue;
        }

        const at = 'blocks ' + current.blockIds[0] + ' and ' + next.blockIds[0];
        if (blockers[0] === 'rest') {
            notes.push(at + ' are ' + mins(rest) + ' min apart, over the ' + limits.maxRestBetweenPartsMin
                + '-min rest between parts, so they are two duties - a longer gap is not one shift');
        } else if (blockers[0] === 'shift') {
            let note = at + ' would total a ' + mins(combinedSpan) + '-min shift, over the '
                + limits.maxShiftMin + '-min shift limit, so they are two duties';
            if (!limits.allow12hUrban && !exceeds(combinedSpan, MAX_SHIFT_12H_MIN)) {
                note += '; a 12-hour urban shift (720 min) would cover it, but allow_12h_urban is not opted in here';
            }
            notes.push(note);
        } else if (blockers[0] === 'driving') {
            notes.push(at + ' would drive ' + mins(combinedDrive) + ' min in one shift, over the '
                + limits.maxDailyDrivingMin + '-min daily driving limit, so they are two duties');
        } else if (blockers[0] === 'restCount') {
            notes.push(at + ' are ' + mins(rest) + ' min apart, and one shift takes only ONE rest between parts '
                + '(up to ' + limits.maxRestBetweenPartsMin + ' min); the earlier part already has its own, '
                + 'so they are two duties');
        } else if (blockers[0] === 'reliefStop') {
            notes.push(at + ' are ' + mins(rest) + ' min apart, but a driver cannot join the second block at '
                + stopLabel(next.startStopId) + ' because it is not a designated relief stop');
        } else if (blockers[0] === 'shortStand') {
            notes.push(at + ' are ' + mins(rest) + ' min apart at ' + stopLabel(next.startStopId)
                + ', but a change of driver there needs a stand of at least ' + limits.lunchMinMin
                + ' min (a lunch, the special break or the rest between parts) and this one is '
                + mins(limits.lunchMinMin - rest) + ' min short, so they are two duties');
        }
        i++;
    }
    }
    if (optimizeRest) {
        duties.sort((a, b) => (Number(a.startMinute) - Number(b.startMinute))
            || (Number(a.endMinute) - Number(b.endMinute))
            || compareIds(a.id, b.id));
        duties.forEach((duty, index) => { duty.id = 'D' + (index + 1); });
    }

    // 3. The figures and the refusals, once per duty, read off the shift's own timeline.
    for (const duty of duties) {
        duty.blockMinutes = duty.spans.reduce((sum, span) => sum + Math.max(0, span.end - span.start), 0);
        duty.longestStintMin = duty.spans.reduce((max, span) => Math.max(max, span.end - span.start), 0);
        duty.spanMin = duty.endMinute - duty.startMinute;
        duty.dutyMinutes = duty.blockMinutes;
        duty.spreadMin = duty.spanMin;
        duty.paidMin = duty.spanMin;
        // A SPLIT duty is one that covers more than one block: a single block, however many runs
        // it chains, is one continuous stint at the wheel.
        duty.split = duty.blockIds.length > 1;
        duty.restMin = duty.rests.reduce((max, rest) => Math.max(max, rest.minutes), 0);
        // REST BETWEEN PARTS IS OFF-DUTY. A stand of 10 minutes or more is the rest the owner's
        // split-shift rule allows; a shorter turnaround is ordinary on-duty waiting. Only the
        // former comes off the shift clock, so a 07:00-23:00 day can be one driver's shift when
        // its parts are separated by real rests. Lunch is excluded on top of this below.
        duty.restBetweenPartsMin = duty.rests
            .filter(rest => seconds(rest.minutes) > seconds(CONTINUOUS_RESET_MIN))
            .reduce((sum, rest) => sum + (Number(rest.minutes) || 0), 0);
        // Every gap over CONTINUOUS_RESET_MIN is off-duty rest between two parts: the rest-aware
        // planner inserts those gaps deliberately, and the legacy path's welded blocks are apart by
        // the same kind of stand. The shift clock counts the worked time, not the rest. (A stand
        // INSIDE one run is not a part gap: it is a lunch/break and stays in the span.)
        duty.workedSpanMin = Math.max(0, duty.spanMin - duty.restBetweenPartsMin);

        let continuous = 0;
        let longest = 0;
        const stands = [];
        for (const event of duty.timeline) {
            if (event.type === 'drive') {
                continuous += Number(event.minutes) || 0;
                longest = Math.max(longest, continuous);
            } else if (event.type === 'stand') {
                stands.push(event);
                // ANY stand or lunch of 10 min or more resets the clock (owner, 2026-02-24).
                // A shorter stand does not, however many of them there are. This is deliberately
                // NOT specialBreakMin: 45 is the length of the special break OWED after 270
                // continuous minutes, not the legal definition of a reset.
                if (seconds(event.minutes) >= seconds(CONTINUOUS_RESET_MIN)) continuous = 0;
            }
        }
        duty.continuousMin = longest;
        duty.longestContinuousMin = longest;
        duty.longestWithoutBreakMin = longest;

        // LUNCH: required by the length of the shift, chosen from the stands the timetable gives.
        // One helper decides this for both the planner and the report, so a forced stand and the
        // meal it pays can never disagree about how many lunches the same shift owes.
        const lunchRequired = lunchesForSpan(duty.workedSpanMin, limits, duty.drivingMin);
        // A lunch is at least lunchMinMin long and is REPORTED at most lunchMaxMin long: a stand
        // longer than that is the shift's rest between parts, and the meal inside it is the two hours
        // the rules allow (the timeline paints the lunch red and the rest of the stand amber).
        const eligible = stands.filter(stand => seconds(stand.minutes) >= seconds(limits.lunchMinMin)
            && (!lunchStops || lunchStops.has(String(stand.stopId))));
        const lunches = [];
        const used = new Set();
        for (let k = 0; k < lunchRequired; k++) {
            const target = duty.startMinute + (duty.spanMin * (k + 1)) / (lunchRequired + 1);
            let best = null;
            let bestDistance = Infinity;
            for (const stand of eligible) {
                if (used.has(stand)) continue;
                const middle = stand.atMinute + (Number(stand.minutes) || 0) / 2;
                const distance = Math.abs(middle - target);
                if (distance < bestDistance) {
                    bestDistance = distance;
                    best = stand;
                }
            }
            if (!best) break;
            used.add(best);
            const minutes = Math.min(limits.lunchMaxMin, Math.max(limits.lunchMinMin, Number(best.minutes) || 0));
            lunches.push({
                index: k + 1,
                atMinute: best.atMinute,
                afterStopId: best.stopId,
                minutes,
                stoodMin: Number(best.minutes) || 0,
                resetsContinuousDriving: seconds(best.minutes) >= seconds(CONTINUOUS_RESET_MIN)
            });
        }
        duty.lunchRequired = lunchRequired;
        duty.lunches = lunches;
        duty.lunchMinutes = lunches.reduce((sum, lunch) => sum + lunch.minutes, 0);
        duty.lunchOwed = lunches.length < lunchRequired;
        // A MEAL THE DAY COULD STILL HAVE WITHOUT CUTTING A RUN (owner, 2026-12-04). When a meal is
        // still owed after the planner has placed everything it could, name the stand that could
        // BECOME one and what growing it costs: every later run of that bus moves later. Reported as a
        // proposal, never applied — moving a departure is the planner's call, not the engine's.
        duty.mealProposal = null;
        if (duty.lunchOwed) {
            const restCap = Math.max(0, Number(limits.maxRestBetweenPartsMin) || 0);
            const need = Number(limits.lunchMinMin) || 0;
            let best = null;
            if (need > 0 && need <= restCap) {
                for (const stand of stands) {
                    const minutes = Number(stand.minutes) || 0;
                    if (!(minutes > 0) || minutes >= need) continue;
                    if (lunchStops && !lunchStops.has(String(stand.stopId))) continue;
                    if (used.has(stand)) continue;   // never grow a stand that already pays a meal
                    if (!best || minutes > (Number(best.minutes) || 0)) best = stand;
                }
            }
            if (best) {
                const fromMinutes = Number(best.minutes) || 0;
                duty.mealProposal = {
                    atMinute: best.atMinute,
                    afterStopId: best.stopId,
                    fromMinutes,
                    toMinutes: need,
                    movesLaterRunsMin: Math.max(0, need - fromMinutes)
                };
            }
        }
        duty.legalException = false;

        // A lunch is reported AS a lunch; every other stand of at least specialBreakMin is the
        // special break itself. A 10-min stand still resets the continuous clock without being either,
        // so it is not printed as a break. Nothing here relabels one as the other.
        const breaks = [];
        for (const stand of stands) {
            const lunch = lunches.find(entry => entry.atMinute === stand.atMinute && entry.afterStopId === stand.stopId);
            if (lunch) {
                breaks.push({
                    kind: 'lunch',
                    afterStopId: stand.stopId,
                    atMinute: stand.atMinute,
                    minutes: lunch.minutes,
                    stoodMin: lunch.stoodMin,
                    forced: false,
                    extendedByMin: 0,
                    resetsContinuousDriving: lunch.resetsContinuousDriving
                });
            } else if (seconds(stand.minutes) >= seconds(limits.specialBreakMin)) {
                breaks.push({
                    kind: 'special',
                    afterStopId: stand.stopId,
                    atMinute: stand.atMinute,
                    minutes: limits.specialBreakMin,
                    stoodMin: Number(stand.minutes) || 0,
                    forced: false,
                    extendedByMin: 0,
                    resetsContinuousDriving: true
                });
            }
        }
        duty.breaks = breaks;
        duty.breakMinutes = breaks.reduce((sum, entry) => sum + entry.minutes, 0);
        duty.breakOwed = duty.lunchOwed || exceeds(longest, limits.maxContinuousDrivingMin);
        // THE SHIFT CLOCK EXCLUDES LUNCH AND THE REST BETWEEN PARTS, but a gap that IS the lunch
        // must not be taken off twice. A block split at a meal stand produces both a `rest` and a
        // `lunch` at the same minute: `workedSpanMin` already removed every rest gap, so subtract
        // only the lunch minutes that are NOT one of those gaps.
        const lunchInsideRest = lunches
            .filter(lunch => duty.rests.some(rest => Number(rest.atMinute) === Number(lunch.atMinute)))
            .reduce((sum, lunch) => sum + (Number(lunch.minutes) || 0), 0);
        duty.shiftMin = Math.max(0, duty.workedSpanMin - (duty.lunchMinutes - lunchInsideRest));

        if (duty.mealProposal) {
            notes.push('duty ' + duty.id + ': the lunch is still owed — the '
                + mins(duty.mealProposal.fromMinutes) + ' stand at '
                + stopLabel(duty.mealProposal.afterStopId) + ' (' + clockText(duty.mealProposal.atMinute)
                + ') could be grown to the ' + mins(duty.mealProposal.toMinutes)
                + ' minimum, which moves the runs after it ' + mins(duty.mealProposal.movesLaterRunsMin)
                + ' later');
        }

        if (lunchRequired > 0 && lunches.length) {
            notes.push('duty ' + duty.id + ': ' + (lunchRequired === 2 ? 'two lunches are required' : 'a lunch is required')
                + ' on a ' + mins(duty.spanMin) + '-min shift; the timetable places '
                + lunches.map(lunch => mins(lunch.minutes) + ' min at ' + stopLabel(lunch.afterStopId)).join(' and ')
                + ', reported as a lunch, not as the special break');
        }

        // THE CHANGE OF DRIVER, named: which stand it used and which of the three kinds it was. The
        // kind is decided from the stands themselves - a lunch if a lunch occupies this stand, the
        // special break if the continuous clock had reached its limit when the stand began, and the
        // rest between parts otherwise. Nothing is typed in and nothing is guessed.
        if (duty.handover) {
            const ho = duty.handover;
            // The stand is classified by the SAME function that classified the shift's breaks: a
            // lunch if a lunch occupies it, the special break if that is what it is, and the rest
            // between parts if the engine found neither (which the 45-min gate makes unreachable).
            const here = duty.breaks.find(entry => entry.atMinute === ho.atMinute && entry.afterStopId === ho.stopId);
            const kind = here ? here.kind : 'rest';
            ho.kind = kind;
            const kindLabel = kind === 'lunch' ? 'lunch' : kind === 'special' ? 'special break' : 'rest between parts';
            notes.push('duty ' + duty.id + ': the driver changes at ' + stopLabel(ho.stopId) + ' during a '
                + mins(ho.minutes) + '-min ' + kindLabel + ', so the change costs no minutes of its own');
        }
        // 1-4. Every time limit gets the SAME test: base limit => legal; up to base+tolerance =>
        // YELLOW, using the legal exception; beyond that => RED violation. The tolerance is one
        // setting, not a second copy of each limit.
        const limitState = (value, limit) => {
            const over = value - limit;
            if (over <= 0) return 'ok';
            return over <= limits.shiftToleranceMin ? 'exception' : 'violation';
        };
        const point = (label, value, limit, extra, key) => {
            const state = limitState(value, limit);
            if (state === 'ok') return;
            const over = mins(value - limit);
            if (state === 'exception') {
                const reason = 'duty ' + duty.id + ' ' + label + ' by ' + over + ' min, inside the '
                    + limits.shiftToleranceMin + '-min legal-exception tolerance on the ' + limit + '-min limit';
                duty.legalException = true;
                exceptions.push({ reason, block: duty.block, duty: duty.id, constraint: key, value, limit });
                return;
            }
            violations.push({ reason: 'duty ' + duty.id + ' ' + label + ' by ' + over + ' min, over the '
                + limit + '-min limit plus the ' + limits.shiftToleranceMin + '-min legal-exception tolerance'
                + (extra ? '; ' + extra : ''), block: duty.block, duty: duty.id,
                // The key, the figure and the limit it was judged against: the feasibility object
                // groups on these, so it never re-parses a sentence to find out what went wrong.
                constraint: key, value, limit });
        };
        // The shift clock EXCLUDES lunch minutes (duty.shiftMin), while daily driving counts every
        // driven minute and no break reduces it.
        point('runs ' + mins(duty.shiftMin) + ' min of shift time (lunch excluded)', duty.shiftMin, limits.maxShiftMin,
            (!limits.allow12hUrban && !exceeds(duty.shiftMin, MAX_SHIFT_12H_MIN)) ? 'a 12-hour urban shift would cover it, but allow_12h_urban is not opted in here' : '', 'maxShiftMin');
        point('drives ' + mins(duty.drivingMin) + ' min inside the shift', duty.drivingMin, limits.maxDailyDrivingMin,
            'breaks do not reduce this total', 'maxDailyDrivingMin');
        point('drives ' + mins(duty.longestContinuousMin) + ' min with no ' + limits.specialBreakMin + '-min stand',
            duty.longestContinuousMin, limits.maxContinuousDrivingMin, '', 'maxContinuousDrivingMin');
        // 5. Lunch, and the second lunch.
        if (duty.lunchOwed) {
            const longestStand = stands.reduce((max, stand) => Math.max(max, Number(stand.minutes) || 0), 0);
            const range = limits.lunchMinMin + '-' + limits.lunchMaxMin;
            let reason;
            if (!lunches.length) {
                // Say WHICH of the two reasons it is. A long-enough stand at a stop the planner did
                // not nominate as a REST stop is not a meal stop (owner, 2026-12-02), and printing
                // "the longest stand is 45 min" would read as if no stand existed at all.
                const longEnough = stands.filter(stand => seconds(stand.minutes) >= seconds(limits.lunchMinMin));
                const misplaced = [...new Set(longEnough.map(stand => stopLabel(stand.stopId)))];
                reason = longEnough.length
                    ? 'duty ' + duty.id + ' runs ' + mins(duty.spanMin) + ' min, over the '
                        + limits.lunchThresholdMin + '-min lunch threshold, and every ' + range
                        + '-min stand inside it is at ' + misplaced.join(', ') + ', which '
                        + (misplaced.length === 1 ? 'is not a designated rest stop' : 'are not designated rest stops')
                    : 'duty ' + duty.id + ' runs ' + mins(duty.spanMin) + ' min, over the '
                        + limits.lunchThresholdMin + '-min lunch threshold, and the timetable gives no '
                        + range + '-min stand for a lunch (the longest stand inside the duty is '
                        + mins(longestStand) + ' min)';
            } else {
                reason = 'duty ' + duty.id + ' runs ' + mins(duty.spanMin) + ' min, over the '
                    + limits.secondLunchAfterMin + '-min second-lunch threshold, and the only '
                    + range + '-min stand (at ' + stopLabel(lunches[0].afterStopId) + ') is already the first lunch; a second lunch needs another stand';
            }
            violations.push({ reason, block: duty.block, duty: duty.id,
                constraint: 'lunch', value: duty.spanMin, limit: lunches.length ? limits.secondLunchAfterMin : limits.lunchThresholdMin });
        }
    }

    const verdict = {
        ok: violations.length === 0,
        reasons: violations.map(v => v.reason),
        // Yellow, not red: the plan is legal only because the planner invoked the exception, and the
        // UI must say which limit and by how much.
        exceptions: exceptions.map(e => e.reason),
        legalException: exceptions.length > 0,
        notes
    };

    // Add shift-cut rests to duties (from cutRunsForShiftClock)
    const shiftCutGaps = Array.isArray(options.shiftCutGaps) ? options.shiftCutGaps : [];
    if (shiftCutGaps.length) {
        for (const gap of shiftCutGaps) {
            // Find the duty that contains this gap's time
            const duty = duties.find(d => Number(d.startMinute) <= Number(gap.atMinute) && Number(d.endMinute) >= Number(gap.atMinute));
            if (!duty) continue;
            const atMinute = Number(gap.atMinute);
            const minutes = Number(gap.minutes) || 0;
            // The hole is usually ALREADY one of the duty's own rest gaps: buildDuties() absorbed it
            // as a stand between two parts. Mark THAT stand instead of recording the same pause
            // twice, so a reader (and the timeline) still counts ONE rest here.
            const existing = (duty.rests || []).find(rest => Number(rest.atMinute) === atMinute
                && Number(rest.minutes) === minutes);
            const entry = existing || { atMinute, afterStopId: String(gap.stopId || ''), minutes };
            entry.kind = 'shift-cut';
            entry.afterStopId = entry.afterStopId || String(gap.stopId || '');
            entry.fromMinute = Number.isFinite(gap.fromMinute) ? Number(gap.fromMinute) : null;
            entry.toMinute = Number.isFinite(gap.toMinute) ? Number(gap.toMinute) : null;
            if (!existing) duty.rests.push(entry);
        }
    }

    return { duties, violations, exceptions, verdict };
}

// ── The report ───────────────────────────────────────────────────

// Move one run and its stop times later. Only planGeneratedBreaks uses this.
function shiftRunLater(run, minutes) {
    if (!run || !(minutes > 0)) return;
    run.startMinute += minutes;
    run.endMinute += minutes;
    if (Number.isFinite(run.departureMinute)) run.departureMinute += minutes;
    for (const time of Array.isArray(run.stopTimes) ? run.stopTimes : []) {
        if (Number.isFinite(time.arriveMinute)) time.arriveMinute += minutes;
        if (Number.isFinite(time.departMinute)) time.departMinute += minutes;
    }
}

/**
 * Insert the 10-minute reset stand the owner asked for, wherever one is enough.
 *
 * A continuous-driving clock is reset by ANY stand of CONTINUOUS_RESET_MIN (10) minutes, but a
 * generated turn-around is often only 5 or 6 minutes. Those short stands add up to no legal reset,
 * so a duty can drive 408 minutes with a 45-minute lunch in the middle and still be illegal. The
 * owner's rule (2026-02-24): if a break at an end stop fixes that, the engine must insert it, not
 * just report that a 45-minute special break was owed.
 *
 * The insertion is deliberately minimal and real:
 *   - only at a boundary where the bus is already standing at an END STOP (a garage movement is
 *     not a turn-around and is never padded);
 *   - only when the next run would take the clock over maxContinuousDrivingMin WITHOUT the
 *     reset, and would be inside the limit WITH it (a single run that is itself over the limit is
 *     not fixable by a boundary stand and is left for the visible engine cut);
 *   - the existing gap is extended to exactly 10 minutes, and that run and every later run of the
 *     block move later by the missing minutes. No departure is invented and no run is removed.
 *
 * The scan restarts after each insertion because the move changes every later boundary. It is
 * idempotent: once a gap is 10 minutes the next pass resets there and adds nothing.
 */
export function insertGeneratedResetStands(blocks, limits, route = null) {
    const resetSec = Math.round(CONTINUOUS_RESET_MIN * 60);
    const limitSec = Math.round((Number(limits.maxContinuousDrivingMin) || 0) * 60);
    if (!(limitSec > 0)) return { placed: 0, stops: [] };
    // A reset stand is a SHORT stand, so it may sit at any designated END stop or REST stop (owner,
    // 2026-12-02). It is never inserted at a garage movement, and it only ever lengthens a gap the
    // timetable already leaves at that stop: the bus is already standing there.
    const standStops = route
        ? new Set([
            ...(Array.isArray(route.stopRefs) ? route.stopRefs : [])
                .filter(ref => ref && ref.id && ref.isEndStop).map(ref => String(ref.id)),
            ...restStopsInForce(route, limits)
        ])
        : null;
    const seconds = (minutes) => Math.round((Number(minutes) || 0) * 60);
    const peakOfRun = (run, startSec) => {
        let clock = startSec;
        let peak = startSec;
        const times = Array.isArray(run && run.stopTimes) ? run.stopTimes : [];
        const legs = Array.isArray(run && run.legMinutes) ? run.legMinutes : [];
        const last = times.length ? times.length - 1 : legs.length;
        for (let i = 0; i < last; i++) {
            clock += seconds(legs[i]);
            peak = Math.max(peak, clock);
            const dwell = times[i + 1] ? seconds(times[i + 1].dwellMin) : 0;
            if (dwell >= resetSec) clock = 0;
        }
        return { peak, clock };
    };
    const stops = [];
    let placed = 0;
    for (const block of blocks) {
        const runs = block.runs;
        for (let guard = 0; guard <= runs.length; guard++) {
            let added = false;
            let clock = 0;
            for (let i = 0; i < runs.length; i++) {
                const run = runs[i];
                const atRun = peakOfRun(run, clock);
                clock = atRun.clock;
                if (i >= runs.length - 1) break;
                const next = runs[i + 1];
                const gapSec = Math.max(0, seconds(next.startMinute - run.endMinute));
                if (gapSec >= resetSec) { clock = 0; continue; }
                // A run already over the limit has already broken the rule; a stand after it
                // cannot undo that breach. The visible last-resort cut handles that case.
                if (clock > limitSec) continue;
                const withoutReset = peakOfRun(next, clock);
                const afterReset = peakOfRun(next, 0);
                if (withoutReset.peak <= limitSec || afterReset.peak > limitSec) continue;
                const stopId = String(run.endStopId || '');
                if (standStops && !standStops.has(stopId)) continue;
                if (next.startStopId && stopId && String(next.startStopId) !== stopId) continue;
                const addMinutes = (resetSec - gapSec) / 60;
                if (!(addMinutes > 0)) continue;
                for (let j = i + 1; j < runs.length; j++) shiftRunLater(runs[j], addMinutes);
                recomputeBlock(block, route);
                stops.push(stopId);
                placed += 1;
                added = true;
                break;
            }
            if (!added) break;
        }
    }
    return { placed, stops };
}

/**
 * A generated service (headway or fleet) has no hand-typed timetable to protect, so the duty engine
 * is allowed to PUT a lunch into it. A full timetable is the planner's own text and is never edited
 * here: its compliance is only reported.
 *
 * The placement is conservative and visible in the runs it returns:
 *   - only a block longer than the lunch threshold is touched;
 *   - the stand sits at a run boundary, where the bus is actually waiting, and must be a real stand
 *     the timetable already gives — the planner never invents a stop or a pause;
 *   - the chosen run and every later run OF THAT BLOCK move later by exactly the minutes the stand
 *     lacks, so the bus really stands for a legal lunch instead of the report inventing one.
 * The block list is built ONCE and kept: re-partitioning after a move could dissolve the stand that
 * was just placed, leaving a report that claims a break no bus ever takes.
 */
function lunchesForSpan(spanMin, limits, drivingMin = null) {
    const asSeconds = (minutes) => Math.round((Number(minutes) || 0) * 60);
    const spanSeconds = asSeconds(spanMin);
    // A SHIFT UNDER `secondLunchAfterMin` OF DRIVING OWES AT MOST ONE LUNCH (owner, 2026-12-05): a
    // long span made of stands and gap rests is not a long day at the wheel.
    if (drivingMin != null && asSeconds(drivingMin) <= asSeconds(limits.secondLunchAfterMin)) {
        return spanSeconds > asSeconds(limits.lunchThresholdMin) ? 1 : 0;
    }
    if (spanSeconds > asSeconds(limits.secondLunchAfterMin) + asSeconds(limits.lunchMinMin)) return 2;
    if (spanSeconds > asSeconds(limits.lunchThresholdMin)) return 1;
    return 0;
}

/**
 * Cut ONE run at a REST stop it passes through, so the bus can stand there for a meal (owner,
 * 2026-12-02).
 *
 * A circular route with no end stops may nominate a stop in the MIDDLE of its run as a rest stop,
 * and the bus passes it without ever standing there. Rather than invent a stand at a garage
 * movement or report a meal nobody can take, the engine stops the bus AT that stop: the run becomes
 * two runs of the same trip, the bus stands between them, and every later run of the block moves by
 * the minutes the stand needed. Neither half then runs from a declared S boundary to a declared E
 * boundary, which is exactly the rule the timeline already uses to paint a shortened run YELLOW — so
 * the cut is visible without a second colour scheme.
 *
 * The stand keeps whatever dwell the timetable already gives that stop; only the shortfall is added.
 * Returns null when the stop is the run's own start or end (that is a boundary, and the caller plans
 * a boundary stand instead), or when the run has no stop list to cut.
 */
function splitRunForMeal(route, run, stopIndex, addMinutes) {
    const times = Array.isArray(run && run.stopTimes) ? run.stopTimes : [];
    const legs = Array.isArray(run && run.legMinutes) ? run.legMinutes : [];
    const km = Array.isArray(run && run.legKm) ? run.legKm : [];
    if (!(addMinutes > 0)) return null;
    if (stopIndex <= 0 || stopIndex >= times.length - 1) return null;
    if (legs.length < times.length - 1) return null;
    const sum = (list) => list.reduce((total, value) => total + (Number(value) || 0), 0);
    const dwellInside = (list) => list.slice(1, -1)
        .reduce((total, stop) => total + (Number(stop && stop.dwellMin) || 0), 0);
    const headTimes = times.slice(0, stopIndex + 1).map(stop => ({ ...stop }));
    const tailTimes = times.slice(stopIndex).map(stop => {
        const copy = { ...stop };
        if (Number.isFinite(copy.arriveMinute)) copy.arriveMinute += addMinutes;
        if (Number.isFinite(copy.departMinute)) copy.departMinute += addMinutes;
        return copy;
    });
    const headLegs = legs.slice(0, stopIndex);
    const tailLegs = legs.slice(stopIndex);
    const headKm = km.slice(0, stopIndex);
    const tailKm = km.slice(stopIndex);
    const head = {
        ...run,
        id: run.id + 'a',
        endStopId: String((headTimes[headTimes.length - 1] || {}).stopId || ''),
        endMinute: Number((headTimes[headTimes.length - 1] || {}).arriveMinute),
        driveMinutes: sum(headLegs),
        distanceKm: sum(headKm),
        standingMinutes: dwellInside(headTimes),
        // A stop the bus merely passes is not a turn-around: the cut adds nothing to the block's
        // turnaround minutes of its own.
        turnaroundMinutes: 0,
        stopTimes: headTimes,
        legMinutes: headLegs,
        legKm: headKm,
        mealCut: 'head',
        // The head ends at a stop the bus only passes, not at its own end stop: it IS shortened.
        endTrimmed: true
    };
    const tail = {
        ...run,
        id: run.id + 'b',
        startStopId: String((tailTimes[0] || {}).stopId || ''),
        startMinute: Number((tailTimes[0] || {}).departMinute),
        // The tail ends at the SAME stop the run did, by exactly the minutes added at the cut: the
        // spread would otherwise carry the old arrival and the block would appear to end early.
        endMinute: Number(run.endMinute) + addMinutes,
        departureMinute: Number.isFinite(run.departureMinute) ? run.departureMinute + addMinutes : run.departureMinute,
        driveMinutes: sum(tailLegs),
        distanceKm: sum(tailKm),
        standingMinutes: dwellInside(tailTimes),
        stopTimes: tailTimes,
        legMinutes: tailLegs,
        legKm: tailKm,
        mealCut: 'tail',
        startTrimmed: true
    };
    return [head, tail];
}

/**
 * The rest stop nearest the middle of the day that the block PASSES without standing there, and the
 * minutes its stand is short. Null when every rest stop the block passes already has a long-enough
 * stand (that stand is a meal already) or there is no rest stop inside any run.
 */
function nearestMidRunMealStop(block, target, lunchStops, usedStops) {
    if (!lunchStops || !lunchStops.size) return null;
    let best = null;
    for (let runIndex = 0; runIndex < block.runs.length; runIndex++) {
        const times = Array.isArray(block.runs[runIndex].stopTimes) ? block.runs[runIndex].stopTimes : [];
        for (let stopIndex = 1; stopIndex < times.length - 1; stopIndex++) {
            const stopId = String((times[stopIndex] && times[stopIndex].stopId) || '');
            if (!stopId || !lunchStops.has(stopId) || usedStops.has(stopId)) continue;
            const minute = Number(times[stopIndex].arriveMinute) || 0;
            const distance = Math.abs(minute - target);
            if (!best || distance < best.distance) best = { runIndex, stopIndex, stopId, minute, distance };
        }
    }
    return best;
}

/**
 * A meal must set the bus into a FREE slot, not onto another bus (owner, 2026-12-09).
 *
 * The stand a meal needs moves every later run of the block, and that move does not know the beat: on
 * Route 39 a stand 14 minutes short moved a departure from 916 to 930, the minute a bus of the other
 * wave already leaves on the same leg. Two buses then went out together and one departure was lost to
 * the pair. So the day is read once at the end, by leg like the report, and every two runs that leave
 * the same stop within a few minutes are separated by lengthening the LATER one's last stand by the
 * minutes it needs. That stand is the meal itself when the meal sits there, and a meal is allowed to
 * be longer; the total added is small because only a pair costs a repair.
 *
 * Nothing is cut, invented or dropped: the runs keep their legs, their blocks and their order, and the
 * block's own end bounds the repair (a lengthened stand that would run past the service end is left).
 */
function separateCollidingRuns(blocks, route, latestEndMinute, lunchStops, targetStand) {
    const SEAT_MIN = 3;
    const MAX_REPAIRS = 200;
    const MAX_EXTRA_MIN = 20;
    // Every departure at each stop, and every meal a crew is REPORTED to stand for (the minute it
    // reaches the stand). Both sets are re-read each round, because a repair moves a whole tail.
    const readDay = () => {
        const departures = new Map();
        const meals = new Map();
        for (const block of blocks) {
            for (let i = 0; i < block.runs.length; i++) {
                const run = block.runs[i];
                if (!run || run.garage) continue;
                const stopId = String(run.startStopId || '');
                if (stopId) {
                    if (!departures.has(stopId)) departures.set(stopId, []);
                    departures.get(stopId).push(Number(run.startMinute) || 0);
                }
                if (i === 0 || (run.startTrimmed === true || run.endTrimmed === true)) continue;
                const standStop = String(block.runs[i - 1].endStopId || '');
                if (!standStop || (lunchStops && !lunchStops.has(standStop))) continue;
                const stand = (Number(run.startMinute) || 0) - (Number(block.runs[i - 1].endMinute) || 0);
                if (!(stand >= targetStand - 1e-9)) continue;
                if (!meals.has(standStop)) meals.set(standStop, []);
                meals.get(standStop).push({
                    minute: Number(block.runs[i - 1].endMinute), blockId: block.id,
                    endMinute: Number(run.startMinute) || 0
                });
            }
        }
        for (const list of departures.values()) list.sort((a, b) => a - b);
        const beat = (stopId) => {
            const list = departures.get(String(stopId));
            if (!list || list.length < 2) return 0;
            const gaps = [];
            for (let i = 1; i < list.length; i++) gaps.push(list[i] - list[i - 1]);
            gaps.sort((a, b) => a - b);
            const middle = gaps[Math.floor(gaps.length / 2)];
            return Number.isFinite(middle) ? middle : 0;
        };
        return { meals, beat };
    };
    let repairs = 0;
    for (let guard = 0; guard < MAX_REPAIRS; guard++) {
        const { meals, beat } = readDay();
        const byLeg = new Map();
        for (const block of blocks) {
            for (const run of block.runs) {
                if (!run || run.garage) continue;
                if (run.startTrimmed === true || run.endTrimmed === true) continue;
                const key = String(run.startStopId || '') + '||' + String(run.endStopId || '');
                if (!byLeg.has(key)) byLeg.set(key, []);
                byLeg.get(key).push({ run, block });
            }
        }
        let fixed = false;
        for (const list of byLeg.values()) {
            list.sort((a, b) => a.run.startMinute - b.run.startMinute);
            for (let i = 1; i < list.length; i++) {
                const gap = Number(list[i].run.startMinute) - Number(list[i - 1].run.startMinute);
                if (gap >= SEAT_MIN - 1e-9) continue;
                const { run, block } = list[i];
                const at = block.runs.indexOf(run);
                if (at <= 0) continue;
                const last = block.runs[block.runs.length - 1];
                const base = SEAT_MIN - gap;
                for (let add = base; add <= base + MAX_EXTRA_MIN - 1e-9; add += 1) {
                    if (latestEndMinute != null
                        && (Number(last && last.endMinute) || 0) + add > latestEndMinute + 1e-9) break;
                    // A LATER MEAL MOVES WITH THE TAIL, so it must not land on a meal another crew
                    // already has at the same stop, or two crews would eat in the same interval.
                    // The stand being lengthened itself is checked END to END: lengthening it
                    // moves its end (where the report reads the lunch) towards the next crew's
                    // meal end, which is how two lunches came to sit 7 min apart at stop_15
                    // while their starts stayed a full beat apart.
                    let clash = false;
                    for (let k = at; k < block.runs.length && !clash; k++) {
                        const standStop = String(block.runs[k - 1].endStopId || '');
                        const stand = (Number(block.runs[k].startMinute) || 0) - (Number(block.runs[k - 1].endMinute) || 0);
                        if (k === at ? (stand + add < targetStand - 1e-9) : !(stand >= targetStand - 1e-9)) continue;
                        const gapBeat = beat(standStop);
                        if (!(gapBeat > 0)) continue;
                        if (k === at) {
                            const shiftedEnd = (Number(block.runs[k].startMinute) || 0) + add;
                            for (const meal of meals.get(standStop) || []) {
                                if (meal.blockId === block.id) continue;
                                if (Math.abs((meal.endMinute ?? meal.minute) - shiftedEnd) < gapBeat - 1e-9) { clash = true; break; }
                            }
                            continue;
                        }
                        const here = (Number(block.runs[k - 1].endMinute) || 0) + add;
                        for (const meal of meals.get(standStop) || []) {
                            if (meal.blockId === block.id) continue;
                            if (Math.abs(meal.minute - here) < gapBeat - 1e-9) { clash = true; break; }
                        }
                    }
                    if (clash) continue;
                    for (let k = at; k < block.runs.length; k++) shiftRunLater(block.runs[k], add);
                    recomputeBlock(block, route);
                    repairs += 1;
                    fixed = true;
                    break;
                }
                if (fixed) break;
            }
            if (fixed) break;
        }
        if (!fixed) break;
    }
    return repairs;
}

function planGeneratedBreaks(runs, limits, route = null, prebuiltBlocks = null, routeKey = null, options = {}) {
    // The service end, so a meal is never planned onto a tail that is then trimmed away (which used
    // to look like a free meal: the shift fell outside the span and the stand vanished with the run).
    const latestEndMinute = options && Number.isFinite(Number(options.latestEndMinute))
        ? Number(options.latestEndMinute) : null;
    // PEAK WINDOWS (the app's periods when supplied, else the usual morning/evening peaks): a meal
    // whose stand lies mostly inside a peak is not booked there — the bus works the peak and eats
    // after it. The deal already honours this when it BOOKS a stand; this pass used to re-plant the
    // meal at 16:00 because it priced only headway cover, peak or not.
    const peakWindows = (() => {
        const raw = options && Array.isArray(options.peakWindows) ? options.peakWindows : null;
        if (!raw || !raw.length) return [[420, 540], [960, 1140]];
        const out = [];
        for (const w of raw) {
            const a = Array.isArray(w) ? Number(w[0]) : Number(w && (w.from != null ? w.from : w.fromMin));
            const b = Array.isArray(w) ? Number(w[1]) : Number(w && (w.to != null ? w.to : w.toMin));
            if (Number.isFinite(a) && Number.isFinite(b) && b > a) out.push([a, b]);
        }
        return out.length ? out : [[420, 540], [960, 1140]];
    })();
    const peakOverlap = (start, end) => {
        let total = 0;
        for (const [a, b] of peakWindows) {
            const lo = Math.max(start, a), hi = Math.min(end, b);
            if (hi > lo) total += hi - lo;
        }
        return total;
    };
    const working = Array.isArray(runs) ? runs.slice() : [];
    const blocks = Array.isArray(prebuiltBlocks) ? prebuiltBlocks : assignBlocks(working, limits);
    // Meals sit at REST stops, not at every end stop (owner, 2026-12-02): an end stop is a place to
    // park and turn around, and it may have no meal accommodation at all. A rest stop that is not an
    // end stop is still eligible, which is what makes a circular route with no end stops (a stand at
    // its own loop start) plannable.
    const lunchStops = route ? new Set(restStopsInForce(route, limits, routeKey)) : null;
    // A MEAL GOES WHERE THE FLEET CAN AFFORD IT (owner, 2026-12-08). The boundary was chosen by its
    // distance to the middle of the block, and every block of a wave is the same shape, so each wave's
    // crews ate one after another at the same stop and the stop lost its beat for the length of the
    // clump: on Route 39 23 lunches sat in two windows and left a 101-min hole. A stand costs the
    // timetable nothing when other buses still call at that stop while the bus is eating, so each
    // candidate boundary is priced by the departures OTHER blocks make at that stop during the meal.
    // The meal then sits where the day has cover — in the overlap between two waves, where both
    // waves' buses are on the road — and never needs a relief crew the rules did not nominate.
    const departureIndex = new Map();
    const indexDepartures = () => {
        departureIndex.clear();
        for (const other of blocks) {
            for (const run of other.runs) {
                const stopId = String(run.startStopId || '');
                if (!stopId) continue;
                if (!departureIndex.has(stopId)) departureIndex.set(stopId, []);
                departureIndex.get(stopId).push({ minute: Number(run.startMinute), blockId: other.id });
            }
        }
        for (const list of departureIndex.values()) list.sort((a, b) => a.minute - b.minute);
    };

    // The beat a stop runs at: the median gap between the departures other buses make there.
    const beatAtStop = (stopId) => {
        const list = departureIndex.get(String(stopId));
        if (!list || list.length < 2) return 0;
        const gaps = [];
        for (let i = 1; i < list.length; i++) gaps.push(list[i].minute - list[i - 1].minute);
        gaps.sort((a, b) => a - b);
        const middle = gaps[Math.floor(gaps.length / 2)];
        return Number.isFinite(middle) ? middle : 0;
    };
    // A MEAL ANOTHER BUS HAS ALREADY BOOKED IS TIME THE STOP IS TAKEN (owner, 2026-12-09). The deal
    // books each bus's stand before the trips are given out; a meal planted afterwards inside that
    // beat would put two crews off the road at one stop at once, which is the clump the cover rule of
    // 2026-12-08 removed. So a candidate inside another bus's booked beat is not eligible.
    const bookedMealMinutes = new Map();
    const readBookedMeals = () => {
        bookedMealMinutes.clear();
        for (const block of blocks) {
            for (const meal of block.bookedMeals || []) {
                const stopId = String(meal.stopId || '');
                if (!stopId) continue;
                if (!bookedMealMinutes.has(stopId)) bookedMealMinutes.set(stopId, []);
                bookedMealMinutes.get(stopId).push({ minute: Number(meal.minute) || 0, blockId: block.id });
            }
        }
    };
    const mealBeatTaken = (stopId, minute, block) => {
        const list = bookedMealMinutes.get(String(stopId));
        if (!list || !list.length) return false;
        const beat = beatAtStop(stopId);
        if (!(beat > 0)) return false;
        return list.some(entry => entry.blockId !== block.id
            && Math.abs(entry.minute - minute) < beat - 1e-9);
    };
    // EVERY STAND THE DAY ALREADY GIVES A BUS IS A MEAL IT MAY TAKE (owner, 2026-12-09). A long idle
    // stand at a rest stop is a lunch whether the planner planted it or the deal left it there, so all
    // of them are read once, and a meal is not planted inside another bus's beat at that stop.
    const readMealSites = (target) => {
        for (const block of blocks) {
            for (let i = 1; i < block.runs.length; i++) {
                const stopId = String(block.runs[i - 1].endStopId || '');
                if (!stopId) continue;
                if (lunchStops && !lunchStops.has(stopId)) continue;
                const stand = Number(block.runs[i].startMinute) - Number(block.runs[i - 1].endMinute);
                if (!(stand >= target - 1e-9)) continue;
                if (!bookedMealMinutes.has(stopId)) bookedMealMinutes.set(stopId, []);
                bookedMealMinutes.get(stopId).push({
                    minute: Number(block.runs[i - 1].endMinute) || 0, blockId: block.id
                });
            }
        }
    };
    const coverAt = (stopId, from, to, block) => {
        const list = departureIndex.get(String(stopId));
        if (!list || !(to > from)) return 0;
        let count = 0;
        for (const entry of list) {
            if (entry.minute < from) continue;
            if (entry.minute > to) break;
            if (entry.blockId !== block.id) count += 1;
        }
        return count;
    };
    // WHAT THE DAY LOOKS LIKE IF THIS BOUNDARY TAKES THE MEAL. The meal moves every later run of one
    // block by the minutes its stand is short, so the cost of a boundary is the widest hole the day is
    // LEFT with at any one stop — the same "price the resulting figure, not the extra gap" rule
    // headwayAfterRemoval() uses for a shift cut. Cover alone was not enough: it notices that another
    // bus still calls at the stop, not that 23 buses eating in the same two hours leaves the evening
    // short, and the clump simply moved from 17:00 to 19:00.
    const worstGapIfShifted = (probeBlock, shiftFrom, shiftAdd) => {
        // Read on ONE LEG, like the finished report (owner, 2026-12-08/09): a bus leaving for a
        // different place is not service on this stream, and a cut lap is not service at all. The
        // meal is then bought by the gaps riders would meet, never by a planning edge.
        const byLeg = new Map();
        for (const other of blocks) {
            const runs = other.runs;
            const shift = other === probeBlock ? Number(shiftAdd) || 0 : 0;
            for (let i = 0; i < runs.length; i++) {
                const run = runs[i];
                if (!run || run.garage) continue;
                if (run.startTrimmed === true || run.endTrimmed === true) continue;
                const stopId = String(run.startStopId || '');
                if (!stopId) continue;
                const legKey = stopId + '||' + String(run.endStopId || '');
                const minute = Number(run.startMinute) + (shift && i >= shiftFrom ? shift : 0);
                if (!byLeg.has(legKey)) byLeg.set(legKey, []);
                byLeg.get(legKey).push(minute);
            }
        }
        const gaps = [];
        for (const list of byLeg.values()) {
            list.sort((a, b) => a - b);
            for (let i = 1; i < list.length; i++) gaps.push(list[i] - list[i - 1]);
        }
        if (!gaps.length) return { worst: 0, excess: 0 };
        const sorted = gaps.slice().sort((a, b) => a - b);
        const middle = Math.floor(sorted.length / 2);
        const interval = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
        let worst = 0;
        let excess = 0;
        let holes = 0;
        for (const gap of gaps) {
            if (gap > worst) worst = gap;
            const over = gap - interval * 1.5;
            if (over > 1e-9) { excess += over; holes += 1; }
        }
        return { worst, excess, holes };
    };
    indexDepartures();
    const targetStandFloor = Math.max(limits.lunchMinMin, limits.specialBreakMin);
    readBookedMeals();
    readMealSites(limits.lunchMinMin);
    let placed = 0;
    // Runs the engine had to CUT at a rest stop the bus only passes through, and where. Reported, not
    // hidden: each cut leaves two shortened runs in the day.
    let cuts = 0;
    const cutStops = [];
    for (const block of blocks) {
        const duration = block.endMinute - block.startMinute;
        if (!(duration > limits.lunchThresholdMin)) { block.lunchStops = []; continue; }
        // A block gets exactly the number of lunches its length owes: one at the lunch
        // threshold, a second only past the second-lunch threshold. The old arithmetic divided the
        // block into 240-min slices and could place four meals in a 1,041-min day; that moved runs
        // nobody needed to move and still left the tail of a split block with none. Whether a split
        // tail needs a meal is decided after the split, by running this function again on the final
        // blocks.
        const breaks = lunchesForSpan(duration, limits);
        const targetStand = Math.max(limits.lunchMinMin, limits.specialBreakMin);
        // This planner runs again after every split, and a block that already has a legal stand must
        // not be given another one just because the pass started over. Count the stands that already
        // qualify as meals, seed the distinct-stop set with them, and only fill the remaining owed
        // meals AFTER the last existing one. Without this, each pass could add a second 45-min stand
        // before the first, shifting the whole tail again and pushing a 23:00 service past 03:30.
        const existingMeals = [];
        for (let i = 1; i < block.runs.length; i++) {
            const standStop = block.runs[i - 1] ? block.runs[i - 1].endStopId : null;
            if (lunchStops && !lunchStops.has(String(standStop))) continue;
            const stand = Math.max(0, block.runs[i].startMinute - block.runs[i - 1].endMinute);
            if (stand < targetStand) continue;
            // A stand that lies mostly in a peak is idle time, not the meal: the driver still owes
            // the meal, and it is planted where the peak is not. Counting it here would leave the
            // lunch sitting at 16:00 with the report believing the meal was taken. (The DEAL
            // books by the stricter >15-min rule; this recognition keeps the pass's own line.)
            if (peakOverlap(Number(block.runs[i - 1].endMinute), Number(block.runs[i - 1].endMinute) + targetStand) > targetStand / 2) continue;
            existingMeals.push({ index: i, stop: String(standStop) });
        }
        // A stand the timetable already leaves INSIDE a run (a mid-route dwell at a rest stop) is a
        // real stand too: once it is as long as a meal it IS the meal, and no run needs cutting.
        for (let r = 0; r < block.runs.length; r++) {
            const times = Array.isArray(block.runs[r].stopTimes) ? block.runs[r].stopTimes : [];
            for (let k = 1; k < times.length - 1; k++) {
                const stopId = String((times[k] && times[k].stopId) || '');
                if (!stopId || (lunchStops && !lunchStops.has(stopId))) continue;
                if ((Number(times[k].dwellMin) || 0) < targetStand) continue;
                existingMeals.push({ index: r + 1, stop: stopId });
            }
        }
        // Successive lunches must sit at DIFFERENT rest stops. If another rest stop is available,
        // prefer it even when the same stop is closer to the nominal target; otherwise a second
        // vehicle is the only legal answer and splitBlocksForLunch() makes that call.
        const usedLunchStops = new Set(existingMeals.map(meal => meal.stop));
        const placedLunchStops = existingMeals.slice(0, breaks).map(meal => meal.stop);
        // Fill-in meals are searched from the block start, skipping stands already counted
        // as meals (by index) — NOT from after the last existing one. The deal may book only
        // the SECOND stand of a 3-lap day (the first ends before the lunch clock is due), and
        // searching only after it left the owed first lunch unplantable: the overnight
        // 723-min duty whose only counted stand was its second lunch.
        const existingIndices = new Set(existingMeals.map(meal => meal.index));
        let previousIndex = existingMeals.length ? Math.max(...existingMeals.map(meal => meal.index)) : 0;
        // A meal must reset the continuous-driving clock BEFORE the legal ceiling. The nominal
        // one-third/two-thirds target can sit after that point on a block of long runs, and a lunch
        // there would leave 343 driving minutes on the clock even though the meal exists. Use the
        // last stand that still complies, not the closest one to a target that is already too late.
        const resetMin = 10;
        const driveCeiling = (Number(limits.maxContinuousDrivingMin) || 0) + (Number(limits.shiftToleranceMin) || 0);
        const drivingBefore = (at) => {
            let minutes = 0;
            for (let i = at - 1; i >= 0; i--) {
                minutes += Number(block.runs[i].driveMinutes) || 0;
                if (i === 0) break;
                const stand = block.runs[i].startMinute - block.runs[i - 1].endMinute;
                if (stand >= resetMin) break;
            }
            return minutes;
        };
        for (let n = existingMeals.length + 1; n <= breaks; n++) {
            const target = block.startMinute + (duration * n) / (breaks + 1);
            let chosen = null;
            let chosenUnused = null;
            let outside = null;
            let outsideUnused = null;
            // The old fallback, kept as the LAST resort: the boundary nearest the middle of the block,
            // whatever the continuous clock says, so a block with no legal stand still gets the meal
            // the report then names (instead of silently keeping no meal at all).
            let nearest = null;
            // A meal belongs in the MIDDLE of the block: the cost rule decides which boundary inside
            // that band leaves the day evenest, not that a driver should eat at 18:55 because it moves
            // the fewest runs. The band is the middle third, the same place the old target looked.
            const bandFrom = block.startMinute + duration / 3;
            const bandTo = block.startMinute + (duration * 2) / 3;
            // More cover first, then the boundary nearest the middle of the shift: the target still
            // decides WHERE in the block the meal belongs, and the fleet decides between boundaries
            // that keep the day even.
            // The cost is the day's own evenness: every hole costs its excess minutes PLUS a fixed
            // 12 min, so one 60-min hole is worth four 30-min ones rather than being free. Then the
            // widest single gap, then cover, then the boundary nearest the middle of the shift.
            const costOf = (candidate) => candidate.excess + 12 * candidate.holes
                // A meal mostly inside a peak is priced out of the choice entirely while any
                // boundary outside the peak exists; the headway cost still decides among the rest.
                + (candidate.peak > targetStand / 2 ? 100000 : candidate.peak * 2);
            const better = (candidate, current) => !current
                || costOf(candidate) < costOf(current) - 1e-9
                || (Math.abs(costOf(candidate) - costOf(current)) <= 1e-9
                    && (candidate.worstGap < current.worstGap - 1e-9
                        || (Math.abs(candidate.worstGap - current.worstGap) <= 1e-9
                            && (candidate.cover > current.cover
                                || (candidate.cover === current.cover && candidate.distance < current.distance)))));
            for (let i = previousIndex + 1; i < block.runs.length; i++) {
                if (existingIndices.has(i)) continue;
                const run = block.runs[i];
                // A lunch may use any stand at a designated REST stop, not only a driver-change
                // point, and NEVER at a boundary that is neither a rest stop nor an end stop:
                // such a boundary is a garage movement. reliefStops governs a DRIVER change, not
                // the meal.
                const standStop = block.runs[i - 1] ? block.runs[i - 1].endStopId : null;
                if (lunchStops && !lunchStops.has(String(standStop))) continue;
                const distance = Math.abs(run.startMinute - target);
                if (!nearest || distance < nearest.distance) nearest = { i, distance };
                if (drivingBefore(i) > driveCeiling) continue;
                const previous = block.runs[i - 1];
                const stand = Math.max(0, Number(run.startMinute) - Number(previous.endMinute));
                const shortfall = Math.max(0, targetStand - stand);
                // A boundary near the END of the block shifts almost nothing — but the minutes it adds
                // land past the service end, where the tail is trimmed and the meal disappears with it.
                const shiftedEnd = Number(block.runs[block.runs.length - 1].endMinute) + shortfall;
                if (latestEndMinute != null && shiftedEnd > latestEndMinute + 1e-9) continue;
                // Not inside a meal another bus has already booked at this stop.
                if (mealBeatTaken(standStop, Number(previous.endMinute), block)) continue;
                // The bus is away from this stop from the minute it arrives until it leaves the meal,
                // so the cover that matters is the departures other blocks make in that window.
                const cover = coverAt(standStop, Number(previous.endMinute), Number(run.startMinute) + shortfall, block);
                const cost = worstGapIfShifted(block, i, shortfall);
                const peak = peakOverlap(Number(previous.endMinute), Number(previous.endMinute) + targetStand);
                const candidate = { i, distance, cover, worstGap: cost.worst, excess: cost.excess, holes: cost.holes, peak };
                const unused = !usedLunchStops.has(String(standStop));
                if (run.startMinute >= bandFrom - 1e-9 && run.startMinute <= bandTo + 1e-9) {
                    if (better(candidate, chosen)) chosen = candidate;
                    if (unused && better(candidate, chosenUnused)) chosenUnused = candidate;
                } else {
                    if (better(candidate, outside)) outside = candidate;
                    if (unused && better(candidate, outsideUnused)) outsideUnused = candidate;
                }
            }
            const picked = chosenUnused || chosen || outsideUnused || outside;
            let index = picked ? picked.i : (nearest ? nearest.i : -1);
            // If every stand is over the continuous ceiling, there is no legal meal on this block;
            // still place one at the closest boundary so the report can name the overrun rather than
            // silently drop the obligation.
            if (index <= 0) {
                // NO stand at a rest stop anywhere in the block — the bus PASSES rest stops without
                // ever standing at one. Cut the run at the rest stop nearest the meal's place in the
                // day, stand there, and let the tail carry on: both halves are shortened runs, and
                // the timeline already paints those yellow.
                const cut = route ? nearestMidRunMealStop(block, target, lunchStops, usedLunchStops) : null;
                if (!cut) continue;
                const times = block.runs[cut.runIndex].stopTimes;
                const dwell = Math.max(0, Number(times[cut.stopIndex].dwellMin) || 0);
                const addMinutes = targetStand - dwell;
                const pieces = splitRunForMeal(route, block.runs[cut.runIndex], cut.stopIndex, addMinutes);
                if (!pieces) continue;
                block.runs.splice(cut.runIndex, 1, pieces[0], pieces[1]);
                for (let i = cut.runIndex + 2; i < block.runs.length; i++) shiftRunLater(block.runs[i], addMinutes);
                recomputeBlock(block, route);
                indexDepartures();
                usedLunchStops.add(cut.stopId);
                placedLunchStops.push(cut.stopId);
                cutStops.push(cut.stopId);
                cuts += 1;
                placed += 1;
                // The block's run list changed, so where its remaining meals fall is no longer known
                // here. Stop this block's meal loop; the next pass re-counts it from the new runs.
                break;
            }
            previousIndex = index;
            const chosenStop = block.runs[index - 1] ? block.runs[index - 1].endStopId : null;
            usedLunchStops.add(String(chosenStop));
            placedLunchStops.push(String(chosenStop));
            // One stand, both obligations: place the LONGER of the lunch and special-break minima, so
            // the same stand also pays a special break if the continuous clock has reached its limit.
            // The lunch alone would reset the 10-min clock, but a day that is already over 270 min owes
            // the 45-min break, and one longer stand pays both without a second stop.
            const stand = Math.max(0, block.runs[index].startMinute - block.runs[index - 1].endMinute);
            // This meal now takes the stop for one beat, so a later block does not plant one on it.
            if (!bookedMealMinutes.has(String(chosenStop))) bookedMealMinutes.set(String(chosenStop), []);
            bookedMealMinutes.get(String(chosenStop)).push({
                minute: Number(block.runs[index - 1].endMinute) || 0, blockId: block.id
            });
            // A stand longer than lunchMax is still a legal lunch; lunchMax caps the PAID lunch,
            // which buildDuties() already applies. Skipping it here would throw away the only
            // available meal on a block whose turn-around happens to be long.
            if (stand >= targetStand) continue;
            const add = targetStand - stand;
            if (!(add > 0)) continue;
            for (let i = index; i < block.runs.length; i++) shiftRunLater(block.runs[i], add);
            const last = block.runs[block.runs.length - 1];
            block.endMinute = last.endMinute;
            block.endStopId = last.endStopId;
            block.spreadMinutes = block.endMinute - block.startMinute;
            block.blockMinutes = Math.max(0, block.spreadMinutes);
            placed += 1;
            // The runs moved, so where the fleet has cover moved with them.
            indexDepartures();
        }
        block.lunchStops = placedLunchStops;
    }
    // The meal pass above can leave the continuous clock running because every stand it did not
    // use is only 5-6 minutes. Add the reset stands after the meals are fixed, so a meal is never
    // moved by a reset and the reset is never counted as one of the owed meals.
    const resetStands = insertGeneratedResetStands(blocks, limits, route);
    // After the reset stands have moved what they will, the day gets its last word on the beat.
    const separated = separateCollidingRuns(blocks, route, latestEndMinute, lunchStops,
        Math.max(limits.lunchMinMin, limits.specialBreakMin));
    // A cut replaced one run with two, so the snapshot handed in no longer describes the day. Return
    // the blocks' own runs then, in the order the day happens, or the new run would be lost.
    const outRuns = cuts ? blocks.flatMap(block => block.runs).sort(runOrder) : working;
    return { runs: outRuns, blocks, placed, rests: resetStands.placed, separated, cuts, cutStops };
}

/**
 * THE LAST-RESORT CUT (owner, 2026-02-23). A generated day that still exceeds the continuous-driving
 * limit plus the legal-exception tolerance cannot be made legal by moving a departure or finding a
 * stand. The engine is then allowed ONE visible repair: cut the final run of the block at the LAST
 * boundary it reaches while the driving clock still complies with (limit + tolerance). The tail after
 * that boundary is not run by this bus. The cut is returned to the caller so the report can flag it
 * YELLOW — it is a legal plan the engine had to change, not a red violation and not a silent edit.
 *
 * Only an ENDING boundary is eligible: a cut ends the run, and a starting-only mark says where a
 * run may begin, not where one may finish. An end stop without the ending mark is a turn-around,
 * not a place to cut the service short.
 */
/**
 * THE SHIFTS INSIDE ONE BUS'S DAY. A gap longer than the rest cap ENDS a shift, and so does a second
 * gap longer than a lunch, because a split shift takes only one rest between its parts (owner,
 * 2026-12-05). Each window is a [from, to) range of run indices that one driver could actually work.
 */
function shiftWindows(runs, capMin, mealMaxMin) {
    const windows = [];
    let from = 0;
    let longGaps = 0;
    for (let i = 1; i < runs.length; i++) {
        const gap = Number(runs[i].startMinute) - Number(runs[i - 1].endMinute);
        if (gap > capMin || (gap > mealMaxMin && longGaps >= 1)) {
            windows.push({ from, to: i });
            from = i;
            longGaps = 0;
            continue;
        }
        if (gap > mealMaxMin) longGaps += 1;
    }
    windows.push({ from, to: runs.length });
    return windows;
}

/**
 * The shift clock one driver would carry over runs[from..to): driving plus every stand short enough
 * to stay on duty. This is the same arithmetic buildDuties() uses (`workedSpanMin = span - rests`),
 * so a repair made here is measured by the clock that will judge it.
 */
function runsShiftMinutes(runs, from, to, resetMin = CONTINUOUS_RESET_MIN) {
    let minutes = 0;
    for (let i = from; i < to; i++) {
        minutes += Number(runs[i].driveMinutes) || 0;
        if (i === from) continue;
        const gap = Number(runs[i].startMinute) - Number(runs[i - 1].endMinute);
        // A stand of EXACTLY the reset length is ON DUTY, the same way buildDuties() counts it.
        if (gap <= resetMin) minutes += Math.max(0, gap);
    }
    return minutes;
}

/**
 * REPLACE DAYTIME DRIVING WITH A GAP REST, NOT A VIOLATION (owner, 2026-12-04).
 *
 * A fixed-fleet day cannot add a bus and a route with no relief point cannot hand a bus over, so a
 * block whose shift clock runs past maxShift used to end as a red violation. The owner's answer: the
 * engine may CUT THE MIDDLE OF THE DAY — take the runs nearest midday out of this bus's day, so the
 * driver is off duty for that stretch — and it must say so. A stand alone cannot do it: a longer
 * stand is already excluded from the shift clock, so only removing work shortens it.
 *
 * The rules of the cut:
 *   - only MIDDLE runs: the first and last stay, so the service span the planner asked for is not
 *     quietly shortened at its ends;
 *   - the hole left behind is the shift's ONE rest between parts: off-duty, so the shift clock does
 *     not count it, and no longer than maxRestBetweenPartsMin (owner, 2026-12-05). A hole the
 *     timetable could only offer longer than that is not this shift's rest - the pause would be a
 *     second shift - so no cut is taken there;
 *   - ONE hole per shift window: a duty never carries two gap rests (two purple stands);
 *   - the bus must be standing at a REST stop where the hole begins, because that is where the owner
 *     allows a split shift to pause;
 *   - runs are removed until the shift clock fits, but only inside that one hole;
 *   - among the eligible holes, the one that leaves the SMALLEST widest daytime headway is chosen —
 *     the price of a cut is the worst 10:00–16:00 gap that is left at any one stop once it has been
 *     taken, measured against every bus's departures on the route, not how near it sits to noon.
 *     Pricing the EXTRA hole instead was wrong: it preferred a hole that merges into a stop's
 *     existing wide gap over a small hole somewhere already well served, and made the printed
 *     `daytimeHeadway` worse. Equal prices go to the smaller gap over the whole day (the printed
 *     figure cannot see a hole that straddles the window's edge), then to the middle of the day;
 *   - the daily-driving clock is NOT touched by this: a rest cannot un-drive a minute, so a block
 *     over its driving limit remains a relief/vehicle problem and the report says so.
 */
/**
 * Which runs depart where, for the whole route: the engine needs the OTHER buses' calls to price a
 * cut, because a stop another bus still serves loses nothing when this one stops calling there.
 */
function departurePicture(blocks) {
    const byStop = new Map();
    for (const block of Array.isArray(blocks) ? blocks : []) {
        for (const run of Array.isArray(block && block.runs) ? block.runs : []) {
            const stopId = String(run.startStopId || run.fromStopId || '');
            const at = Math.round(Number(run.startMinute));
            if (!stopId || !Number.isFinite(at)) continue;
            if (!byStop.has(stopId)) byStop.set(stopId, []);
            byStop.get(stopId).push({ minute: at, runId: String(run.id || '') });
        }
    }
    for (const list of byStop.values()) list.sort((a, b) => a.minute - b.minute);
    return byStop;
}

/**
 * WHAT A HOLE WOULD LEAVE BEHIND, in two numbers.
 *
 * `worst` is the widest 10:00–16:00 gap between two departures that STAY, at any ONE stop — the same
 * thing `daytimeHeadway()` prints for the finished plan, read from the whole route, so a stop another
 * bus still calls at keeps its own headway. That is what a cut is priced by: the worst the day is
 * left with, not the extra gap this one hole opens (a hole that swallows a stop's existing wide gap
 * can look cheap that way while making the printed figure worse).
 *
 * `allDay` is the same widest gap with NO window at all: every departure counts, the way a passenger
 * feels the day. It is only a tie-break, but an essential one. The printed figure drops every
 * departure outside 10:00–16:00, so without it a hole at 09:30 is free for every window in the
 * middle of the day (the figure cannot see the gap) and the choice drifts to the window's edge, or
 * to the peak, for no reason a passenger would recognise.
 */
function headwayAfterRemoval(picture, removedRuns, window = DAYTIME_WINDOW) {
    const gone = Array.isArray(removedRuns) ? removedRuns : [];
    const removedIds = new Set(gone.map(run => String(run && run.id || '')));
    let worst = null;
    let allDay = null;
    const note = (gap, stopId, fromMinute, toMinute) => {
        if (!allDay || gap > allDay.minutes) allDay = { minutes: gap, stopId, fromMinute, toMinute };
        if (fromMinute < window.fromMinute || toMinute > window.toMinute) return;
        if (!worst || gap > worst.minutes) worst = { minutes: gap, stopId, fromMinute, toMinute };
    };
    for (const [stopId, entries] of picture) {
        let previous = null;
        for (const entry of entries) {
            if (removedIds.has(entry.runId)) continue;
            // Exactly `daytimeHeadway()` for `worst`: a departure outside the window is not in the
            // figure at all, so neither end of a counted gap may sit outside it.
            if (previous != null) note(entry.minute - previous, stopId, previous, entry.minute);
            previous = entry.minute;
        }
    }
    return { worst, allDay };
}

export function cutRunsForShiftClock(blocks, limits, route, routeKey = null) {
    const list = Array.isArray(blocks) ? blocks : [];
    const restStops = route ? new Set(restStopsInForce(route, limits, routeKey)) : new Set();
    const cap = Math.max(0, Number(limits.maxRestBetweenPartsMin) || 0);
    // A stand longer than a lunch is a rest between parts, so this is where a window's one gap rest
    // starts counting; a shift may hold only one.
    const mealCap = Math.max(0, Number(limits.lunchMaxMin) || 0);
    const maxShift = Number(limits.maxShiftMin);
    const out = { blocks: 0, runs: 0, minutes: 0, stops: [], fromMinute: null, toMinute: null, shiftCuts: [] };
    if (!(cap > 0) || !(maxShift > 0)) return out;
    const reset = CONTINUOUS_RESET_MIN;
    for (const block of list) {
        const runs = Array.isArray(block.runs) ? block.runs : [];
        if (runs.length < 3) continue;
        const initialLength = runs.length;
        // ONE GAP REST PER SHIFT (owner, 2026-12-05). A window takes at most ONE hole, and that hole
        // must itself be a legal rest - no longer than the rest cap - so a day never ends up with
        // two purple stands or a four-hour pause inside one shift.
        const holed = new Set();
        let guard = 0;
        while (guard++ < 8) {
            const windows = shiftWindows(runs, cap, mealCap);
            let target = null;
            let key = '';
            for (const window of windows) {
                key = String((runs[window.from] && runs[window.from].id) || window.from);
                if (holed.has(key)) continue;
                if (window.to - window.from < 3) continue;
                if (!(runsShiftMinutes(runs, window.from, window.to, reset) > maxShift)) continue;
                target = window;
                break;
            }
            if (!target) break;
            const middle = (Number(runs[target.from].startMinute) + Number(runs[target.to - 1].endMinute)) / 2;
            // Refreshed each pass: the holes just cut are no longer service, and the price of the next
            // hole depends on what the route still runs.
            const picture = departurePicture(list);
            // How many rests between parts this window ALREADY has: a second long gap is another
            // driver's day, so the hole may not become one.
            let longGaps = 0;
            for (let i = target.from + 1; i < target.to; i++) {
                if (Number(runs[i].startMinute) - Number(runs[i - 1].endMinute) > mealCap) longGaps += 1;
            }
            // A bus cannot be teleported: taking ONE leg out of a two-way day would leave the next
            // run starting at the other end. Cut a whole OUT-AND-BACK (or a loop run), so the bus
            // ends where it began, and the hole is a stand at ONE stop — the rest stop it rests at.
            //
            // THE HOLE GROWS ONLY AS FAR AS IT MUST. It starts at its smallest size, widens inside
            // the rest cap, and stops at the first size that brings the shift clock under the limit:
            // a hole wider than that buys a wider daytime gap for nothing, and one still over the
            // cap is not this shift's rest at all (owner, 2026-12-05).
            let pick = null;
            for (let i = target.from + 1; i < target.to - 1; i++) {
                const first = runs[i];
                const second = runs[i + 1];
                const returns = String(second.endStopId) === String(first.startStopId)
                    && String(second.startStopId) === String(first.endStopId);
                const loopRun = String(first.startStopId) === String(first.endStopId);
                if (!returns && !loopRun) continue;
                const stopId = String(runs[i - 1].endStopId || '');
                if (String(first.startStopId) !== stopId) continue;
                if (restStops.size && !restStops.has(stopId)) continue;
                // Out-and-back pairs are removed two at a time, so the hole grows by two runs.
                const step = loopRun ? 1 : 2;
                const gone = [];
                for (let k = i; k < target.to; k += step) {
                    // One run must stay after the hole for the bus to finish its day on.
                    if (k + step >= target.to) break;
                    const head = runs[k];
                    if (k > i) {
                        if (String(head.startStopId) !== String(runs[k - 1].endStopId)) break;
                        if (step === 2 && !(String(runs[k + 1].endStopId) === String(head.startStopId)
                            && String(runs[k + 1].startStopId) === String(head.endStopId))) break;
                    }
                    for (let g = 0; g < step; g++) gone.push(runs[k + g]);
                    const after = runs[k + step];
                    const hole = Number(after.startMinute) - Number(runs[i - 1].endMinute);
                    // THE HOLE IS THE SHIFT'S ONE REST BETWEEN PARTS: at most
                    // maxRestBetweenPartsMin, and not a second long gap for a window that has one.
                    if (!(hole > 0) || hole > cap) break;
                    if (hole > mealCap && longGaps >= 1) break;
                    // The clock the day would keep: the window's own runs minus the ones taken out,
                    // with the new hole too long to be on duty. Measured, not estimated - a hole can
                    // swallow the short stands around it, which is worth minutes the arithmetic misses.
                    const holeRuns = new Set(gone);
                    const kept = runs.slice(target.from, target.to).filter(run => !holeRuns.has(run));
                    const rest = runsShiftMinutes(kept, 0, kept.length, reset);
                    if (Math.round(rest * 60) > Math.round(maxShift * 60)) continue;
                    const distance = Math.abs(Number(first.startMinute) - middle);
                    // Price the window by the widest daytime headway the route is LEFT with, not by
                    // the extra gap this one hole opens: a hole that swallows a stop's existing wide
                    // gap can look cheap while making the printed daytimeHeadway worse. Equal prices
                    // go to the smaller gap over the whole day (the printed figure cannot see past
                    // the window's edge), then to the middle of the day.
                    const priced = headwayAfterRemoval(picture, gone.slice());
                    const cost = priced.worst ? priced.worst.minutes : 0;
                    const day = priced.allDay ? priced.allDay.minutes : 0;
                    const better = !pick || cost < pick.cost
                        || (cost === pick.cost && day < pick.day)
                        || (cost === pick.cost && day === pick.day && distance < pick.distance);
                    if (better) {
                        pick = { index: i, stopId, hole, distance, cost, day, count: gone.length };
                    }
                    break;   // this hole is as small as it can be while the shift fits
                }
            }
            if (!pick) { holed.add(key); continue; }
            const removed = runs.splice(pick.index, pick.count);
            // Record the shift-cut gap as a stand for the timeline
            const gapStart = Number(runs[pick.index - 1].endMinute);
            out.shiftCuts.push({
                kind: 'shift-cut',
                atMinute: gapStart,
                stopId: pick.stopId,
                minutes: pick.hole,
                fromMinute: pick.distance ? Number(removed[0].startMinute) : null,
                toMinute: pick.distance ? Number(removed[removed.length - 1].endMinute) : null
            });
            for (const run of removed) {
                out.runs += 1;
                out.minutes += Number(run.driveMinutes) || 0;
                const from = Number(run.startMinute);
                const to = Number(run.endMinute);
                if (out.fromMinute == null || from < out.fromMinute) out.fromMinute = from;
                if (out.toMinute == null || to > out.toMinute) out.toMinute = to;
            }
            if (!out.stops.includes(pick.stopId)) out.stops.push(pick.stopId);
            holed.add(key);
        }
        if (runs.length < initialLength) {
            out.blocks += 1;
            recomputeBlock(block, route);
        }
    }
    return out;
}

function cutFinalRunAtCompliantBoundary(block, route, limits) {
    const runs = block && Array.isArray(block.runs) ? block.runs : [];
    if (!runs.length) return null;
    // A cut ENDS a run, so only an ENDING boundary can host it. A starting-only mark says a
    // run may begin there, not that one may finish there.
    const boundaryIds = new Set(
        (Array.isArray(route && route.endBoundaries) ? route.endBoundaries : []).map(String)
    );
    if (!boundaryIds.size) return null;
    const secondsOf = (minutes) => Math.round((Number(minutes) || 0) * 60);
    const reset = secondsOf(CONTINUOUS_RESET_MIN);
    const ceiling = secondsOf(limits.maxContinuousDrivingMin) + secondsOf(limits.shiftToleranceMin);
    const clockOfRun = (run, fromIndex = 0, toIndex = null, startClock = 0) => {
        const times = Array.isArray(run && run.stopTimes) ? run.stopTimes : [];
        const legs = Array.isArray(run && run.legMinutes) ? run.legMinutes : [];
        const last = toIndex == null ? times.length - 1 : Math.min(toIndex, times.length - 1);
        let clock = startClock;
        for (let i = Math.max(0, fromIndex); i < last; i++) {
            clock += secondsOf(legs[i]);
            const dwell = secondsOf(times[i + 1] && times[i + 1].dwellMin);
            if (dwell >= reset) clock = 0;
        }
        return clock;
    };
    let carry = 0;
    for (let i = 0; i < runs.length - 1; i++) {
        carry = clockOfRun(runs[i], 0, null, carry);
        const gap = secondsOf(runs[i + 1].startMinute - runs[i].endMinute);
        if (gap >= reset) carry = 0;
    }
    const lastRun = runs[runs.length - 1];
    const times = Array.isArray(lastRun.stopTimes) ? lastRun.stopTimes : [];
    const legs = Array.isArray(lastRun.legMinutes) ? lastRun.legMinutes : [];
    if (times.length < 3) return null;
    let clock = carry;
    let candidate = null;
    for (let i = 0; i < times.length - 1; i++) {
        clock += secondsOf(legs[i]);
        const nextStop = times[i + 1] && times[i + 1].stopId;
        if (clock <= ceiling && boundaryIds.has(String(nextStop))) {
            candidate = { index: i + 1, clock, stopId: String(nextStop) };
        }
        const dwell = secondsOf(times[i + 1] && times[i + 1].dwellMin);
        if (dwell >= reset) clock = 0;
    }
    // The final run is not over the ceiling: the ordinary rules already had room, so do not edit it.
    if (clock <= ceiling || !candidate || candidate.index >= times.length - 1) return null;
    const originalEndStopId = lastRun.endStopId;
    const originalEndMinute = lastRun.endMinute;
    const keptTimes = times.slice(0, candidate.index + 1);
    const keptLegs = legs.slice(0, candidate.index);
    const keptKm = (Array.isArray(lastRun.legKm) ? lastRun.legKm : []).slice(0, candidate.index);
    lastRun.endStopId = keptTimes[keptTimes.length - 1].stopId;
    lastRun.endMinute = keptTimes[keptTimes.length - 1].arriveMinute;
    lastRun.driveMinutes = keptLegs.reduce((sum, value) => sum + (Number(value) || 0), 0);
    lastRun.distanceKm = keptKm.reduce((sum, value) => sum + (Number(value) || 0), 0);
    lastRun.standingMinutes = keptTimes.slice(1, -1).reduce((sum, stop) => sum + (Number(stop.dwellMin) || 0), 0);
    lastRun.stopTimes = keptTimes;
    lastRun.legMinutes = keptLegs;
    lastRun.legKm = keptKm;
    lastRun.endTrimmed = true;
    block.distanceKm = runs.reduce((sum, run) => sum + (Number(run && run.distanceKm) || 0), 0);
    block.endMinute = lastRun.endMinute;
    block.endStopId = lastRun.endStopId;
    block.spreadMinutes = block.endMinute - block.startMinute;
    block.blockMinutes = Math.max(0, block.spreadMinutes);
    return {
        runId: lastRun.id,
        block: block.id,
        stopId: candidate.stopId,
        boundary: candidate.stopId,
        originalEndStopId,
        originalEndMinute,
        cutMinute: lastRun.endMinute,
        limitMin: limits.maxContinuousDrivingMin,
        toleranceMin: limits.shiftToleranceMin
    };
}

// Block and bus ids are labels for HUMANS, not engine keys. They are assigned before the last
// service-end trim, which can remove whole one-run blocks; without this pass the table would show
// B12 and then B17 with no B13-B16, as if four buses had gone missing. Every removal path ends
// here, so the displayed sequence is always dense and chronological. Renaming an id in a note the
// report already wrote keeps the advice attached to the block it is actually about.
function renumberBlocksDense(blocks) {
    const map = new Map();
    const list = Array.isArray(blocks) ? blocks : [];
    list.forEach((block, index) => {
        if (!block) return;
        const oldId = block.id;
        block.id = 'B' + (index + 1);
        block.busId = 'V' + (index + 1);
        if (oldId && oldId !== block.id) map.set(oldId, block.id);
    });
    return map;
}

// ── Feasibility: one verdict, one binding constraint, ranked escapes ──────────────
//
// A route's day can be impossible for three unrelated reasons, and the report used to say so in
// three unrelated ways: `violations` (one per duty — ten on route 74), `basicWarnings` (the fleet,
// the requested service end, a block beginning at the wrong boundary) and `verdict.notes` (what the
// engine did). A planner reading that has to work out which of the dozen sentences is the one that
// matters and what to change. This is the prototype of ONE object that answers both questions:
//
//     { ok, verdict, binding, also, escapes }
//
// `binding` is the constraint that must be dealt with first, named by its own key and carrying the
// arithmetic that makes it bind. `also` holds every other breached constraint in the same shape, so
// no warning is lost. `escapes` is a RANKED list of changes, cheapest first: a change of driver at a
// stand the timetable already gives costs no vehicle; another vehicle costs one; relaxing a
// statutory limit is the owner's decision and ranks last.
//
// The ORDER is a decision, not a score, and it says what the panel should ask first:
//   1. the fleet   — with the wrong number of buses there is no day to judge, only a different day;
//   2. the rules   — a statutory breach cannot be "declared away", so it outranks a shape question;
//   3. the end     — the only one whose cheapest escape is to accept the plan and restate the end.
// A constraint that can always be accepted last, or that is only a shape choice, must not be allowed
// to hide an illegal shift behind it.
//
// An escape is a CANDIDATE until it has been re-planned: `buildFeasibility()` is pure and cannot try
// one, so `verifyEscapes()` below builds the hypothetical day and marks what actually happened. Until
// then an escape carries no `works` flag, and nothing should present it as advice that will work.
//
// The numbers inside `binding` are the engine's own. `excess` is in the constraint's OWN unit:
// minutes for the rules (measured against the limit PLUS the legal-exception tolerance, which is what
// a violation is) and for the service end, vehicles for the fleet.

const FEASIBILITY_ORDER = Object.freeze(['fleet', 'rules', 'serviceEnd']);

const RULE_LABEL = Object.freeze({
    maxShiftMin: 'shift time',
    maxDailyDrivingMin: 'daily driving',
    maxContinuousDrivingMin: 'continuous driving',
    lunch: 'the lunch rule',
    other: 'the timetable'
});

const feasRound = (value) => Math.round((Number(value) || 0) * 10) / 10;

function feasClock(minute) {
    const m = Math.round(Number(minute) || 0);
    const hours = Math.floor(m / 60);
    const minutes = ((m % 60) + 60) % 60;
    return String(hours).padStart(2, '0') + ':' + String(minutes).padStart(2, '0');
}

function vehicleWord(count) {
    return count + ' vehicle' + (Math.abs(count) === 1 ? '' : 's');
}

// The stands a driver could actually change at, longest first. A stand is a candidate only when it
// is long enough to be a lunch on its own: that is the floor the engine applies to a handover.
function handoverOffers(duty, limits) {
    const floor = Number(limits.lunchMinMin) || 0;
    const taken = new Set((Array.isArray(limits.reliefStops) ? limits.reliefStops : []).map(String));
    const seen = new Map();
    for (const entry of Array.isArray(duty && duty.breaks) ? duty.breaks : []) {
        if (!entry || !entry.afterStopId) continue;
        if ((Number(entry.minutes) || 0) < floor) continue;
        if (taken.has(String(entry.afterStopId))) continue;
        const previous = seen.get(String(entry.afterStopId));
        if (!previous || Number(entry.minutes) > Number(previous.minutes)) seen.set(String(entry.afterStopId), entry);
    }
    return [...seen.values()].sort((a, b) => Number(b.minutes) - Number(a.minutes));
}

function ruleEscapes(group, duties, limits, stopLabel, canSetFleet) {
    const out = [];
    const key = group.key;
    // 1. A driver change at a stand the timetable already gives: no new vehicle, no extra minute.
    const duty = (Array.isArray(duties) ? duties : []).find(entry => entry && entry.id === group.worstDuty);
    const offers = handoverOffers(duty, limits);
    if (offers.length) {
        out.push({
            id: 'designate-relief',
            label: 'Designate a relief stop',
            detail: 'the worst duty already stands ' + feasRound(offers[0].minutes) + ' min at '
                + stopLabel(offers[0].afterStopId) + ', enough for a change of driver; a second driver takes over there',
            change: { rules: { reliefStops: [...new Set([...limits.reliefStops.map(String), String(offers[0].afterStopId)])] } },
            cost: 'no new vehicle'
        });
    }
    // 2. Another bus: the day's work is shared by one more driver. Only where the planner SETS the
    //    fleet. A headway day derives its buses from the cycle and the frequency, so "one more bus"
    //    is not a knob it has: offering it there would be a suggestion nothing can carry out.
    if (canSetFleet) {
        out.push({
            id: 'add-vehicle',
            label: 'Add a vehicle',
            detail: 'the work is split across one more bus and driver; the fleet here is the planner\'s input, '
                + 'so the day is regenerated at the new count',
            change: { fleetPlus: 1 },
            cost: '+1 vehicle'
        });
    }
    // 3. The 12-hour urban shift, where the breach is the shift clock and it would fit.
    if (key === 'maxShiftMin' && !limits.allow12hUrban && Number(group.worst) <= MAX_SHIFT_12H_MIN) {
        out.push({
            id: 'allow-12h',
            label: 'Opt in to 12-hour urban shifts',
            detail: 'the worst duty runs ' + feasRound(group.worst) + ' min, inside the 720-min ceiling the opt-in allows',
            change: { rules: { allow12hUrban: true, maxShiftMin: MAX_SHIFT_12H_MIN } },
            cost: 'owner decision: a longer day'
        });
    }
    // 4. Last, because it is the one change that is not a fact about the day but a decision about the
    //    law: raise the limit the duty broke, by exactly the minutes it is short. NOT offered for the
    //    shift clock: its ceiling is clamped to 600 min unless the 12-hour opt-in is on (and to 720
    //    with it), so "raise the shift limit to 670" is a change normalizeRules() would silently put
    //    back. The opt-in above is the escape that dimension actually has.
    if (key !== 'maxShiftMin' && Number.isFinite(Number(group.limit))) {
        const needed = Math.ceil(Number(group.limit) + Math.max(0, Number(group.excess) || 0));
        out.push({
            id: 'raise-limit',
            label: 'Raise the ' + group.label + ' limit to ' + needed + ' min',
            detail: 'the statutory limit is the department\'s to relax, not the engine\'s; this is the smallest '
                + 'figure that clears the worst duty',
            change: { rules: { [key]: needed } },
            cost: 'owner decision: relaxes a statutory limit'
        });
    }
    return out;
}

function fleetEscapes(binding, cycleMinutes) {
    const requested = Math.floor(Number(binding.limit) || 0);
    const used = Math.floor(Number(binding.worst) || 0);
    const out = [];
    if (used < requested) {
        // The day, not the fleet, is what is short: one idle bus needs one more cycle of work, and
        // that is a fact about the span rather than about the count. Asking for fewer buses is the
        // other way out, but it is NOT an exact change: Basic derives the interval as cycle ÷ fleet,
        // so a smaller fleet is a different day and has to be planned again to see what it fills.
        const cycle = Number(cycleMinutes);
        if (cycle > 0) {
            out.push({
                id: 'lengthen-day',
                label: 'Extend the service span by about ' + Math.ceil(cycle * (requested - used)) + ' min',
                detail: 'one full cycle of work per idle vehicle',
                change: { serviceEndPlusMin: Math.ceil(cycle * (requested - used)) },
                cost: 'longer day, same fleet'
            });
        }
        out.push({
            id: 'trim-fleet',
            label: 'Ask for ' + vehicleWord(used) + ' instead of ' + requested,
            detail: 'the day fills ' + vehicleWord(used) + ', so ' + vehicleWord(requested - used)
                + (requested - used === 1 ? ' has' : ' have') + ' no work; at a smaller fleet the interval is '
                + 'longer, so the plan has to be built again to see what it fills',
            change: { fleet: used },
            cost: 'no new vehicle'
        });
    } else {
        out.push({
            id: 'add-vehicle',
            label: 'Add ' + vehicleWord(used - requested),
            detail: 'the day needs ' + used + ' blocks; Basic regenerates the interval at the higher fleet, '
                + 'so the plan has to be built again at that count',
            change: { fleet: used },
            cost: '+' + (used - requested) + ' vehicle' + (used - requested === 1 ? '' : 's')
        });
        out.push({
            id: 'shorten-day',
            label: 'Shorten the service span',
            detail: 'less work needs fewer buses',
            change: { serviceEndMinusMin: 30 },
            cost: 'shorter day, same fleet'
        });
    }
    return out;
}

function serviceEndEscapes(binding) {
    const requested = Number(binding.limit) || 0;
    const lastArrival = Number(binding.worst) || 0;
    const out = [];
    if (lastArrival > requested) {
        const late = Math.ceil(lastArrival - requested);
        out.push({
            id: 'extend-end',
            label: 'Move the service end ' + late + ' min later',
            detail: 'the last arrival is ' + feasClock(lastArrival) + ', ' + late + ' min past the requested end',
            change: { serviceEnd: Math.round(lastArrival) },
            cost: 'later end'
        });
        out.push({
            id: 'end-earlier',
            label: 'Keep the requested end and drop the late run',
            detail: 'the day would finish at or before ' + feasClock(requested),
            change: { trimLateRuns: true },
            cost: 'one departure fewer'
        });
        return out;
    }
    const short = Math.ceil(Number(binding.excess) || 0);
    if (short > 0) {
        // The exact amount the end has to move is not the shortfall: the last bus still has to
        // travel from where it stopped to the ending boundary. So the change says "later", and the
        // reason says by how much at least, rather than pretending to a figure it cannot compute.
        out.push({
            id: 'extend-end',
            label: 'Move the service end later',
            detail: 'the last bus stops at ' + feasClock(lastArrival) + ', ' + short + ' min before the '
                + 'requested ' + feasClock(requested) + ', because the call at the ending boundary would '
                + 'pass it; the end has to move far enough to admit that call',
            change: { serviceEndPlusMin: short },
            cost: 'later end'
        });
        out.push({
            id: 'add-vehicle',
            label: 'Add a vehicle for the tail',
            detail: 'a bus that starts later can serve the end of the day at the boundary the others cannot reach',
            change: { fleetPlus: 1 },
            cost: '+1 vehicle'
        });
        out.push({
            id: 'accept-earlier-end',
            label: 'Declare the end at ' + feasClock(lastArrival),
            detail: 'keep the plan and stop claiming the day runs to ' + feasClock(requested),
            change: { serviceEnd: Math.round(lastArrival) },
            cost: 'shorter day'
        });
    }
    return out;
}

/**
 * The one feasibility verdict for a route's day. Pure, and derived only from what the plan already
 * measured: no re-planning, no clock, no round trip through the timetable.
 *
 * `violations` must carry `constraint` / `value` / `limit` (buildDuties writes them). `fleet` is
 * `{ requested, used }` or null when the mode does not promise an exact count; `serviceEnd` is
 * `{ requested, lastArrival, trimmedRuns, shortfallMin }` or null when the end is derived rather
 * than requested.
 */
function buildFeasibility(input) {
    const limits = input && input.limits ? input.limits : DEFAULT_DUTY_RULES;
    const violations = Array.isArray(input && input.violations) ? input.violations : [];
    const duties = Array.isArray(input && input.duties) ? input.duties : [];
    const tolerance = Number(limits.shiftToleranceMin) || 0;
    const candidates = [];

    // 1. The driver rules, grouped by the limit each violation names. Grouping is the whole point:
    //    ten duties over the same 540-min limit are ONE constraint, not ten warnings.
    const groups = new Map();
    for (const violation of violations) {
        const key = typeof violation.constraint === 'string' && violation.constraint ? violation.constraint : 'other';
        const value = Number(violation.value);
        const limit = Number(violation.limit);
        const group = groups.get(key) || {
            kind: 'rules', key, label: RULE_LABEL[key] || key, tolerance,
            limit, worst: value, worstDuty: violation.duty || null, affected: 0, reason: violation.reason
        };
        group.affected += 1;
        if (Number.isFinite(limit)) group.limit = limit;
        if (Number.isFinite(value) && (!Number.isFinite(group.worst) || value > group.worst)) {
            group.worst = value;
            group.worstDuty = violation.duty || group.worstDuty;
            group.reason = violation.reason;
        }
        groups.set(key, group);
    }
    for (const group of groups.values()) {
        group.excess = feasRound((Number(group.worst) || 0) - (Number(group.limit) || 0) - tolerance);
        group.detail = group.affected + ' of ' + duties.length + ' dut' + (duties.length === 1 ? 'y' : 'ies')
            + (group.affected === 1 ? ' exceeds ' : ' exceed ') + feasRound(group.limit)
            + ' min + ' + tolerance + ' min tolerance; the worst runs ' + feasRound(group.worst)
            + ' min, ' + feasRound(group.excess) + ' min past the ceiling';
        candidates.push(group);
    }

    // 2. The fleet. Every generated service promises EXACTLY the vehicles it has (a stored count, or
    //    the default one), so a mismatch — or trips no bus can drive — is a constraint of its own
    //    rather than a footnote in `basicWarnings`.
    const fleet = input && input.fleet ? input.fleet : null;
    const unserved = fleet ? Math.max(0, Math.floor(Number(fleet.unserved) || 0)) : 0;
    if (fleet && unserved > 0) {
        // Not enough vehicles for the TIMETABLE, which is a different fault from a fixed fleet the day
        // cannot fill: raising the count is the only exact repair, and the plan already worked out
        // the smallest fleet that would serve every departure.
        const requested = Math.max(1, Math.floor(Number(fleet.requested) || 1));
        const needed = Math.max(requested + 1, Math.floor(Number(fleet.needed) || 0));
        candidates.push({
            kind: 'fleet', key: 'fleetSize', label: 'the fleet',
            limit: requested, worst: needed, tolerance: 0, excess: unserved, affected: unserved,
            detail: unserved + ' departure' + (unserved === 1 ? '' : 's') + ' of the timetable '
                + (unserved === 1 ? 'has' : 'have') + ' no bus at the '
                + (fleet.defaulted ? 'default one-vehicle' : requested + '-vehicle') + ' fleet: one bus cannot '
                + 'be in two places at once, and ' + needed + ' vehicles would serve the whole day',
            reason: 'the service asks for more trips than the fleet can drive'
        });
    } else if (fleet && Number.isFinite(Number(fleet.requested)) && Number.isFinite(Number(fleet.used))
        && Math.floor(Number(fleet.requested)) !== Math.floor(Number(fleet.used))) {
        const requested = Math.floor(Number(fleet.requested));
        const used = Math.floor(Number(fleet.used));
        candidates.push({
            kind: 'fleet', key: 'fleetSize', label: 'the fleet',
            limit: requested, worst: used, tolerance: 0, excess: Math.abs(requested - used),
            affected: Math.abs(requested - used),
            detail: used < requested
                ? 'the day fills ' + vehicleWord(used) + ' of the ' + requested + ' asked for, so '
                    + vehicleWord(requested - used) + (requested - used === 1 ? ' has' : ' have') + ' no work'
                : 'the day needs ' + vehicleWord(used) + ', ' + (used - requested) + ' more than the '
                    + requested + ' asked for',
            reason: 'the fixed fleet does not cover the generated day'
        });
    }

    // 3. The requested service end. A day that stops short of the end the planner asked for is the
    //    wrong day before it is an illegal one, so it binds ahead of the driver rules.
    const end = input && input.serviceEnd ? input.serviceEnd : null;
    let acceptedEarlyEnd = false;
    if (end && Number.isFinite(Number(end.requested))) {
        const requested = Number(end.requested);
        const lastArrival = Number(end.lastArrival) || 0;
        const trimmed = Number(end.trimmedRuns) || 0;
        // A generated service ALWAYS stops a little before the end: a departure has to arrive by the
        // requested minute, so trimming the last one is the normal shape of the day, not a failure.
        // What binds is the bus that cannot reach the ending boundary at all (it finishes at an
        // internal end stop because the call at E would pass it), or an arrival past E.
        const shortfall = Math.max(0, Number(end.shortfallMin) || 0);
        const late = Math.max(0, lastArrival - requested);
        const worstGap = Number(end.worstGapMin) || 0;
        // A day that stops a little before the requested end is the wrong shape, not an illegal one:
        // when the shortfall is within the route's worst departure gap the plan is accepted as close
        // enough (the panel says so, yellow/orange), and only a shortfall beyond it — or a late
        // arrival — binds red.
        acceptedEarlyEnd = late === 0 && shortfall > 0 && shortfall <= worstGap + 1e-9;
        if ((shortfall > 0 || late > 0) && !acceptedEarlyEnd) {
            candidates.push({
                kind: 'serviceEnd', key: 'serviceEnd', label: 'the service end',
                limit: requested, worst: lastArrival, tolerance: 0,
                excess: feasRound(late > 0 ? late : shortfall),
                affected: trimmed > 0 ? trimmed : 1,
                detail: late > 0
                    ? 'the last arrival is ' + feasClock(lastArrival) + ', ' + feasRound(late) + ' min past the requested end ' + feasClock(requested)
                    : 'the day stops at ' + feasClock(lastArrival) + ', ' + feasRound(shortfall)
                        + ' min before the requested end ' + feasClock(requested) + ': the next call at the '
                        + 'ending boundary would arrive past it, so no bus reaches E as asked',
                reason: 'the requested service end cannot be met by this plan'
            });
        }
    }

    // One binding constraint, chosen by the order above; everything else is kept in `also`.
    // Within the driver rules the one that binds is the one the plan is FURTHEST past, measured
    // against the limit plus the tolerance; equal excess keeps the engine's own order. Across the
    // kinds the order above decides, because those constraints are not comparable in minutes.
    const ruleRank = candidates
        .filter(candidate => candidate.kind === 'rules')
        .sort((a, b) => (b.excess - a.excess));
    const ordered = FEASIBILITY_ORDER.flatMap(kind => kind === 'rules'
        ? ruleRank
        : candidates.filter(candidate => candidate.kind === kind));
    const binding = ordered[0] || null;
    // `also` keeps EVERY other breached constraint, including a second driver-hours limit, so the
    // grouping never swallows a distinct fact.
    const also = ordered.slice(1);
    const escapes = binding
                    ? (binding.kind === 'fleet' ? fleetEscapes(binding, input && input.cycleMinutes)
            : binding.kind === 'serviceEnd' ? serviceEndEscapes(binding)
                : ruleEscapes(binding, duties, limits,
                    typeof (input && input.stopLabel) === 'function' ? input.stopLabel : (id) => id,
                    Boolean(input && input.fleet)))
            .map((escape, index) => ({ ...escape, rank: index + 1 }))
        : [];

    return {
        ok: binding === null,
        // Red, yellow, green. Yellow is the legal exception: the plan is legal only because the
        // engine invoked the tolerance, which is a fact the planner owes an answer about.
        verdict: binding ? 'infeasible' : (input && input.legalException ? 'exception' : 'feasible'),
        binding,
        also,
        escapes,
        // True when the day stops a little before the requested end but within the route's worst
        // departure gap: accepted as close enough (yellow/orange), never a red binding.
        acceptedEarlyEnd,
        // Said out loud, so the panel never has to imply it: the escapes are for the binding
        // constraint only, and applying one is the planner's decision, not the engine's.
        addresses: binding ? binding.kind : null
    };
}

// ── Do the escapes actually work? ─────────────────────────────────
//
// An escape is a claim about a plan nobody has built yet, and a claim can be false: a handover is
// only legal if the SECOND driver's own day passes every rule, one more bus only helps where the
// planner sets the fleet, and an end that moves is a different day. So the ranking is not the last
// word. `verifyEscapes()` re-plans each candidate and says what actually happened. It is the only
// place a hypothetical day is built, and it is opt-in (`options.verifyEscapes`) because it costs
// one plan per escape.

// The service shape a `change` speaks about, in the form the plan actually reads: a plain service
// spec, or a service PATTERN ({ base, byDayType }) whose base and per-day overrides both get it.
function patchServiceSpec(spec, patch) {
    if (!spec || typeof spec !== 'object') return spec;
    const next = { ...spec };
    if (patch.fleet || patch.fleetPlus) {
        const current = Math.max(1, Math.floor(Number(spec.fleetSize) || 1));
        next.fleetSize = patch.fleet
            ? Math.max(1, Math.floor(Number(patch.fleet)))
            : current + Math.floor(Number(patch.fleetPlus) || 0);
    }
    const span = Array.isArray(spec.span) ? spec.span : null;
    if (span && Number.isFinite(Number(span[0]))) {
        const from = Number(span[0]);
        const to = Number(span[1]);
        if (Number.isFinite(to)) {
            if (patch.serviceEndPlusMin) next.span = [from, to + Number(patch.serviceEndPlusMin)];
            else if (patch.serviceEndMinusMin) next.span = [from, to - Number(patch.serviceEndMinusMin)];
            else if (patch.serviceEnd != null) next.span = [from, Number(patch.serviceEnd)];
        } else if (patch.serviceEnd != null) {
            // An open end is a Basic promise, not a number: pinning it IS the change.
            next.span = [from, Number(patch.serviceEnd)];
            next.spanEndOpen = false;
        }
    }
    return next;
}

function patchService(service, change) {
    if (!change || typeof change !== 'object') return service;
    const patch = {
        fleet: change.fleet,
        fleetPlus: change.fleetPlus,
        serviceEnd: change.serviceEnd,
        serviceEndPlusMin: change.serviceEndPlusMin,
        serviceEndMinusMin: change.serviceEndMinusMin
    };
    if (service && typeof service === 'object' && service.base) {
        const byDayType = {};
        for (const [key, value] of Object.entries(service.byDayType || {})) {
            byDayType[key] = patchServiceSpec(value, patch);
        }
        return { ...service, base: patchServiceSpec(service.base, patch), byDayType };
    }
    return patchServiceSpec(service, patch);
}

/**
 * Re-plan each escape and report what happened: `works` is true only when the re-planned day has no
 * binding constraint left, and `after` carries the verdict, the binding that remains and the cost in
 * drivers and buses. Escapes that cannot clear the constraint keep their place, marked, because
 * "this was tried and did not clear it" is information the planner needs.
 */
export function verifyEscapes(route, service, rules, report, options = {}) {
    const feasibility = report && report.feasibility;
    const escapes = feasibility && Array.isArray(feasibility.escapes) ? feasibility.escapes : [];
    const beforeDrivers = Number(report && report.drivers) || 0;
    const beforeVehicles = Number(report && report.vehicles) || 0;
    const verified = [];
    for (const escape of escapes) {
        const change = escape && escape.change ? escape.change : {};
        const mechanical = Boolean(change.rules || change.fleet || change.fleetPlus
            || change.serviceEnd != null || change.serviceEndPlusMin || change.serviceEndMinusMin);
        if (!mechanical) {
            verified.push({
                ...escape, works: null, after: null,
                note: 'the engine has no mechanical way to try this one, so it is not verified'
            });
            continue;
        }
        let after = null;
        try {
            const nextRules = change.rules ? { ...(rules || {}), ...change.rules } : rules;
            after = dutyReport(route, patchService(service, change), nextRules,
                { ...options, verifyEscapes: false });
        } catch (error) {
            verified.push({
                ...escape, works: null, after: null,
                note: 're-planning it failed: ' + ((error && error.message) || String(error))
            });
            continue;
        }
        const next = after.feasibility;
        const works = Boolean(next && next.ok);
        const drivers = Number(after.drivers) || 0;
        const vehicles = Number(after.vehicles) || 0;
        const beforeKey = feasibility.binding ? feasibility.binding.key : null;
        const afterKey = next && next.binding ? next.binding.key : null;
        verified.push({
            ...escape,
            works,
            after: {
                verdict: next ? next.verdict : null,
                binding: next && next.binding ? next.binding.kind + '/' + next.binding.key : null,
                drivers,
                vehicles,
                driversDelta: drivers - beforeDrivers,
                vehiclesDelta: vehicles - beforeVehicles
            },
            // Say WHICH limit the re-plan landed on, so "still there" and "moved on to the next
            // one" are never confused: an escape can clear the shift clock and leave the daily
            // driving total broken, and the planner needs to know it is not finished.
            note: works
                ? 're-planned: nothing binds any more'
                : afterKey === beforeKey
                    ? 're-planned: the same limit still binds'
                    : `re-planned: it clears this one, but ${next && next.binding ? next.binding.label : 'another limit'} still binds`
        });
    }
    // A ranking that puts something that cannot fire first is worse than no ranking. Working
    // escapes move to the front in their original order; the rest follow, marked.
    const ordered = verified.slice().sort((a, b) => Number(b.works === true) - Number(a.works === true));
    return ordered.map((escape, index) => ({ ...escape, rank: index + 1 }));
}

/**
 * Everything 2.5.0 has to say about one route's day: the runs, which bus works them, which driver
 * works each duty, the hours that costs, and why any of it is illegal.
 *
 * `rules` is echoed as applied (defaults included) so a reader never has to guess a limit, and
 * `provenance` labels those numbers statutory: they are the law's driver-hours limits, applied
 * until this workspace saves its own values in their place.
 */
export function dutyReport(route, service, rules = DEFAULT_DUTY_RULES, options = {}) {
    const limits = normalizeRules(rules);
    const built = buildRuns(route, service, { ...options, rules: limits });

    // NO HIDDEN RELIEF POINTS. The rules relief list is the planner's checklist and nothing else: a
    // generated service does not silently adopt every end stop and boundary, because unticking one
    // would then change no duty and no run. The engine reports "no relief point" when the list is
    // empty, which is a fact the planner can act on.

    const restStopsForReport = restStopsInForce(route, limits, options.routeKey);
    // A generated service with at least one rest stop is planned from its RUNS, not block by block:
    // the planner may rest a driver at an end stop and continue on the SAME bus, which is the whole
    // point of the rest rule. Continuing on ANOTHER bus is a relief and needs a designated relief
    // stop with a lunch-length stand. A block still does NOT have to be split into another vehicle
    // merely to give the bus a second driver at a rest stop.
    const restAware = options.optimizeRest !== false && built.serviceMode !== 'timetable'
        && restStopsForReport.length > 0;
    const appliedRules = {
        ...limits,
        reliefStops: limits.reliefStops.slice(),
        restStopsInForce: restStopsForReport.slice()
    };
    const table = dutyRuleTable(limits).rows;

    if (built.reason) {
        return {
            ok: false,
            runs: [],
            blocks: [],
            duties: [],
            vehicles: 0,
            drivers: 0,
            paidHours: 0,
            drivenHours: 0,
            violations: [{ reason: built.reason, block: null, duty: null }],
            exceptions: [],
            legalException: false,
            engineCuts: [],
            rules: appliedRules,
            ruleTable: table,
            longestContinuousMin: 0,
            longestStintMin: 0,
            longestShiftMin: 0,
            lunchCount: 0,
            lunchMinutes: 0,
            forcedWaitMin: 0,
            turnaroundMinutes: null,
            window: built.window,
            basicFleetSize: built.basicFleetSize || null,
            basicWarnings: Array.isArray(built.basicWarnings) ? built.basicWarnings.slice() : [],
            basicPeakBands: Array.isArray(built.basicPeakBands) ? built.basicPeakBands.slice() : [],
            verdict: { ok: false, reasons: [built.reason] },
            // A day that could not be generated at all has no constraint to rank: the service itself
            // is what is impossible, so that is the binding one and there is nothing to escape to
            // except a different service definition.
            feasibility: {
                ok: false,
                verdict: 'infeasible',
                binding: {
                    kind: 'service', key: 'no-runs', label: 'the timetable',
                    limit: null, worst: 0, tolerance: 0, excess: 0, affected: 1,
                    detail: built.reason, reason: built.reason
                },
                also: [],
                escapes: [],
                addresses: 'service'
            },
            provenance: reportProvenance(built, limits)
        };
    }

    // Headway and fleet are GENERATED services: the duty engine may move a departure later to make
    // a legal lunch, because there is no hand-written timetable to contradict. A full timetable is
    // the planner's own text; it is never moved here, only judged below.
    let autoBreak = {
        placed: 0, rests: 0, cuts: 0, cutStops: [], blocks: null, separated: 0,
        shiftCuts: 0, shiftCutMin: 0, shiftCutStops: [], shiftCutFrom: null, shiftCutTo: null,
        shiftCutGaps: []
    };
    let blocks = null;
    // Departures the plan's fleet cannot drive without two trips sharing a bus at once. Filled from
    // the fleet deal, named in the report — never repaired by inventing a vehicle.
    let unservedTrips = [];
    let unservedFleet = null;
    let serviceSplits = 0;
    const serviceNotes = [];
    if (built.serviceMode !== 'timetable') {
        // Boundaries belong to the block, so the block is assembled FIRST and then its first/last
        // runs are moved to the declared marks. The break planner keeps that block list: rebuilding
        // it after a lunch move could dissolve the very stand just placed.
        const latestEndMinute = built.serviceSpan && Number.isFinite(built.serviceSpan[1]) ? built.serviceSpan[1] : null;
        blocks = assignBlocks(built.runs, limits, {
            latestEndMinute,
            exactFleet: built.exactFleetSize || null,
            cycleMinutes: built.cycleMinutes,
            fleetWindows: built.fleetWindows,
            fleetBusesPerWave: built.fleetBusesPerWave,
            // The stops a meal may use, so the deal can book the stand before it deals the trips.
            // `mealWindows: false` keeps the older order (deal first, meal afterwards) for a caller
            // that wants to compare the two, and for the checks that pin the planted-meal numbers.
            restStops: options.mealWindows === false ? undefined : restStopsForReport.slice()
        });
        unservedTrips = Array.isArray(blocks.unservedTrips) ? blocks.unservedTrips : [];
        unservedFleet = Number(blocks.unservedFleet) > 0 ? Number(blocks.unservedFleet) : null;
        applyGeneratedBlockBoundaries(blocks, route, { latestEndMinute, peakWindows: options.peakWindows });
        // Split a tail that would cross the service end BEFORE any meal extends it. The tail is
        // then under the lunch threshold and gets no meal, so the last arrival stays put.
        // Basic never buys a tail its own vehicle: its fleet is fixed. The late run is trimmed below
        // instead, and the warning says the day does not fit the requested service end.
        if (!built.exactFleetSize) {
            const service = splitBlocksForServiceEnd(blocks, limits, latestEndMinute, route);
            blocks = service.blocks;
            serviceSplits += service.splits;
            serviceNotes.push(...service.notes);
        }
        built.runs = blocks.flatMap(block => block.runs).sort(runOrder);
        // The planner returns its own { runs, placed, rests, cuts }, so MERGE: the report's own
        // bookkeeping (the shift-cut figures) must survive the first planning pass.
        autoBreak = { ...autoBreak, ...planGeneratedBreaks(built.runs, limits, route, blocks, options.routeKey, { latestEndMinute, peakWindows: options.peakWindows }) };
        built.runs = autoBreak.runs;
    }
    const latestEndMinute = built.serviceMode !== 'timetable' && built.serviceSpan && Number.isFinite(built.serviceSpan[1])
        ? built.serviceSpan[1]
        : null;
    blocks = autoBreak.blocks || blocks || assignBlocks(built.runs, limits, {
        latestEndMinute,
        exactFleet: built.exactFleetSize || null,
        cycleMinutes: built.cycleMinutes,
        fleetWindows: built.fleetWindows,
        fleetBusesPerWave: built.fleetBusesPerWave,
        // A precise day's fleet is a bus count for TYPED departures, not a generated trip list.
        serviceMode: built.serviceMode,
        restStops: options.mealWindows === false ? undefined : restStopsForReport.slice()
    });
    // A PRECISE day's deal names the departures its fleet cannot drive on the BLOCKS array. Read
    // them here, before the relief split rebuilds that array, so a typed day reports them exactly
    // as a generated day does.
    if (built.serviceMode === 'timetable' && Array.isArray(blocks.unservedTrips)) {
        unservedTrips = blocks.unservedTrips;
    }
    // One block is one VEHICLE (owner, 2026-02-24). When one driver cannot do a block's day and no
    // designated relief stop can host a change, the block is split into two buses BEFORE duties are
    // built. It is never legal to hand the same bus to a second driver at an un-nominated stop.
    // A REST stop is not a relief point. It lets the SAME driver pause and continue the same bus;
    // it does not authorise a second driver to take that bus over. Only the designated relief list
    // is passed to the splitter, so without a relief stop a vehicle day is one driver's day or it
    // becomes two vehicles.
    const relief = splitBlocksForRelief(blocks, limits, {
        serviceMode: built.serviceMode,
        mealAware: restAware,
        cutStops: restAware ? [...new Set([...limits.reliefStops, ...restStopsForReport])] : undefined,
        route,
        stopLabel: options.stopLabel,
        allowSplits: !built.exactFleetSize
    });
    blocks = relief.blocks;
    if (restAware) {
        relief.notes.push('rest-aware plan: ' + restStopsForReport.length + ' rest stop'
            + (restStopsForReport.length === 1 ? '' : 's')
            + ' can host a split shift, so a driver may rest and continue without another vehicle');
    }
relief.splits += serviceSplits;
    relief.notes.push(...serviceNotes);
    // What the service-end passes had to remove, kept for the feasibility verdict: a day that ends
    // before the end the planner asked for is a different problem from an illegal shift, and the
    // report has to be able to say which one it has. Declared here because the trim now runs twice:
    // once BEFORE the shift cut (below) and once after every meal move.
    const serviceTrim = { runs: 0, blocksRemoved: 0 };
    // A split changes the question: each resulting tail is its own DRIVER's day, so it must be
    // checked for lunch on its own. The first planning pass ran on the PRE-SPLIT blocks and cannot
    // know where the cut will fall; without this second pass a 250-min tail can reach the report with
    // no meal at all even though the same engine has just proved it can force one. Adding a stand can
    // lengthen a tail past the shift limit, so split again and repeat, bounded.
    if (built.serviceMode !== 'timetable') {
        // Settle the service END before the shift cut looks at the day. The cut may only take runs
        // from the MIDDLE, so a last run that the service-end trim would remove afterwards must not
        // be the run a cut keeps: cutting next to it left two runs, the trim popped the late one, the
        // block fell below two runs and the route's whole day vanished while the report said `ok`.
        // Trimming here also means the cut prices the day that will actually be served.
        // Only the screens that actually cut get the early trim: a read-out must keep judging the day
        // the planner asked for, or a feasibility verdict would shift under a different flag.
        if (options.shiftCuts === true) {
            applyGeneratedBlockBoundaries(blocks, route, { latestEndMinute, peakWindows: options.peakWindows });
            const earlyTrim = trimBlocksAtServiceEnd(blocks, latestEndMinute, route, {
                allowAnyEndStop: built.serviceMode === 'basic'
            });
            blocks = earlyTrim.blocks;
            serviceTrim.runs += Number(earlyTrim.runs) || 0;
            serviceTrim.blocksRemoved += Number(earlyTrim.blocksRemoved) || 0;
            if (earlyTrim.runs) relief.notes.push(...earlyTrim.notes);
        }
        for (let pass = 0; pass < 4; pass++) {
            // A day that cannot fit its SHIFT clock is repaired FIRST, so the meal pass below sees
            // the cut day and re-places its lunch in the rest the cut left, instead of losing the
            // meal together with the removed run.
            let cutNow = null;
            if (options.shiftCuts === true) {
                cutNow = cutRunsForShiftClock(blocks, limits, route, options.routeKey);
                autoBreak.shiftCuts += cutNow.runs;
                autoBreak.shiftCutMin += cutNow.minutes;
                for (const stopId of cutNow.stops) {
                    if (!autoBreak.shiftCutStops.includes(stopId)) autoBreak.shiftCutStops.push(stopId);
                }
                if (cutNow.fromMinute != null) {
                    autoBreak.shiftCutFrom = autoBreak.shiftCutFrom == null
                        ? cutNow.fromMinute : Math.min(autoBreak.shiftCutFrom, cutNow.fromMinute);
                    autoBreak.shiftCutTo = autoBreak.shiftCutTo == null
                        ? cutNow.toMinute : Math.max(autoBreak.shiftCutTo, cutNow.toMinute);
                }
                // Accumulate detailed shift-cut gaps for the timeline
                if (Array.isArray(cutNow.shiftCuts) && cutNow.shiftCuts.length) {
                    for (const gap of cutNow.shiftCuts) {
                        autoBreak.shiftCutGaps.push(gap);
                    }
                }
            }
            const planned = planGeneratedBreaks(built.runs, limits, route, blocks, options.routeKey, { latestEndMinute, peakWindows: options.peakWindows });
            built.runs = planned.runs;
            blocks = planned.blocks;
            autoBreak.placed += planned.placed;
            autoBreak.rests += Number(planned.rests) || 0;
            // How many pairs of runs a meal or a reset pushed onto one minute, and the day had to
            // separate. The count is the price the breaks put on the beat.
            autoBreak.separated += Number(planned.separated) || 0;
            autoBreak.cuts += Number(planned.cuts) || 0;
            for (const stopId of Array.isArray(planned.cutStops) ? planned.cutStops : []) {
                if (!autoBreak.cutStops.includes(stopId)) autoBreak.cutStops.push(stopId);
            }
            let changed = planned.placed > 0 || planned.rests > 0 || Boolean(cutNow && cutNow.runs);
            const again = splitBlocksForRelief(blocks, limits, {
                serviceMode: built.serviceMode,
                mealAware: restAware,
                cutStops: restAware ? [...new Set([...limits.reliefStops, ...restStopsForReport])] : undefined,
                route,
                stopLabel: options.stopLabel,
                allowSplits: !built.exactFleetSize
            });
            blocks = again.blocks;
            if (again.splits) {
                changed = true;
                relief.splits += again.splits;
                relief.notes.push(...again.notes);
            }
            // A block may still owe TWO lunches with only ONE end stop to take them at. Moving a
            // departure cannot create a second distinct stand, so the only legal answer is another
            // bus: split at the last boundary whose head needs one lunch, then re-plan both tails.
            // A rest-aware plan can take a second lunch from a second stand at the same end stop:
            // the bus calls there twice, and two separate calls are two stands. Splitting the bus
            // for a second STOP would add a vehicle the owner did not need, so the block splitter
            // that exists only for one-stand/two-lunch days is not run on this path.
            const lunch = (restAware || !!built.exactFleetSize)
                ? { blocks, splits: 0 }
                : splitBlocksForLunch(blocks, route, limits);
            if (lunch.splits) {
                changed = true;
                blocks = lunch.blocks;
                relief.splits += lunch.splits;
                relief.notes.push('a vehicle day owed two lunches but had only one end stop to take them at, '
                    + 'so it was split into another vehicle: a second lunch needs a second stand.');
            }
            if (!changed) break;
        }
        if (autoBreak.cuts > 0) {
            // Say it out loud: the bus was stopped in the middle of a run, because the only rest stop
            // it passes is mid-route. Both halves are shortened runs (the timeline paints them
            // yellow), and the minutes after the stand move with it.
            relief.notes.push(autoBreak.cuts + ' meal' + (autoBreak.cuts === 1 ? '' : 's')
                + ' had no stand at any rest stop the bus calls at, so the run was CUT at '
                + autoBreak.cutStops.join(', ') + ': the bus stands there mid-run and each cut leaves '
                + 'two shortened runs, painted yellow on the timeline');
        }
    } else if (options.shiftCuts === true) {
        // Timetable mode: only run shift cuts, no meal planning (runs are fixed)
        for (let pass = 0; pass < 2; pass++) {
            const cutNow = cutRunsForShiftClock(blocks, limits, route, options.routeKey);
            if (!cutNow.runs) break;
            autoBreak.shiftCuts += cutNow.runs;
            autoBreak.shiftCutMin += cutNow.minutes;
            for (const stopId of cutNow.stops) {
                if (!autoBreak.shiftCutStops.includes(stopId)) autoBreak.shiftCutStops.push(stopId);
            }
            if (cutNow.fromMinute != null) {
                autoBreak.shiftCutFrom = autoBreak.shiftCutFrom == null
                    ? cutNow.fromMinute : Math.min(autoBreak.shiftCutFrom, cutNow.fromMinute);
                autoBreak.shiftCutTo = autoBreak.shiftCutTo == null
                    ? cutNow.toMinute : Math.max(autoBreak.shiftCutTo, cutNow.toMinute);
            }
            if (Array.isArray(cutNow.shiftCuts) && cutNow.shiftCuts.length) {
                for (const gap of cutNow.shiftCuts) {
                    autoBreak.shiftCutGaps.push(gap);
                }
            }
            // After cutting runs, re-run relief splits as the blocks changed
            const again = splitBlocksForRelief(blocks, limits, {
                serviceMode: built.serviceMode,
                mealAware: restAware,
                cutStops: restAware ? [...new Set([...limits.reliefStops, ...restStopsForReport])] : undefined,
                route,
                stopLabel: options.stopLabel,
                allowSplits: !built.exactFleetSize
            });
            blocks = again.blocks;
            if (again.splits) {
                relief.splits += again.splits;
                relief.notes.push(...again.notes);
            }
        }
    }
    autoBreak.blocks = blocks;
    // A shift that is still too long (a fixed fleet, or nowhere to hand the bus over) is made legal
    // by REST, not reported: extend the stand at a rest stop nearest midday by the excess, and move
    // the rest of the block later. This runs AFTER the meal and split passes, so a day that another
    // vehicle can cover is never padded.
    // The cut is a PLANNER'S DECISION, so it is opt-in for the screens that plan a route's day
    // (`shiftCuts: true`): a bulk read-out that has no one looking at it still reports the overlong
    // shift rather than cancelling service. The panel says what was taken out, and when.
    if (autoBreak.shiftCuts) {
        relief.notes.push('the shift clock was over ' + limits.maxShiftMin + ' min, so the engine took '
            + autoBreak.shiftCuts + ' run' + (autoBreak.shiftCuts === 1 ? '' : 's')
            + ' out of the middle of the day'
            + (autoBreak.shiftCutFrom != null
                ? ' (' + clockText(autoBreak.shiftCutFrom) + '–' + clockText(autoBreak.shiftCutTo) + ')' : '')
            + ' and left a rest at ' + autoBreak.shiftCutStops.join(', ')
            + ': a deliberate cut to the daytime service, not a violation');
    }
    // Re-apply the vehicle-day marks after every split and meal move. A block created later in the
    // pipeline must still begin at a declared STARTING boundary and finish at an ENDING one; doing
    // this only once, before the splits, is how a tail could start at an ordinary end stop.
    // For timetable mode, this is the FIRST application of boundaries (no early pass runs).
    applyGeneratedBlockBoundaries(blocks, route, { latestEndMinute, peakWindows: options.peakWindows });
    // After every meal move and split, a run can still arrive past the service end. A generated run
    // has no hand-written timetable to protect, so remove it rather than show a service that claims
    // to end at 21:15 and runs until 22:37. Drop back to an ENDING boundary and never leave a one-run
    // block behind.
    // What the service-end passes had to remove, kept for the feasibility verdict: a day that ends
    // before the end the planner asked for is a different problem from an illegal shift, and the
    // report has to be able to say which one it has.
    if (built.serviceMode !== 'timetable') {
        // Every generated service now owns a fixed fleet (a stored count, or the default one), so
        // "fixed fleet" can no longer decide this: it would let every legacy day finish at an
        // internal end stop. Only Basic keeps the documented carve-out, because its fleet is the
        // planner's own number and the report names the boundary it could not reach.
        const trimmed = trimBlocksAtServiceEnd(blocks, latestEndMinute, route, {
            allowAnyEndStop: built.serviceMode === 'basic'
        });
        blocks = trimmed.blocks;
        serviceTrim.runs += Number(trimmed.runs) || 0;
        serviceTrim.blocksRemoved += Number(trimmed.blocksRemoved) || 0;
        if (trimmed.runs) relief.notes.push(...trimmed.notes);
    }
    // The trim can delete a late one-run block, so the pre-trim B/V ids are no longer a readable
    // sequence. Renumber after it and before duties/cuts capture a block id.
    const blockIdRename = renumberBlocksDense(blocks);
    if (blockIdRename.size) {
        relief.notes = relief.notes.map(note => String(note).replace(/\bB\d+\b/g,
            id => blockIdRename.get(id) || id));
    }
    // Basic promises EXACTLY the vehicle count the planner typed. Splits are suppressed above, so
    // this is normally an equality; if the service day is too short to keep every bus busy, say so
    // rather than printing fewer vehicles and leaving the planner to discover it in Fleet.
    const basicWarnings = [
        ...(Array.isArray(built.basicWarnings) ? built.basicWarnings : []),
        ...(Array.isArray(built.basicPeakWarnings) ? built.basicPeakWarnings : [])
    ];
    // A staggered fleet can leave minutes with no bus at all when N shifts do not reach across the
    // day. That is a real gap in the timetable and it is named here, once, with its length.
    const staggeredClock = (minute) => {
        const m = Math.round(Number(minute) || 0);
        return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
    };
    const staggeredBuses = Number(built.exactFleetSize) >= 1 ? Math.floor(Number(built.exactFleetSize)) : 1;
    for (const hole of Array.isArray(built.fleetWindowHoles) ? built.fleetWindowHoles : []) {
        basicWarnings.push(`No bus is on the road ${staggeredClock(hole.from)}–${staggeredClock(hole.to)}: `
            + `${staggeredBuses} shift${staggeredBuses === 1 ? '' : 's'} cannot reach across the whole service day. `
            + 'Add a vehicle, extend the shift rules, or accept the daytime gap.');
    }
    // The fleet the plan was planned around. EVERY generated service has one now: a stored fleetSize,
    // or the owner's default of ONE bus. The count is taken from busId (the definition of a vehicle),
    // not from the number of blocks, because a relief split can make two blocks out of one bus.
    const exactFleetWanted = built.basicFleetSize || built.exactFleetSize;
    const vehiclesTotal = new Set(blocks.map(block => block.busId)).size;
    if (exactFleetWanted && !built.fleetDefaulted && vehiclesTotal !== exactFleetWanted) {
        const label = built.serviceMode === 'basic' ? 'Basic' : 'Fleet';
        basicWarnings.push(`${label} asked for ${exactFleetWanted} vehicle${exactFleetWanted === 1 ? '' : 's'}, but this day fills ${vehiclesTotal}. `
            + (vehiclesTotal < exactFleetWanted
                ? (built.serviceMode === 'timetable'
                    ? 'These departures need fewer buses; reduce the vehicle count or add departures.'
                    : 'The service span or the peak bands leave some buses with no work; extend the day, tighten a peak band, or reduce the vehicle count.')
                : 'The shift rules would need more buses than the fleet allows; shorten the day or add relief stops.'));
    }
    // A Basic block must begin at a declared starting boundary. The boundary pass above does this
    // whenever a legal cut exists; when none does, name the block rather than let a shift appear to
    // start at an ordinary end stop.
    let boundaryShortfallMin = 0;
    if (built.serviceMode === 'basic') {
        const endIds = new Set((Array.isArray(route.endBoundaries) ? route.endBoundaries : []).map(String));
        const clock = (minute) => {
            const m = Math.round(Number(minute) || 0);
            return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
        };
        if (endIds.size && Number.isFinite(latestEndMinute)) {
            const open = built.serviceSpanOpen === true;
            const label = open ? 'planned service end' : 'requested service end';
            const offenders = [];
            for (const block of blocks) {
                const last = block.runs && block.runs[block.runs.length - 1];
                if (last && !endIds.has(String(last.endStopId))) offenders.push({ block, last });
            }
            if (offenders.length) {
                // How far the day stopped short of the end the planner asked for: the gap between
                // the day's LAST arrival and that end. The feasibility verdict reads it. Only an
                // offender in the day's final cycle counts: with staggered waves an early wave
                // legitimately finishes its last leg at the far terminus hours before the day
                // ends (the loop fixture's first bus, ending at sB at 966 against a 1180 end the
                // second bus reaches at 1117), and measuring the shortfall from that bus would
                // bind serviceEnd on a day whose last wave served the end as asked. An offender
                // inside the final cycle still counts — the next call at E would pass the end —
                // but the shortfall is the day's own last-arrival miss, the same figure the
                // accepted-early-end warning prints.
                const dayLastEnd = blocks.reduce((max, block) => {
                    const last = block.runs && block.runs[block.runs.length - 1];
                    return Math.max(max, last ? (Number(last.endMinute) || 0) : 0);
                }, 0);
                const cycle = Number(built.cycleMinutes) || 0;
                const lateOffenders = offenders.filter(entry =>
                    (Number(entry.last.endMinute) || 0) >= dayLastEnd - cycle - 1e-9);
                if (lateOffenders.length) {
                    boundaryShortfallMin = Math.max(0, latestEndMinute - dayLastEnd);
                }
                const names = lateOffenders.map(entry => entry.block.id);
                const who = names.length <= 3
                    ? names.join(', ')
                    : `${names.slice(0, 3).join(', ')} and ${names.length - 3} more blocks`;
                const stops = [...new Set(lateOffenders.map(entry => entry.last.endStopId))];
                const stopText = stops.length === 1
                    ? stops[0]
                    : `${stops.slice(0, 2).join(' and ')}${stops.length > 2 ? ` and ${stops.length - 2} more stops` : ''}`;
                const minutes = lateOffenders.map(entry => Number(entry.last.endMinute)).sort((a, b) => a - b);
                const firstMinute = minutes[0];
                const lastMinute = minutes[minutes.length - 1];
                const when = firstMinute === lastMinute ? `at ${clock(firstMinute)}` : `between ${clock(firstMinute)}–${clock(lastMinute)}`;
                const verb = names.length === 1 ? 'finishes' : 'finish';
                if (lateOffenders.length) {
                    basicWarnings.push(`${who} ${verb} at ${stopText} ${when} because the next call at the ending boundary would pass the ${label} (${clock(latestEndMinute)}). The fixed fleet is kept; ${open ? 'end the day later, extend the shift rules, or move E to this stop' : 'end the day later or move E to this stop'}.`);
                }
            }
        }
        const startIds = new Set((Array.isArray(route.startBoundaries) ? route.startBoundaries : []).map(String));
        for (const block of blocks) {
            const first = block.runs && block.runs[0];
            if (first && startIds.size && !startIds.has(String(first.startStopId))) {
                basicWarnings.push(`${block.id} begins at ${first.startStopId}, which is not a declared starting boundary. Mark that stop as S, or give the day a legal boundary cut.`);
            }
        }
    }
    // The final safety valve: if a generated day still breaks the continuous-driving ceiling plus
    // the legal-exception tolerance, cut its final run at the last boundary that complies. The cut
    // is recorded, not hidden; the report below turns it into a YELLOW exception on the duty.
    const engineCuts = [];
    if (built.serviceMode !== 'timetable') {
        for (const block of blocks) {
            const cut = cutFinalRunAtCompliantBoundary(block, route, limits);
            if (cut) engineCuts.push(cut);
        }
    }
    // GENERATED runs are numbered in the order the day actually happens, AFTER boundary trims, lunch
    // moves, vehicle splits and engine cuts. An ID is therefore the run's place in the day: R1 departs
    // first, R2 next. Numbering during leg generation made outbound legs odd and return legs even, so
    // the displayed table interleaved R2/R4/R6 and read as if it had no order. A full timetable keeps
    // the planner's own ids: it is judged, never relabelled.
    const runIdMap = new Map();
    const orderedRuns = blocks.flatMap(block => block.runs).sort(runOrder);
    if (built.serviceMode !== 'timetable') {
        orderedRuns.forEach((run, index) => {
            const previous = run.id;
            run.id = 'R' + (index + 1);
            if (previous && !runIdMap.has(previous)) runIdMap.set(previous, run.id);
        });
    }
    built.runs = orderedRuns;
    for (const cut of engineCuts) {
        cut.runId = runIdMap.get(cut.runId) || cut.runId;
    }
    const { duties, violations, exceptions, verdict } = buildDuties(blocks, limits, {
        ...options, route, serviceMode: built.serviceMode,
        shiftCutGaps: autoBreak.shiftCutGaps
    });
    // A duty's distance is the sum of the runs it actually works, not the whole block: a block can
    // hold two duties when a designated relief stop hosts a change, and each driver drives only part.
    const kmByRun = new Map(built.runs.map(run => [run.id, Number(run.distanceKm) || 0]));
    // A GARAGE RUN IS NOT REVENUE. The bus between the depot (S/E) and the route is driven, paid and
    // counted on the shift clock, but it carries nobody and serves no stop, so every service figure
    // (revenue km, revenue driving hours) is read with it taken out. `deadheadKm` names it instead of
    // hiding it inside a block's total.
    const garageById = new Map(built.runs.filter(run => run && run.garage === true).map(run => [run.id, run]));
    for (const duty of duties) {
        const ids = Array.isArray(duty.runIds) ? duty.runIds : [];
        duty.distanceKm = ids.reduce((sum, id) => sum + (kmByRun.get(id) || 0), 0);
        const garageIds = ids.filter(id => garageById.has(id));
        duty.deadheadKm = garageIds.reduce((sum, id) => sum + (Number(garageById.get(id).distanceKm) || 0), 0);
        duty.deadheadMin = garageIds.reduce((sum, id) => sum + (Number(garageById.get(id).driveMinutes) || 0), 0);
        duty.revenueKm = Math.max(0, duty.distanceKm - duty.deadheadKm);
    }
    if (relief.notes.length) verdict.notes.push(...relief.notes);
    for (const cut of engineCuts) {
        const duty = duties.find(entry => Array.isArray(entry.runIds) && entry.runIds.includes(cut.runId));
        const stopName = typeof options.stopLabel === 'function'
            ? options.stopLabel(cut.stopId)
            : ((state.stopDatabase && state.stopDatabase[cut.stopId] || {}).name || cut.stopId);
        const reason = 'the engine cut the final run at the ' + stopName
            + ' boundary to keep continuous driving inside ' + (cut.limitMin + cut.toleranceMin)
            + ' min (' + cut.limitMin + '-min limit + ' + cut.toleranceMin + '-min legal exception); '
            + 'the plan is kept legal by this cut, not by a violation';
        exceptions.push({ reason, block: cut.block, duty: duty ? duty.id : null, engineCut: true });
        if (duty) duty.legalException = true;
    }
    verdict.exceptions = exceptions.map(entry => entry.reason);
    verdict.legalException = exceptions.length > 0;
    const paidMinutes = duties.reduce((sum, duty) => sum + duty.paidMin, 0);
    const drivenMinutes = duties.reduce((sum, duty) => sum + duty.drivingMin, 0);
    const deadheadKm = duties.reduce((sum, duty) => sum + (Number(duty.deadheadKm) || 0), 0);
    const deadheadMin = duties.reduce((sum, duty) => sum + (Number(duty.deadheadMin) || 0), 0);
    const revenueKm = duties.reduce((sum, duty) => sum + (Number(duty.revenueKm) || 0), 0);
    // THE FEASIBILITY VERDICT: one object, built from what this plan already measured. It never
    // re-plans and never guesses; every figure in it is one the duties above carry.
    const lastArrivalMinute = blocks.reduce((max, block) => Math.max(max, Number(block.endMinute) || 0), 0);
    const requestedEnd = Number.isFinite(latestEndMinute) && built.serviceSpanOpen !== true
        ? latestEndMinute
        : null;
    // The route's worst departure gap: the widest space between two successive departures from the
    // route's first stop. A last arrival short of the requested end by no more than this is "close
    // enough" (the plan was simply not precise enough), so it is accepted rather than reported.
    const departureMinutes = [...new Set(built.runs
        .filter(run => run.stopTimes && run.stopTimes[0] && run.stopTimes[0].index === 0)
        .map(run => Math.round(Number(run.startMinute))))]
        .filter(Number.isFinite).sort((a, b) => a - b);
    let worstDepartureGap = 0;
    for (let i = 1; i < departureMinutes.length; i++) {
        worstDepartureGap = Math.max(worstDepartureGap, departureMinutes[i] - departureMinutes[i - 1]);
    }
    const feasibility = buildFeasibility({
        limits,
        violations,
        duties,
        stopLabel: options.stopLabel,
        legalException: exceptions.length > 0,
        fleet: exactFleetWanted
            ? {
                requested: exactFleetWanted,
                used: vehiclesTotal,
                unserved: unservedTrips.length,
                needed: unservedFleet,
                defaulted: built.fleetDefaulted === true
            }
            : null,
        serviceEnd: requestedEnd == null ? null : {
            requested: requestedEnd,
            lastArrival: lastArrivalMinute,
            trimmedRuns: serviceTrim.runs,
            shortfallMin: boundaryShortfallMin,
            worstGapMin: worstDepartureGap
        },
        cycleMinutes: built.cycleMinutes
    });
    if (feasibility.acceptedEarlyEnd) {
        basicWarnings.push('The day stops at ' + feasClock(lastArrivalMinute) + ', '
            + feasRound(Math.max(0, requestedEnd - lastArrivalMinute)) + ' min before the requested end '
            + feasClock(requestedEnd) + ' — within the route\u2019s worst departure gap of '
            + feasRound(worstDepartureGap) + ' min, so the plan is accepted as close enough.');
    }
    // DEPARTURES THIS FLEET CANNOT DRIVE (owner, 2026-12-04). A legacy route with no fleet number is
    // planned around ONE bus, and a bus can only be in one place at a time. Trips it cannot reach are
    // not overlapped onto it and not given a spare vehicle: they are named here and in the verdict.
    if (unservedTrips.length) {
        const minutes = unservedTrips.map(trip => Math.round(Number(trip[0].startMinute))).filter(Number.isFinite);
        const span = minutes.length
            ? ' (' + clockText(Math.min(...minutes)) + '–' + clockText(Math.max(...minutes)) + ')'
            : '';
        basicWarnings.push((built.fleetDefaulted
                ? 'No fleet was set for this route, so the plan uses the default of ONE bus. '
                : 'The fleet cannot drive the whole timetable: ')
            + unservedTrips.length + ' departure' + (unservedTrips.length === 1 ? '' : 's') + span
            + ' ' + (unservedTrips.length === 1 ? 'has' : 'have') + ' no bus without two trips sharing one at the same time.'
            + (unservedFleet ? ' ' + unservedFleet + ' vehicles would serve the whole day.' : '')
            + ' Set a fleet, lengthen the interval, or shorten the day.');
    }
    // The escapes are candidates until they are tried. The panel asks for the verified list, which
    // costs one plan per escape; a bulk report (every route in the workspace) does not, and gets the
    // candidates with no `works` flag rather than a slower answer nobody reads.
    if (options.verifyEscapes === true && feasibility.escapes.length) {
        feasibility.escapes = verifyEscapes(route, service, limits, {
            feasibility,
            drivers: duties.length,
            vehicles: vehiclesTotal
        }, { ...options, verifyEscapes: false });
        feasibility.escapesVerified = true;
    }

    return {
        ok: verdict.ok,
        runs: built.runs,
        blocks,
        // The departures (minutes at the route's first stop) this fleet could not serve. Empty on a
        // plan whose fleet covers the whole timetable; the panel and the verdict name them otherwise.
        unservedDepartures: unservedTrips.map(trip => Math.round(Number(trip[0].startMinute))).filter(Number.isFinite),
        duties,
        // The staggered shift windows the fleet was laid out in: one per bus, in clock order, the
        // first starting at the first service minute and the last ending at the service end. A block
        // carries the window it actually worked as `shiftStart`/`shiftEnd`.
        fleetShifts: (Array.isArray(built.fleetWindows) ? built.fleetWindows : [])
            .map((shift, index) => ({ index, start: shift.start, end: shift.end })),
        // Minutes no bus covers, where N x the shift ceiling is shorter than the service day.
        fleetShiftHoles: Array.isArray(built.fleetWindowHoles) ? built.fleetWindowHoles.slice() : [],
        // Distinct physical buses. The count is taken from busId, never from `blocks.length`: one bus
        // can work more than one block when the day is split, and a block is a stint, not a vehicle.
        vehicles: new Set(blocks.map(block => block.busId)).size,
        drivers: duties.length,
        // How many one-bus days had to become two buses because no designated relief stop could
        // host a driver change. Zero on a day that fits one driver per block or has real relief.
        blocksSplitForRelief: relief.splits,
        paidHours: paidMinutes / 60,
        drivenHours: drivenMinutes / 60,
        // NON-REVENUE RUNNING, named rather than buried: the pull-out from S and the pull-in to E.
        // `revenueKm` / `revenueDrivenHours` are the service figures with it taken out; `distanceKm`
        // on a duty and `drivenHours` here still include it, because the bus really drives it.
        deadheadKm,
        deadheadMin,
        revenueKm,
        revenueDrivenHours: Math.max(0, drivenMinutes - deadheadMin) / 60,
        violations,
        // Yellow legal exceptions: these are NOT violations. The report can be ok while this list
        // is non-empty, and the UI must paint those rows yellow rather than red.
        exceptions,
        legalException: exceptions.length > 0,
        rules: appliedRules,
        // The settings table, resolved from the SAME normalizeRules() output as `rules`: every
        // number the panel prints is applied, and every applied number is printed.
        ruleTable: table,
        // Continuous driving since the last stand or lunch of 10 min or more, across the whole day.
        longestContinuousMin: duties.reduce((max, d) => Math.max(max, d.longestContinuousMin || 0), 0),
        // The longest single stint at the wheel (one block's work, not the driving clock). Kept as
        // an audit figure; no block rule bounds it any more.
        longestStintMin: duties.reduce((max, d) => Math.max(max, d.longestStintMin || 0), 0),
        // Lunch excluded, matching the limit it is compared against.
        longestShiftMin: duties.reduce((max, d) => Math.max(max, d.shiftMin || 0), 0),
        lunchCount: duties.reduce((sum, d) => sum + (d.lunches ? d.lunches.length : 0), 0),
        lunchMinutes: duties.reduce((sum, d) => sum + (d.lunchMinutes || 0), 0),
        // Kept beside the continuous figure for existing readers: both are the same clock now.
        longestWithoutBreakMin: duties.reduce((max, d) => Math.max(max, d.longestWithoutBreakMin || 0), 0),
        forcedWaitMin: duties.reduce((sum, d) => sum + (d.forcedWaitMin || 0), 0),
        turnaroundMinutes: limits.turnaroundMin == null ? built.turnaroundMinutes : limits.turnaroundMin,
        window: built.window,
        // How many stands this generated timetable had to move a departure to create. Zero in full
        // timetable mode by definition: that mode is judged, never edited.
        autoBreaksPlaced: autoBreak.placed,
        autoRestsPlaced: autoBreak.rests,
        // Runs a meal or a reset set onto another bus's minute, which the planner had to separate
        // again. Zero means the breaks kept the beat of their own accord.
        autoBreaksSeparated: autoBreak.separated,
        // How many runs the engine had to TAKE OUT of the middle of a day to bring the SHIFT clock
        // under maxShift, their driving minutes, the rest they left and where. This is a real cut to
        // the daytime service and the report says so; the plan is legal because of it.
        shiftCuts: autoBreak.shiftCuts,
        shiftCutMin: autoBreak.shiftCutMin,
        shiftCutStops: autoBreak.shiftCutStops.slice(),
        shiftCutWindow: autoBreak.shiftCutFrom == null ? null
            : { fromMinute: autoBreak.shiftCutFrom, toMinute: autoBreak.shiftCutTo },
        // The widest gap between two successive departures at any one stop, 10:00–16:00, after every
        // cut the day needed. Null when no stop has two departures in the window.
        daytimeHeadway: daytimeHeadway(orderedRuns),
        // The whole headway picture, per stop: the widest gap with its stop and window, the plan's own
        // interval (median headway), and every gap wider than 1.5 x that interval. `daytimeHeadway`
        // stays the 10:00-16:00 figure the feasibility verdict and the rule notes read.
        headway: headwayPicture(orderedRuns),
        // Duties whose meal is still owed but which have a stand that could be grown into one. Each
        // carries its own `mealProposal`; this is the count, for a panel that does not walk duties.
        mealProposals: duties.filter(duty => duty && duty.mealProposal).length,
        // How many meals needed a run CUT at a rest stop the bus only passes through, and where. A
        // cut leaves two shortened runs (yellow on the timeline); zero on a day whose rest stops are
        // places the bus already stands at.
        mealCuts: autoBreak.cuts,
        mealCutStops: autoBreak.cutStops.slice(),
        // Boundary cuts the engine had to make, in the order they happened. Empty on a day that
        // already fitted; full timetable mode never cuts, because that timetable is the planner's.
        engineCuts,
        serviceSource: built.serviceSource,
        serviceMode: built.serviceMode,
        serviceSpan: Array.isArray(built.serviceSpan) ? built.serviceSpan.slice() : null,
        basicFleetSize: built.basicFleetSize || null,
        basicWarnings,
        basicPeakBands: Array.isArray(built.basicPeakBands) ? built.basicPeakBands.slice() : [],
        serviceTrim,
        // One verdict, one binding constraint, ranked escapes. `basicWarnings` above stays for the
        // panel that prints them, but nothing has to read a dozen sentences to learn what to change.
        feasibility,
        verdict,
        provenance: reportProvenance(built, limits)
    };
}


function reportProvenance(built, limits) {
    return {
        runs: {
            badge: 'route profile',
            detail: built.reason
                ? built.reason
                : `${built.travelMinutes} min travel + ${built.standingMinutes} min standing inside the run per departure`
        },
        turnaround: {
            badge: limits.turnaroundMin == null ? 'route end-stop dwell' : 'rules.turnaroundMin',
            detail: limits.turnaroundMin == null
                ? `${built.turnaroundMinutes == null ? 0 : built.turnaroundMinutes} min at the stop the run ends at, from stopDwell.js (0 when that stop is not an end stop)`
                : `${limits.turnaroundMin} min, overriding the route's own end-stop dwell`
        },
        limits: {
            badge: 'engine',
            detail: 'every limit here applies to a DUTY (a driver shift), not to a block (a vehicle stint): max shift bounds the day, max daily driving bounds the wheels turning inside it, and max continuous driving is the clock a stand shorter than 10 min does not reset. A lunch is a lunch, never the special break.'
        },
        relief: {
            badge: limits.reliefStops.length ? 'designated stop' : 'no relief point',
            detail: 'a change of driver costs no minutes of its own: it rides on a stand the timetable '
                + 'already gives (a lunch, the special break, or the rest between parts) and needs a '
                + ' stand of at least ' + limits.lunchMinMin + ' min at a designated relief stop (a '
                + 'designated end stop or a starting/ending boundary). A day '
                + 'too long for one driver is split at such a stand. '
                + (limits.reliefStops.length
                    ? limits.reliefStops.length + ' relief point'
                        + (limits.reliefStops.length === 1 ? '' : 's') + ' declared.'
                    : 'No relief point is declared, so a change of driver is refused.')
        },
        rules: {
            badge: 'statutory',
            detail: 'the statutory driver-hours limits (max shift 600, 12-hour urban opt-in off, '
                + 'continuous driving 270, special break 45, daily driving 540, rest between parts 180, '
                + 'lunch 240/30-120, second lunch 480). They are the law\'s numbers, not a calibration. '
                + 'They are saved with the workspace, so a figure typed in the panel is still there after '
                + 'a reload and overrides the default for this workspace.'
        },
        paid: {
            badge: 'assumption',
            detail: PAID_TIME_BASIS
        }
    };
}
