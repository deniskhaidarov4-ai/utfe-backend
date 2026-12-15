// dutyTimeline.js — the SHIFT PLANNER's horizontal timeline, as geometry and nothing else.
//
// A duty is a row of runs with stands between them. This module turns one duty into blocks a bar can
// draw: a block for every run, its width being the run's own travel time, and a block for every
// stand, lunch, special break or rest gap between them. It holds no DOM, imports nothing (invariant
// 14: a pure module never imports the hub), and it does not plan anything — `dutyReport()` is still
// the only thing that decides what a duty is.
//
// TWO LANES, ON PURPOSE (owner, 2026-12-03). The engine's plan and the planner's own stand lengths
// are different facts and are returned as different block lists:
//
//   * `blocks`      what the engine planned: a stand can only be as long as the gap the timetable
//                   leaves, and a stand the engine did not place does not exist at all;
//   * `draft.blocks` what the planner asked for: a stand takes its stored length, and any minute it
//                   needs beyond its gap PUSHES every later run by that much (`shiftedBy`). That is
//                   the "expand the lunch rather than end the service early" direction, made visible
//                   instead of silently applied.
//
// A stand can also be INSERTED where two runs leave no gap at all: the engine has nothing there, the
// draft does, and the runs after it move. Neither lane is ever presented as the other.
//
// COLOURS, from the owner's brief (2026-12-03, restated 2026-12-08):
//   * a run takes the colour of the LEG IT DRIVES — a leg is a direction of travel, identified by the
//     stops it connects. The same leg gets the same colour wherever it appears in the day, so two
//     identical complete circuits of a closed loop (route 74 is one circuit, stop_141 to stop_141)
//     are one colour, not green then blue by run order;
//   * a run the ENGINE SHORTENED is YELLOW: a boundary trim, a service-end cut, a meal cut, or a
//     deliberate peak short turn. A full generated leg keeps its leg colour even when it starts at
//     an end stop rather than at a declared S boundary — a loop's legs are whole runs;
//   * lunch RED, special break ORANGE, an ordinary stand or rest between parts AMBER, and a stand the
//     planner inserted is outlined rather than filled, because the timetable has no room for it.

export const TIMELINE_KIND = Object.freeze({
    run: { label: 'run', colour: 'leg' },
    lunch: { label: 'lunch', colour: '#dc3545' },
    special: { label: 'special break', colour: '#fd7e14' },
    rest: { label: 'rest between parts', colour: '#c98a1b' },
    stand: { label: 'stand', colour: '#c98a1b' },
    'shift-cut': { label: 'gap rest', colour: '#6f42c1' },
    // Non-revenue: the bus going between the depot and the route. Not a cut, not a passenger leg.
    garage: { label: 'garage run', colour: '#6c757d' }
});

export const LEG_COLOURS = Object.freeze({ out: '#198754', back: '#0d6efd' });
export const TRIMMED_COLOUR = '#ffc107';

const num = (value, fallback = 0) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
};

function stopPositions(route) {
    const order = new Map();
    for (const ref of Array.isArray(route && route.stopRefs) ? route.stopRefs : []) {
        const id = ref && ref.id ? String(ref.id) : '';
        if (id && !order.has(id)) order.set(id, order.size);
    }
    return order;
}

function clockText(minute) {
    const m = Math.round(Number(minute) || 0);
    return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(((m % 60) + 60) % 60).padStart(2, '0');
}

/**
 * One duty -> two lanes of blocks.
 *
 * `duty` is a `dutyReport().duties[]` entry. `options`:
 *   spanStart / spanEnd  the route's service span, in minutes; the bar is CLAMPED to it;
 *   route                for the stop order and the declared S/E boundaries;
 *   manual               { [atMinute]: minutes } or { [atMinute]: { minutes, kind } } — the planner's
 *                        stored stand lengths, keyed by the minute the stand begins. 0 means "take it
 *                        out"; a key at a minute where two runs leave no gap INSERTS a stand there.
 *                        `kind` ('rest' | 'lunch' | 'special') re-labels the stand the planner chose;
 *   runs                 optional map/array of the report's runs, for the trip index.
 *
 * Returns { start, end, spanStart, spanEnd, blocks, draft, totals, draftTotals, outside, warnings }.
 */
