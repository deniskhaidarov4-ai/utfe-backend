// manualDuties.js — hand-written duties for a PRECISE (timetable) service.
//
// The owner copies a real schedule into the Shifts sub-tab: a duty is a list of runs, and each run
// is a departure TIME at a FROM point and has a TO point. The points are the route's own stops, so
// they include end stops, the declared S and E boundaries and any rest stop the planner nominated.
//
// THE TIMETABLE PULLS FROM HERE. When a precise service carries a `duties` array, those duties are
// its source: `serviceSchedule.normalizeService()` unions their run minutes into the timetable, so
// the Route service departure table shows exactly what the Shifts editor wrote. Nothing in this
// module invents a departure or re-times one; it only normalises, converts and draws.
//
// A pasted list ADDS to a duty in chronological order. It never rewrites the runs already there,
// which is what lets a planner paste one point-pair at a time. A run that clashes with one already
// present (the same minute at the same FROM) is merged, not duplicated.
//
// LEGALITY IS SHOWN, NOT HIDDEN. The duty geometry flags an overlap (a run ending after the next
// one departs), a run that ends before it starts, and a stand that is too short to turn the bus. The
// engine itself still judges the finished timetable (dutyReport); this module's flag is the first
// look, on the duty as typed.

import { escapeHtml } from './utils.js';
import { timeToMinutes, minutesToTime } from './demandProfiles.js';
import { departureSlotOf, timeAtStopOf } from './serviceSchedule.js';
import { TIMELINE_KIND } from './dutyTimeline.js';

export const MAX_MANUAL_DUTIES = 400;
export const MAX_RUNS_PER_DUTY = 400;

// A clock on paper: 07:05, 0705 and 705. A bare 7 is refused on purpose (07:00 and 00:07 are both
// plausible). Pasted lists may run past midnight; a time earlier than the one before it is the NEXT
// day, exactly as the timetable parser reads it.
export function parseClockToken(token) {
    const t = String(token == null ? '' : token).trim();
    if (!t) return NaN;
    if (t.indexOf(':') >= 0) return timeToMinutes(t);
    const digits = t.replace(/[^0-9]/g, '');
    if (!digits || digits.length !== t.length) return NaN;
    if (digits.length === 3) return timeToMinutes(digits.slice(0, 1) + ':' + digits.slice(1));
    if (digits.length === 4) return timeToMinutes(digits.slice(0, 2) + ':' + digits.slice(2));
    return NaN;
}

// Parse a pasted block of times. Returns { minutes, bad }; minutes are sorted and past-midnight
// aware. Nothing is written here — the caller decides which duty receives them.
export function parseTimeList(text) {
    const minutes = [];
    const bad = [];
    let previous = null;
    for (const token of String(text == null ? '' : text).split(/[^0-9:]+/).filter(Boolean)) {
        const value = parseClockToken(token);
        if (!Number.isFinite(value)) { bad.push(token); continue; }
        let minute = value;
        if (previous != null && minute < previous) minute += 1440;
        previous = minute;
        minutes.push(minute);
    }
    minutes.sort((a, b) => a - b);
    return { minutes, bad };
}

// A duty id that does not collide with the ones already present.
export function nextDutyId(duties) {
    let max = 0;
    for (const duty of Array.isArray(duties) ? duties : []) {
        const match = /^D(\d+)$/.exec(String((duty && duty.id) || ''));
        if (match) max = Math.max(max, Number(match[1]));
    }
    return 'D' + (max + 1);
}

// The clock offset of a stop in `boundaryChoices()`' own offset array. `kind` picks which call of a
// repeated stop id (a loop calls its terminus twice) is meant. 0 when the route has no usable track,
// so a time is still stored rather than dropped.
export function offsetForStop(choices, stopId, kind) {
    if (!choices || !choices.usable) {
        return { offset: 0, found: false, usable: false };
    }
    const index = kind === 'end'
        ? choices.stopIds.lastIndexOf(stopId)
        : choices.stopIds.indexOf(stopId);
    if (index < 0) return { offset: 0, found: false, usable: true };
    const offset = Number(choices.offsets[index]);
    return { offset: Number.isFinite(offset) ? offset : 0, found: true, usable: true };
}

