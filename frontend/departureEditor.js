// departureEditor.js — the departure-time table for Routes · Route service (2.4.7, R14).
//
// WHY THIS EXISTS. The timetable was entered as ONE text field of space-separated times
// (scheduleEditor.js). The owner's ruling R14 (2026-02-20): "the departure-time editor must become a
// real editor rather than a text field". A real editor means rows: one cell per departure, add,
// remove, duplicate, sort, arrow keys between cells, and ONE clearly labelled bulk path (paste a
// list) for a planner who already has the times on paper.
//
// WHAT IT DOES NOT DO, deliberately:
//   1. It does not validate. Validity is serviceSchedule.validateService's answer, the same call the
//      frequency editor and the model make. A second validator would be a second opinion about what
//      a valid service is, which is exactly how two screens start disagreeing.
//   2. It does not store anything new. Saving writes the same service object normalizeService()
//      returns into the same route.service wrapper — no schema field, no second list.
//   3. It does not invent a direction list. A route's stop list already contains the way back
//      (owner, 2026-02-19), so one travel direction is one route and one departure list. The legs
//      below are shown so a planner can see where runs start and end, not to hold a second list.
//
// ONE LIST, PER-RUN SPANS. A run is one SLOT minute at the route's first stop, exactly as the
// timetable stores it. A mid-route run is that same slot plus a start boundary and/or an end
// boundary: it is absent from every stop before its start and after its end, and stops in between
// stay on the unchanged route clock. Two runs ten minutes apart in slot stay ten minutes apart at
// every shared stop — the spacing is a property of the slot, not a second timetabling pass.
// Selecting a From/To stop therefore NEVER reorders the route or moves a stop.

import { state } from './state.js';
import { openEditor, resolveEditorHost, editorHostHint } from './editorShell.js';
import { escapeHtml } from './utils.js';
import { saveWorkspace } from './persistence.js';
import { resolveService } from './operatingModel.js';
import { normalizeService, validateService, expandDepartures, expectedWaitMinutes, departureSlotOf, timeAtStopOf } from './serviceSchedule.js';
import { routeCycleMinutes, stopOffsetsOfRoute } from './vehiclePositions.js';
import { endStopIds } from './stopDwell.js';
import { timeToMinutes, minutesToTime, DEFAULT_FLAT_WINDOW } from './demandProfiles.js';
import { openScheduleEditor } from './scheduleEditor.js';

// A guard on what the DOM is asked to build: the model allows 2000 departures per direction, and a
// table of 2000 inputs is not an editor. Above this the pane keeps the paste path and refuses to
// render rows, so the browser cannot be frozen by a workspace that arrived from somewhere else.
const MAX_RENDERED_ROWS = 400;

function activeDayName() {
    const list = Array.isArray(state.dayTypes) ? state.dayTypes : [];
    const day = list.find(d => d && d.id === state.activeDayTypeId);
    return day && day.name ? day.name : 'this day';
}

function routeEntries() {
    const out = [];
    for (const opKey of Object.keys(state.operators || {})) {
        const routes = state.operators[opKey].routes || {};
        for (const routeKey of Object.keys(routes)) {
            out.push({ opKey, routeKey, route: routes[routeKey], label: opKey + ' · ' + routeKey });
        }
    }
    return out;
}

function stopName(id) {
    return state.stopDatabase?.[id]?.name || id || '?';
}

// A time cell. Accepts 07:05 (the stored form), 0705 and 705 — the three ways the same departure is
// written on paper. A bare 7 stays unparseable on purpose: 07:00 and 00:07 are both plausible and a
// guess here would move a bus.
function clockToMinutes(text) {
    const t = String(text == null ? '' : text).trim();
    if (!t) return NaN;
    if (t.indexOf(':') >= 0) return timeToMinutes(t);
    const digits = t.split('').filter(ch => ch >= '0' && ch <= '9').join('');
    if (digits.length !== t.length) return NaN;
    if (digits.length === 3) return timeToMinutes(digits.slice(0, 1) + ':' + digits.slice(1));
    if (digits.length === 4) return timeToMinutes(digits.slice(0, 2) + ':' + digits.slice(2));
    return NaN;
}

// The paste path and the cells share one tokenizer, so a pasted list and a typed row cannot differ.
// Exported for the page check: the parser is the part that can be wrong silently.
export function parseCells(texts) {
    const minutes = [];
    const bad = [];
    const list = Array.isArray(texts) ? texts : [];
    list.forEach((raw, index) => {
        const text = String(raw == null ? '' : raw).trim();
        if (!text) return;
        const value = clockToMinutes(text);
        if (!Number.isFinite(value)) { bad.push({ index, text }); return; }
        minutes.push(value);
    });
    return { minutes, bad };
}

function parsePasted(text) {
    const tokens = String(text == null ? '' : text).split(/[^0-9a-zA-Z:]+/).filter(Boolean);
    return parseCells(tokens);
}

// THE STOPS A RUN MAY START AT / END AT in a full timetable. The route's first stop is always a
// start and its last stop always an end; the interior candidates are the DECLARED starting and
// ending boundaries, never the end-stop mark (that one is the relief/lunch rule). A generated
// service is different: its S/E bound the BLOCK, and its runs turn at end stops in between.
// Offsets come from vehiclePositions.stopOffsetsOfRoute(), the same clock buildTrack drives, so a
// displayed time and the typed time share one arithmetic.
export function boundaryChoices(route) {
    const refs = Array.isArray(route && route.stopRefs) ? route.stopRefs.filter(r => r && r.id) : [];
    const track = stopOffsetsOfRoute(route);
    const firstId = refs.length ? refs[0].id : null;
    const lastId = refs.length ? refs[refs.length - 1].id : null;
    const ends = track ? endStopIds(route).filter(id => id && track.stopIds.includes(id)) : [];
    if (!track || track.stopIds.length < 2) {
        return { usable: false, firstId, lastId, startChoices: firstId ? [firstId] : [], endChoices: lastId ? [lastId] : [], endStopIds: ends, declared: [], stopIds: [], offsets: [] };
    }
    // END STOPS ARE NOT BOUNDARIES. They are the stops a run naturally turns at, and a timetable
    // may start or finish a run there without a garage mark. The two boundary sets are separate:
    // starting boundaries are the places a run may BEGIN, ending boundaries the places it may END.
    // A stop can carry both marks. The route's first/last stops stay usable for old timetables, but
    // they are no longer implicit boundaries: a new route marks them explicitly.
    const startDeclared = (Array.isArray(route.startBoundaries) ? route.startBoundaries : [])
        .filter(id => id && track.stopIds.includes(id));
    const endDeclared = (Array.isArray(route.endBoundaries) ? route.endBoundaries : [])
        .filter(id => id && track.stopIds.includes(id));
    const runStarts = [...new Set([firstId, ...ends, ...startDeclared])].filter(Boolean);
    const runEnds = [...new Set([lastId, ...ends, ...endDeclared])].filter(Boolean);
    return { usable: true, firstId, lastId, startChoices: runStarts, endChoices: runEnds, endStopIds: ends, startDeclared, endDeclared, declared: [...new Set([...startDeclared, ...endDeclared])], stopIds: track.stopIds, offsets: track.offsets };
}

