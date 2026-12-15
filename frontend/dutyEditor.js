// dutyEditor.js — Duties & shifts: the department's shift rules, and the engine's own plan.
//
// 2.5.0's engine (duties.js) already answers the two questions nothing else in the model answers:
// which VEHICLE works which run of a route, and whether that work can be given to a DRIVER without
// breaking a limit. This module is the visible half — a modal opened from the route-insights panel —
// and it does exactly two things:
//
//   1. RULES. The department's SHIFT rule set (600 min, 12-hour opt-in, 270 continuous, 45 special
//      break, 540 daily, 180 rest, lunch 240/30-120, second lunch 480) is workspace data (schema 21).
//      Every one of them is a REAL input that saves through this
//      editor's one mutator and is found again after a reload; the value printed beside each input is
//      the figure the ENGINE resolved (duties.dutyRuleTable()), never a second copy, so the panel and
//      the plan cannot disagree. Ranges are enforced, not trusted: a 720-min shift is refused unless
//      the 12-hour opt-in is on, and the lunch window is 30-120 with min <= max. The numbers are the
//      STATUTORY driver-hours limits, so they are badged `statutory` until a planner saves this
//      workspace's own values; the badge then says `saved in workspace`. Neither state is a
//      calibration, and neither is called a placeholder.
//
//   2. THE PLAN. Runs → blocks → duties, the breaks, the driving and spread each duty costs, and the
//      engine's verdict with its reasons.
//
// NO SECOND CALCULATION. Every figure on this screen comes from `dutyReport()`: the dashboard does not
// re-implement the chaining, the break placement or the limit check, so the modal and any other reader
// of the engine cannot disagree. The rules box is the only editor here, and it edits the RULES, never
// the plan — a duty the planner would like to see is not a duty the timetable supports.
//
// WHAT THE MODEL REFUSES TO PRETEND:
//   * `vehicles` counts DISTINCT PHYSICAL BUSES in the window: since schema 21 a block is the whole of
//     a bus's day (no time cap), so one bus is one block, and a one-way run is still its own block
//     (the bus disappears at the far end). The fleet-minimum question belongs to
//     busKinematics.routeFleet() and is answered there, once. The totals card says this in words.
//   * A schedule that cannot be covered legally shows the REASON, never an empty table and never a
//     filled-in rota. A route with no service shows that too — this module does not substitute a
//     default timetable to have something to draw.
//   * A change may only happen at a stop listed in `reliefStops` AND during a stand the timetable
//     already gives (a lunch, the special break, or the rest between parts), which must be at least
//     `lunchMinMin` long; it never moves the timetable and costs no minutes of its own. A day too long
//     for one driver is split at such a stand on the SAME bus, never across a stop nobody nominated.
//     A stand that is too short is refused in minutes, on screen, never quietly allowed.
//   * Typing in a minute field must not destroy the field (R13). The live numbers are re-rendered
//     into their own nodes — verdict, tables, totals — while the input the planner is typing in is
//     left exactly where it is, caret and selection intact. A full re-render (which replaces the
//     input) happens only when the view is mounted or saved.
//
// The duties table carries THREE driving-side figures, and they are different clocks. "Driving" is
// the total wheels-turning inside the shift (maxDailyDrivingMin). "Continuous" is the longest stretch
// since the last stand or lunch of 10 min or more (maxContinuousDrivingMin; a shorter stand does not
// reset it). "Shift" is the whole span on duty (maxShiftMin). A lunch is printed as a lunch, never as
// the special break.
//
// CANCEL IS FREE. The modal edits a DRAFT (editorShell's copy-then-commit rule): nothing reaches
// `state.dutyRules` until Save, and Save writes the rules and the workspace together.

import { state } from './state.js';
import { openEditor, resolveEditorHost, editorHostHint } from './editorShell.js';
import { escapeHtml } from './utils.js';
import { saveWorkspace } from './persistence.js';
import { rememberDutyRules } from './pendingDutyRules.js';
import { dutyReport, dutyRuleTable, normalizeRules, MAX_SHIFT_MIN, MAX_SHIFT_12H_MIN, LUNCH_RANGE } from './duties.js';
import { buildDutyTimeline, TIMELINE_KIND, LEG_COLOURS, TRIMMED_COLOUR } from './dutyTimeline.js';
import { normalizeDutyRules, routeStopIdsIn } from './workspaceMigrations.js';
import { DEFAULT_PERIODS } from './periods.js';
import { endStopIds } from './stopDwell.js';
import { resolveService } from './operatingModel.js';
import { normalizeService } from './serviceSchedule.js';
import { boundaryChoices } from './departureEditor.js';
import { manualDutiesHtml, dutiesFromPlan, nextDutyId, parseTimeList, slotOfDeparture, MAX_MANUAL_DUTIES } from './manualDuties.js';

// EVERY setting THIS WORKSPACE saves (schema 21), in the engine's own reading order: the ten shift
// settings, and nothing else. Each one is an input that Save persists through normalizeDutyRules();
// `floor` / `ceiling` / `allowed` are the engine's own bounds, copied here ONLY so the editor can
// refuse a value BEFORE it is silently replaced by the default. The applied value always comes back
// from `normalizeRules()` and is echoed in `report.rules`, so the two can never tell different stories.
//
// `kind: 'checkbox'` is the one setting that is not a number: the 12-hour opt-in. The relief rule is
// NOT an input: it has no number of its own (a change costs 0 minutes), so it is rendered from the
// engine's own `unit: 'rule'` row in DUTY_RULE_SETTINGS, below the numbers.
const RULE_FIELDS = [
    { key: 'maxShiftMin', label: 'Max shift', floor: MAX_SHIFT_MIN, ceiling: MAX_SHIFT_12H_MIN, step: MAX_SHIFT_12H_MIN - MAX_SHIFT_MIN,
        allowed: [MAX_SHIFT_MIN, MAX_SHIFT_12H_MIN],
        what: `the longest a duty (one driver shift) may run, first on-duty minute to last arrival; ${MAX_SHIFT_MIN} min, or ${MAX_SHIFT_12H_MIN} only with the 12-hour opt-in` },
    { key: 'allow12hUrban', label: '12-hour urban shift', kind: 'checkbox',
        what: `the opt-in for the ${MAX_SHIFT_12H_MIN}-min urban shift; off unless this workspace turns it on` },
    { key: 'maxContinuousDrivingMin', label: 'Max continuous driving', floor: 1,
        what: 'driving since the last stand or lunch of 10 min or more; a shorter stand keeps the clock running' },
    { key: 'shiftToleranceMin', label: 'Legal exception tolerance', floor: 0,
        what: 'how far past a time limit a duty may run and stay legal (yellow), before it becomes a red violation' },
    { key: 'specialBreakMin', label: 'Special break', floor: 1,
        what: 'the break owed after the continuous-driving limit is passed without a reset; it is not the reset threshold' },
    { key: 'maxDailyDrivingMin', label: 'Max daily driving', floor: 1,
        what: 'total driving inside one shift, whatever the breaks' },
    { key: 'maxRestBetweenPartsMin', label: 'Max rest between parts', floor: 0,
        what: 'the longest rest that may sit between two parts of one shift; longer is two duties' },
    { key: 'lunchThresholdMin', label: 'Lunch threshold', floor: 0,
        what: 'a shift longer than this needs a lunch' },
    { key: 'lunchMinMin', label: 'Lunch minimum', floor: LUNCH_RANGE.min, ceiling: LUNCH_RANGE.max,
        what: `the shortest lunch the scheduler may choose; a lunch is ${LUNCH_RANGE.min}-${LUNCH_RANGE.max} min` },
    { key: 'lunchMaxMin', label: 'Lunch maximum', floor: LUNCH_RANGE.min, ceiling: LUNCH_RANGE.max,
        what: `the longest lunch the scheduler may choose; a lunch is ${LUNCH_RANGE.min}-${LUNCH_RANGE.max} min` },
    { key: 'secondLunchAfterMin', label: 'Second lunch after', floor: 0,
        what: 'a shift longer than this needs a second lunch, from a different stand' },

];

function clockLabel(minutes) {
    const n = Number(minutes);
    if (!Number.isFinite(n)) return '—';
    const total = ((Math.round(n) % 1440) + 1440) % 1440;
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function stopName(stopId) {
    if (!stopId) return '?';
    return (state.stopDatabase && state.stopDatabase[stopId] && state.stopDatabase[stopId].name) || stopId;
}

function plural(n, one, many) { return `${n} ${n === 1 ? one : many}`; }

function numberValue(value) {
    return Number.isFinite(value) ? String(value) : '';
}

// The window the route-insights panel is showing. The allocation records it on the solve
// (`od.capacityWindow`), so the plan and the capacity table are about the same slice of the day
// instead of the panel quietly answering a different question than the modal.
function periodLabel() {
    const id = state.period || 'daily';
    if (id === 'daily') return null;
    const list = Array.isArray(state.periods) && state.periods.length ? state.periods : DEFAULT_PERIODS;
    const period = list.find(p => p && p.id === id);
    return period ? period.label : null;
}

function windowLabelFor(window) {
    if (!window) return { label: 'the whole service', clock: 'every departure this route runs' };
    const start = Number(window.startMin);
    const length = Number(window.lengthMin);
    const end = start + (Number.isFinite(length) ? length : 0);
    return {
        label: periodLabel() || 'Whole day',
        clock: `${clockLabel(start)}–${clockLabel(end)}`
    };
}

// The window the modal plans for. The route-insights panel PASSES it (its own capacity report already
// names the slice the solver used), so the plan and the capacity table cannot be about different
// slices of the day. Called with nothing — the console entry point — the plan covers the route's whole
// service, which is what duties.buildRuns() does when it is given no window at all. What is NOT done
// here is deriving a window: allocation.js records the one the solve used, and a second derivation in
// this file is exactly how two screens come to disagree.
function normalizeWindowArg(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const startMin = Number(raw.startMin);
    const lengthMin = Number(raw.lengthMin);
    if (!Number.isFinite(startMin) || !Number.isFinite(lengthMin) || !(lengthMin > 0)) return null;
    return { startMin, lengthMin };
}

// Every stop of the route, in travel order and once each — the checklist a driver change may be
// placed on. R12: a block may start or finish at ANY stop, not only at the terminal, so this is the
// route's whole stop list; `isEndStop` marks a stop the timetable already stands at, and
// `isBoundary` a starting/ending boundary where a bus may enter or leave service. Either can host a change,
// but only during a stand the timetable already gives.
function routeStopChoices(route) {
    const refs = Array.isArray(route && route.stopRefs) ? route.stopRefs : [];
    // WHICH stops are end stops is NOT this file's question: stopDwell.endStopIds() answers it for
    // the standing-time panel and for the departure table's start points, and the owner's report
    // (2026-02-20) is exactly what a second answer costs — "Relief stops … (0 of 1 end stops
    // chosen)" on a route that has two. The bug was the dedupe below: it kept the FIRST occurrence
    // of a stop and that occurrence's flag, and on a closed loop (A…W…A) the head carries no flag
    // while the closing call does, so the marked end stop vanished and only the other one survived.
    const ends = new Set(endStopIds(route));
    const seen = new Map();
    for (const ref of refs) {
        if (!ref || !ref.id || seen.has(ref.id)) continue;
        const starts = Array.isArray(route.startBoundaries) ? route.startBoundaries : [];
        const endMarks = Array.isArray(route.endBoundaries) ? route.endBoundaries : [];
        seen.set(ref.id, {
            id: ref.id,
            isEndStop: ends.has(ref.id),
            isBoundary: starts.includes(ref.id) || endMarks.includes(ref.id),
            isStartBoundary: starts.includes(ref.id),
            isEndBoundary: endMarks.includes(ref.id)
        });
    }
    return [...seen.values()];
}

function routeContext() {
    const opKey = state.activeOperatorName;
    const routeKey = state.activeRouteName;
    const route = (opKey && routeKey && state.operators && state.operators[opKey]
        && state.operators[opKey].routes && state.operators[opKey].routes[routeKey]) || null;
    if (!route) return null;
    return {
        opKey,
        routeKey,
        route,
        reliefChoices: routeStopChoices(route),
        window: null,
        windowView: windowLabelFor(null)
    };
}

// The service the Shifts draft's duties describe, ready to store or to plan: a PRECISE timetable
// whatever the route ran before, because from then on the duties are the source. Basic's own inputs
// go (the peak bands and an open end describe a timetable nobody reads any more); the vehicle and the
// span stay, since they still belong to the route's day.
function adoptedServiceSpec(context, draft) {
    const resolved = resolveService(context.route, state.activeDayTypeId);
    const raw = { ...((resolved && resolved.spec) || {}) };
    delete raw.noService;
    // The copied duties ARE the day; the fleet that planned them is not carried over, so the precise
    // day is derived from its own runs and cannot be re-dealt onto spare buses behind the planner.
    delete raw.fleetSize;
    return normalizeService({
        ...raw,
        mode: 'timetable',
        duties: draft.duties,
        dutiesMode: true,
        headwayBands: [],
        peakBands: [],
        spanEndOpen: false
    });
}

// The rules in force, as the editor presents them: the engine's defaults when nothing has been
// saved (`state.dutyRules === null`), otherwise the stored block. Relief points are split in two,
// because the checklist lists THIS route's stops only (every one of them — R12, not just the
// terminals): a point chosen on another route must not be erased by saving this one.
function draftFromStored(reliefChoices, routeKey = null) {
    const applied = normalizeRules(state.dutyRules || {});
    const here = new Set(reliefChoices.map(choice => choice.id));
    const defaults = reliefChoices.filter(choice => choice.isEndStop).map(choice => choice.id);
    const stored = applied.restStops;
    let restStops = defaults.slice();
    let otherRestStops = {};
    if (Array.isArray(stored)) {
        // Legacy/global flat list: this route takes its own ids, the rest are carried for the others.
        restStops = stored.filter(id => here.has(id));
    } else if (stored && typeof stored === 'object') {
        otherRestStops = {};
        for (const key of Object.keys(stored)) {
            if (key === String(routeKey)) continue;
            if (Array.isArray(stored[key])) otherRestStops[key] = stored[key].slice();
        }
        if (routeKey && Object.prototype.hasOwnProperty.call(stored, String(routeKey))
            && Array.isArray(stored[String(routeKey)])) {
            restStops = stored[String(routeKey)].filter(id => here.has(id));
        }
    }
    return {
        // The ten shift settings, and nothing else. The retired keys (maxDutyMin, breakMin,
        // breakAfterMin, maxGapMin from schema 20; maxBlockMin, blockStops and reliefStandMin from
        // schema 21) are NOT here: they are neither stored, printed nor applied.
        values: {
            maxShiftMin: applied.maxShiftMin,
            allow12hUrban: applied.allow12hUrban,
            maxContinuousDrivingMin: applied.maxContinuousDrivingMin,
            shiftToleranceMin: applied.shiftToleranceMin,
            specialBreakMin: applied.specialBreakMin,
            maxDailyDrivingMin: applied.maxDailyDrivingMin,
            maxRestBetweenPartsMin: applied.maxRestBetweenPartsMin,
            lunchThresholdMin: applied.lunchThresholdMin,
            lunchMinMin: applied.lunchMinMin,
            lunchMaxMin: applied.lunchMaxMin,
            secondLunchAfterMin: applied.secondLunchAfterMin
        },
        reliefStops: applied.reliefStops.filter(id => here.has(id)),
        otherReliefStops: applied.reliefStops.filter(id => !here.has(id)),
        restStops,
        otherRestStops,
        // The stored stand lengths, whole: this route's list is edited here, every other route's is
        // carried through untouched, exactly as the rest stops are.
        manualStands: storedManualStands()
    };
}

// `dutyRules.manualStands` as the workspace holds it (schema 27), or an empty map for a workspace that
// has never touched the timeline. Copied, never referenced: the draft must not be able to mutate the
// saved block it was seeded from.
function storedManualStands() {
    const raw = state.dutyRules && state.dutyRules.manualStands;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const key of Object.keys(raw)) {
        if (!Array.isArray(raw[key])) continue;
        out[key] = raw[key].map(stand => ({
            atMinute: Math.round(Number(stand.atMinute)),
            minutes: Math.round(Number(stand.minutes)) || 0,
            stopId: String(stand.stopId || ''),
            kind: TIMELINE_KIND[stand.kind] ? stand.kind : null
        }));
    }
    return out;
}