// A typed departure at the FROM stop becomes a slot at the route's first stop, the SAME conversion
// the departure table uses, so a time typed here and a time typed there round-trip identically.
export function slotOfDeparture(minutesAtFrom, choices, fromId) {
    const { offset, usable } = offsetForStop(choices, fromId, 'start');
    const slot = departureSlotOf(minutesAtFrom, usable ? offset : 0);
    return slot == null ? minutesAtFrom : slot;
}

// A run's own clock at its FROM and TO points. `minute` is the slot at the route's first stop.
export function runTimes(run, choices) {
    // A null FROM/TO means the route's own first/last stop, exactly as the timetable stores a
    // full-route run.
    const fromId = run.from || (choices && choices.firstId);
    const toId = run.to || (choices && choices.lastId);
    const fromSpot = offsetForStop(choices, fromId, 'start');
    const toSpot = offsetForStop(choices, toId, 'end');
    const start = run.minute + fromSpot.offset;
    const end = run.minute + toSpot.offset;
    return { start, end, fromOffset: fromSpot.offset, toOffset: toSpot.offset };
}

// Geometry for one duty: its runs as drawn, the stands between them, and the first-look flags.
// Colours match the engine's timeline (dutyTimeline.TIMELINE_KIND) so the two bars read alike.
export function buildDutyGeometry(duty, choices, rules = {}) {
    const lunchMin = Math.max(0, Number(rules.lunchMinMin) || 30);
    const lunchMax = Math.max(lunchMin, Number(rules.lunchMaxMin) || 120);
    const specialMin = Math.max(0, Number(rules.specialBreakMin) || 45);
    const runs = (Array.isArray(duty && duty.runs) ? duty.runs : []).map((run) => {
        const times = runTimes(run, choices);
        return { ...run, ...times, minutes: Math.max(0, times.end - times.start) };
    });
    const warnings = [];
    let ok = true;
    for (const run of runs) {
        if (run.end < run.start) {
            ok = false;
            warn(`the run at ${clock(run.start)} ends before it starts`);
        }
    }
    const gaps = [];
    for (let i = 1; i < runs.length; i++) {
        const prev = runs[i - 1];
        const next = runs[i];
        const minutes = next.start - prev.end;
        let kind = 'stand';
        let level = 'ok';
        let note = '';
        if (minutes < 0) {
            ok = false;
            level = 'bad';
            kind = 'overlap';
            warn(`overlap at ${clock(next.start)}: the run before it ends at ${clock(prev.end)} (${Math.abs(Math.round(minutes))} min too late)`);
        } else if (minutes < 5) {
            level = 'warn';
            kind = 'stand';
            note = 'too short to turn the bus';
        } else if (minutes >= specialMin) {
            kind = 'special';
            note = 'can host the special break';
        } else if (minutes >= lunchMin && minutes <= lunchMax) {
            kind = 'lunch';
            note = 'lunch-length stand';
        } else if (minutes >= 10) {
            kind = 'stand';
            note = 'resets the continuous-driving clock';
        } else {
            level = 'warn';
            kind = 'stand';
            note = 'short stand (under 10 min)';
        }
        gaps.push({ start: prev.end, end: next.start, minutes, kind, level, note });
    }
    const start = runs.length ? Math.min(...runs.map((run) => run.start)) : 0;
    const end = runs.length ? Math.max(...runs.map((run) => run.end)) : 0;
    return { runs, gaps, start, end, ok, warnings, lunchMin, lunchMax, specialMin };

    function warn(text) {
        if (!warnings.includes(text)) warnings.push(text);
    }
}