// The clock offset of a stop, taken from the same array buildTrack uses. `kind` decides which
// occurrence of a repeated stop id (a loop calls at its terminus twice) is meant.
function offsetForStop(choices, stopId, kind) {
    if (!choices || !choices.usable) return null;
    const index = kind === 'end'
        ? choices.stopIds.lastIndexOf(stopId)
        : choices.stopIds.indexOf(stopId);
    if (index < 0) return null;
    const offset = choices.offsets[index];
    return Number.isFinite(offset) ? offset : null;
}

// The stops a run does NOT serve, named, for the row note: before its start and after its end.
function unservedWords(choices, startId, endId) {
    if (!choices || !choices.usable) return [];
    const refs = choices.stopIds;
    const from = startId ? refs.indexOf(startId) : 0;
    const to = endId ? refs.lastIndexOf(endId) : refs.length - 1;
    const before = refs.slice(0, Math.max(0, from));
    const after = refs.slice(Math.min(refs.length, to + 1));
    const words = [];
    if (before.length) words.push('before: ' + before.map(stopName).join(', '));
    if (after.length) words.push('after: ' + after.map(stopName).join(', '));
    return words;
}

// The route's legs (one per direction it drives), for the pane's direction lines only.
//
// It repeats the rule allocation.getValidSegments() uses — a leg ends at a stop marked isEndStop and
// the next leg begins at that same stop — and that repetition is deliberate: importing allocation.js
// here would pull places.js → firebase.js → map.js → leaflet.js into a route-settings pane, so the
// editor would stop being mountable anywhere but the live app. Nothing below decides a NUMBER; the
// departures, the cycle and the capacity all come from their own modules.
export function legsOf(route) {
    const refs = Array.isArray(route && route.stopRefs) ? route.stopRefs.filter(r => r && r.id) : [];
    const legs = [];
    let legStart = null;   // the stop the bus turns around at, and therefore leaves from next
    let current = null;
    for (const ref of refs) {
        if (!current) {
            current = { legIndex: legs.length, startId: legStart || ref.id, endId: ref.id, stops: 1 };
        } else {
            current.endId = ref.id;
            current.stops += 1;
        }
        if (ref.isEndStop) { legs.push(current); legStart = ref.id; current = null; }
    }
    if (current) legs.push(current);
    return legs;
}

function blankService() {
    return normalizeService({
        mode: 'timetable',
        span: DEFAULT_FLAT_WINDOW,
        vehicleId: state.vehicleLibrary?.[0]?.id || null
    });
}

function specFor(entry) {
    const resolved = resolveService(entry.route, state.activeDayTypeId);
    return { spec: normalizeService(resolved.spec || blankService()), source: resolved.source };
}

// The times a route is actually running, whatever mode wrote them. A derived mode (headway or fleet)
// shows what it expands to and stays read-only until the planner converts it, because editing the
// expansion of a headway would silently turn a frequency into a timetable.
function timesOf(spec, route) {
    if (spec.mode === 'timetable') {
        return {
            list: spec.departures.slice(),
            starts: (spec.departureStarts || []).slice(),
            ends: (spec.departureEnds || []).slice(),
            derived: false,
            cycleMinutes: null
        };
    }
    const cycleMinutes = spec.mode === 'fleet' ? routeCycleMinutes(route) : null;
    const expanded = expandDepartures(spec, { cycleMinutes });
    // Derived modes always store [] for both spans: a frequency has no per-run boundaries.
    return { list: expanded.out.slice(), starts: [], ends: [], derived: true, cycleMinutes, needsCycle: Boolean(expanded.needsCycle) };
}

function alignedSpans(list, length) {
    const out = [];
    for (let i = 0; i < length; i++) out.push(typeof list[i] === 'string' && list[i] ? list[i] : null);
    return out;
}

// The typed cells are times at each row's FROM stop. Convert them to slots ONCE, with the same
// offset array the display and the track use, and keep the start/end aligned with their row.
function recordsOf(current, route) {
    const choices = boundaryChoices(route);
    const records = [];
    const bad = [];
    (current.times || []).forEach((text, index) => {
        const minutes = clockToMinutes(text);
        if (!Number.isFinite(minutes)) { bad.push({ index, text }); return; }
        const start = current.starts[index] || null;
        const end = current.ends[index] || null;
        const offset = offsetForStop(choices, start || choices.firstId, 'start');
        const slot = departureSlotOf(minutes, offset == null ? 0 : offset);
        if (slot == null) { bad.push({ index, text }); return; }
        records.push({ minute: slot, start, end });
    });
    return { records, bad, choices };
}

function collectProblems(draft) {
    const problems = [];
    for (const entry of draft.routes) {
        const current = draft.routeState[entry.opKey + '||' + entry.routeKey];
        if (!current || !current.edited) continue;
        const got = recordsOf(current, entry.route);
        if (got.bad.length) {
            problems.push(entry.label + ': ' + got.bad.length + ' cell(s) are not a time (' +
                got.bad.slice(0, 3).map(b => 'row ' + (b.index + 1) + ' "' + b.text + '"').join(', ') + ')');
        }
        // A To stop at or before its From stop is not a run, and it is refused in words here rather
        // than repaired to a full route: the planner chose both ends and is entitled to know.
        for (const record of got.records) {
            if (!record.start || !record.end) continue;
            const from = got.choices.stopIds.indexOf(record.start);
            const to = got.choices.stopIds.lastIndexOf(record.end);
            if (from >= 0 && to >= 0 && to <= from) {
                problems.push(entry.label + ': the run at row time ' + minutesToTime(record.minute) +
                    ' ends at ' + stopName(record.end) + ', which is not after its start at ' + stopName(record.start));
            }
        }
        const spec = normalizeService({
            ...current.spec,
            mode: 'timetable',
            // An all-days save writes the base, which never says "this day has no service".
            noService: draft.saveScope === 'day' && current.noService === true,
            departures: got.records.map(record => record.minute),
            departureStarts: got.records.map(record => record.start),
            departureEnds: got.records.map(record => record.end)
        });
        const result = validateService(spec, { route: entry.route, cycleMinutes: current.cycleMinutes });
        for (const error of result.errors) problems.push(entry.label + ': ' + error);
    }
    return problems;
}