// One list of problems, shared by the banner (editorShell's validate) and by Save, so the button
// being enabled and the save succeeding can never disagree. A value the engine would only CLAMP or
// repair is refused here instead, with the reason, so nothing the planner typed is quietly replaced:
// a refused Save persists nothing at all.
function ruleProblems(values) {
    const out = [];
    for (const field of RULE_FIELDS) {
        const raw = values[field.key];
        if (field.kind === 'checkbox') {
            if (typeof raw !== 'boolean') out.push(`${field.label} is a switch: it is either on or off.`);
            continue;
        }
        const n = Number(raw);
        if (!Number.isFinite(n) || n < field.floor) {
            out.push(`${field.label} must be a number of minutes of at least ${field.floor}.`);
            continue;
        }
        if (field.allowed && !field.allowed.includes(n)) {
            out.push(`${field.label} must be ${field.allowed.join(' or ')} minutes: the department runs a ${MAX_SHIFT_MIN / 60}-hour shift, and a 12-hour one only as the opted-in urban case. ${MAX_SHIFT_12H_MIN} takes effect only with the 12-hour opt-in on.`);
            continue;
        }
        if (field.ceiling !== undefined && n > field.ceiling) {
            out.push(`${field.label} must be between ${field.floor} and ${field.ceiling} minutes; ${n} would not be saved.`);
        }
    }
    // The one CROSS-FIELD rule: the 720-min ceiling exists only with the opt-in. The engine clamps it
    // (normalizeRules), so a payload can never carry 720 with the opt-in off; here it is REFUSED with
    // the reason rather than silently reduced, because the planner is the one who can turn it on.
    const shift = Number(values.maxShiftMin);
    if (shift === MAX_SHIFT_12H_MIN && values.allow12hUrban !== true) {
        out.push(`${MAX_SHIFT_12H_MIN}-min shifts need the 12-hour urban opt-in: tick it, or set max shift back to ${MAX_SHIFT_MIN}.`);
    }
    // The second: the lunch is a RANGE, so its two ends must also be the right way round.
    const lunchMin = Number(values.lunchMinMin);
    const lunchMax = Number(values.lunchMaxMin);
    if (Number.isFinite(lunchMin) && Number.isFinite(lunchMax) && lunchMin > lunchMax) {
        out.push(`Lunch minimum (${lunchMin} min) must not be longer than lunch maximum (${lunchMax} min).`);
    }
    return out;
}

// What the planner must know about the numbers in force. Every one of them is saved with the
// workspace, so there is no "this build cannot store it" statement left. NOT blocking: the engine
// applies what it has and reports what it costs. `applied: false` marks a statement about an ABSENCE
// (a handover that no stand can host), because saying "the engine applies it" over something the
// timetable does not provide would turn an absence into a pass.
function ruleAdvisories(values) {
    const out = [];
    const limits = normalizeRules(values);
    if (!limits.reliefStops.length) {
        out.push({
            text: 'No relief point is declared, so a change of driver is refused: the engine reports the day whole instead of handing the bus over at a stop nobody nominated.',
            applied: false
        });
    }
    out.push(limits.allow12hUrban
        ? { text: `12-hour urban shifts ARE opted in: a shift may run up to ${MAX_SHIFT_12H_MIN} min, and that is saved with this workspace.`, applied: true }
        : { text: `12-hour urban shifts are not opted in: no shift longer than ${MAX_SHIFT_MIN} min can be produced here, and a ${MAX_SHIFT_12H_MIN}-min ask is refused rather than reduced.`, applied: true });
    return out;
}

// ── Rendering ────────────────────────────────────────────────────
// Everything below is presentation. The plan, the breaks, the violations and the verdict are the
// engine's; nothing here recomputes any of them.

// How a setting is shown in a sentence: minutes for a number, on/off for the opt-in.
function shownValue(value) {
    if (typeof value === 'boolean') return value ? 'on' : 'off';
    return `${value} min`;
}

// The engine's verdict for one setting, from duties.dutyRuleTable() so this table cannot drift from
// the code that judges the plan.
function verdictFor(field, table) {
    const row = table.rows.find(entry => entry.key === field.key);
    return row ? row.verdict : field.what;
}

// ONE line, in the panel, saying which numbers are the engine's defaults and which ones a planner has
// changed in this workspace. It is a READ-OUT (paintLive rewrites its node), so it follows a keystroke
// without touching any input.
function ruleSourceLine(values) {
    const table = dutyRuleTable(values);
    // A `unit: 'rule'` row carries no number, so it belongs to neither list: its sentence lives in
    // the table below, beside the rule itself.
    const numeric = table.rows.filter(row => row.unit !== 'rule');
    const changed = numeric.filter(row => row.value !== row.default);
    const defaulted = numeric.filter(row => row.value === row.default);
    const named = row => `${row.label.toLowerCase()} ${shownValue(row.value)}`;
    const kept = defaulted.length
        ? `Statutory limits still in force: ${defaulted.map(named).join(', ')}.`
        : 'Nothing here is still a statutory default.';
    const moved = changed.length
        ? `Changed by a planner in this workspace: ${changed.map(named).join(', ')}.`
        : 'No planner has changed one in this workspace yet.';
    return `${kept} ${moved}`;
}

// Every saved setting is a REAL INPUT (schema 20): a number box for the minutes, a checkbox for the
// 12-hour opt-in. The engine's verdict sits UNDER each control in its own <span>, so paintLive can
// rewrite it on a keystroke without replacing the input the planner is typing in (R13).
function rulesTableHtml(values) {
    const table = dutyRuleTable(values);
    const rows = RULE_FIELDS.map(field => {
        const raw = values[field.key];
        const blank = raw === null || raw === undefined || raw === '';
        const shown = blank ? '' : numberValue(raw);
        const own = table.rows.find(entry => entry.key === field.key);
        const defaultLine = own
            ? `<div class="hint small" style="margin:0;background:none;border:none;padding:0;">default ${escapeHtml(shownValue(own.default))}</div>`
            : '';
        const control = field.kind === 'checkbox'
            ? `<input id="dutyRule-${field.key}" data-field="${field.key}" type="checkbox"${raw === true ? ' checked' : ''} style="width:auto;"></td>`
            : `<input id="dutyRule-${field.key}" data-field="${field.key}" type="number" min="${field.floor}"${field.ceiling !== undefined ? ` max="${field.ceiling}"` : ''} step="${field.step || 1}"
                   value="${shown}" style="width:104px;"></td>`;
        // Two columns, explanation underneath: in the Routes pane the editor is ~285 px wide, and a
        // third column of prose there either wraps to a ribbon or forces a sideways scroll.
        return `<tr>
        <td><label for="dutyRule-${field.key}">${escapeHtml(field.label)}</label>${defaultLine}</td>
        <td>${control}
    </tr>
    <tr><td colspan="2" class="hint small" style="margin:0;background:none;border:none;padding:0 0 6px;">${escapeHtml(field.what)}
        <div><span id="dutyVerdict-${field.key}">${escapeHtml(verdictFor(field, table))}</span></div></td></tr>`;
    }).join('');
    // A rule with no number of its own (the driver-change rule) is a ROW, not an input: it says what
    // the engine does and therefore cannot be typed over. Same table, same verdict channel (R13).
    const ruleRows = table.rows.filter(row => row.unit === 'rule').map(row => `<tr>
        <td><b>${escapeHtml(row.label)}</b>
            <div class="hint small" style="margin:0;background:none;border:none;padding:0;">${escapeHtml(row.what)}</div></td>
        <td><span class="dim">${escapeHtml(row.text)}</span>
            <div><span id="dutyVerdict-${row.key}">${escapeHtml(row.verdict)}</span></div></td>
    </tr>`).join('');
    return `<table class="block-table">
        <thead><tr><th>Limit</th><th>Value</th></tr></thead>
        <tbody>${rows}${ruleRows}</tbody>
    </table>`;
}

function reliefPickerHtml(draft, context) {
    // A relief stop is a designated END STOP **or** a starting/ending boundary: both are places the bus can
    // already stand, and the owner's ruling is that neither mark is a relief point by itself — the
    // planner ticks it here. The stand rule below still decides whether a change is possible.
    const choices = context.reliefChoices.filter(choice => choice.isEndStop || choice.isBoundary);
    if (!choices.length) {
        return `<div class="hint small" style="margin-top:4px;">
            This route lists <b>no stops</b>, so there is nowhere a driver change could be placed.
        </div>`;
    }
    const chosen = choices.filter(choice => draft.reliefStops.includes(choice.id)).length;
    const rows = choices.map(choice => {
        const checked = draft.reliefStops.includes(choice.id) ? ' checked' : '';
        const boundaryTag = choice.isStartBoundary && choice.isEndBoundary ? 'start & end boundary'
            : choice.isStartBoundary ? 'starting boundary'
                : choice.isEndBoundary ? 'ending boundary' : null;
        const tags = [choice.isEndStop ? 'end stop' : null, boundaryTag].filter(Boolean);
        const badge = tags.length ? ` <span class="dim" style="font-size:11px;">(${tags.join(' · ')})</span>` : '';
        return `<tr>
            <td style="width:28px;"><input type="checkbox" data-field="reliefStop" data-stop-id="${escapeHtml(choice.id)}"
                 id="dutyRelief-${escapeHtml(choice.id)}"${checked}></td>
            <td><label for="dutyRelief-${escapeHtml(choice.id)}">${escapeHtml(stopName(choice.id))}</label>${badge}
                <span class="dim" style="font-size:11px;">${escapeHtml(choice.id)}</span></td>
        </tr>`;
    }).join('');
    const others = draft.otherReliefStops.length
        ? `<div class="hint small" style="margin-top:2px;">${plural(draft.otherReliefStops.length, 'relief point', 'relief points')}
             chosen on other routes are kept as they are: this checklist lists this route's stops.</div>`
        : '';
    // Folded until somebody opens it: the checklist can be long, and the limits above it are what a
    // planner comes here to change.
    return `<div>
        <div class="hint small" style="margin-top:4px;">
            A designated <b>end stop</b> or a <b>starting/ending boundary</b> can be a relief stop — the mark alone does not
            make it one. A change also needs a stand the timetable already gives at that stop: a lunch
            (${draft.lunchMinMin || LUNCH_RANGE.min}–${draft.lunchMaxMin || LUNCH_RANGE.max} min), the special break, or the rest between parts. A day too long for one
            driver is split at such a stand, on the same bus — but only when the stop is nominated here.
        </div>
        <table class="block-table">
            <thead><tr><th></th><th>Stop</th></tr></thead>
            <tbody>${rows}</tbody>
        </table>
        <div class="hint small" style="margin-top:2px;">
            With none chosen the engine <b>refuses</b> to change driver. A block that needs more than one
            driver is then split into <b>two blocks and two vehicles</b> — one block is one vehicle — rather
            than handing the same bus over at a stop nobody nominated.
        </div>
        ${others}
    </div>`;
}