export function buildDutyTimeline(duty, options = {}) {
    const spanStart = Number.isFinite(Number(options.spanStart)) ? Math.round(Number(options.spanStart)) : null;
    const spanEnd = Number.isFinite(Number(options.spanEnd)) ? Math.round(Number(options.spanEnd)) : null;
    const route = options.route || null;
    const positions = stopPositions(route);
    const manual = options.manual && typeof options.manual === 'object' ? options.manual : {};
    // The RULE'S OWN MINIMUM for a meal or a special break, so a short stand cannot borrow the label.
    // A 5-minute gap is a stand; calling it a lunch would tell a reader the meal is covered when it is
    // not, and the MEAL pass (duties.js) counts a stand only from `lunchMinMin` up.
    const kindFloor = {
        lunch: Math.max(0, num(options.mealMin)),
        special: Math.max(0, num(options.specialMin))
    };
    // A stored length may carry a KIND ("make this one a lunch"), and a bare number is the older
    // shape: accept both, because a workspace saved before the kind existed must still load.
    const manualEntry = (key) => {
        const raw = manual[String(key)];
        if (raw === undefined || raw === null) return null;
        if (typeof raw === 'object') {
            return {
                minutes: Math.max(0, num(raw.minutes)),
                kind: TIMELINE_KIND[raw.kind] ? raw.kind : null
            };
        }
        return { minutes: Math.max(0, num(raw)), kind: null };
    };
    const parts = Array.isArray(duty && duty.parts) ? duty.parts.slice() : [];
    const declaredBreaks = Array.isArray(duty && duty.breaks) ? duty.breaks : [];
    // Shift-cut rests come from cutRunsForShiftClock via buildDuties
    const shiftCutRests = Array.isArray(duty && duty.rests) ? duty.rests.filter(r => r && r.kind === 'shift-cut') : [];
    const warnings = [];
    // Does the DUTY still owe a meal? A stand that cannot be a lunch only leaves the meal owed when
    // the day has not got one elsewhere; otherwise the honest note is "this is not a lunch".
    const mealsRequired = Math.max(0, num(duty && duty.lunchRequired));
    const mealsPlaced = Array.isArray(duty && duty.lunches) ? duty.lunches.length : 0;
    const mealStillOwed = mealsRequired > mealsPlaced;
    const specialPlaced = (Array.isArray(duty && duty.breaks) ? duty.breaks : []).some(entry =>
        entry && entry.kind === 'special'
        && num(entry.minutes) >= Math.max(1, num(options.specialMin)));

    if (!parts.length) {
        return {
            start: 0, end: 0, spanStart, spanEnd,
            blocks: [], draft: { blocks: [], shiftedBy: 0, inserted: 0 },
            totals: { runMinutes: 0, breakMinutes: 0, drivingMin: 0, covered: 0, manualMinutes: 0 },
            draftTotals: { runMinutes: 0, breakMinutes: 0, covered: 0 },
            outside: [], warnings: ['this duty has no runs to draw']
        };
    }

    const runsById = new Map();
    const runList = options.runs instanceof Map ? [...options.runs.values()] : (Array.isArray(options.runs) ? options.runs : []);
    for (const run of runList) if (run && run.id) runsById.set(String(run.id), run);

    const firstStart = Math.min(...parts.map(part => num(part.startMinute)));
    const lastEnd = Math.max(...parts.map(part => num(part.endMinute)));
    const start = spanStart == null ? firstStart : Math.max(spanStart, firstStart);
    const end = spanEnd == null ? lastEnd : Math.min(spanEnd, lastEnd);
    const window = Math.max(1, end - start);
    const pct = (minute) => Math.max(0, Math.min(100, ((num(minute) - start) / window) * 100));
    // YELLOW MEANS CUT, NOT SHAPE (owner, 2026-12-04). A run is shortened only when the engine
    // actually cut it: a boundary trim, a service-end cut, a meal cut, or a deliberate peak short
    // turn / partial hand-written run. A generated leg that starts at an end stop instead of S is a
    // WHOLE run of the route and keeps its leg colour — painting every leg of a loop yellow was the
    // bug this replaces.

    const engineBlocks = [];
    const draftBlocks = [];
    const outside = [];
    let shift = 0;              // minutes the draft has pushed the day so far
    let inserted = 0;

    parts.forEach((part, index) => {
        const from = String(part.fromStopId || '');
        const to = String(part.toStopId || '');
        const partStart = num(part.startMinute);
        const partEnd = num(part.endMinute);
        const minutes = Math.max(0, partEnd - partStart);
        const sameStop = from === to || positions.get(from) === positions.get(to);
        const run = runsById.get(String(part.runId || ''));
        const garage = Boolean((run && run.garage === true) || part.garage === true);
        const trimmed = Boolean(part.startTrimmed === true || part.endTrimmed === true
            || part.shortTurn === true || part.partial === true
            || (run && (run.startTrimmed === true || run.endTrimmed === true
                || run.shortTurn === true || run.partial === true)));
        // A RUN IS COLOURED BY THE LEG IT DRIVES, NOT BY ITS TURN (owner, 2026-12-08). The bar used
        // to alternate green/blue whenever a run started and ended at the same stop, so on route 74
        // — one circuit, stop_141 to stop_141 all day — two identical complete circuits in one duty
        // were painted in two colours, and the first run of every duty was green whatever it drove.
        // A leg is the stop pair it connects: the same pair is the same colour wherever it sits.
        const legKey = sameStop
            ? 'out'
            : (positions.get(from) < positions.get(to) ? 'out' : 'back');
        const colour = garage
            ? TIMELINE_KIND.garage.colour
            : (trimmed ? TRIMMED_COLOUR : (LEG_COLOURS[legKey] || LEG_COLOURS.out));
        const baseRun = {
            kind: 'run',
            row: 0,
            id: `run:${part.runId || index}`,
            runId: part.runId || null,
            start: partStart,
            end: partEnd,
            minutes,
            leftPct: pct(partStart),
            widthPct: Math.max(0.4, ((partEnd - partStart) / window) * 100),
            colour,
            leg: legKey,
            trimmed,
            garage,
            label: garage
                ? `Garage ${part.runId || index + 1} · ${minutes} min`
                : `Run ${part.runId || index + 1} · ${minutes} min`,
            spanText: clockText(partStart) + '–' + clockText(partEnd),
            fromStopId: from,
            toStopId: to,
            tripIndex: run && run.tripIndex != null ? run.tripIndex : null,
            editable: false
        };
        engineBlocks.push(baseRun);
        // A garage run is expected to sit just outside the service span: the bus leaves before the
        // first departure and gets home after the last arrival. Only passenger work is named.
        if (!garage && spanStart != null && partStart < spanStart) outside.push({ block: baseRun.id, why: 'starts before the service span' });
        if (!garage && spanEnd != null && partEnd > spanEnd) outside.push({ block: baseRun.id, why: 'ends after the service span' });

        // The same run in the planner's lane: it sits later by however much the stands before it
        // pushed the day.
        draftBlocks.push({
            ...baseRun,
            id: `draft:${baseRun.id}`,
            engineStart: partStart,
            start: partStart + shift,
            end: partEnd + shift,
            leftPct: pct(partStart + shift),
            pushedBy: shift
        });

        const next = parts[index + 1];
        if (!next) return;
        const gapStart = partEnd;
        const gapEnd = num(next.startMinute);
        const gap = Math.max(0, gapEnd - gapStart);
        const declared = declaredBreaks.find(entry => num(entry.atMinute) >= gapStart && num(entry.atMinute) <= gapEnd);
        const shiftCut = shiftCutRests.find(entry => num(entry.atMinute) >= gapStart && num(entry.atMinute) <= gapEnd);
        // A stand is keyed by the minute it BEGINS — the run's arrival — not by the minute the engine
        // recorded it (which can be the next departure). The engine's own minute is still accepted so a
        // length saved before this rule existed is not silently dropped.
        const atMinute = gapStart;
        const stopId = (shiftCut && shiftCut.afterStopId) || (declared && declared.afterStopId) || part.toStopId || '';
        
        let requested = gap;
        let kind;
        let manualMinutes = null;
        let isShiftCut = false;
        
        if (shiftCut) {
            // Shift-cut rests come from the engine's shift-clock cut — they have fixed kind and length
            kind = 'shift-cut';
            requested = num(shiftCut.minutes) || 0;
            manualMinutes = requested;  // treat as manual so it's not editable
            isShiftCut = true;
        } else {
            const askedAt = manualEntry(gapStart)
                || (declared ? manualEntry(num(declared.atMinute)) : null);
            manualMinutes = askedAt ? askedAt.minutes : null;
            requested = manualMinutes == null ? gap : manualMinutes;
            // A kind the planner chose wins over the engine's own; a bare length keeps the engine's. A
            // kind whose length is below the rule's floor is NOT honoured: the stand is drawn as what it
            // really is, and the bar says the meal is still owed.
            const askedKind = askedAt ? askedAt.kind : null;
            const floor = askedKind ? (kindFloor[askedKind] || 0) : 0;
            const tooShortForKind = Boolean(askedKind) && floor > 0 && requested < floor;
            kind = (!tooShortForKind && askedKind)
                || (declared && TIMELINE_KIND[declared.kind] ? declared.kind : 'stand');
            if (tooShortForKind) {
                const askedLabel = askedKind === 'lunch' ? 'lunch' : 'special break';
                warnings.push('the ' + askedLabel + ' asked for at ' + clockText(atMinute)
                    + ' is ' + requested + ' min, under the ' + floor + '-min minimum in the shift rules, so it'
                    + ' is a ' + TIMELINE_KIND[kind].label + ', not a ' + askedLabel
                    + (askedKind === 'lunch'
                        ? (mealStillOwed ? ': the lunch is STILL OWED' : ': the duty\'s meal is elsewhere in the day')
                        : (specialPlaced ? ': the duty\'s special break is elsewhere in the day'
                            : ': the special break is STILL OWED')));
            }
        }

        // NOTHING THERE IN THE ENGINE. A gap of zero has no stand and no width; the planner may still
        // put one in, and that is the whole point of the insert control. It exists only in the draft.
        if (gap <= 0) {
            if (requested > 0) {
                inserted += 1;
                draftBlocks.push({
                    kind,
                    row: 1,
                    id: `draft-break:${atMinute}`,
                    atMinute,
                    stopId,
                    engineMinutes: 0,
                    start: partEnd + shift,
                    end: partEnd + shift + requested,
                    minutes: requested,
                    requested,
                    gap: 0,
                    fits: false,
                    inserted: true,
                    manual: true,
                    leftPct: pct(partEnd + shift),
                    widthPct: Math.max(0.4, (requested / window) * 100),
                    colour: TIMELINE_KIND[kind].colour,
                    spanText: clockText(partEnd + shift) + '–' + clockText(partEnd + shift + requested),
                    label: TIMELINE_KIND[kind].label + ' ' + requested + ' min (inserted)'
                });
                warnings.push('the ' + TIMELINE_KIND[kind].label + ' inserted at ' + clockText(atMinute)
                    + ' has no gap to sit in: the draft moves the ' + clockText(gapEnd)
                    + ' departure ' + requested + ' min later');
                shift += requested;
            }
            return;
        }

        if (manualMinutes === 0) return;   // the planner took the engine's stand out

        if (isShiftCut) {
            // Shift-cut: engine already made this cut, show full length in both lanes, no overhang
            engineBlocks.push({
                kind,
                row: 1,
                id: `break:${atMinute}`,
                atMinute,
                stopId,
                start: gapStart,
                end: gapStart + requested,
                minutes: requested,
                requested,
                gap,
                fits: true,
                manual: true,
                inserted: false,
                leftPct: pct(gapStart),
                widthPct: Math.max(0.4, (requested / window) * 100),
                colour: TIMELINE_KIND[kind].colour,
                spanText: clockText(gapStart) + '–' + clockText(gapStart + requested),
                label: TIMELINE_KIND[kind].label + ' ' + requested + ' min',
                editable: false
            });
            draftBlocks.push({
                kind,
                row: 1,
                id: `draft-break:${atMinute}`,
                atMinute,
                stopId,
                engineMinutes: gap,
                start: partEnd + shift,
                end: partEnd + shift + requested,
                minutes: requested,
                requested,
                gap,
                fits: true,
                inserted: false,
                manual: true,
                leftPct: pct(partEnd + shift),
                widthPct: Math.max(0.4, (requested / window) * 100),
                colour: TIMELINE_KIND[kind].colour,
                spanText: clockText(partEnd + shift) + '–' + clockText(partEnd + shift + requested),
                label: TIMELINE_KIND[kind].label + ' ' + requested + ' min'
            });
        } else {
            const engineShown = Math.min(requested, gap);
            engineBlocks.push({
                kind,
                row: 1,
                id: `break:${atMinute}`,
                atMinute,
                stopId,
                start: gapStart,
                end: gapStart + engineShown,
                minutes: engineShown,
                requested,
                gap,
                fits: requested <= gap,
                manual: manualMinutes != null,
                inserted: false,
                leftPct: pct(gapStart),
                widthPct: Math.max(0.4, (engineShown / window) * 100),
                colour: TIMELINE_KIND[kind].colour,
                spanText: clockText(gapStart) + '–' + clockText(gapStart + engineShown),
                label: TIMELINE_KIND[kind].label + ' ' + engineShown + ' min',
                editable: true
            });
            // …and in the planner's lane the stand takes the length asked for, come what may.
            const overhang = Math.max(0, requested - gap);
            draftBlocks.push({
                kind,
                row: 1,
                id: `draft-break:${atMinute}`,
                atMinute,
                stopId,
                engineMinutes: gap,
                start: partEnd + shift,
                end: partEnd + shift + requested,
                minutes: requested,
                requested,
                gap,
                fits: overhang === 0,
                inserted: false,
                manual: manualMinutes != null,
                leftPct: pct(partEnd + shift),
                widthPct: Math.max(0.4, (requested / window) * 100),
                colour: TIMELINE_KIND[kind].colour,
                spanText: clockText(partEnd + shift) + '–' + clockText(partEnd + shift + requested),
                label: TIMELINE_KIND[kind].label + ' ' + requested + ' min'
            });
            if (overhang > 0) {
                warnings.push('the ' + TIMELINE_KIND[kind].label + ' at ' + clockText(atMinute) + ' is ' + requested
                    + ' min but the timetable leaves ' + gap + ' min: the draft moves the ' + clockText(gapEnd)
                    + ' departure ' + overhang + ' min later');
            }
            shift += overhang;
        }
    });

    // A LUNCH IS AT MOST TWO HOURS (owner, 2026-12-05). The engine records the meal's own length
    // (`duty.breaks[].minutes`) inside a longer stand, and a planner can store a longer one; the bar
    // never paints more than the rule's maximum red. The rest of that stand is drawn as the stand it
    // is, so a 150-min stand with a 120-min lunch reads as 120 lunch + 30 stand, not as a 2.5-hour
    // meal. `mealMax` is the rules' lunchMaxMin, passed by the panel.
    const mealMax = Math.max(0, num(options.mealMax));
    let cappedLunch = 0;
    const capMeals = (list) => {
        if (!(mealMax > 0)) return list;
        const out = [];
        for (const block of list) {
            if (block.kind !== 'lunch' || block.minutes <= mealMax) { out.push(block); continue; }
            cappedLunch = Math.max(cappedLunch, block.minutes);
            const rest = block.minutes - mealMax;
            out.push({
                ...block,
                minutes: mealMax,
                end: block.start + mealMax,
                widthPct: Math.max(0.4, (mealMax / window) * 100),
                spanText: clockText(block.start) + '–' + clockText(block.start + mealMax),
                label: TIMELINE_KIND.lunch.label + ' ' + mealMax + ' min'
            });
            out.push({
                ...block,
                kind: 'stand',
                id: block.id + ':stand',
                start: block.start + mealMax,
                end: block.end,
                minutes: rest,
                leftPct: pct(block.start + mealMax),
                widthPct: Math.max(0.4, (rest / window) * 100),
                colour: TIMELINE_KIND.stand.colour,
                spanText: clockText(block.start + mealMax) + '–' + clockText(block.end),
                label: TIMELINE_KIND.stand.label + ' ' + rest + ' min',
                editable: false
            });
        }
        return out;
    };
    const engineOut = capMeals(engineBlocks);
    const draftOut = capMeals(draftBlocks);
    if (cappedLunch > mealMax) {
        warnings.push('a lunch is at most ' + mealMax + ' min in the shift rules: the ' + cappedLunch
            + '-min stand is painted as a ' + mealMax + '-min lunch and the rest of it as a stand');
    }

    const totalsOf = (blocks) => {
        const runMinutes = blocks.filter(b => b.kind === 'run').reduce((sum, b) => sum + b.minutes, 0);
        const breakBlocks = blocks.filter(b => b.kind !== 'run');
        const breakMinutes = breakBlocks.reduce((sum, b) => sum + b.minutes, 0);
        const covered = blocks.length
            ? Math.max(...blocks.map(b => b.end)) - Math.min(...blocks.map(b => b.start))
            : 0;
        return { runMinutes, breakMinutes, drivingMin: runMinutes, covered };
    };

    return {
        start,
        end,
        spanStart,
        spanEnd,
        blocks: engineOut,
        draft: { blocks: draftOut, shiftedBy: shift, inserted },
        outside,
        warnings,
        totals: {
            ...totalsOf(engineOut),
            // How much of the listed stands the planner moved by hand, so the panel can say whether
            // what it paints is still the engine's plan.
            manualMinutes: engineOut.filter(b => b.kind !== 'run' && b.manual)
                .reduce((sum, b) => sum + b.minutes, 0)
        },
        draftTotals: totalsOf(draftOut)
    };
}