// The summary is about SLOTS, not about typed cells: a row's cell may show the clock at a mid-route
// From stop, while the spacing the model uses is the slot. Mixing the two would print a first time
// that belongs to a different stop.
function summarySlots(slots, spec) {
    const minutes = (Array.isArray(slots) ? slots : []).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    if (!minutes.length) return 'no departures yet';
    let worst = 0;
    for (let i = 1; i < minutes.length; i++) worst = Math.max(worst, minutes[i] - minutes[i - 1]);
    const wait = expectedWaitMinutes(minutes, spec.span);
    return minutes.length + ' departures · first slot ' + minutesToTime(minutes[0]) +
        ' · last slot ' + minutesToTime(minutes[minutes.length - 1]) +
        ' · worst gap ' + Math.round(worst) + ' min' +
        (Number.isFinite(wait) ? ' · average wait ' + wait.toFixed(1) + ' min' : '');
}

function renderRows(current, choices) {
    const times = current.times || [];
    if (times.length > MAX_RENDERED_ROWS) {
        return '<div class="hint small">' + times.length + ' departures — too many to edit as rows. Use the paste path below, or edit the frequency above.</div>';
    }
    if (!times.length) {
        return '<div class="hint small" style="padding:8px 0;">No departures. Add a row, or paste a list of times.</div>';
    }
    const startIds = choices && choices.usable ? choices.startChoices : [choices && choices.firstId].filter(Boolean);
    const endIds = choices && choices.usable ? choices.endChoices : [choices && choices.lastId].filter(Boolean);
    const roleLabel = (id, role) => {
        const tags = [];
        if (id === (role === 'start' ? choices.firstId : choices.lastId)) tags.push(role === 'start' ? 'first stop' : 'last stop');
        if ((choices.endStopIds || []).includes(id)) tags.push('end stop');
        const declared = role === 'start' ? choices.startDeclared : choices.endDeclared;
        if (Array.isArray(declared) && declared.includes(id)) tags.push(role === 'start' ? 'starting boundary' : 'ending boundary');
        return tags.length ? ' (' + tags.join(', ') + ')' : '';
    };
    const option = (id, selected, role) => '<option value="' + escapeHtml(id) + '"' + (id === selected ? ' selected' : '') + '>' +
        escapeHtml(stopName(id)) + roleLabel(id, role) + '</option>';
    return times.map((text, index) => {
        const startId = current.starts[index] || choices.firstId;
        const endId = current.ends[index] || choices.lastId;
        // A run written from the duties may end at a stop that is not a declared ending boundary
        // (the precise editor lets any stop be a point). Show it as it is instead of silently
        // snapping the select to the first legal option: the data and the screen must agree.
        let startOptions = startIds.map(id => option(id, startId, 'start')).join('');
        if (!startIds.includes(startId)) {
            startOptions += '<option value="' + escapeHtml(startId) + '" selected>' + escapeHtml(stopName(startId)) + ' (not a starting boundary)</option>';
        }
        const startAt = choices.stopIds.indexOf(startId);
        let endOptions = endIds.map(id => {
            const at = choices.stopIds.lastIndexOf(id);
            const bad = Number.isFinite(startAt) && Number.isFinite(at) && at <= startAt;
            return '<option value="' + escapeHtml(id) + '"' + (id === endId ? ' selected' : '') + (bad ? ' disabled' : '') + '>' +
                escapeHtml(stopName(id)) + roleLabel(id, 'end') + (bad ? ' — not after From' : '') + '</option>';
        }).join('');
        if (!endIds.includes(endId)) {
            endOptions += '<option value="' + escapeHtml(endId) + '" selected>' + escapeHtml(stopName(endId)) + ' (not an ending boundary)</option>';
        }
        const unserved = unservedWords(choices, current.starts[index], current.ends[index]);
        const endOffset = offsetForStop(choices, endId, 'end');
        const arrival = endOffset == null ? null : timeAtStopOf(current.slots[index], endOffset);
        const arrivalText = Number.isFinite(arrival) ? minutesToTime(arrival) : '—';
        const spanNote = unserved.length
            ? '<tr class="dep-span-note"><td></td><td colspan="5" class="hint small" style="color:#8a6d3b;">⤷ does not serve ' + escapeHtml(unserved.join('; ')) + '</td></tr>'
            : '';
        return '<tr' + (unserved.length ? ' class="dep-midroute-row"' : '') + '>' +
            '<td class="hint small" style="width:38px;text-align:right;">' + (index + 1) + '</td>' +
            '<td><select data-index="' + index + '" data-field="start" aria-label="Run ' + (index + 1) + ' starts at"' + (current.derived ? ' disabled' : '') +
                ' style="max-width:150px;">' + startOptions + '</select></td>' +
            '<td><input class="dep-time" data-index="' + index + '" data-field="time" value="' + escapeHtml(text) + '"' +
                (current.derived ? ' disabled' : '') +
                ' inputmode="numeric" autocomplete="off" spellcheck="false" aria-label="Departure ' + (index + 1) + ' at its From stop"' +
                ' title="The time the bus leaves the From stop; the slot at the route first stop is derived from it"' +
                ' style="width:88px;text-align:center;font-variant-numeric:tabular-nums;"></td>' +
            '<td><select data-index="' + index + '" data-field="end" aria-label="Run ' + (index + 1) + ' ends at"' + (current.derived ? ' disabled' : '') +
                ' style="max-width:150px;">' + endOptions + '</select></td>' +
            '<td style="white-space:nowrap;font-variant-numeric:tabular-nums;" title="Arrival at the To stop, from the route travel time and the typed departure">' + arrivalText + '</td>' +
            '<td style="white-space:nowrap;">' +
                '<button type="button" data-act="insert" data-index="' + index + '" title="Insert a departure below this one">+</button> ' +
                '<button type="button" data-act="duplicate" data-index="' + index + '" title="Duplicate this departure">⧉</button> ' +
                '<button type="button" data-act="remove" data-index="' + index + '" title="Remove this departure">✕</button>' +
            '</td>' +
        '</tr>' + spanNote;
    }).join('');
}

// THE SELECTOR AND THE ACTIVE ROUTE ARE ONE THING (owner, 2026-02-20).
//
// This pane used to hold a private route choice: picking one here changed the table and nothing else,
// and selecting another route anywhere else left the table on the old one. Both halves are the same
// bug — two selections where the app has one. So reading is "the active route wins" (below), and
// writing goes through window.selectRoute — the setter the sidebar, the map popup and the sub-view bar
// already use — so the map and every other view follow this selector instead of ignoring it.
function activeRouteKey(draft) {
    const opKey = state.activeOperatorName;
    const routeKey = state.activeRouteName;
    if (!opKey || !routeKey) return '';
    const key = opKey + '||' + routeKey;
    return draft.routes.some(r => r.opKey === opKey && r.routeKey === routeKey) ? key : '';
}