function restPickerHtml(draft, context) {
    // EVERY stop may be a rest stop: the owner's mid-route case is a stop where the bus already
    // stands, not only a terminal. The default is still the route's end stops.
    const choices = context.reliefChoices;
    if (!choices.length) {
        return `<div class="hint small" style="margin-top:4px;">
            This route lists <b>no stops</b>, so there is nowhere a split shift could rest.
        </div>`;
    }
    const chosen = choices.filter(choice => draft.restStops.includes(choice.id)).length;
    const rows = choices.map(choice => {
        const checked = draft.restStops.includes(choice.id) ? ' checked' : '';
        const tags = [choice.isEndStop ? 'end stop' : null,
            (choice.isStartBoundary || choice.isEndBoundary) ? 'boundary' : null].filter(Boolean);
        const badge = tags.length ? ` <span class="dim" style="font-size:11px;">(${tags.join(' · ')})</span>` : '';
        return `<tr>
            <td style="width:28px;"><input type="checkbox" data-field="restStop" data-stop-id="${escapeHtml(choice.id)}"
                 id="dutyRest-${escapeHtml(choice.id)}"${checked}></td>
            <td><label for="dutyRest-${escapeHtml(choice.id)}">${escapeHtml(stopName(choice.id))}</label>${badge}
                <span class="dim" style="font-size:11px;">${escapeHtml(choice.id)}</span></td>
        </tr>`;
    }).join('');
    const otherCount = Object.keys(draft.otherRestStops || {}).length;
    const others = otherCount
        ? `<div class="hint small" style="margin-top:2px;">${plural(otherCount, 'other route', 'other routes')}
             keep their own rest lists; this checklist changes only this route.</div>`
        : '';
    return `<div>
        <div class="hint small" style="margin-top:4px;">
            The default is <b>every end stop</b> of this route. A mid-route stop can also be chosen: the run
            is then two shortened runs — <b>end stop → rest stop</b> and <b>rest stop → end stop</b> — split
            by the time spent resting there. The rest is off-duty, so it does not count towards the shift,
            and a driver may continue on the same bus or another one.
        </div>
        <table class="block-table">
            <thead><tr><th></th><th>Stop</th></tr></thead>
            <tbody>${rows}</tbody>
        </table>
        <div class="hint small" style="margin-top:2px;">
            Untick a stop to forbid a rest there. An explicit empty list means no split shift at all on this route.
        </div>
        ${others}
    </div>`;
}

function dutiesTableHtml(report, selectedDutyId = null, route = null) {
    const limits = report.rules;
    const assignedModels = route && route.blockVehicles && typeof route.blockVehicles === 'object'
        ? route.blockVehicles
        : {};
    const blockNumber = (id) => {
        const match = /^B(\d+)$/.exec(String(id || ''));
        return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
    };
    const dutyNumber = (id) => {
        const match = /^D(\d+)$/.exec(String(id || ''));
        return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
    };
    // Blocks first, then the duty number inside the block. The engine's own order is departure order,
    // which interleaves two buses; a planner reading a vehicle's day wants its duties together.
    const orderedDuties = report.duties.slice().sort((a, b) => {
        const aBlock = Math.min(...(a.blockIds || []).map(blockNumber), Number.MAX_SAFE_INTEGER);
        const bBlock = Math.min(...(b.blockIds || []).map(blockNumber), Number.MAX_SAFE_INTEGER);
        return aBlock - bBlock || dutyNumber(a.id) - dutyNumber(b.id);
    });
    const modelSelect = (blockId) => {
        const selected = assignedModels[blockId] || '';
        return `<select data-field="block-vehicle" data-block-id="${escapeHtml(blockId)}" title="Vehicle model for ${escapeHtml(blockId)}; it follows the block across all of its duties"
                    style="max-width:150px;font-size:11px;">
            <option value="" ${selected ? '' : 'selected'}>Route default</option>
            ${(state.vehicleLibrary || []).map(vehicle => `<option value="${escapeHtml(vehicle.id)}" ${selected === vehicle.id ? 'selected' : ''}>${escapeHtml(vehicle.name)}</option>`).join('')}
        </select>`;
    };
    const level = (value, limit) => value > limit + limits.shiftToleranceMin ? 'red'
        : value > limit ? 'yellow' : null;
    const distanceText = (entry) => {
        const km = Number(entry && entry.distanceKm);
        return Number.isFinite(km) ? km.toFixed(1) + ' km' : '—';
    };
    const cell = (level, text, title) => {
        if (!level) return `<td>${text}</td>`;
        const style = level === 'red' ? 'color:#dc3545;font-weight:700;' : 'color:#856404;font-weight:700;';
        return `<td style="${style}" title="${escapeHtml(title)}">${text}</td>`;
    };
    const rows = orderedDuties.map(duty => {
        const daily = level((duty.drivingMin || 0), limits.maxDailyDrivingMin);
        const continuous = level((duty.longestContinuousMin || 0), limits.maxContinuousDrivingMin);
        const shift = level((duty.shiftMin || 0), limits.maxShiftMin);
        const overDaily = daily === 'red';
        const overContinuous = continuous === 'red';
        const overShift = shift === 'red';
        const excepted = duty.legalException === true;
        const bits = [];
        for (const lunch of duty.lunches || []) {
            bits.push(`lunch ${Math.round(lunch.minutes)} min at ${clockLabel(lunch.atMinute)} (${stopName(lunch.afterStopId)})`
                + (lunch.stoodMin > lunch.minutes ? ` of a ${Math.round(lunch.stoodMin)}-min stand` : ''));
        }
        if (duty.lunchOwed) {
            bits.push(`lunch owed${duty.lunchRequired > 1 ? ' ×' + duty.lunchRequired : ''} — no stand of ${limits.lunchMinMin}-${limits.lunchMaxMin} min the timetable can give`);
        }
        for (const b of (duty.breaks || []).filter(entry => entry.kind === 'special')) {
            bits.push(`special break ${Math.round(b.minutes)} min at ${clockLabel(b.atMinute)} (${stopName(b.afterStopId)})`);
        }
        if (duty.breakOwed && !duty.lunchOwed) {
            bits.push(`special break owed — the continuous-driving clock passed ${limits.maxContinuousDrivingMin} min`);
        }
        for (const rest of duty.rests || []) {
            if (rest.minutes > 0) bits.push(`rest ${Math.round(rest.minutes)} min at ${clockLabel(rest.atMinute)}`);
        }
        if (duty.handover) {
            // The stand it USED and which of the three stands it was, in the engine's own words.
            const kind = duty.handover.kind === 'lunch' ? 'lunch'
                : duty.handover.kind === 'special' ? 'special break' : 'rest between parts';
            bits.push(`relief at ${stopName(duty.handover.stopId)}: change during the ${Math.round(duty.handover.minutes)}-min ${kind}, 0 min extra`);
        }
        if (!bits.length) bits.push('— none');
        const selected = selectedDutyId === duty.id;
        const classes = [
            (duty.breakOwed || excepted || daily || continuous || shift) ? 'row-warn' : '',
            'duty-row',
            selected ? 'duty-row-selected' : ''
        ].filter(Boolean).join(' ');
        const styles = [];
        if (overDaily || overContinuous || overShift) styles.push('background:#f8d7da;');
        if (selected) styles.push('box-shadow:inset 3px 0 0 #0d6efd;background:#e7f1ff;');
        return `<tr class="${classes}" data-duty-id="${escapeHtml(duty.id)}" tabindex="0" role="button"
            aria-pressed="${selected ? 'true' : 'false'}" title="Select this duty to filter the runs below; click again to clear"
            style="cursor:pointer;${styles.join('')}">
            <td><b>${escapeHtml(duty.id)}</b></td>
            <td>${(duty.blockIds || []).length
                ? duty.blockIds.map(blockId => `<div style="display:flex;align-items:center;gap:5px;margin:1px 0;"><b>${escapeHtml(blockId)}</b>${modelSelect(blockId)}</div>`).join('')
                : '—'}</td>
            <td class="num" title="Distance of the runs this driver works, summed from the route profile's own link lengths">${distanceText(duty)}</td>
            <td>${escapeHtml(duty.runIds.join(', '))}</td>
            <td title="From when the driver is on duty">${clockLabel(duty.startMinute)}</td>
            <td>${clockLabel(duty.endMinute)}</td>
            ${cell(daily, Math.round(duty.drivingMin) + ' min', 'Against the max daily driving limit (' + limits.maxDailyDrivingMin + ' min inside one shift; yellow within ' + limits.shiftToleranceMin + ' min tolerance)')}
            ${cell(continuous, Math.round(duty.longestContinuousMin || 0) + ' min', 'Against the max continuous driving limit (' + limits.maxContinuousDrivingMin + ' min since a stand or lunch of 10 min or more; yellow within ' + limits.shiftToleranceMin + ' min tolerance)')}
            ${cell(shift, Math.round(duty.shiftMin || 0) + ' min', 'Against the max shift limit (' + limits.maxShiftMin + ' min, lunch excluded; yellow within ' + limits.shiftToleranceMin + ' min tolerance)')}
            <td>${bits.join(' · ')}</td>
        </tr>`;
    }).join('');
    return `<div style="overflow-x:auto;"><table class="block-table">
        <thead><tr>
            <th title="A duty is a DRIVER shift">Duty</th>
            <th title="A block is one vehicle's day; its model follows the block across all of its duties">Block(s) / vehicle model</th>
            <th title="Distance of the runs this driver works, from the route profile's link lengths">Distance</th>
            <th>Runs</th>
            <th title="From when the driver is on duty">From</th>
            <th title="Arrival at the last stop">To</th>
            <th title="Wheels turning in total, against the daily driving limit — breaks do not reduce it">Driving</th>
            <th title="The longest stretch since a stand or lunch of 10 min or more, against the continuous-driving limit">Continuous</th>
            <th title="Shift time on duty, LUNCH EXCLUDED, against the max shift limit; yellow within the legal-exception tolerance">Shift</th>
            <th title="Lunches (chosen from real stands), special breaks, rests and driver changes">Lunch &amp; breaks</th>
        </tr></thead>
        <tbody>${rows}</tbody>
    </table></div>`;
}

function runStopsHtml(run) {
    // The times the bus reaches each stop, from the run's own stopTimes: the same arithmetic the
    // run table and the map use. A stop shows its arrival, the moment it leaves again, and the stand
    // between those two, so a planner can read a specific trip end to end without leaving the plan.
    const times = Array.isArray(run.stopTimes) ? run.stopTimes : [];
    const legs = Array.isArray(run.legMinutes) ? run.legMinutes : [];
    const rows = times.map((time, index) => {
        const leg = index > 0 && Number.isFinite(Number(legs[index - 1]))
            ? Math.round(Number(legs[index - 1])) + ' min'
            : '—';
        const dwell = Number(time.dwellMin) || 0;
        return `<tr>
            <td><b>${escapeHtml(stopName(time.stopId))}</b> <span class="dim">${escapeHtml(time.stopId)}</span></td>
            <td>${clockLabel(time.arriveMinute)}</td>
            <td>${clockLabel(time.departMinute)}</td>
            <td>${dwell > 0 ? Math.round(dwell) + ' min' : '—'}</td>
            <td>${leg}</td>
        </tr>`;
    }).join('');
    return `<tr class="run-detail-row"><td colspan="8" style="background:#f8f9fa;padding:4px 8px 8px;">
        <div class="hint small" style="margin:0 0 2px;"><b>${escapeHtml(run.id)}</b> — every stop on this run.
            Arrival is when the bus reaches the stop; departure adds the stand it takes there.</div>
        <table class="block-table" style="margin-top:2px;">
            <thead><tr><th>Stop</th><th>Arrives</th><th>Departs</th><th>Stand</th><th>Leg</th></tr></thead>
            <tbody>${rows}</tbody>
        </table>
    </td></tr>`;
}

function runLegKey(run) {
    return `${run.startStopId || ''}\u0000${run.endStopId || ''}`;
}

function runLegLabel(run) {
    const from = stopName(run.startStopId);
    const to = stopName(run.endStopId);
    return from === to ? `${from} (loop)` : `${from} → ${to}`;
}

// The runs list is NOT sortable: R1 is always the first departure, and reordering the rows would
// only make a run id's meaning harder to trust. It IS filterable by ROUTE LEG, the same way the
// Segment load table is. A shortened run (S-boundary → end stop, end stop → end stop, end stop →
// E-boundary) gets its own toggle beside the full route, so a planner can read one leg without
// losing the clock order of the runs that work it. Filtering never re-times anything.
export function runLegOptions(runs) {
    const seen = new Map();
    (Array.isArray(runs) ? runs : []).forEach((run) => {
        const key = runLegKey(run);
        if (!seen.has(key)) {
            seen.set(key, {
                key,
                label: runLegLabel(run),
                startStopId: run.startStopId || '',
                endStopId: run.endStopId || ''
            });
        }
    });
    return [...seen.values()].map((leg, index) => ({ ...leg, index }));
}

export function runsForLeg(runs, legFilter = 'all') {
    const list = Array.isArray(runs) ? runs : [];
    if (legFilter === 'all' || legFilter == null) return list.slice();
    const options = runLegOptions(list);
    const leg = options[Number(legFilter)];
    if (!leg) return [];
    return list.filter((run) => runLegKey(run) === leg.key);
}