// THE PLAN'S OWN DUTIES, as hand-writable ones. A route whose timetable is GENERATED (Basic, a
// headway or a fleet) has duties as a RESULT: this copies them into the manual list so a planner can
// change them, and the service becomes a precise timetable from that moment. Nothing is re-timed:
// every run keeps the clock it runs at, and its time is converted to the slot at the route's first
// stop with the SAME helper the departure table uses, so the two round-trip identically.
//
// Garage runs are not copied: the bus going to and from the depot carries no passenger and is not a
// departure, so writing it into a duty would invent one.
//
// Two runs at the same minute from DIFFERENT stops stay two departures (`recordsFromDuties` keys on
// the whole run), so nothing is lost. Only an exact repeat of one run is one departure; those are
// counted and reported rather than dropped in silence.
export function dutiesFromPlan(report, choices) {
    const garageIds = new Set();
    for (const block of (report && Array.isArray(report.blocks) ? report.blocks : [])) {
        for (const run of (Array.isArray(block && block.runs) ? block.runs : [])) {
            if (run && run.garage) garageIds.add(String(run.id));
        }
    }
    const duties = [];
    let runCount = 0;
    for (const duty of (report && Array.isArray(report.duties) ? report.duties : [])) {
        if (duties.length >= MAX_MANUAL_DUTIES) break;
        const runs = [];
        for (const part of (Array.isArray(duty && duty.parts) ? duty.parts : [])) {
            if (part && garageIds.has(String(part.runId))) continue;
            const start = Number(part && part.startMinute);
            if (!Number.isFinite(start)) continue;
            const from = (part.fromStopId || null);
            const minute = slotOfDeparture(start, choices, from || (choices && choices.firstId));
            runs.push({ minute, from, to: (part.toStopId || null) });
        }
        if (!runs.length) continue;
        runs.sort((a, b) => a.minute - b.minute);
        duties.push({ id: (duty && duty.id) || nextDutyId(duties), runs });
        runCount += runs.length;
    }
    const seen = new Set();
    let merged = 0;
    for (const duty of duties) {
        for (const run of duty.runs) {
            const key = `${run.minute}|${run.from || ''}|${run.to || ''}`;
            if (seen.has(key)) merged += 1;
            else seen.add(key);
        }
    }
    return { duties, runs: runCount, merged };
}

function clock(minute) {
    const m = Math.round(Number(minute) || 0);
    const wrapped = ((m % 1440) + 1440) % 1440;
    return minutesToTime(wrapped) + (m >= 1440 ? ' (+1d)' : '');
}

function stopOption(choices, id, nameOf) {
    const all = choices && choices.usable ? choices.stopIds : [];
    return all.map((stopId) => {
        const tags = [];
        if (stopId === choices.firstId) tags.push('first stop');
        if (stopId === choices.lastId) tags.push('last stop');
        if ((choices.endStopIds || []).includes(stopId)) tags.push('end stop');
        if ((choices.startDeclared || []).includes(stopId)) tags.push('S boundary');
        if ((choices.endDeclared || []).includes(stopId)) tags.push('E boundary');
        const label = nameOf(stopId) + (tags.length ? ` (${tags.join(', ')})` : '');
        return `<option value="${escapeHtml(stopId)}"${stopId === id ? ' selected' : ''}>${escapeHtml(label)}</option>`;
    }).join('');
}