function selectActiveRoute(key) {
    const parts = String(key || '').split('||');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return false;
    try {
        if (typeof window !== 'undefined' && typeof window.selectRoute === 'function') {
            window.selectRoute(parts[0], parts[1]);
            return true;
        }
    } catch (e) {
        console.error('Selecting the departure route failed:', e);
    }
    return false;
}

// The stands at end stops are NOT a field. They are the gap between the arrival of one run and the
// departure of the next at the same stop, both read from the times the planner typed. Editing a
// departure therefore moves the stand with it; there is no second number to keep in step.
function standsNote(current, choices) {
    if (current.derived || !choices || !choices.usable) return '';
    const groups = new Map();
    const early = [];
    const slots = current.slots || [];
    for (let i = 0; i + 1 < slots.length; i++) {
        const endId = (current.ends && current.ends[i]) || choices.lastId;
        const startId = (current.starts && current.starts[i + 1]) || choices.firstId;
        if (endId !== startId) continue;
        const arrive = timeAtStopOf(slots[i], offsetForStop(choices, endId, 'end'));
        const depart = timeAtStopOf(slots[i + 1], offsetForStop(choices, startId, 'start'));
        if (!Number.isFinite(arrive) || !Number.isFinite(depart)) continue;
        const stand = depart - arrive;
        if (stand < 0) { early.push({ id: endId, stand }); continue; }
        const group = groups.get(endId) || { id: endId, count: 0, min: stand, max: stand };
        group.count += 1;
        group.min = Math.min(group.min, stand);
        group.max = Math.max(group.max, stand);
        groups.set(endId, group);
    }
    if (!groups.size && !early.length) return '';
    const parts = [...groups.values()].map(g => {
        const range = g.min === g.max ? Math.round(g.min) + ' min' : Math.round(g.min) + '–' + Math.round(g.max) + ' min';
        return stopName(g.id) + ': ' + range + ' (×' + g.count + ')';
    });
    const trouble = early.length
        ? ' <b style="color:#842029;">Warning: ' + early.length + ' next departure leaves before the previous run arrives at '
          + early.map(e => stopName(e.id)).filter((v, i, a) => a.indexOf(v) === i).map(escapeHtml).join(', ') + '.</b>'
        : '';
    return '<div class="hint small" style="margin-top:4px;">Stands at end stops, derived from the times above: '
        + (parts.length ? escapeHtml(parts.join(' · ')) : 'none')
        + '. A stand is the gap between one run\'s arrival and the next run\'s departure at that stop; it is not a separate field, so changing a time changes the stand.'
        + trouble + '</div>';
}