function runsTableHtml(report, selectedDutyId = null, openRunId = null, runLegFilter = 'all') {
    // Which block and which duty owns each run, read off the engine's own two lists rather than
    // inferred here.
    const owner = new Map();
    for (const block of report.blocks) {
        for (const run of block.runs) owner.set(run.id, { block: block.id, duty: null });
    }
    for (const duty of report.duties) {
        for (const id of duty.runIds) {
            const entry = owner.get(id);
            if (entry) entry.duty = duty.id;
        }
    }
    const selectedDuty = selectedDutyId
        ? report.duties.find(duty => duty.id === selectedDutyId) || null
        : null;
    const legs = runLegOptions(report.runs);
    // A leg toggle is a VIEW choice. It filters rows; it never reorders them and never touches a
    // time, block or duty. A stale index (the plan moved after a rule edit) falls back to all legs
    // rather than printing an empty table with no way to tell why.
    const activeLeg = Number.isInteger(Number(runLegFilter)) && legs[Number(runLegFilter)] ? Number(runLegFilter) : 'all';
    const baseRuns = selectedDuty ? report.runs.filter(run => selectedDuty.runIds.includes(run.id)) : report.runs;
    // Filter by the LEG KEY, not by an index into the duty-filtered list: the toggles describe the
    // whole report, so a duty that does not work the chosen leg must yield zero rows, not the leg
    // that happens to sit at the same index in its shorter list.
    const visible = activeLeg === 'all'
        ? baseRuns
        : baseRuns.filter(run => runLegKey(run) === legs[activeLeg].key);
    const rows = visible.map(run => {
        const own = owner.get(run.id) || { block: '—', duty: '—' };
        const km = Number(run.distanceKm);
        const open = openRunId === run.id;
        const row = `<tr class="run-row${open ? ' run-row-open' : ''}" data-run-id="${escapeHtml(run.id)}"
                tabindex="0" role="button" aria-expanded="${open ? 'true' : 'false'}"
                title="Show every stop time on this run; click again to close"
                style="cursor:pointer;${open ? 'background:#e7f1ff;' : ''}">
            <td><b>${escapeHtml(run.id)}</b></td>
            <td>${escapeHtml(stopName(run.startStopId))} → ${escapeHtml(stopName(run.endStopId))}</td>
            <td>${clockLabel(run.startMinute)}</td>
            <td>${clockLabel(run.endMinute)}</td>
            <td>${Math.round(run.driveMinutes)} min</td>
            <td>${Number.isFinite(km) ? km.toFixed(1) + ' km' : '—'}</td>
            <td>${escapeHtml(own.block || '—')}</td>
            <td>${escapeHtml(own.duty || '—')}</td>
        </tr>`;
        return open ? row + runStopsHtml(run) : row;
    }).join('');
    const legToggle = legs.length > 1
        ? `<div class="leg-toggle" role="group" aria-label="Filter runs by route leg">
            <button type="button" data-run-leg="all" class="${activeLeg === 'all' ? 'active' : ''}" title="Show every run">All legs</button>
            ${legs.map((leg) => `<button type="button" data-run-leg="${leg.index}" class="${activeLeg === leg.index ? 'active' : ''}"
                title="Show only runs on ${escapeHtml(leg.label)}">${escapeHtml(leg.label)}</button>`).join('')}
        </div>`
        : '';
    const filters = [];
    if (selectedDuty) filters.push(`the runs worked by <b>${escapeHtml(selectedDuty.id)}</b>`);
    if (activeLeg !== 'all') filters.push(`the <b>${escapeHtml(legs[activeLeg].label)}</b> leg`);
    const clearDuty = selectedDuty
        ? '<button class="mini-btn" data-clear-duty="1" style="margin-left:6px;">Show all duties</button>'
        : '';
    const filterNote = filters.length
        ? `<p class="hint small" style="margin:0 0 4px;">Showing <b>${visible.length}</b> of ${report.runs.length} runs — only ${filters.join(' and ')}.${clearDuty}</p>`
        : '<p class="hint small" style="margin:0 0 4px;">Select a duty above or a leg below to filter this table. Runs stay in departure order.</p>';
    const body = rows || '<tr><td colspan="8" class="view-note">No runs match this filter.</td></tr>';
    return `${filterNote}${legToggle}<p class="hint small" style="margin:0 0 4px;">Runs are numbered in departure order — <b>R1</b> is the first run of the day, <b>R2</b> the next — and those ids do not change when the table is filtered. A generated departure can produce several end-stop-to-end-stop legs, so those legs are consecutive run numbers, not one number per garage trip. Click a run to see its stop times; click a leg above to see only that leg.</p>
    <table class="block-table runs-table">
        <thead><tr>
            <th>Run</th>
            <th>Stop to stop</th>
            <th title="Departure from the first stop">Departs</th>
            <th title="Arrival at the last stop, including the stands it pays for inside the run">Arrives</th>
            <th>Driving</th><th title="Sum of the route profile's link lengths over this leg">Distance</th>
            <th>Block</th><th>Duty</th>
        </tr></thead>
        <tbody>${body}</tbody>
    </table>`;
}

// A route with no relief point breaks a limit before every run, so one route can produce ninety
// reasons. The first few are what a planner acts on; the rest stay one click away, counted, never
// dropped. Nothing is filtered out of the plan — the table still names every forced stand.
function foldableListHtml(items, limit = 8) {
    const head = items.slice(0, limit).join('');
    const rest = items.slice(limit);
    const tail = rest.length ? `<li class="dim">… and ${rest.length} more, below.</li>` : '';
    const fold = rest.length
        ? `<details style="margin-top:4px;"><summary style="cursor:pointer;">Show the other ${rest.length}</summary>
             <ul style="margin:4px 0 0 16px;padding:0;">${rest.join('')}</ul></details>`
        : '';
    return `<ul style="margin:4px 0 0 16px;padding:0;">${head}${tail}</ul>${fold}`;
}

function autoBreakHtml(report) {
    if (!report) return '';
    const meals = Number(report.autoBreaksPlaced) || 0;
    const rests = Number(report.autoRestsPlaced) || 0;
    if (!meals && !rests) return '';
    const parts = [];
    if (meals) {
        parts.push('To meet the lunch and special-break rules the engine placed '
            + plural(meals, 'stand', 'stands')
            + ' and moved that run and the rest of its block later, so a driver can actually take them.');
    }
    if (rests) {
        parts.push('To reset the continuous-driving clock before its limit the engine inserted '
            + plural(rests, '10-minute stand', '10-minute stands')
            + ' at an end stop between runs, moving that run and the rest of its block later.');
    }
    const shiftCuts = Number(report.shiftCuts) || 0;
    if (shiftCuts) {
        const window = report.shiftCutWindow;
        // What the cut COSTS is the only thing that matters to a planner: the widest daytime gap it
        // leaves at one stop. The run count stays in the report (`report.shiftCuts`) for the audit.
        const head = report.daytimeHeadway;
        parts.push('To bring the SHIFT clock under its limit without another vehicle the engine took '
            + plural(shiftCuts, 'run', 'runs') + ' (' + (Number(report.shiftCutMin) || 0) + ' min of driving) out of the middle of the day'
            + (window ? ` between ${clockLabel(window.fromMinute)} and ${clockLabel(window.toMinute)}` : '')
            + (Array.isArray(report.shiftCutStops) && report.shiftCutStops.length
                ? `, resting at ${report.shiftCutStops.join(', ')}` : '')
            + '. The biggest daytime headway (10:00–16:00) is now '
            + (head && head.minutes != null
                ? `${head.minutes} min at ${head.stopId}, ${clockLabel(head.fromMinute)}→${clockLabel(head.toMinute)}`
                : 'not measurable, because no stop has two departures in that window')
            + ': that is a deliberate cut to the daytime service, not a violation, and the runs table shows it');
    }
    return '<div class="hint small" style="color:#664d03;background:#fff3cd;border:1px solid #ffecb5;border-radius:5px;padding:6px 8px;margin-bottom:6px;">'
        + '🍽️ <b>This is a generated timetable (headway or fleet).</b> ' + parts.join(' ')
        + ' The runs table below shows the moved times. '
        + 'A <b>full timetable</b> is never edited this way: that mode only reports whether the schedule complies.'
        + '</div>';
}

// ONE verdict, not a cascade. `feasibility` names the constraint that binds, keeps the other
// breaches beside it, and lists the escapes in the order they should be tried — each one RE-PLANNED
// by the engine, so an escape that does not actually clear the limit is marked rather than
// recommended. The per-duty reasons stay below as the evidence for it, not as a second opinion.
function escapeOutcomeHtml(escape) {
    const after = escape.after;
    const mark = escape.works === true ? '✅' : escape.works === false ? '❌' : '❔';
    const cost = [];
    if (after) {
        cost.push(`drivers ${after.driversDelta >= 0 ? '+' : ''}${after.driversDelta}`);
        cost.push(`buses ${after.vehiclesDelta >= 0 ? '+' : ''}${after.vehiclesDelta}`);
    }
    return `<li style="margin-bottom:4px;">${mark} <b>${escapeHtml(escape.label)}</b>
        <span class="dim">(${escapeHtml(escape.cost)})</span>
        — ${escapeHtml(escape.detail)}.
        <span class="dim">${escapeHtml(String(escape.note || 'not re-planned'))}${cost.length ? ' · ' + escapeHtml(cost.join(', ')) : ''}.</span>
    </li>`;
}

function feasibilityHtml(report) {
    const f = report.feasibility;
    if (!f || f.ok) return '';
    const b = f.binding || {};
    const also = Array.isArray(f.also) ? f.also : [];
    const escapes = Array.isArray(f.escapes) ? f.escapes : [];
    const alsoHtml = also.length
        ? `<div style="margin-top:4px;">Also breached, but not the one to answer first: ${also.map(entry =>
            `<b>${escapeHtml(entry.label)}</b> (${escapeHtml(String(entry.detail))})`).join('; ')}.</div>`
        : '';
    const escapesHtml = escapes.length
        ? `<div style="margin-top:6px;"><b>What would clear it, cheapest first</b>
             <span class="dim">(each one re-planned by the engine: ✅ clears the limit, ❌ re-planned and it does not)</span>
             <ol style="margin:3px 0 0 18px;padding:0;">${escapes.map(escapeOutcomeHtml).join('')}</ol>
             <div class="dim">Nothing above has been applied. An escape is a change for you to make in the
             controls beside this panel; the plan below is still the one that breaks.</div></div>`
        : `<div style="margin-top:6px;" class="dim">No escape is available inside this day: every one the engine
            can try leaves the constraint where it is, so the answer is a different service, not a different wording.</div>`;
    return `<div class="hint small" style="color:#842029;background:#f8d7da;border:1px solid #f5c2c7;border-radius:5px;padding:6px 8px;margin-bottom:6px;">
            ⛔ <b>One constraint binds this day: ${escapeHtml(String(b.label || b.kind || 'the plan'))}.</b>
            ${escapeHtml(String(b.detail || b.reason || ''))}
            ${f.escapesVerified ? '' : '<span class="dim">(the escapes below were not re-planned)</span>'}
            ${alsoHtml}
            ${escapesHtml}
        </div>`;
}

function verdictHtml(report) {
    const notes = Array.isArray(report.verdict && report.verdict.notes) ? report.verdict.notes : [];
    const noteList = notes.length
        ? `<div style="margin-top:6px;"><b>What the engine had to do to keep the plan legal</b> (it cannot ask, so it
             says what it did, even when the answer above is "inside these rules"):
             ${foldableListHtml(notes.map(n => `<li>${escapeHtml(n)}</li>`))}</div>`
        : '';
    if (!report.runs.length) {
        const reason = (report.violations[0] && report.violations[0].reason)
            || report.verdict.reasons[0]
            || 'the engine produced no runs for this route';
        return `<div class="hint small" style="color:#842029;background:#f8d7da;border:1px solid #f5c2c7;border-radius:5px;padding:6px 8px;">
                ⛔ <b>No plan can be built for this route.</b> ${escapeHtml(reason)}
            </div>
            <div class="hint small" style="margin-top:4px;">
                This is a refusal, not an empty timetable: nothing here invents a departure, a turnaround or a
                driver to have something to show. A route with no service is a route with no service.
            </div>`;
    }
    if (report.ok && report.legalException) {
        const exceptions = (report.exceptions || []).map(e => `<li>${escapeHtml(e.reason)}</li>`);
        return `<div class="hint small" style="color:#664d03;background:#fff3cd;border:1px solid #ffecb5;border-radius:5px;padding:6px 8px;">
                🟡 <b>The plan is legal only by using the legal exception.</b> Each duty below is inside the limit PLUS
                the ${escapeHtml(String(report.rules.shiftToleranceMin))}-min tolerance, so it is flagged yellow, not red:
                ${foldableListHtml(exceptions)}
                ${noteList}
                ${autoBreakHtml(report)}
            </div>`;
    }
    if (report.ok) {
        return `<div class="hint small" style="color:#0f5132;background:#d1e7dd;border:1px solid #badbcc;border-radius:5px;padding:6px 8px;">
                ✅ <b>The engine covers this route inside these rules.</b> ${plural(report.runs.length, 'run', 'runs')} worked by
                ${plural(report.blocks.length, 'block', 'blocks')} and ${plural(report.duties.length, 'duty', 'duties')}, with no violation.
                ${noteList}
                ${autoBreakHtml(report)}
            </div>`;
    }
    const reasons = report.violations.map(v => `<li>${escapeHtml(v.reason)}</li>`);
    return `${feasibilityHtml(report)}
        <div class="hint small" style="color:#842029;background:#f8d7da;border:1px solid #f5c2c7;border-radius:5px;padding:6px 8px;">
            ⚠️ <b>The plan below is the work that has to be done.</b> The per-duty reasons it breaks a limit are
            listed with the minutes, so the size of the breach is visible:
            ${foldableListHtml(reasons)}
            ${noteList}
            ${autoBreakHtml(report)}
        </div>`;
}

function totalsHtml(report) {
    // A garage run is driven and paid but serves nobody, so it is named here rather than left inside the
    // driving total where the owner could not see it (2026-12-07).
    const deadheadKm = Number(report.deadheadKm) || 0;
    const deadheadHours = (Number(report.deadheadMin) || 0) / 60;
    const revenueKm = Number(report.revenueKm);
    return `<div class="metrics-grid">
            <div class="metric-card">
                <div class="metric-label">Buses (distinct)</div>
                <div class="metric-value">${report.vehicles}</div>
                <div class="hint small">distinct physical buses in the window — the block count, since one bus is one block</div>
            </div>
            <div class="metric-card">
                <div class="metric-label">Duties (drivers)</div>
                <div class="metric-value">${report.drivers}</div>
                <div class="hint small">one duty = one driver shift, however many blocks it threads</div>
            </div>
            <div class="metric-card">
                <div class="metric-label">Paid hours</div>
                <div class="metric-value">${report.paidHours.toFixed(1)}</div>
                <div class="hint small">${escapeHtml(report.provenance.paid.detail)}</div>
            </div>
            <div class="metric-card">
                <div class="metric-label">Driven hours</div>
                <div class="metric-value">${report.drivenHours.toFixed(1)}</div>
                <div class="hint small">wheels turning, from the route's own travel time</div>
            </div>
            <div class="metric-card">
                <div class="metric-label">Non-revenue running</div>
                <div class="metric-value">${deadheadKm.toFixed(1)} km</div>
                <div class="hint small">${deadheadHours.toFixed(1)} h at the garage ends, no passengers — inside the two
                    figures on the left, out of the service ones${Number.isFinite(revenueKm) ? ` (${revenueKm.toFixed(1)} km in service)` : ''}</div>
            </div>
        </div>
        <div class="hint small" style="margin-top:2px;">
            <b>Vehicles here counts distinct physical buses, not the fleet minimum.</b>
            A run that ends somewhere other than where it started cannot hand its bus to anything else, so every
            one-way run is its own block; a bus that comes back works its whole day as one block. This figure is how many
            separate buses this timetable threads through the window — a different question from how many buses the
            cycle needs. That second figure belongs to bus kinematics (peak of cycle ÷ headway) and is reported
            there, not here, so there is only ever one fleet count.
        </div>`;
}