// The duties table and, for the open duty, its editor and timeline. `ctx`:
//   { choices, nameOf, rules, editDutyId, error }
export function manualDutiesHtml(draft, ctx = {}) {
    const duties = Array.isArray(draft && draft.duties) ? draft.duties : [];
    const choices = ctx.choices || null;
    const nameOf = typeof ctx.nameOf === 'function' ? ctx.nameOf : (id) => id || '?';
    const rules = ctx.rules || {};
    const editDutyId = ctx.editDutyId || null;
    const usable = Boolean(choices && choices.usable);

    const rows = duties.map((duty) => {
        const geometry = buildDutyGeometry(duty, choices, rules);
        const first = geometry.runs.length ? clock(geometry.runs[0].start) : '—';
        const last = geometry.runs.length ? clock(geometry.runs[geometry.runs.length - 1].end) : '—';
        const status = !geometry.runs.length
            ? '<span class="dim">no runs yet</span>'
            : geometry.ok
                ? '<span style="color:#0f5132;">ok</span>'
                : `<span style="color:#842029;font-weight:700;">${geometry.warnings.length} flag${geometry.warnings.length === 1 ? '' : 's'}</span>`;
        const selected = duty.id === editDutyId;
        return `<tr class="${selected ? 'duty-row-selected' : ''}" style="${selected ? 'background:#e7f1ff;' : ''}">
            <td><b>${escapeHtml(duty.id)}</b></td>
            <td>${escapeHtml(first)} → ${escapeHtml(last)}</td>
            <td>${geometry.runs.length}</td>
            <td>${status}</td>
            <td>
                <button class="mini-btn" data-md="edit-duty" data-duty-id="${escapeHtml(duty.id)}">${selected ? 'Close' : 'Edit'}</button>
                <button class="mini-btn danger" data-md="delete-duty" data-duty-id="${escapeHtml(duty.id)}" title="Delete this duty">✕</button>
            </td>
        </tr>`;
    }).join('');

    const existing = Number(ctx.existingDepartures) || 0;
    const table = duties.length
        ? `<table class="block-table">
            <thead><tr><th>Duty</th><th>Runs</th><th>Count</th><th>Status</th><th></th></tr></thead>
            <tbody>${rows}</tbody>
        </table>`
        : `<div class="hint small" style="padding:8px 0;">No duties yet. Add one, then paste the times of its runs.</div>`
            + (existing > 0
                ? `<div class="hint small" style="color:#664d03;background:#fff3cd;border:1px solid #ffecb5;border-radius:5px;padding:4px 6px;margin:2px 0;">
                    This precise timetable has <b>${existing}</b> departure${existing === 1 ? '' : 's'} that no duty holds yet.
                    Once you add a duty and save, the duties become the timetable, so group those runs first if you want to keep them.
                </div>`
                : '');

    const editDuty = editDutyId ? duties.find((duty) => duty.id === editDutyId) : null;
    let editor = '';
    if (editDuty) {
        const geometry = buildDutyGeometry(editDuty, choices, rules);
        const runRows = geometry.runs.map((run, index) => {
            const fromLabel = run.from ? nameOf(run.from) : nameOf(choices && choices.firstId);
            const toLabel = run.to ? nameOf(run.to) : nameOf(choices && choices.lastId);
            const missing = usable && (
                (run.from && !offsetForStop(choices, run.from, 'start').found)
                || (run.to && !offsetForStop(choices, run.to, 'end').found)
            );
            return `<tr>
                <td class="hint small" style="text-align:right;">${index + 1}</td>
                <td><b>${escapeHtml(clock(run.start))}</b></td>
                <td>
                    <select data-md-run="from" data-duty-id="${escapeHtml(editDuty.id)}" data-index="${index}" style="max-width:150px;">
                        ${stopOption(choices, run.from || (choices && choices.firstId), nameOf)}
                    </select>
                </td>
                <td><b>${escapeHtml(clock(run.end))}</b></td>
                <td>
                    <select data-md-run="to" data-duty-id="${escapeHtml(editDuty.id)}" data-index="${index}" style="max-width:150px;">
                        ${stopOption(choices, run.to || (choices && choices.lastId), nameOf)}
                    </select>
                </td>
                <td>${missing ? '<span style="color:#842029;">not on the route</span>' : (run.minutes > 0 ? Math.round(run.minutes) + ' min' : '<span style="color:#842029;">no journey</span>')}</td>
                <td><button class="mini-btn danger" data-md="remove-run" data-duty-id="${escapeHtml(editDuty.id)}" data-index="${index}" title="Remove this run">✕</button></td>
            </tr>`;
        }).join('');

        const runTable = geometry.runs.length
            ? `<table class="block-table" style="margin-top:4px;">
                <thead><tr><th>#</th><th>Departs</th><th>From</th><th>Arrives</th><th>To</th><th>Run</th><th></th></tr></thead>
                <tbody>${runRows}</tbody>
            </table>`
            : '<div class="hint small" style="margin:4px 0;">This duty has no runs. Paste times below.</div>';

        const defaultFrom = choices && choices.firstId ? choices.firstId : '';
        const defaultTo = choices && choices.lastId ? choices.lastId : '';

        editor = `<div class="capacity-block" style="border:1px solid #dee2e6;border-radius:5px;padding:8px;margin:4px 0;">
            <div class="capacity-head"><span class="capacity-title">Duty ${escapeHtml(editDuty.id)}</span>
                <button class="mini-btn" data-md="close-duty" data-duty-id="${escapeHtml(editDuty.id)}">Close</button></div>
            <div class="hint small" style="margin:2px 0 6px;">
                Paste the departure times at one FROM point, choose its TO point, then add them. They join the
                duty in time order and leave the runs already there untouched. Repeat for the next point pair.
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:flex-end;">
                <label class="hint small" style="flex:1 1 240px;min-width:180px;">Times (space, comma or line separated)
                    <textarea id="mdTimes" rows="2" style="width:100%;box-sizing:border-box;font-family:monospace;" placeholder="06:00 06:20 06:40"></textarea>
                </label>
                <label class="hint small">From<br><select id="mdFrom">${stopOption(choices, defaultFrom, nameOf)}</select></label>
                <label class="hint small">To<br><select id="mdTo">${stopOption(choices, defaultTo, nameOf)}</select></label>
                <button class="mini-btn" data-md="add-times" data-duty-id="${escapeHtml(editDuty.id)}" style="margin-bottom:2px;">Add times</button>
            </div>
            ${ctx.error ? `<div class="hint small" style="color:#842029;margin:4px 0;">${escapeHtml(ctx.error)}</div>` : ''}
            ${ctx.note ? `<div class="hint small" style="color:#664d03;margin:4px 0;">${escapeHtml(ctx.note)}</div>` : ''}
            ${runTable}
            ${timelineHtml(geometry, nameOf)}
        </div>`;
    }

    return `<div class="capacity-block">
        <div class="capacity-head">
            <span class="capacity-title">Duties (precise mode)</span>
            <span class="pattern-badge dim" title="These duties are the source of the precise timetable">source</span>
        </div>
        <div class="hint small" style="margin:2px 0 6px;">
            A duty is one driver's runs for the day. In precise mode these rows ARE the timetable: the Route
            service departure list is the union of their runs. Saving makes them the timetable.
        </div>
        ${table}
        <div class="editor-btn-row" style="margin-top:6px;">
            <button class="mini-btn" data-md="add-duty">＋ Add duty</button>
        </div>
        ${editor}
    </div>`;
}