function renderDepartures(draft, ui) {
    const key = draft.selectedKey;
    const current = draft.routeState[key];
    const entry = draft.routes.find(r => r.opKey + '||' + r.routeKey === key);
    if (!current || !entry) return '<div class="hint small">Select a route.</div>';
    const legs = legsOf(entry.route);
    const choices = boundaryChoices(entry.route);
    const isDerived = current.derived;
    const dayName = activeDayName();
    const noService = current.noService === true;
    // This day has a schedule of its own, so it can also give it back to the base.
    const ownDay = current.source === 'dayType';
    // A day with no service has nothing to type; the checkbox is the way back to a timetable.
    const locked = isDerived || noService;
    const defaultFrom = choices.startChoices.includes(draft.fromStopId) ? draft.fromStopId : choices.firstId;
    const defaultTo = choices.endChoices.includes(draft.toStopId) ? draft.toStopId : choices.lastId;
    const declared = choices.declared || [];
    const ends = choices.endStopIds || [];
    const usedIds = new Set();
    for (const id of [...(current.starts || []), ...(current.ends || [])]) if (id) usedIds.add(id);
    const unusedDeclared = declared.filter(id => !usedIds.has(id));
    const staleIds = [...usedIds].filter(id => id !== choices.firstId && id !== choices.lastId
        && !declared.includes(id) && !ends.includes(id));
    const warningLines = [];
    for (const id of unusedDeclared) warningLines.push('Boundary ' + stopName(id) + ' is declared, but no run starts or ends there.');
    for (const id of staleIds) warningLines.push('A run uses ' + stopName(id) + ', which is neither an end stop nor a declared starting/ending boundary (it will be dropped to the route\'s own first/last stop on save).');
    const warnings = warningLines.length ? '<div class="hint small" style="color:#8a6d3b;">⚠️ ' + escapeHtml(warningLines.join(' ')) + '</div>' : '';
    const spanOptions = (ids, selected) => ids.map(id => '<option value="' + escapeHtml(id) + '"' + (id === selected ? ' selected' : '') + '>' + escapeHtml(stopName(id)) + '</option>').join('');

    const routeOptions = draft.routes.map(r => {
        const k = r.opKey + '||' + r.routeKey;
        return '<option value="' + escapeHtml(k) + '"' + (k === key ? ' selected' : '') + '>' + escapeHtml(r.label) + '</option>';
    }).join('');

    const legRows = legs.length ? legs.map(leg => {
        return '<div class="hint small">Direction ' + (leg.legIndex + 1) + ': ' +
            escapeHtml(stopName(leg.startId)) + ' → ' + escapeHtml(stopName(leg.endId)) +
            ' <span style="opacity:.7;">(' + leg.stops + ' stops)</span></div>';
    }).join('') : '<div class="hint small">This route has no drivable links yet.</div>';

    const spanControls = choices.usable
        ? '<div class="hint small" style="margin-top:8px;">New and pasted rows start at ' +
          '<select data-field="draft-start" data-index="-1">' + spanOptions(choices.startChoices, defaultFrom) + '</select>' +
          ' and end at <select data-field="draft-end" data-index="-1">' + spanOptions(choices.endChoices, defaultTo) + '</select>' +
          ' — the time you type is the time at that FROM stop.</div>'
        : '<div class="hint small">This route has no drivable stop clock yet, so every run is shown full-route.</div>';
    const startDeclared = choices.startDeclared || [];
    const endDeclared = choices.endDeclared || [];
    const boundaryNote = (startDeclared.length || endDeclared.length || ends.length)
        ? '<div class="hint small">' +
          (ends.length ? 'End stops (usable without a mark): ' + ends.map(stopName).map(escapeHtml).join(', ') + '. ' : '') +
          (startDeclared.length ? 'Starting boundaries (S): ' + startDeclared.map(stopName).map(escapeHtml).join(', ') + '. ' : '') +
          (endDeclared.length ? 'Ending boundaries (E): ' + endDeclared.map(stopName).map(escapeHtml).join(', ') + '. ' : '') +
          'The route first and last stop are always usable too. A boundary is a BLOCK endpoint where a bus enters or leaves service: a generated block runs S → end stops → E, while a full timetable may also start or end a row there.</div>'
        : '<div class="hint small">No starting or ending boundary is marked. Add the S or E mark on the route stop list to let a generated block enter or leave service there; a full timetable may also start or end a row mid-route.</div>';

    const standNote = standsNote(current, choices);
    const derivedBanner = isDerived ? (
        current.spec.dutiesMode === true
            ? ('<div class="hint small" style="border-left:3px solid #6c757d;padding:6px 8px;margin:6px 0;">' +
                'These times come from the <b>duties</b> written in <b>Routes › Shifts</b>: each row is a run of one of them. ' +
                'They are read-only here so the two views cannot disagree — edit the duties to change them.' +
              '</div>')
            : ('<div class="hint small" style="border-left:3px solid #6c757d;padding:6px 8px;margin:6px 0;">' +
            'These times are DERIVED from the ' + escapeHtml(current.spec.mode) + ' service above' +
            (current.spec.mode === 'fleet' ? ' (' + (current.spec.fleetSize || 0) + ' buses on a ' +
                (current.cycleMinutes ? Math.round(current.cycleMinutes) + '-minute cycle' : 'cycle that cannot be derived') + ')' : '') +
            '. They are read-only: editing the expansion of a frequency would silently turn it into a timetable.' +
            ' <button type="button" data-act="make-timetable" style="margin-top:4px;">Edit these ' + current.times.length + ' times as a timetable</button>' +
        '</div>')) : '';

    return `
        <div class="field-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <label class="field-label" for="departureRouteSelect">Route</label>
            <select id="departureRouteSelect" style="min-width:240px;">${routeOptions}</select>
            <span class="hint small">${escapeHtml(current.spec.mode)} · ${escapeHtml(summarySlots(current.slots, current.spec))}</span>
        </div>
        <div class="field-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;background:#f6f7f9;padding:6px 8px;border-radius:6px;margin:4px 0;">
            <label class="field-label">Save for</label>
            <select data-field="save-scope">
                <option value="day" ${draft.saveScope !== 'all' ? 'selected' : ''}>This day only — ${escapeHtml(dayName)}</option>
                <option value="all" ${draft.saveScope === 'all' ? 'selected' : ''}>All days — base schedule</option>
            </select>
            ${draft.saveScope === 'all' ? '' : `<label class="hint small"><input type="checkbox" data-field="no-service" ${noService ? 'checked' : ''}> No service on ${escapeHtml(dayName)}</label>`}
            ${ownDay ? `<button type="button" class="mini-btn" data-act="use-base" title="Delete this day's own schedule; the day uses the base schedule again">↺ Use the base schedule on ${escapeHtml(dayName)}</button>` : ''}
        </div>
        <div class="hint small">
            ${draft.saveScope === 'all'
                ? 'The base schedule is used by every day type that has no schedule of its own.'
                    + (ownDay ? ` <b>${escapeHtml(dayName)} has its own schedule, so it keeps it.</b> Use the base button to give it back.` : '')
                : `These times are saved only for <b>${escapeHtml(dayName)}</b>. Other day types keep their own schedule or the base.`}
        </div>
        ${noService ? `<div class="hint small" style="border-left:3px solid #842029;padding:6px 8px;margin:6px 0;color:#842029;"><b>No service on ${escapeHtml(dayName)}.</b> The route is not planned that day. Untick the box to give it a timetable.</div>` : ''}
        <div class="hint small" style="margin:4px 0 2px;">Times are the slot at the route's first stop; each row's time is the clock at its own From stop.</div>
        ${legRows}
        ${derivedBanner}
        ${standNote}
        ${warnings}
        <table class="dep-table" style="margin-top:6px;">
            <thead><tr><th style="width:38px;">#</th><th>From</th><th>Leaves From</th><th>To</th><th title="When this run reaches its To stop, from the route's own travel time">Arrives</th><th style="width:110px;">Row</th></tr></thead>
            <tbody>${noService
                ? '<tr><td colspan="6" class="hint small">No service on ' + escapeHtml(dayName) + ' — untick the box to show the times again.</td></tr>'
                : renderRows(current, choices)}</tbody>
        </table>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;">
            <button type="button" data-act="add" ${locked ? 'disabled' : ''}>+ Add departure</button>
            <button type="button" data-act="sort" ${locked ? 'disabled' : ''}>Sort</button>
            <button type="button" data-act="toggle-paste" ${locked ? 'disabled' : ''}>Paste times…</button>
            <button type="button" data-act="clear" ${locked ? 'disabled' : ''}>Clear</button>
        </div>
        <div id="departurePasteWrap" style="display:none;margin-top:6px;">
            <div class="hint small">One time per cell, or a list: 07:05, 07:20 07:35 or 0705 0720. Colons are optional in a 3- or 4-digit time.
                Every pasted time is applied with the current From/To of the draft shown below (it does not invent per-row spans).</div>
            <textarea id="departurePaste" rows="3" style="width:100%;font-family:monospace;" placeholder="07:05 07:20 07:35 07:50"></textarea>
            <button type="button" data-act="import">Add these times</button>
        </div>
        <div id="departureStatus" class="hint small" style="margin-top:4px;"></div>
        ${spanControls}
        ${boundaryNote}`;
}