// The engine's report for the draft as it stands, kept separate from the HTML so a keystroke can
// recompute the numbers and repaint only the nodes that show them (R13).
function computeReport(draft, context, extras) {
    extras.report = null;
    extras.error = null;
    try {
        const rules = {
            ...draft.values,
            reliefStops: [...draft.reliefStops, ...draft.otherReliefStops],
            restStops: { ...draft.otherRestStops, [`${context.opKey}||${context.routeKey}`]: [...draft.restStops] },
            // Carried into the report for completeness only: the engine ignores stand lengths, and the
            // timeline reads them from the draft. Nothing in `dutyReport()` may depend on them.
            manualStands: draft.manualStands
        };
        // After the planner takes over a generated day, the panel plans the draft's duties rather
        // than the old generated spec, so the plan below the duty list already describes the day
        // being edited. Before that click, nothing changes.
        const service = draft.adopted ? adoptedServiceSpec(context, draft) : context.route.service;
        extras.report = dutyReport(context.route, service, rules, {
            // The panel PLANS the route's day, so it may cut the middle of a day that cannot fit its
            // shift clock; the cut is reported in the bar and in the runs table.
            shiftCuts: true,
            window: context.window,
            dayTypeId: state.activeDayTypeId,
            routeKey: `${context.opKey}||${context.routeKey}`,
            // Verdict text is read by a person: name the stop the way the workspace names it.
            stopLabel: (id) => stopName(id),
            // The panel shows escape ranking, so it pays for the re-plans: an escape that cannot
            // clear the constraint is marked rather than recommended. One plan per escape.
            verifyEscapes: true
        });
    } catch (e) {
        extras.error = (e && e.message) || String(e);
    }
}

function advisoriesHtml(values) {
    return ruleAdvisories(values).map(a =>
        `<div class="hint small">${a.applied ? '⚠️' : 'ℹ️'} ${escapeHtml(a.text)} <span class="dim">${a.applied
            ? 'Not blocking — the engine applies it and reports what it costs.'
            : 'Stated so the absence is visible — the engine does not apply it as a limit.'}</span></div>`).join('');
}

// ── The manual shift timeline ──────────────────────────────────────
//
// One duty, drawn horizontally: every run as wide as its travel time, every stand between them in
// its own colour, the whole bar clamped to the route's service span. The geometry lives in
// `dutyTimeline.js` (pure, and pinned by dev/checks/timeline.mjs); this half only paints it and
// carries the planner's stand lengths.
//
// The lengths are SAVED with the workspace (schema 27, `dutyRules.manualStands`, per route), and they
// are still a draft: the engine derives the duty from the timetable, so the bar paints two lanes —
// the engine's plan and the planner's own lengths — and never presents one as the other.
function routeStands(draft, routeKey) {
    const all = draft && draft.manualStands && typeof draft.manualStands === 'object' ? draft.manualStands : {};
    const list = all[routeKey];
    return Array.isArray(list) ? list : [];
}

// What the geometry wants: { [atMinute]: minutes }. A 0 is kept, not dropped: it is how the panel
// records "this stand is out", and it has to survive a reload as an answer, not as silence.
function manualMapOf(draft, routeKey) {
    const map = {};
    for (const entry of routeStands(draft, routeKey)) {
        map[String(entry.atMinute)] = {
            minutes: Number(entry.minutes) || 0,
            // A stand the planner added may also say WHAT it is: a gap rest, a lunch or a special
            // break. Older entries carry no kind and keep the engine's own.
            kind: TIMELINE_KIND[entry.kind] ? entry.kind : null
        };
    }
    return map;
}

function writeStand(draft, routeKey, entry) {
    const all = draft.manualStands && typeof draft.manualStands === 'object'
        ? draft.manualStands
        : (draft.manualStands = {});
    const at = Math.round(Number(entry.atMinute));
    const list = (Array.isArray(all[routeKey]) ? all[routeKey] : [])
        .filter(stand => Math.round(Number(stand.atMinute)) !== at);
    list.push({
        atMinute: at,
        minutes: Math.max(0, Math.round(Number(entry.minutes) || 0)),
        stopId: String(entry.stopId || ''),
        kind: TIMELINE_KIND[entry.kind] ? entry.kind : null
    });
    list.sort((a, b) => a.atMinute - b.atMinute);
    all[routeKey] = list;
}

// Does what the panel shows match what the workspace holds? Save is the only thing that writes, so the
// bar has to be able to say "these lengths are not saved yet" without guessing.
function standsAreStored(draft, routeKey) {
    const saved = state.dutyRules && state.dutyRules.manualStands && typeof state.dutyRules.manualStands === 'object'
        ? (state.dutyRules.manualStands[routeKey] || [])
        : [];
    const shape = list => list.map(stand => `${Math.round(Number(stand.atMinute))}:${Number(stand.minutes) || 0}:${stand.kind || ''}`).join(',');
    return shape(routeStands(draft, routeKey)) === shape(Array.isArray(saved) ? saved : []);
}

function clockOf(minute) {
    const m = Math.round(Number(minute) || 0);
    return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(((m % 60) + 60) % 60).padStart(2, '0');
}

function timelineHtml(draft, routeKey, context, extras) {
    const report = extras.report;
    const duty = (report.duties || []).find(entry => entry.id === extras.selectedDutyId);
    if (!duty) return '';
    const span = Array.isArray(report.serviceSpan) ? report.serviceSpan : null;
    const manual = manualMapOf(draft, routeKey);
    const ltRules = report.rules || {};
    const timeline = buildDutyTimeline(duty, {
        spanStart: span ? span[0] : null,
        spanEnd: span ? span[1] : null,
        route: context.route,
        runs: report.runs,
        manual,
        // What a meal or a special break NEEDS, straight from the shift rules: a shorter stand keeps
        // its own label and the bar says the meal is still owed.
        mealMin: Number(ltRules.lunchMinMin) || 0,
        // …and the MOST a lunch may be painted: a longer stand is a stand with a meal inside it.
        mealMax: Number(ltRules.lunchMaxMin) || 0,
        specialMin: Number(ltRules.specialBreakMin) || 0
    });
    const blockBox = block => `<div title="${escapeHtml(block.kind === 'run'
        ? `${block.label} · ${block.spanText}${block.trimmed ? ' · shortened by the engine' : ''}`
        : `${block.label} at ${clockOf(block.start)}–${clockOf(block.start + block.minutes)}${block.fits ? '' : ' · does not fit the gap'}`)}"
        style="position:absolute;left:${block.leftPct.toFixed(3)}%;width:${block.widthPct.toFixed(3)}%;`
        + `top:${block.row === 0 ? '4px' : '30px'};height:${block.row === 0 ? '22px' : '18px'};`
        + `background:${block.colour};border-radius:3px;`
        + (block.kind === 'run' ? 'color:#fff;' : 'color:#1b1b1b;border:1px solid rgba(0,0,0,.25);')
        + `font-size:10px;line-height:${block.row === 0 ? '22px' : '18px'};overflow:hidden;white-space:nowrap;padding:0 3px;box-sizing:border-box;"
        >${block.widthPct > 4 ? escapeHtml(block.kind === 'run' ? (block.runId || '') : block.minutes + '′') : ''}</div>`;
    // The planner's lane: the same colours, but DASHED and never filled flat — a reader must be able to
    // tell at a glance which bar the engine planned and which one is theirs.
    const draftBox = block => {
        const moved = block.kind === 'run' && block.pushedBy > 0;
        const text = block.kind === 'run'
            ? `${block.runId || ''}${moved ? ` +${block.pushedBy}′` : ''}`
            : `${block.minutes}′${block.inserted ? ' new' : ''}`;
        return `<div title="${escapeHtml(block.kind === 'run'
            ? `${block.label} · ${block.spanText}${moved ? ` · moved ${block.pushedBy} min later by your stands` : ' · where the timetable puts it'}`
            : `${block.label} at ${clockOf(block.start)}–${clockOf(block.start + block.minutes)}${block.inserted ? ' · inserted, the timetable leaves no gap here' : ''}`)}"
            style="position:absolute;left:${block.leftPct.toFixed(3)}%;width:${block.widthPct.toFixed(3)}%;`
            + `top:${block.row === 0 ? '4px' : '30px'};height:${block.row === 0 ? '22px' : '18px'};`
            + `background:${block.colour};opacity:.55;border-radius:3px;border:1px dashed #495057;`
            + (block.kind === 'run' ? 'color:#fff;' : 'color:#1b1b1b;')
            + `font-size:10px;line-height:${block.row === 0 ? '22px' : '18px'};overflow:hidden;white-space:nowrap;padding:0 3px;box-sizing:border-box;"
            >${block.widthPct > 4 ? escapeHtml(text) : ''}</div>`;
    };
    const bars = timeline.blocks.map(blockBox).join('');
    const draftBars = timeline.draft.blocks.map(draftBox).join('');
    const stored = standsAreStored(draft, routeKey);
    const changed = timeline.draft.shiftedBy > 0 || timeline.draft.inserted > 0 || timeline.totals.manualMinutes > 0;
    // The stand controls sit BELOW the bar, not inside it: a 5-minute stand is under 1% of an
    // eighteen-hour day, and a button that narrow cannot be hit.
    const controlStands = [
        ...timeline.blocks.filter(block => block.kind !== 'run'),
        ...timeline.draft.blocks.filter(block => block.kind !== 'run' && block.inserted)
    ];
    // WHAT a stand is, editable: a gap rest, a lunch or a special break. The engine's own kind is
    // shown when the planner has not chosen one; choosing one stores it with the length, so "add a
    // lunch here" survives a reload instead of being an unlabelled 45 minutes.
    const kindChoices = ['stand', 'rest', 'lunch', 'special', 'shift-cut'];
    const kindSelect = (block, at) => `<select data-tl-kind="${at}" data-at="${at}" data-stop="${escapeHtml(block.stopId || '')}" data-minutes="${block.requested}" title="What this stand is" style="font-size:11px;padding:1px 2px;">
        ${kindChoices.map(kind => `<option value="${kind}" ${block.kind === kind ? 'selected' : ''}>${escapeHtml(TIMELINE_KIND[kind].label)}</option>`).join('')}
    </select>`;
    const stands = controlStands.map(block => {
        const at = block.atMinute;
        // The control's value is what the planner ASKED FOR (`requested`), not what fits: otherwise a
        // stand pushed past its gap would stick at the gap and the next ＋ would do nothing.
        const attrs = `data-tl="grow" data-at="${at}" data-stop="${escapeHtml(block.stopId || '')}" data-minutes="${block.requested}" data-kind="${escapeHtml(block.kind || '')}"`;
        return `<div class="hint small" style="display:flex;gap:6px;align-items:center;margin:2px 0;flex-wrap:wrap;">
            <span style="display:inline-block;width:9px;height:9px;border-radius:2px;background:${block.colour};"></span>
            <b>${escapeHtml(clockOf(block.start))}–${escapeHtml(clockOf(block.start + block.minutes))}</b>
            ${kindSelect(block, at)}
            <input type="number" data-tl="set" data-at="${at}" data-stop="${escapeHtml(block.stopId || '')}" data-kind="${escapeHtml(block.kind || '')}" value="${block.requested}"
                   min="0" max="180" step="5" style="width:56px;" title="Set exact minutes">
            <button class="mini-btn" ${attrs.replace('data-tl="grow"', 'data-tl="shrink5"')} title="Five minutes shorter">−5</button>
            <button class="mini-btn" ${attrs.replace('data-tl="grow"', 'data-tl="shrink"')} title="One minute shorter">−</button>
            <button class="mini-btn" ${attrs} title="One minute longer">＋</button>
            <button class="mini-btn" ${attrs.replace('data-tl="grow"', 'data-tl="grow5"')} title="Five minutes longer">+5</button>
            <button class="mini-btn" data-tl="remove" data-at="${at}" data-stop="${escapeHtml(block.stopId || '')}" title="Take this stand out of the bar">✕</button>
            ${block.manual ? `<button class="mini-btn" data-tl="reset" data-at="${at}" data-stop="${escapeHtml(block.stopId || '')}" title="Back to the engine's own length">↺</button>` : ''}
        </div>`;
    }).join('');
    // Where the duty's runs meet with NO stand to lengthen, the only way in is to insert one. Two
    // cases reach here, and both matter: two runs that touch (a run cut at a relief stop leaves its
    // parts back to back), and a stand the planner took out with ✕ — which would otherwise be a
    // one-way door, because removing the block removes its own ↺ with it.
    const insertPoints = [];
    (duty.parts || []).forEach((part, index) => {
        const next = (duty.parts || [])[index + 1];
        if (!next) return;
        const at = Math.round(Number(part.endMinute));
        if (controlStands.some(stand => Math.round(Number(stand.atMinute)) === at)) return;
        const gap = Math.max(0, Math.round(Number(next.startMinute)) - at);
        insertPoints.push({ at, stopId: part.toStopId || '', gap });
    });
    const rules = (extras.report && extras.report.rules) || {};
    const restCap = Number(rules.maxRestBetweenPartsMin) || 180;
    const insertDefaults = {
        rest: 10,
        lunch: Number(rules.lunchMinMin) || 30,
        special: Number(rules.specialBreakMin) || 45,
        // A gap rest is the shift's ONE rest between its parts, so its default is the ordinary
        // half-hour pause and it may never be longer than the rest cap.
        'shift-cut': Math.min(restCap, 30)
    };
    // Inserting AT a gap: for rest, use the shorter of default/gap. For lunch/special, always use
    // at least the rule minimum (kindNeeds), pushing later runs. A zero gap means the stand is
    // MEANT to push the runs after it, so the default stands there.
    const kindNeeds = {
        lunch: Number(rules.lunchMinMin) || 30,
        special: Number(rules.specialBreakMin) || 45
    };
    const insertLength = (kind, gap) => {
        const defaultLen = insertDefaults[kind];
        const minLen = kindNeeds[kind] || 0;
        if (kind === 'lunch' || kind === 'special') {
            // Always at least the rule minimum for lunch/special
            return Math.max(minLen, gap > 0 ? Math.min(defaultLen, gap) : defaultLen);
        }
        if (kind === 'shift-cut') {
            // A gap rest takes the gap it lands in, capped by the rules' rest between parts; a zero
            // gap keeps the default, because there the pause is meant to push the later runs.
            return gap > 0 ? Math.min(defaultLen, Math.min(gap, restCap)) : defaultLen;
        }
        return gap > 0 ? Math.min(defaultLen, gap) : defaultLen;
    };
    const inserts = insertPoints.map(point => `<div class="hint small" style="display:flex;gap:6px;align-items:center;margin:2px 0;flex-wrap:wrap;">
            <span style="display:inline-block;width:9px;height:9px;border-radius:2px;background:#fff;border:1px dashed #495057;"></span>
            <b>${escapeHtml(clockOf(point.at))}</b> ${point.gap > 0
                ? `no stand (the ${point.gap}-min gap the engine left is unused)`
                : 'no gap: the next run leaves at the same minute'}
            ${['rest', 'lunch', 'special', 'shift-cut'].map(kind => {
                const minutes = insertLength(kind, point.gap);
                const needs = kindNeeds[kind] || 0;
                const tooShort = needs > 0 && minutes < needs;
                const title = tooShort
                    ? `Insert ${minutes} min of stand here: a ${escapeHtml(TIMELINE_KIND[kind].label)} needs ${needs} min, so this would stay a plain stand and the ${kind === 'lunch' ? 'lunch' : 'special break'} is still owed`
                    : `Insert a ${minutes}-minute ${escapeHtml(TIMELINE_KIND[kind].label)} here${point.gap > 0 && minutes < insertDefaults[kind] ? ` (the ${point.gap}-min gap is all the timetable leaves)` : '; the runs after it move'}`;
                return `<button class="mini-btn" data-tl="insert" data-kind="${kind}" data-at="${point.at}" data-stop="${escapeHtml(point.stopId)}" data-minutes="${minutes}" title="${title}">＋ ${escapeHtml(TIMELINE_KIND[kind].label)}</button>`;
            }).join(' ')}
        </div>`).join('');
    const legend = [
        ['green / blue', 'the legs of the route'],
        [TRIMMED_COLOUR, 'a run the engine shortened (boundary, meal cut or short turn)'],
        [TIMELINE_KIND.lunch.colour, 'lunch'],
        [TIMELINE_KIND.special.colour, 'special break'],
        [TIMELINE_KIND.stand.colour, 'stand / rest between parts'],
        [TIMELINE_KIND['shift-cut'].colour, 'gap rest (a split-shift pause; the engine cuts one, or you add one)']
    ].map(([colour, label]) => `<span style="display:inline-flex;gap:4px;align-items:center;margin-right:10px;">
        <span style="display:inline-block;width:9px;height:9px;border-radius:2px;background:${colour};"></span>${escapeHtml(label)}</span>`).join('');
    const warnings = (timeline.warnings.length || timeline.outside.length)
        ? `<div class="hint small" style="color:#664d03;background:#fff3cd;border:1px solid #ffecb5;border-radius:5px;padding:4px 6px;margin:3px 0;">
            ${timeline.warnings.map(w => `<div>⚠️ ${escapeHtml(w)}</div>`).join('')}
            ${timeline.outside.map(o => `<div>⚠️ ${escapeHtml(String(o.block))}: ${escapeHtml(o.why)}</div>`).join('')}
        </div>`
        : '';
    const savedNote = stored
        ? `<span class="pattern-badge" title="These lengths are in this workspace's shift rules and come back when it is reopened.">saved with the workspace</span>`
        : `<span class="pattern-badge" style="background:#fff3cd;color:#664d03;" title="Save the panel to keep these lengths; before that they live only on this screen.">not saved yet</span>`;
    return `<div class="metric-label" style="margin-top:8px;">Timeline — duty ${escapeHtml(duty.id)} ${savedNote}</div>
        <div class="hint small">Every run is as wide as its travel time; the bar is clamped to the route's
        service span (${span ? escapeHtml(clockOf(span[0]) + '–' + clockOf(span[1])) : 'none declared'}).</div>
        <div class="hint small" style="margin:4px 0 0;"><b>The engine's plan</b> — what the timetable and the rules derive.</div>
        <div style="position:relative;height:54px;border:1px solid #dee2e6;border-radius:4px;background:#f8f9fa;margin:2px 0 4px;">${bars}</div>
        <div class="hint small" style="margin:4px 0 0;"><b>Your draft</b> — the stand lengths saved with this workspace${changed
            ? `; ${timeline.draft.shiftedBy > 0
                ? `they move the later runs by up to ${timeline.draft.shiftedBy} min`
                : 'they are not the engine\'s lengths'}`
            : ' (none set: this is the engine\'s plan, followed)'}.</div>
        <div style="position:relative;height:54px;border:1px dashed #adb5bd;border-radius:4px;background:#fff;margin:2px 0 4px;">${draftBars}</div>
        <div class="hint small" style="margin:2px 0 4px;">${legend}</div>
        ${stands}${inserts}
        ${stands || inserts ? '' : '<div class="hint small">No stand between this duty\'s runs, so there is no gap to lengthen: the timetable leaves none.</div>'}
        ${warnings}
        <div class="hint small" style="margin:2px 0 4px;">
            Engine: <b>${timeline.totals.runMinutes}</b> min driven · <b>${timeline.totals.breakMinutes}</b> min stood ·
            covers <b>${timeline.totals.covered}</b> min.
            Draft: <b>${timeline.draftTotals.runMinutes}</b> min driven · <b>${timeline.draftTotals.breakMinutes}</b> min stood ·
            covers <b>${timeline.draftTotals.covered}</b> min.
            A length here is stored with the workspace and painted beside the plan, not inside it: the duty,
            its runs and its legality are still the engine's.
        </div>`;
}