// A horizontal bar for one duty: runs as solid blocks, the stands between them coloured by what
// their LENGTH allows, an overlap in red. The bar is the duty's own extent, so the shape of the
// day is readable at a glance.
function timelineHtml(geometry, nameOf) {
    if (!geometry.runs.length) return '';
    const start = geometry.start;
    const span = Math.max(1, geometry.end - start);
    const pct = (minute) => Math.max(0, Math.min(100, ((minute - start) / span) * 100));
    const runBoxes = geometry.runs.map((run) => `<div title="${escapeHtml(`${clock(run.start)}–${clock(run.end)} · ${run.from ? nameOf(run.from) : 'start'} → ${run.to ? nameOf(run.to) : 'end'}`)}"
        style="position:absolute;left:${pct(run.start).toFixed(3)}%;width:${Math.max(0.6, (run.minutes / span) * 100).toFixed(3)}%;top:4px;height:22px;background:#198754;border-radius:3px;color:#fff;font-size:10px;line-height:22px;overflow:hidden;white-space:nowrap;padding:0 3px;box-sizing:border-box;"
        >${run.minutes / span > 0.04 ? escapeHtml(clock(run.start)) : ''}</div>`).join('');
    const gapBoxes = geometry.gaps.map((gap) => {
        const overlap = gap.level === 'bad';
        const colour = overlap ? '#dc3545' : TIMELINE_KIND[gap.kind] ? TIMELINE_KIND[gap.kind].colour : TIMELINE_KIND.stand.colour;
        const width = Math.max(0.6, (Math.max(0, gap.minutes) / span) * 100);
        // An overlap has an END before its START; name it in minutes-late words rather than print
        // a reversed clock range or a misleading "0 min".
        const label = overlap
            ? `${Math.abs(Math.round(gap.minutes))} min late`
            : `${Math.round(gap.minutes)} min`;
        const title = overlap
            ? `overlap: the previous run ends at ${clock(gap.start)}, ${Math.abs(Math.round(gap.minutes))} min after this one departs`
            : `${clock(gap.start)}–${clock(gap.end)} · ${label}${gap.note ? ' · ' + gap.note : ''}`;
        return `<div title="${escapeHtml(title)}"
            style="position:absolute;left:${pct(Math.min(gap.start, gap.end)).toFixed(3)}%;width:${width.toFixed(3)}%;top:30px;height:18px;background:${colour};opacity:.85;border-radius:3px;font-size:10px;line-height:18px;overflow:hidden;white-space:nowrap;padding:0 3px;box-sizing:border-box;"
            >${width > 3 ? escapeHtml(label) : ''}</div>`;
    }).join('');
    const flags = geometry.warnings.length
        ? `<div class="hint small" style="color:#842029;background:#f8d7da;border:1px solid #f5c2c7;border-radius:5px;padding:4px 6px;margin-top:4px;">
            ${geometry.warnings.map((w) => `<div>⛔ ${escapeHtml(w)}</div>`).join('')}
        </div>`
        : `<div class="hint small" style="margin-top:4px;">No overlap: every run departs after the one before it arrives.</div>`;
    const shortGaps = geometry.gaps.filter((gap) => gap.level === 'warn');
    const shortNote = shortGaps.length
        ? `<div class="hint small" style="color:#664d03;">⚠️ ${shortGaps.length} stand${shortGaps.length === 1 ? '' : 's'} under the turn time: ${shortGaps.map((gap) => clock(gap.start) + ' (' + Math.max(0, Math.round(gap.minutes)) + ' min)').join(', ')}.</div>`
        : '';
    return `<div class="metric-label" style="margin-top:8px;">Timeline</div>
        <div style="position:relative;height:52px;border:1px solid #dee2e6;border-radius:4px;background:#f8f9fa;margin:2px 0 4px;">${runBoxes}${gapBoxes}</div>
        <div class="hint small" style="margin:2px 0 4px;">
            <span style="display:inline-flex;gap:4px;align-items:center;margin-right:10px;"><span style="display:inline-block;width:9px;height:9px;border-radius:2px;background:#198754;"></span>run</span>
            <span style="display:inline-flex;gap:4px;align-items:center;margin-right:10px;"><span style="display:inline-block;width:9px;height:9px;border-radius:2px;background:${TIMELINE_KIND.stand.colour};"></span>stand</span>
            <span style="display:inline-flex;gap:4px;align-items:center;margin-right:10px;"><span style="display:inline-block;width:9px;height:9px;border-radius:2px;background:${TIMELINE_KIND.lunch.colour};"></span>lunch-length</span>
            <span style="display:inline-flex;gap:4px;align-items:center;margin-right:10px;"><span style="display:inline-block;width:9px;height:9px;border-radius:2px;background:${TIMELINE_KIND.special.colour};"></span>break-length</span>
            <span style="display:inline-flex;gap:4px;align-items:center;"><span style="display:inline-block;width:9px;height:9px;border-radius:2px;background:#dc3545;"></span>overlap</span>
        </div>
        ${flags}${shortNote}`;
}