export function openDepartureEditor(preselect = null, options = {}) {
    let host = options.host || null;
    let onCancel = options.onCancel || null;
    let onSaved = options.onSaved || null;
    if (preselect && typeof preselect === 'object' && !preselect.opKey) {
        ({ host = null, onCancel = null, onSaved = null } = preselect);
        preselect = preselect.preselect || null;
    }
    const routes = routeEntries();
    if (!routes.length) {
        if (!editorHostHint(host, 'There are no routes yet. Draw a route on the map first, then give it a departure list.')) {
            alert('There are no routes yet. Draw a route first.');
        }
        return null;
    }
    const initial = preselect
        ? (routes.find(r => r.opKey === preselect.opKey && r.routeKey === preselect.routeKey) || routes[0])
        : (routes.find(r => r.opKey === state.activeOperatorName && r.routeKey === state.activeRouteName) || routes[0]);

    const draft = {
        routes,
        selectedKey: initial.opKey + '||' + initial.routeKey,
        routeState: {},
        fromStopId: null,
        toStopId: null,
        saveScope: 'day'
    };
    for (const entry of routes) {
        const resolved = specFor(entry);
        const times = timesOf(resolved.spec, entry.route);
        const choices = boundaryChoices(entry.route);
        const starts = alignedSpans(times.starts, times.list.length);
        const ends = alignedSpans(times.ends, times.list.length);
        const display = times.list.map((slot, index) => {
            const offset = offsetForStop(choices, starts[index] || choices.firstId, 'start');
            const at = offset == null ? slot : timeAtStopOf(slot, offset);
            return minutesToTime(at);
        });
        draft.routeState[entry.opKey + '||' + entry.routeKey] = {
            spec: resolved.spec,
            source: resolved.source,
            slots: times.list.map(Number),
            times: display,
            starts,
            ends,
            // A precise service written by its duties is read-only here: the timetable is the union of
            // the runs typed in Routes › Shifts, and editing it as a flat list would disagree.
            derived: times.derived || resolved.spec.dutiesMode === true,
            needsCycle: Boolean(times.needsCycle),
            cycleMinutes: times.cycleMinutes,
            // "No service on this day": a weekend route. Its own flag, so an empty table is not read
            // as a timetable someone forgot to type.
            noService: resolved.spec.noService === true,
            edited: false
        };
    }
    const initialChoices = boundaryChoices(initial.route);
    draft.fromStopId = initialChoices.firstId;
    draft.toStopId = initialChoices.lastId;

    const ui = openEditor({
        id: 'departureEditorModal',
        title: '🕑 Departures',
        subtitle: 'One cell per departure. The model checks the timetable; this table only types it.',
        width: '820px',
        host,
        onCancel,
        onSaved,
        draft,
        render: renderDepartures,
        validate: (d) => collectProblems(d),
        onSave: (d) => {
            const dayId = state.activeDayTypeId || 'default';
            const scope = d.saveScope === 'all' ? 'all' : 'day';
            let written = 0;
            for (const entry of d.routes) {
                const key = entry.opKey + '||' + entry.routeKey;
                const current = d.routeState[key];
                if (!current || !current.edited) continue;
                const got = recordsOf(current, entry.route);
                const noService = scope === 'day' && current.noService === true;
                const spec = normalizeService({
                    ...current.spec,
                    mode: 'timetable',
                    noService,
                    departures: noService ? [] : got.records.map(record => record.minute),
                    departureStarts: noService ? [] : got.records.map(record => record.start),
                    departureEnds: noService ? [] : got.records.map(record => record.end)
                });
                delete spec.assumedReturn;
                const existing = entry.route.service && typeof entry.route.service === 'object' && 'base' in entry.route.service
                    ? entry.route.service
                    : null;
                const bare = !existing && entry.route.service && typeof entry.route.service === 'object' ? entry.route.service : null;
                if (scope === 'all') {
                    entry.route.service = existing ? { ...existing, base: spec } : { base: spec, byDayType: {} };
                } else {
                    const byDayType = { ...(existing ? existing.byDayType : {}) };
                    byDayType[dayId] = spec;
                    entry.route.service = { base: (existing ? existing.base : bare) || null, byDayType };
                }
                written += 1;
            }
            if (!written) return null;
            saveWorkspace();
            if (typeof window !== 'undefined' && typeof window.refreshTabViews === 'function') {
                try { window.refreshTabViews(); } catch (e) { /* the shell debounces and owns this */ }
            }
            return null;
        }
    });

    function current() {
        return draft.routeState[draft.selectedKey];
    }

    function routeFor() {
        const entry = draft.routes.find(r => r.opKey + '||' + r.routeKey === draft.selectedKey);
        return entry ? entry.route : null;
    }

    function focusCell(index) {
        const cell = ui.body.querySelector('[data-field="time"][data-index="' + index + '"]');
        if (cell) { try { cell.focus({ preventScroll: false }); } catch (e) { cell.focus(); } }
    }

    function redraw(focusIndex = null) {
        ui.refresh();
        if (focusIndex != null) focusCell(focusIndex);
        refreshStatus();
    }

    function refreshStatus() {
        const line = ui.body.querySelector('#departureStatus');
        const cur = current();
        if (!line || !cur) return;
        const parsed = parseCells(cur.times);
        const parts = [summarySlots(cur.slots, cur.spec)];
        if (parsed.bad.length) parts.push('⚠️ ' + parsed.bad.length + ' cell(s) are not a time');
        if (cur.needsCycle) parts.push('⚠️ a fleet service needs a cycle before its times exist');
        line.textContent = parts.join(' · ');
    }

    ui.body.addEventListener('change', (event) => {
        const target = event.target;
        if (!target) return;
        if (target.dataset && target.dataset.field === 'save-scope') {
            draft.saveScope = target.value === 'all' ? 'all' : 'day';
            redraw();
            return;
        }
        if (target.dataset && target.dataset.field === 'no-service') {
            const cur = current();
            if (!cur) return;
            cur.noService = target.checked;
            cur.edited = true;
            redraw();
            return;
        }
        if (target.id === 'departureRouteSelect') {
            draft.selectedKey = target.value;
            const selected = draft.routes.find(r => r.opKey + '||' + r.routeKey === draft.selectedKey);
            const choices = boundaryChoices(selected.route);
            draft.fromStopId = choices.firstId;
            draft.toStopId = choices.lastId;
            // Write the choice into the app's ONE active route, not into a private copy of it.
            selectActiveRoute(target.value);
            redraw();
            return;
        }
        if (target.dataset && target.dataset.field === 'time') {
            const index = Number(target.dataset.index);
            const cur = current();
            if (!cur || !Number.isFinite(index)) return;
            cur.times[index] = target.value;
            cur.edited = true;
            // Normalise the cell in place — no re-render, so the caret stays where it is.
            const minutes = clockToMinutes(target.value);
            if (Number.isFinite(minutes)) {
                const route = routeFor();
                const choices = boundaryChoices(route);
                const offset = offsetForStop(choices, cur.starts[index] || choices.firstId, 'start');
                const slot = departureSlotOf(minutes, offset == null ? 0 : offset);
                if (slot != null) cur.slots[index] = slot;
                target.value = minutesToTime(minutes);
            }
            refreshStatus();
            return;
        }
        if (target.dataset && (target.dataset.field === 'start' || target.dataset.field === 'end')) {
            const index = Number(target.dataset.index);
            const cur = current();
            const route = routeFor();
            if (!cur || !route) return;
            const choices = boundaryChoices(route);
            const startNow = cur.starts[index] || choices.firstId;
            const endNow = cur.ends[index] || choices.lastId;
            const from = target.dataset.field === 'start' ? target.value : startNow;
            const to = target.dataset.field === 'end' ? target.value : endNow;
            const fromAt = choices.stopIds.indexOf(from);
            const toAt = choices.stopIds.lastIndexOf(to);
            if (Number.isFinite(fromAt) && Number.isFinite(toAt) && toAt <= fromAt) {
                const line = ui.body.querySelector('#departureStatus');
                if (line) line.textContent = '⚠️ ' + stopName(to) + ' is not after ' + stopName(from) + ', so this run cannot end there.';
                redraw();
                return;
            }
            if (target.dataset.field === 'start') cur.starts[index] = target.value === choices.firstId ? null : target.value;
            else cur.ends[index] = target.value === choices.lastId ? null : target.value;
            const offset = offsetForStop(choices, cur.starts[index] || choices.firstId, 'start');
            const at = timeAtStopOf(cur.slots[index], offset == null ? 0 : offset);
            if (Number.isFinite(at)) cur.times[index] = minutesToTime(at);
            cur.edited = true;
            redraw();
            return;
        }
        if (target.dataset && (target.dataset.field === 'draft-start' || target.dataset.field === 'draft-end')) {
            const route = routeFor();
            const choices = boundaryChoices(route);
            if (!choices.usable) return;
            if (target.dataset.field === 'draft-start') draft.fromStopId = target.value;
            else draft.toStopId = target.value;
            const fromAt = choices.stopIds.indexOf(draft.fromStopId);
            const toAt = choices.stopIds.lastIndexOf(draft.toStopId);
            if (Number.isFinite(fromAt) && Number.isFinite(toAt) && toAt <= fromAt) {
                draft.toStopId = choices.lastId;
                const line = ui.body.querySelector('#departureStatus');
                if (line) line.textContent = '⚠️ A new run cannot end at ' + stopName(target.value) + ' when it starts later on the route.';
            }
            redraw();
            return;
        }
    });

    ui.body.addEventListener('input', (event) => {
        const target = event.target;
        if (!target || !target.dataset || target.dataset.field !== 'time') return;
        const cur = current();
        const index = Number(target.dataset.index);
        if (!cur || !Number.isFinite(index)) return;
        cur.times[index] = target.value;
        cur.edited = true;
        // While typing, keep the slot in step when the cell is already a time; a partial entry
        // leaves the last good slot alone and is reported as a bad cell instead.
        const minutes = clockToMinutes(target.value);
        if (Number.isFinite(minutes)) {
            const choices = boundaryChoices(routeFor());
            const offset = offsetForStop(choices, cur.starts[index] || choices.firstId, 'start');
            const slot = departureSlotOf(minutes, offset == null ? 0 : offset);
            if (slot != null) cur.slots[index] = slot;
        }
        refreshStatus();
    });

    ui.body.addEventListener('keydown', (event) => {
        const target = event.target;
        if (!target || !target.dataset || target.dataset.field !== 'time') return;
        const index = Number(target.dataset.index);
        const cur = current();
        if (!cur) return;
        if (event.key === 'Enter') {
            event.preventDefault();
            cur.times.splice(index + 1, 0, cur.times[index] || '');
            cur.slots.splice(index + 1, 0, cur.slots[index]);
            cur.starts.splice(index + 1, 0, cur.starts[index] || null);
            cur.ends.splice(index + 1, 0, cur.ends[index] || null);
            cur.edited = true;
            redraw(index + 1);
            return;
        }
        if (event.key === 'ArrowDown') { event.preventDefault(); focusCell(Math.min(cur.times.length - 1, index + 1)); return; }
        if (event.key === 'ArrowUp') { event.preventDefault(); focusCell(Math.max(0, index - 1)); return; }
    });

    ui.body.addEventListener('click', (event) => {
        const target = event.target.closest('[data-act]');
        if (!target) return;
        const act = target.dataset.act;
        const index = Number(target.dataset.index);
        const cur = current();
        if (!cur) return;

        if (act === 'select-route') return;

        const choices = boundaryChoices(routeFor());

        if (act === 'use-base') {
            // Delete this day's own schedule, not overwrite it: the day falls back to the base, and a
            // later base edit shows here too. An empty wrapper is dropped, so the route reads as one
            // schedule again.
            const entry = draft.routes.find(r => r.opKey + '||' + r.routeKey === draft.selectedKey);
            if (!entry) return;
            const dayId = state.activeDayTypeId || 'default';
            const existing = entry.route.service && typeof entry.route.service === 'object' && 'base' in entry.route.service
                ? entry.route.service
                : null;
            if (existing) {
                const byDayType = { ...(existing.byDayType || {}) };
                delete byDayType[dayId];
                entry.route.service = Object.keys(byDayType).length || existing.base
                    ? { base: existing.base || null, byDayType }
                    : null;
            }
            saveWorkspace();
            if (typeof window !== 'undefined' && typeof window.refreshTabViews === 'function') {
                try { window.refreshTabViews(); } catch (e) { /* the shell debounces and owns this */ }
            }
            // The draft still holds the deleted schedule: reload it from the route's base, so the
            // table shows what the day now runs instead of values that no longer exist.
            const resolved = specFor(entry);
            const times = timesOf(resolved.spec, entry.route);
            const after = boundaryChoices(entry.route);
            cur.spec = resolved.spec;
            cur.source = resolved.source;
            cur.slots = times.list.map(Number);
            cur.starts = alignedSpans(times.starts, times.list.length);
            cur.ends = alignedSpans(times.ends, times.list.length);
            cur.times = times.list.map((slot, i) => {
                const offset = offsetForStop(after, cur.starts[i] || after.firstId, 'start');
                return minutesToTime(offset == null ? slot : timeAtStopOf(slot, offset));
            });
            cur.derived = times.derived || resolved.spec.dutiesMode === true;
            cur.needsCycle = Boolean(times.needsCycle);
            cur.cycleMinutes = times.cycleMinutes;
            cur.noService = resolved.spec.noService === true;
            cur.edited = false;
            redraw();
            return;
        }
        if (act === 'make-timetable') {
            const times = timesOf(cur.spec, routeFor());
            cur.spec = normalizeService({ ...cur.spec, mode: 'timetable', departures: times.list });
            cur.slots = times.list.map(Number);
            cur.starts = times.list.map(() => null);
            cur.ends = times.list.map(() => null);
            cur.times = times.list.map(m => minutesToTime(m));
            cur.derived = false;
            cur.edited = true;
            cur.needsCycle = false;
            redraw();
            return;
        }
        if (act === 'add') {
            const last = cur.slots.length ? Number(cur.slots[cur.slots.length - 1]) : NaN;
            const base = Number.isFinite(last) ? last : Number(cur.spec.span?.[0]) || DEFAULT_FLAT_WINDOW[0];
            const slot = Math.min(24 * 60, base + 10);
            const start = choices.usable && draft.fromStopId !== choices.firstId ? draft.fromStopId : null;
            const end = choices.usable && draft.toStopId !== choices.lastId ? draft.toStopId : null;
            const offset = offsetForStop(choices, start || choices.firstId, 'start');
            cur.slots.push(slot);
            cur.starts.push(start);
            cur.ends.push(end);
            cur.times.push(minutesToTime(timeAtStopOf(slot, offset == null ? 0 : offset)));
            cur.edited = true;
            redraw(cur.times.length - 1);
            return;
        }
        if ((act === 'insert' || act === 'duplicate') && Number.isFinite(index)) {
            cur.times.splice(index + 1, 0, cur.times[index] || '');
            cur.slots.splice(index + 1, 0, cur.slots[index]);
            cur.starts.splice(index + 1, 0, cur.starts[index] || null);
            cur.ends.splice(index + 1, 0, cur.ends[index] || null);
            cur.edited = true;
            redraw(index + 1);
            return;
        }
        if (act === 'remove' && Number.isFinite(index)) {
            cur.times.splice(index, 1);
            cur.slots.splice(index, 1);
            cur.starts.splice(index, 1);
            cur.ends.splice(index, 1);
            cur.edited = true;
            redraw(Math.min(index, cur.times.length - 1));
            return;
        }
        if (act === 'sort') {
            // Sort pairs the slot WITH its From/To, so the three can never slide apart. A cell that
            // is not a time is not silently discarded: it moves to the end and is reported.
            const items = cur.times.map((text, i) => ({
                text,
                slot: Number(cur.slots[i]),
                start: cur.starts[i] || null,
                end: cur.ends[i] || null,
                valid: Number.isFinite(clockToMinutes(text)) && Number.isFinite(Number(cur.slots[i]))
            }));
            const position = (id, last) => {
                const at = last ? choices.stopIds.lastIndexOf(id) : choices.stopIds.indexOf(id);
                return at < 0 ? (last ? Number.MAX_SAFE_INTEGER : 0) : at;
            };
            const valid = items.filter(item => item.valid).sort((a, b) =>
                a.slot - b.slot || position(a.start, false) - position(b.start, false) || position(a.end, true) - position(b.end, true));
            const bad = items.filter(item => !item.valid);
            const ordered = valid.concat(bad);
            cur.slots = ordered.map(item => item.slot);
            cur.starts = ordered.map(item => item.start);
            cur.ends = ordered.map(item => item.end);
            cur.times = ordered.map(item => {
                if (!item.valid) return item.text;
                const offset = offsetForStop(choices, item.start || choices.firstId, 'start');
                return minutesToTime(timeAtStopOf(item.slot, offset == null ? 0 : offset));
            });
            cur.edited = true;
            redraw();
            return;
        }
        if (act === 'clear') {
            cur.times = [];
            cur.slots = [];
            cur.starts = [];
            cur.ends = [];
            cur.edited = true;
            redraw();
            return;
        }
        if (act === 'toggle-paste') {
            const wrap = ui.body.querySelector('#departurePasteWrap');
            if (wrap) wrap.style.display = wrap.style.display === 'none' ? 'block' : 'none';
            return;
        }
        if (act === 'import') {
            const area = ui.body.querySelector('#departurePaste');
            const parsed = parsePasted(area ? area.value : '');
            const start = choices.usable && draft.fromStopId !== choices.firstId ? draft.fromStopId : null;
            const end = choices.usable && draft.toStopId !== choices.lastId ? draft.toStopId : null;
            const offset = offsetForStop(choices, start || choices.firstId, 'start');
            cur.slots = parsed.minutes.map(m => departureSlotOf(m, offset == null ? 0 : offset));
            cur.starts = parsed.minutes.map(() => start);
            cur.ends = parsed.minutes.map(() => end);
            cur.times = parsed.minutes.map((m, i) => minutesToTime(timeAtStopOf(cur.slots[i], offset == null ? 0 : offset)));
            if (parsed.bad.length) {
                for (const b of parsed.bad) {
                    cur.slots.push(NaN);
                    cur.starts.push(start);
                    cur.ends.push(end);
                    cur.times.push(b.text);
                }
            }
            cur.edited = true;
            redraw(cur.times.length ? 0 : null);
            return;
        }
    });

    // THE APP'S ACTIVE ROUTE MOVED — show that route (owner, 2026-02-20: the selector in this table IS
    // the active route, so it cannot keep describing a route the app has left). Called by tabEditors.js
    // when it notices the active route changed while this view is mounted, not on every render: the
    // route this table was OPENED on is still an explicit argument (preselect), and the per-route
    // drafts are untouched, so unsaved times survive the switch.
    ui.followActiveRoute = () => {
        const key = activeRouteKey(draft);
        if (!key || key === draft.selectedKey) return false;
        draft.selectedKey = key;
        const picked = draft.routes.find(r => r.opKey + '||' + r.routeKey === key);
        if (picked) {
            const choices = boundaryChoices(picked.route);
            draft.fromStopId = choices.firstId;
            draft.toStopId = choices.lastId;
        }
        redraw();
        return true;
    };

    refreshStatus();
    return ui;
}