function planSectionHtml(context, extras, draft) {
    if (extras.error) {
        return `<div class="hint small" style="color:#842029;background:#f8d7da;border:1px solid #f5c2c7;border-radius:5px;padding:6px 8px;">
                ⛔ <b>The engine could not build a plan for this route.</b> ${escapeHtml(extras.error)}
            </div>`;
    }
    const report = extras.report;
    if (!report) return '';
    if (!report.runs.length) return verdictHtml(report);
    return `${verdictHtml(report)}
        <div class="metric-label" style="margin-top:8px;">Duties (drivers)</div>
        ${dutiesTableHtml(report, extras.selectedDutyId, context.route)}
        ${extras.selectedDutyId ? timelineHtml(draft, `${context.opKey}||${context.routeKey}`, context, extras) : ''}
        <div class="metric-label" style="margin-top:8px;">Runs (${plural(report.runs.length, 'departure', 'departures')})</div>
        <div style="overflow-x:auto;">${runsTableHtml(report, extras.selectedDutyId, extras.openRunId, extras.runLegFilter)}</div>`;
}

function totalsSectionHtml(report) {
    if (!report) return '';
    return `${totalsHtml(report)}
        <div class="hint small" style="margin-top:4px;">
            <b>Provenance.</b> ${escapeHtml(report.provenance.runs.detail)} ·
            turnaround ${escapeHtml(report.provenance.turnaround.detail)} ·
            driver change ${escapeHtml(report.provenance.relief.detail)} ·
            ${escapeHtml(report.provenance.rules.detail)}.
        </div>`;
}

// Repaint the live numbers in place, leaving the inputs alone. Every node this touches is OUTSIDE
// the controls: no <input> is ever replaced here, so a keystroke cannot lose its caret (R13).
function paintLive(body, draft, context, extras) {
    computeReport(draft, context, extras);
    // A rule change can remove or renumber duties. Never leave a filter pointing at a duty the new
    // report does not contain: that would show an empty runs table with no way to tell why.
    if (extras.selectedDutyId && (!extras.report
        || !(extras.report.duties || []).some(duty => duty.id === extras.selectedDutyId))) {
        extras.selectedDutyId = null;
        extras.openRunId = null;
    }
    if (extras.openRunId && (!extras.report
        || !(extras.report.runs || []).some(run => run.id === extras.openRunId))) {
        extras.openRunId = null;
    }
    // A leg filter is an INDEX into the report's legs. A rule edit can move or remove that leg, so
    // re-anchor it here: an out-of-range index falls back to all legs, and an open run that no longer
    // belongs to the chosen leg closes instead of vanishing with its row.
    if (extras.runLegFilter !== 'all') {
        const legs = runLegOptions(extras.report && extras.report.runs || []);
        const leg = legs[Number(extras.runLegFilter)];
        if (!leg) {
            extras.runLegFilter = 'all';
        } else if (extras.openRunId) {
            const open = (extras.report.runs || []).find(run => run.id === extras.openRunId);
            if (open && runLegKey(open) !== leg.key) extras.openRunId = null;
        }
    }
    const advisory = body.querySelector('#dutyAdvisoryHost');
    if (advisory) advisory.innerHTML = advisoriesHtml(draft.values);
    // The rule verdicts and the defaults/changed line are read-outs too: ticking the 12-hour opt-in or
    // typing a new lunch must change what the engine SAYS without rebuilding the control it is said
    // beside (R13). Each verdict is its own <span>; the line is its own <div>.
    const ruleTable = dutyRuleTable(draft.values);
    for (const field of RULE_FIELDS) {
        const node = body.querySelector(`#dutyVerdict-${field.key}`);
        if (node) node.textContent = verdictFor(field, ruleTable);
    }
    const ruleSource = body.querySelector('#dutyRuleSourceHost');
    if (ruleSource) ruleSource.textContent = ruleSourceLine(draft.values);
    const plan = body.querySelector('#dutyPlanHost');
    if (plan) plan.innerHTML = planSectionHtml(context, extras, draft);
    const totals = body.querySelector('#dutyTotalsHost');
    if (totals) totals.innerHTML = totalsSectionHtml(extras.report);
    // The folded summary's count is a read-out too: ticking a box must not leave "0 of 90 chosen"
    // staring back at the planner. It is a <span>, so the checkboxes themselves are not rebuilt.
    const count = body.querySelector('#dutyReliefCount');
    if (count) {
        const points = context.reliefChoices.filter(choice => choice.isEndStop || choice.isBoundary);
        const chosen = points.filter(choice => draft.reliefStops.includes(choice.id)).length;
        count.textContent = `${chosen} of ${points.length} relief points chosen`;
    }
    const restCount = body.querySelector('#dutyRestCount');
    if (restCount) {
        const chosen = context.reliefChoices.filter(choice => draft.restStops.includes(choice.id)).length;
        restCount.textContent = `${chosen} of ${context.reliefChoices.length} stops chosen`;
    }
    // A `unit: 'rule'` row (the driver-change rule) is a read-out too: its sentence quotes the lunch
    // range and the relief points, so typing a new lunch must update it in place.
    for (const row of ruleTable.rows) {
        if (row.unit !== 'rule') continue;
        const node = body.querySelector(`#dutyVerdict-${row.key}`);
        if (node) node.textContent = row.verdict;
    }
}

// WHY THE "Edit these duties as a precise timetable" BUTTON IS DISABLED
// The button is always shown (never silently absent), greyed out with a reason when it cannot be used:
// - the day is already Precise (serviceMode === 'timetable') — the duties are already the timetable;
// - there is no generated plan to copy yet (dutyCount === 0);
// - the duties were already copied in this editor session (draft.adopted === true).
function adoptPlanReasonHtml(reason) {
    return `<div class="hint small" data-adopt-reason style="margin-top:4px;color:#664d03;background:#fff3cd;border:1px solid #ffecb5;border-radius:5px;padding:4px 6px;">${escapeHtml(reason)}</div>`;
}
function disabledAdoptButton(reason) {
    return `<div class="editor-btn-row" style="margin-top:4px;"><button class="mini-btn" disabled data-adopt-disabled="1" title="${escapeHtml(reason)}">✎ Edit these duties as a precise timetable</button></div>`;
}

// THE GENERATED DAY CAN BE TAKEN OVER (owner, 2026-12-11). A Basic (or headway, or fleet) timetable
// has duties as a RESULT. This card is the way from that result to an input: one click copies the
// plan's duties into the manual list, the panel switches to precise mode, and Save writes them as the
// timetable. Nothing is re-timed, and garage runs are left out.
function adoptPlanHtml(context, extras, draft) {
    const report = extras.report;
    const dutyCount = report && Array.isArray(report.duties) ? report.duties.length : 0;
    const runCount = report && Array.isArray(report.runs)
        ? report.runs.filter(run => run && !run.garage).length
        : 0;
    const modeName = context.serviceMode === 'basic' ? 'Basic' : 'the generator';
    if (context.serviceMode === 'timetable') {
        const reason = 'This day is already a precise timetable, so there are no generated duties to copy. Edit the duties below directly.';
        return `<div class="capacity-block" style="border-left:3px solid #6c757d;">
            <div class="capacity-head"><span class="capacity-title">Editing the duties</span><span class="pattern-badge dim" title="Precise keeps the runs you write">precise</span></div>
            <div class="hint small" style="margin:2px 0 6px;">These duties are already the timetable. You can change each run's time, From stop and To stop below.</div>
            ${disabledAdoptButton(reason)}
            ${adoptPlanReasonHtml(reason)}
        </div>`;
    }
    if (!dutyCount) {
        const reason = 'No generated duties to copy yet. Give the route a working day (Basic or headway with a span) first, then this button becomes active.';
        return `<div class="capacity-block" style="border-left:3px solid #6c757d;">
            <div class="capacity-head"><span class="capacity-title">Editing the duties</span></div>
            <div class="hint small" style="margin:2px 0 6px;">
                This route's timetable is generated by ${escapeHtml(modeName)}, so its duties are a
                result. There is no plan to copy yet, so there are no duties to edit: give the route a
                working day first.
            </div>
            ${disabledAdoptButton(reason)}
            ${adoptPlanReasonHtml(reason)}
        </div>`;
    }
    const changed = draft.adopted === true;
    return `<div class="capacity-block" style="border-left:3px solid #0d6efd;">
        <div class="capacity-head">
            <span class="capacity-title">Editing the duties</span>
            <span class="pattern-badge dim" title="Basic works the timetable out for you; precise keeps the runs you write">generated</span>
        </div>
        <div class="hint small" style="margin:2px 0 6px;">
            This route's timetable is generated by ${escapeHtml(modeName)}, so its <b>${dutyCount}</b>
            dut${dutyCount === 1 ? 'y' : 'ies'} (${runCount} run${runCount === 1 ? '' : 's'}) are a result, not an input.
            ${changed
                ? 'They are copied into the duty list below. Edit them there, then Save: the day becomes a <b>precise</b> timetable.'
                : `Copy them into a precise timetable to change them by hand. Every run keeps its time; from then on these duties are the timetable.`}
            Garage runs are not copied, because they carry no passenger.
        </div>
        ${changed
            ? disabledAdoptButton('Duties have already been copied into the duty list below. Edit them there, then Save.') + adoptPlanReasonHtml('Duties have already been copied into the duty list below. Edit them there, then Save: the day becomes a precise timetable.')
            : '<div class="editor-btn-row" style="margin-top:4px;"><button class="mini-btn" data-md="adopt-plan">✎ Edit these duties as a precise timetable</button></div>'}
    </div>`;
}

function renderDuties(draft, context, extras) {
    computeReport(draft, context, extras);

    const ruleBadge = state.dutyRules
        ? `<span class="pattern-badge dim" title="These are the values saved in this workspace. Where one differs from the statutory default, this workspace's value applies.">saved in workspace</span>`
        : `<span class="pattern-badge" title="The statutory driver-hours limits: the law's numbers, applied until a planner saves this workspace's own values.">statutory</span>`;
    const source = state.dutyRules
        ? 'Saved in this workspace: <b>every number below</b> — the eleven shift rules — plus the relief stops. The verdict beside each one is the engine\'s own, for the value you see; a saved value replaces the statutory default for this workspace.'
        : 'Nothing is saved into this workspace yet: every number below is the <b>statutory driver-hours limit</b> the engine applies by default. The first change a planner saves is stored with the workspace and replaces the default from then on.';

    const reliefPoints = (context.reliefChoices || []).filter(choice => choice.isEndStop || choice.isBoundary);
    const reliefChosen = reliefPoints.filter(choice => draft.reliefStops.includes(choice.id)).length;
    const restChosen = (context.reliefChoices || []).filter(choice => draft.restStops.includes(choice.id)).length;
    const rulesBlock = `<details class="capacity-block" style="margin-bottom:8px;">
        <summary class="capacity-head" style="cursor:pointer;">
            <span class="capacity-title">Shift rules</span>
            ${ruleBadge}
            <span class="pattern-badge dim" title="Fold or unfold this section; the values stay applied while folded">fold</span>
        </summary>
        <div class="hint small" style="margin:2px 0 4px;">${source}</div>
        <div id="dutyRuleSourceHost" class="hint small" style="margin:0 0 4px;">${escapeHtml(ruleSourceLine(draft.values))}</div>
        ${rulesTableHtml(draft.values)}
        <div id="dutyAdvisoryHost">${advisoriesHtml(draft.values)}</div>
    </details>`;

    // The stop selectors are not shift rules: a relief point is where a driver may hand a bus over,
    // and a rest stop is where a split shift may pause. They stay OUTSIDE the Shift rules fold and
    // each stays folded by default, so opening the rules does not dump two long stop lists on the
    // planner (owner, 2026-02-24).
    const manualBlock = context.serviceMode === 'timetable'
        ? manualDutiesHtml(draft, {
            choices: context.choices,
            nameOf: stopName,
            rules: draft.values,
            editDutyId: extras.editDutyId,
            error: extras.mdError,
            note: extras.mdNote,
            existingDepartures: context.serviceMode === 'timetable' ? (context.specDepartures || 0) : 0
        })
        : adoptPlanHtml(context, extras, draft);
    const stopPickersBlock = `<details class="capacity-block duty-relief" style="margin-bottom:8px;">
        <summary class="capacity-head" style="cursor:pointer;">
            <span class="capacity-title">Relief stops</span>
            <span id="dutyReliefCount" class="pattern-badge dim">${reliefChosen} of ${reliefPoints.length} relief points chosen</span>
            <span class="pattern-badge dim" title="Fold or unfold this section; the ticks stay applied while folded">fold</span>
        </summary>
        <div class="hint small" style="margin:2px 0 4px;">A relief point is where a driver may hand the bus to another driver. With none chosen, one block is one driver's day.</div>
        ${reliefPickerHtml(draft, context)}
    </details>
    <details class="capacity-block duty-relief" style="margin-bottom:8px;">
        <summary class="capacity-head" style="cursor:pointer;">
            <span class="capacity-title">Rest allowed stops (split shift)</span>
            <span id="dutyRestCount" class="pattern-badge dim">${restChosen} of ${(context.reliefChoices || []).length} stops chosen</span>
            <span class="pattern-badge dim" title="Fold or unfold this section; the ticks stay applied while folded">fold</span>
        </summary>
        <div class="hint small" style="margin:2px 0 4px;">A rest stop lets the SAME driver pause and continue on the same bus. It does not authorise a driver change.</div>
        ${restPickerHtml(draft, context)}
    </details>`;

    const dayType = state.activeDayTypeId
        ? `<span class="pattern-badge dim" title="The service is resolved for this day type first">${escapeHtml(state.activeDayTypeId)}</span>`
        : '';
    const head = `<div class="capacity-head">
            <span class="capacity-title">Runs → blocks → duties</span>
            <span class="pattern-badge dim" title="Every figure below comes from duties.js's own report">engine</span>
            ${dayType}
        </div>
        <div class="hint small" style="margin:2px 0 6px;">
            Route <b>${escapeHtml(context.routeKey)}</b> · window <b>${escapeHtml(context.windowView.label)}</b>
            ${escapeHtml(context.windowView.clock)}${context.window ? '' : ' (no period is selected)'}
        </div>`;

    return `${rulesBlock}${stopPickersBlock}${manualBlock}
    <div class="capacity-block">
        ${head}
        <div id="dutyPlanHost">${planSectionHtml(context, extras, draft)}</div>
        <div class="metric-label" style="margin-top:10px;">Totals</div>
        <div id="dutyTotalsHost">${totalsSectionHtml(extras.report)}</div>
    </div>`;
}
/**
 * Open the Duties & shifts modal for the route the route-insights panel is showing.
 *
 *     openDutyEditor()
 *     openDutyEditor({ window: { startMin: 420, lengthMin: 180 } })   // the panel's own window
 *
 * Returns the editor handle (`{ close, refresh, body, overlay, draft, context, problems, commit,
 * report }`) or null when no route is active. `commit` is the same code the Save button runs, so a
 * check can exercise the write without simulating typing; `report` is the engine's report for the
 * draft as it stands.
 */