// The pane's mount: the service RULES (frequency, span, fleet, dwell) and the departure TABLE, in one
// view, each still its own Save. Two editors because they answer different questions, and neither
// re-implements the other: the rules keep scheduleEditor's validation and the table writes the same
// service object.
export function openServiceView(options = {}) {
    const host = resolveEditorHost(options.host);
    if (!host) return null;
    host.innerHTML = '';
    const rulesHost = document.createElement('div');
    const tableHost = document.createElement('div');
    rulesHost.className = 'service-rules-host';
    tableHost.className = 'service-departures-host';
    host.appendChild(rulesHost);
    host.appendChild(tableHost);
    const remount = () => openServiceView(options);
    const rules = openScheduleEditor(options.preselect || null, { host: rulesHost, onCancel: remount, onSaved: remount });
    const table = openDepartureEditor(options.preselect || null, { host: tableHost, onCancel: remount, onSaved: remount });
    return {
        overlay: host,
        // One view means one answer: both halves must move to the active route together, or the rules
        // panel and the table below it would describe different routes.
        refresh() {
            try { rules?.refresh?.(); } catch (e) { console.error('The service rules did not repaint:', e); }
            try { table?.refresh?.(); } catch (e) { console.error('The departure table did not repaint:', e); }
        },
        followActiveRoute() {
            let moved = false;
            try { moved = Boolean(rules?.followActiveRoute?.()) || moved; } catch (e) { console.error(e); }
            try { moved = Boolean(table?.followActiveRoute?.()) || moved; } catch (e) { console.error(e); }
            return moved;
        },
        close() {
            try { rules?.close?.(); } catch (e) { /* already gone */ }
            try { table?.close?.(); } catch (e) { /* already gone */ }
        }
    };
}