export function openDutyEditor(options = {}) {
    const hosted = resolveEditorHost(options.host);
    const context = routeContext();
    if (!context) {
        // A hosted editor states the condition in its view; an alert belongs to the modal path.
        if (!editorHostHint(options.host, 'Select a route first: shift rules and the plan they produce are per route.')) {
            alert('Open a route first: duties are planned per route.');
        }
        return null;
    }
    context.window = normalizeWindowArg(options.window);
    context.windowView = windowLabelFor(context.window);

    // PRECISE MODE: the resolved service says whether this route is a timetable, and the duty list is
    // seeded from the service's own `duties` array so the Shifts editor and the service table agree.
    const resolvedSpec = normalizeService((resolveService(context.route, state.activeDayTypeId).spec) || {});
    context.serviceMode = resolvedSpec.mode;
    context.specDepartures = resolvedSpec.departures.length;
    context.choices = boundaryChoices(context.route);

    const routeKey = `${context.opKey}||${context.routeKey}`;
    const stored = draftFromStored(context.reliefChoices, routeKey);
    const draft = {
        values: { ...stored.values },
        reliefStops: stored.reliefStops.slice(),
        otherReliefStops: stored.otherReliefStops.slice(),
        restStops: stored.restStops.slice(),
        otherRestStops: { ...stored.otherRestStops },
        // The timeline's stand lengths, per route (schema 27): { "op||route": [{ atMinute, minutes, stopId }] }.
        // Seeded from the workspace, written back by Save, so reopening the panel finds them.
        manualStands: stored.manualStands,
        // The hand-written duties of a precise service. `dutiesTouched` is false until the planner
        // adds or edits one, so merely opening the panel never rewrites an existing timetable.
        duties: (resolvedSpec.duties || []).map((duty) => ({ id: duty.id, runs: duty.runs.map((run) => ({ ...run })) })),
        dutiesTouched: false,
        // True once a generated day's duties were copied into the list: the plan below and the Save
        // button then describe a PRECISE timetable, even before the save happens.
        adopted: false
    };
    const extras = { report: null, error: null, selectedDutyId: null, openRunId: null, runLegFilter: 'all', editDutyId: null, mdError: null, mdNote: null };

    function problems() {
        return ruleProblems(draft.values);
    }

    // Save = commit the draft into `state.dutyRules`, then save the workspace. A draft with a problem
    // (a 720-min shift without the opt-in, a lunch outside 30-120 or with min > max, an empty
    // required field) persists NOTHING: the first problem is returned for the banner, and the same
    // list is what editorShell's validate uses, so an enabled button and a successful save cannot
    // disagree. The rules are then normalised through the schema's own normaliser (which delegates to
    // the engine), so a persisted rule is always a rule the engine would apply; relief points chosen
    // on OTHER routes are carried through untouched.
    function commit() {
        const list = problems();
        if (list.length) return list[0];
        state.dutyRules = normalizeDutyRules({
            ...draft.values,
            reliefStops: [...draft.reliefStops, ...draft.otherReliefStops],
            restStops: { ...draft.otherRestStops, [routeKey]: [...draft.restStops] },
            // The planner's stand lengths ride the same save: one block, one click, one reload that
            // finds both the rules and the bar the planner left behind.
            manualStands: draft.manualStands
        }, routeStopIdsIn(state.operators));
        // Record the tiny decision synchronously before the asynchronous workspace save: a reload
        // in the same breath must still find the relief tick the planner just made.
        rememberDutyRules(state.activeWorkspaceId, state.dutyRules);
        // The precise timetable is written from the duties, and only when the planner changed them:
        // opening the panel must not turn a converted timetable into an empty one.
        if (draft.dutiesTouched) {
            const existing = context.route.service && typeof context.route.service === 'object' && 'base' in context.route.service
                ? context.route.service
                : null;
            // Write to the spec this route is actually RUNNING today: a day-type override when the
            // active day type has one, the base spec otherwise. Both Shifts and the Route service
            // tab read the resolved spec, so writing the base under a day-type override would make
            // the two views disagree. A day that said "no service" starts running the day the
            // planner gives it duties.
            const resolved = resolveService(context.route, state.activeDayTypeId);
            const spec = adoptedServiceSpec(context, draft);
            if (resolved.source === 'dayType' && existing) {
                context.route.service = {
                    ...existing,
                    byDayType: { ...existing.byDayType, [state.activeDayTypeId]: spec }
                };
            } else {
                context.route.service = existing
                    ? { ...existing, base: spec }
                    : { base: spec, byDayType: {} };
            }
        }
        saveWorkspace();
        return null;
    }

    const ui = openEditor({
        id: 'dutyEditorModal',
        title: '🧑‍✈️ Duties & shifts',
        subtitle: 'The shift rule set the engine applies, saved with this workspace, and the plan it produces. The statutory driver-hours limits by default; a value saved here overrides them for this workspace.',
        width: '980px',
        host: hosted,
        onCancel: options.onCancel || null,
        onSaved: options.onSaved || null,
        draft,
        render: () => renderDuties(draft, context, extras),
        validate: () => problems(),
        onSave: () => commit(),
        saveLabel: () => (context.serviceMode === 'timetable'
            ? 'Save rules, duties & stand lengths'
            : 'Save rules & stand lengths')
    });

    // One delegated handler per event, because refresh() replaces the body's innerHTML and
    // per-element listeners would vanish with it (the editorShell contract).
    const editField = (event) => {
        // A run's FROM/TO point changed in the manual duties editor.
        const runSelect = event.target && event.target.closest ? event.target.closest('[data-md-run]') : null;
        if (runSelect) {
            const duty = manualDuty(runSelect.dataset.dutyId);
            const index = Number(runSelect.dataset.index);
            const run = duty && Number.isInteger(index) ? duty.runs[index] : null;
            if (run) {
                if (runSelect.dataset.mdRun === 'from') run.from = runSelect.value || null;
                else run.to = runSelect.value || null;
                draft.dutiesTouched = true;
                ui.refresh();
            }
            return;
        }
        // "What is this stand?" — a kind change keeps the length the planner already set, so turning
        // a 45-min stand into a lunch does not silently change how long it is.
        const kindAt = event.target && event.target.dataset ? event.target.dataset.tlKind : null;
        if (kindAt != null && event.target.value) {
            const at = Math.round(Number(kindAt));
            const kind = event.target.value;
            if (TIMELINE_KIND[kind]) {
                const current = routeStands(draft, routeKey)
                    .find(stand => Math.round(Number(stand.atMinute)) === at) || null;
                writeStand(draft, routeKey, {
                    atMinute: at,
                    minutes: current ? current.minutes : Math.max(1, Number(event.target.dataset.minutes) || 0),
                    stopId: current ? current.stopId : (event.target.dataset.stop || ''),
                    kind
                });
                paintLive(ui.body, draft, context, extras);
            }
            return;
        }
        // "Set exact minutes" — number input on a stand control.
        const tlAction = event.target && event.target.dataset ? event.target.dataset.tl : null;
        if (tlAction === 'set' && event.target.value !== '') {
            const at = Math.round(Number(event.target.dataset.at));
            const stopId = event.target.dataset.stop || '';
            const kind = event.target.dataset.kind || null;
            const minutes = Math.max(0, Math.round(Number(event.target.value) || 0));
            if (minutes === 0) {
                // Remove the stand
                const all = draft.manualStands || {};
                const list = Array.isArray(all[routeKey]) ? all[routeKey] : [];
                all[routeKey] = list.filter(stand => Math.round(Number(stand.atMinute)) !== at);
            } else {
                writeStand(draft, routeKey, { atMinute: at, minutes, stopId, kind });
            }
            paintLive(ui.body, draft, context, extras);
            return;
        }
        const field = event.target.dataset ? event.target.dataset.field : null;
        if (!field) return;
        if (field === 'block-vehicle') {
            const blockId = event.target.dataset.blockId;
            if (!blockId) return;
            const route = context.route;
            if (!route.blockVehicles || typeof route.blockVehicles !== 'object') route.blockVehicles = {};
            const chosen = event.target.value || '';
            if (chosen) route.blockVehicles[blockId] = chosen;
            else delete route.blockVehicles[blockId];
            if (!Object.keys(route.blockVehicles).length) delete route.blockVehicles;
            saveWorkspace();
            ui.refresh();
            return;
        }
        if (field === 'reliefStop' || field === 'restStop') {
            const id = event.target.dataset.stopId;
            if (!id) return;
            const list = field === 'reliefStop' ? draft.reliefStops : draft.restStops;
            const at = list.indexOf(id);
            if (event.target.checked && at < 0) list.push(id);
            else if (!event.target.checked && at >= 0) list.splice(at, 1);
        } else if (field === 'allow12hUrban') {
            // The one SWITCH: a boolean, because that is what the engine reads (`=== true` is the
            // opt-in). Storing the string "on" would read as off and silently forbid the 720-min shift.
            draft.values[field] = event.target.checked === true;
        } else if (Object.prototype.hasOwnProperty.call(draft.values, field)) {
            const raw = event.target.value;
            // Blank stays blank, and blanking a REQUIRED rule is refused by ruleProblems rather than
            // read as 0.
            draft.values[field] = raw === '' ? null : Number(raw);
        } else {
            return;
        }
        // R13: repaint the read-outs only. The input being typed in is never replaced, so the caret,
        // the selection and a half-typed number survive every keystroke. The full render happens
        // when the view is mounted and after a save.
        paintLive(ui.body, draft, context, extras);
        ui.refresh({ soft: true });
        // A RELIEF TICK IS A DECISION, not a draft: saving it on the spot means the duty report and
        // the stored workspace change with the checkbox, and a page refresh keeps it. A numeric rule
        // still waits for Save, because half-typed values are not decisions.
        if (field === 'reliefStop' || field === 'restStop') {
            const problem = commit();
            if (problem) {
                if (typeof window.showModeToast === 'function') window.showModeToast('⚠️ ' + problem);
                else alert(problem);
            }
            paintLive(ui.body, draft, context, extras);
        }
    };
    ui.body.addEventListener('input', editField);
    ui.body.addEventListener('change', editField);

    // Selecting a duty is a view filter, not a persisted choice: it changes only which runs the
    // table below shows. Clicking the selected duty again (or "Show all duties") clears it, so the
    // full plan is always one click away and a reload starts unfiltered.
    const selectDuty = (id) => {
        extras.selectedDutyId = extras.selectedDutyId === id ? null : id;
        if (!extras.selectedDutyId) {
            extras.openRunId = null;
        } else {
            const duty = extras.report && (extras.report.duties || []).find(entry => entry.id === extras.selectedDutyId);
            if (extras.openRunId && (!duty || !duty.runIds.includes(extras.openRunId))) extras.openRunId = null;
        }
        paintLive(ui.body, draft, context, extras);
    };
    const toggleRun = (id) => {
        extras.openRunId = extras.openRunId === id ? null : id;
        paintLive(ui.body, draft, context, extras);
    };
    const eventRow = (target, selector) => {
        const element = target && typeof target.closest === 'function' ? target.closest(selector) : null;
        return element || null;
    };
    // ── Manual duties (precise mode) ────────────────────────────────
    // Add, edit and delete duties; paste times into the open duty. The draft is the source until
    // Save, which writes it into the route's service and so into the precise timetable.
    const manualDuty = (id) => (draft.duties || []).find((duty) => duty.id === id) || null;
    const handleManualClick = (act, element) => {
        const id = element.dataset.dutyId || null;
        if (act === 'adopt-plan') {
            // Copy the generated plan's duties into the list and switch this day to precise mode.
            // The write happens on Save, so a planner who changes their mind closes the panel and
            // the generated timetable is untouched.
            const built = dutiesFromPlan(extras.report, context.choices);
            if (!built.duties.length) {
                extras.mdError = 'The plan has no runs to copy into duties.';
                ui.refresh();
                return true;
            }
            draft.duties = built.duties;
            draft.dutiesTouched = true;
            draft.adopted = true;
            // The panel now edits a precise timetable, so the duty list and the plan below it must
            // both describe the copied day.
            context.serviceMode = 'timetable';
            context.specDepartures = 0;
            extras.editDutyId = built.duties[0].id;
            extras.mdError = null;
            extras.mdNote = built.merged
                ? `${built.merged} duplicate run${built.merged === 1 ? '' : 's'} (the same minute and the same stops as another) will be one departure. Runs at the same minute from different stops stay separate.`
                : null;
            ui.refresh();
            return true;
        }
        if (act === 'add-duty') {
            if ((draft.duties || []).length >= MAX_MANUAL_DUTIES) return true;
            const created = nextDutyId(draft.duties);
            draft.duties.push({ id: created, runs: [] });
            draft.dutiesTouched = true;
            extras.editDutyId = created;
            extras.mdError = null;
            ui.refresh();
            return true;
        }
        if (act === 'close-duty') {
            extras.editDutyId = null;
            extras.mdError = null;
            ui.refresh();
            return true;
        }
        if (act === 'edit-duty') {
            extras.editDutyId = extras.editDutyId === id ? null : id;
            extras.mdError = null;
            ui.refresh();
            return true;
        }
        if (act === 'delete-duty') {
            const at = (draft.duties || []).findIndex((duty) => duty.id === id);
            if (at < 0) return true;
            draft.duties.splice(at, 1);
            if (extras.editDutyId === id) extras.editDutyId = null;
            draft.dutiesTouched = true;
            ui.refresh();
            return true;
        }
        if (act === 'remove-run') {
            const duty = manualDuty(id);
            const index = Number(element.dataset.index);
            if (!duty || !Number.isInteger(index)) return true;
            duty.runs.splice(index, 1);
            draft.dutiesTouched = true;
            ui.refresh();
            return true;
        }
        if (act === 'add-times') {
            const duty = manualDuty(id);
            if (!duty) return true;
            const textarea = ui.body.querySelector('#mdTimes');
            const from = ui.body.querySelector('#mdFrom') ? ui.body.querySelector('#mdFrom').value : null;
            const to = ui.body.querySelector('#mdTo') ? ui.body.querySelector('#mdTo').value : null;
            const parsed = parseTimeList(textarea ? textarea.value : '');
            if (!parsed.minutes.length) {
                extras.mdError = parsed.bad.length
                    ? `These are not times: ${parsed.bad.join(', ')}. Use 07:05 or 0705.`
                    : 'No times to add. Paste one or more departure times first.';
                ui.refresh();
                return true;
            }
            const seen = new Set(duty.runs.map((run) => `${run.minute}|${run.from || ''}|${run.to || ''}`));
            let added = 0;
            for (const minutesAtFrom of parsed.minutes) {
                const minute = slotOfDeparture(minutesAtFrom, context.choices, from || null);
                const key = `${minute}|${from || ''}|${to || ''}`;
                if (seen.has(key)) continue;
                seen.add(key);
                duty.runs.push({ minute, from: from || null, to: to || null });
                added += 1;
            }
            duty.runs.sort((a, b) => a.minute - b.minute);
            draft.dutiesTouched = true;
            extras.mdError = parsed.bad.length
                ? `${added} added; ignored: ${parsed.bad.join(', ')}.`
                : (added ? null : 'All of those times were already in the duty.');
            ui.refresh();
            return true;
        }
        return false;
    };

    ui.body.addEventListener('click', (event) => {
        const mdEl = eventRow(event.target, '[data-md]');
        if (mdEl && handleManualClick(mdEl.dataset.md, mdEl)) return;
        if (eventRow(event.target, '[data-clear-duty]')) {
            extras.selectedDutyId = null;
            extras.openRunId = null;
            paintLive(ui.body, draft, context, extras);
            return;
        }
        // A control INSIDE a selectable row must own its click. Re-rendering the row on the same
        // click that opens a native <select> closes the dropdown before a value can be chosen
        // (owner, 2026-02-24). The select's own change handler still saves the model.
        if (eventRow(event.target, 'select, input, textarea, option')) return;
        const legBtn = eventRow(event.target, '[data-run-leg]');
        if (legBtn) {
            // A leg filter is a view choice, not a plan edit: recreate the read-outs only, never
            // re-time a run. Closing the open detail avoids a row that is no longer on screen.
            const raw = legBtn.dataset.runLeg;
            extras.runLegFilter = raw === 'all' ? 'all' : Number(raw);
            extras.openRunId = null;
            paintLive(ui.body, draft, context, extras);
            return;
        }
        const tlBtn = eventRow(event.target, '[data-tl]');
        if (tlBtn) {
            // A stand length changes the PLANNER'S lane and nothing else: no rule edit, no duty
            // rebuilt, no run re-timed by the engine. Save (the panel's own button) is what writes it
            // into `dutyRules.manualStands`; until then the bar says "not saved yet".
            const at = Math.round(Number(tlBtn.dataset.at));
            const stopId = tlBtn.dataset.stop || '';
            const current = Number(tlBtn.dataset.minutes) || 0;
            const action = tlBtn.dataset.tl;
            // One minute at a time; five minutes for the coarse buttons.
            const minutes = action === 'remove' ? 0
                : action === 'reset' ? null
                : action === 'insert' ? Math.max(1, current)
                : action === 'shrink5' ? Math.max(0, current - 5)
                : action === 'grow5' ? current + 5
                : action === 'shrink' ? Math.max(0, current - 1)
                : current + 1;
            const kind = tlBtn.dataset.kind || null;
            if (minutes == null) {
                // Back to the engine's own length: the entry is dropped, not set to the gap, so a
                // later timetable change is followed instead of frozen at today's gap.
                const all = draft.manualStands || {};
                const list = Array.isArray(all[routeKey]) ? all[routeKey] : [];
                all[routeKey] = list.filter(stand => Math.round(Number(stand.atMinute)) !== at);
            } else {
                writeStand(draft, routeKey, { atMinute: at, minutes, stopId, kind });
            }
            paintLive(ui.body, draft, context, extras);
            return;
        }
        const runRow = eventRow(event.target, 'tr[data-run-id]');
        if (runRow) { toggleRun(runRow.dataset.runId); return; }
        const dutyRow = eventRow(event.target, 'tr[data-duty-id]');
        if (dutyRow) selectDuty(dutyRow.dataset.dutyId);
    });
    // The same rows are reachable from the keyboard: Enter or Space selects, as a button would.
    ui.body.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        // Enter/Space belongs to the focused control (a model select, a checkbox, a rule input).
        if (eventRow(event.target, 'select, input, textarea, option')) return;
        const runRow = eventRow(event.target, 'tr[data-run-id]');
        if (runRow) { event.preventDefault(); toggleRun(runRow.dataset.runId); return; }
        const dutyRow = eventRow(event.target, 'tr[data-duty-id]');
        if (dutyRow) { event.preventDefault(); selectDuty(dutyRow.dataset.dutyId); }
    });

    return {
        ...ui,
        draft,
        context,
        problems,
        commit,
        // Recompute the report and repaint the read-outs without touching the inputs — the same
        // path a keystroke takes, exposed so a check can assert the caret survives it (R13).
        paint: () => paintLive(ui.body, draft, context, extras),
        // Open one run from outside the editor (the Stops > Schedules link). Selecting its duty and
        // leg first is what makes the row reachable: the table filters by BOTH, so opening a run
        // without clearing them could scroll to a row that is not rendered.
        selectRun: (runId) => {
            const report = extras.report;
            if (!report || !runId) return false;
            const run = (report.runs || []).find(entry => entry.id === runId);
            if (!run) return false;
            const duty = (report.duties || []).find(entry => (entry.runIds || []).includes(runId));
            extras.selectedDutyId = duty ? duty.id : null;
            extras.runLegFilter = 'all';
            extras.openRunId = runId;
            paintLive(ui.body, draft, context, extras);
            const row = [...ui.body.querySelectorAll('tr[data-run-id]')].find(el => el.dataset.runId === runId);
            if (row) {
                try { row.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { /* no scrolling in a test page */ }
            }
            return Boolean(row);
        },
        get report() { return extras.report; }
    };
}

// Console access, for a one-line check on a real workspace:
//   window.openDutyEditor()
if (typeof window !== 'undefined') {
    window.openDutyEditor = openDutyEditor;
}
