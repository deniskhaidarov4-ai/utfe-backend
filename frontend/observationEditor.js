// observationEditor.js — the department's observed loads, entered and edited.
//
// 2.4.4a. The route-insights panel already prints the model's projection (capacity, head count per
// departure, the 1-5 level). This modal is where the department's own count of the SAME bus goes, so
// the two can later be compared (2.4.4's level agreement) instead of the projection being the only
// number in the room.
//
// WHAT IT EDITS, AND WHAT IT REFUSES. One row per observation: leg, stop, departure, level 1..5 or
// `5+`, and optionally the boardings/alightings that were counted. Every row is checked against the
// route itself before it can be saved (observations.validateObservation): a departure the route's
// service does not produce, or a stop that is not on that leg, is REFUSED with the reason on screen.
// A row that silently disagreed with the timetable would later read as evidence against the model,
// which is worse than having no observation at all.
//
// CANCEL IS FREE, DELETE IS NOT FINAL. The modal edits a DRAFT (editorShell's copy-then-commit rule),
// so Cancel leaves `state.observations` untouched and Delete only drops the row from the draft until
// Save. That is the only reading of "Cancel changes nothing" that also allows deleting a mistake.
//
// MODAL, NOT A PANEL. Editors stay modals (project rule), so this is opened from the route-insights
// panel and never rendered inline there.
//
// NO MODEL WIRING. Nothing here writes into the allocation, the demand model or the level
// projection: the table is inert data with a good home, which is what keeps 2.4.4a arithmetic-neutral.

import { state } from './state.js';
import { openEditor } from './editorShell.js';
import { escapeHtml } from './utils.js';
import { saveWorkspace } from './persistence.js';
import { resolveService } from './operatingModel.js';
import { buildRouteProfile } from './routeProfile.js';
import { routeDwell } from './stopDwell.js';
import { expandDepartures } from './serviceSchedule.js';
import { minutesToTime, timeToMinutes } from './demandProfiles.js';
import { LEVEL_MIN, LEVEL_MAX, PASS_UP_LABEL } from './demandLevels.js';
import {
    listObservations, coverage, routeLegs, validateObservation, persistObservation,
    observationKey
} from './observations.js';

function stopName(stopId) {
    if (!stopId) return '?';
    return (state.stopDatabase && state.stopDatabase[stopId] && state.stopDatabase[stopId].name) || stopId;
}

function plural(n, one, many) { return `${n} ${n === 1 ? one : many}`; }

// The route the panel is showing, with everything a row has to be checked against: its legs, its
// resolved service and — for a fleet-derived service — the cycle that turns a bus count into a
// departure list. `departures` is the SAME expansion validateObservation uses, so the modal cannot
// offer a time the check would then refuse.
function routeContext(selection = {}) {
    const opKey = selection.opKey || state.activeOperatorName;
    const routeKey = selection.routeKey || state.activeRouteName;
    const route = (opKey && routeKey && state.operators && state.operators[opKey]
        && state.operators[opKey].routes && state.operators[opKey].routes[routeKey]) || null;
    if (!route) return null;

    const legs = routeLegs(route);
    const { spec } = resolveService(route, state.activeDayTypeId);
    let cycleMinutes;
    if (spec && spec.mode === 'fleet') {
        try {
            const profile = buildRouteProfile(route);
            cycleMinutes = profile.path.totalMinutes + routeDwell(route).totalMinutes;
        } catch (e) {
            cycleMinutes = undefined;   // the refusal says the cycle is missing, which is the truth
        }
    }
    const departures = spec ? expandDepartures(spec, { cycleMinutes }).out : [];
    return { opKey, routeKey, route, spec, legs, departures, cycleMinutes };
}

// The coverage line, computed over the table AS IT WOULD BE after Save: the route being edited is
// replaced by the draft rows, every other route is left exactly as it is. Reading it off
// state.observations instead would make the number ignore the row just added.
function prospectiveObservations(draft, context) {
    const next = { ...(state.observations || {}) };
    for (const row of listObservations(next, { opKey: context.opKey, routeKey: context.routeKey })) {
        delete next[row.key];
    }
    for (const row of draft.rows) {
        const persisted = persistObservation(row);
        if (!persisted) continue;
        next[observationKey({ ...row, opKey: context.opKey, routeKey: context.routeKey })] = persisted;
    }
    return next;
}

function coverageLine(draft, context) {
    const cov = coverage(prospectiveObservations(draft, context));
    return `${plural(cov.count, 'observation', 'observations')} across ${plural(cov.routes.length, 'route', 'routes')}`;
}

function levelValue(row) {
    return row.passUp ? PASS_UP_LABEL : (row.level == null ? '' : String(row.level));
}

function clockValue(minutes) {
    const n = Number(minutes);
    return Number.isFinite(n) ? minutesToTime(n) : '';
}

function renderRows(draft, context) {
    if (!draft.rows.length) {
        return `<tr><td colspan="7" class="hint">No observations for this route yet. “＋ Add observation” starts one;
            nothing is saved until you press Save.</td></tr>`;
    }
    return draft.rows.map((row, i) => {
        const leg = context.legs.find(l => l.legIndex === row.legIndex) || context.legs[0] || { stops: [] };
        const legOptions = context.legs.map(l =>
            `<option value="${l.legIndex}" ${l.legIndex === row.legIndex ? 'selected' : ''}>Leg ${l.legIndex + 1}</option>`).join('');
        const stopOptions = leg.stops.map(id =>
            `<option value="${escapeHtml(id)}" ${id === row.stopId ? 'selected' : ''}>${escapeHtml(stopName(id))}</option>`).join('');
        const levels = [];
        for (let l = LEVEL_MIN; l <= LEVEL_MAX; l++) levels.push(String(l));
        levels.push(PASS_UP_LABEL);
        const levelOptions = levels.map(l =>
            `<option value="${l}" ${l === levelValue(row) ? 'selected' : ''}>${l}</option>`).join('');
        return `<tr>
            <td><select data-field="legIndex" data-index="${i}" style="width:84px;">${legOptions}</select></td>
            <td><select data-field="stopId" data-index="${i}" style="max-width:190px;">${stopOptions}</select></td>
            <td><input type="time" step="60" value="${clockValue(row.departureMin)}" data-field="departureMin" data-index="${i}" style="width:104px;"></td>
            <td><select data-field="level" data-index="${i}" style="width:64px;" title="1–5 as the department records it; 5+ means people were left at the stop">${levelOptions}</select></td>
            <td><input type="number" min="0" step="1" value="${row.boardings == null ? '' : row.boardings}" placeholder="—" data-field="boardings" data-index="${i}" style="width:74px;"></td>
            <td><input type="number" min="0" step="1" value="${row.alightings == null ? '' : row.alightings}" placeholder="—" data-field="alightings" data-index="${i}" style="width:74px;"></td>
            <td><button class="mini-btn danger" data-act="delete-row" data-index="${i}" title="Remove this observation from the draft">✕</button></td>
        </tr>`;
    }).join('');
}

function renderObservations(draft, context) {
    const noService = !context.departures.length;
    const refusal = draft.refusal
        ? `<div class="hint small" style="color:#842029;background:#f8d7da;border:1px solid #f5c2c7;border-radius:5px;padding:4px 6px;margin:4px 0;">
               ⚠️ ${escapeHtml(draft.refusal)}
           </div>`
        : '';
    const serviceHint = noService
        ? `<div class="hint small" style="color:#842029;">This route has no departures on the active day type, so there is
               nothing to observe yet. Describe its service in 🕐 Route service first — a count at a bus this route does
               not run would be a disagreement with the timetable, not with the model.</div>`
        : `<div class="hint small">Departures offered are the ones this route's service actually produces
               (${plural(context.departures.length, 'departure', 'departures')}${context.spec ? `, ${escapeHtml(context.spec.mode)}` : ''}).</div>`;

    return `
    <div class="hint small" style="margin:0 0 6px;">
        <b>${escapeHtml(coverageLine(draft, context))}</b> · route ${escapeHtml(context.routeKey)}
        <span class="pattern-badge dim" title="These are the department's own counts. Nothing in the demand model reads them yet.">observed</span>
    </div>
    <table class="block-table">
        <thead><tr>
            <th title="Which leg of the route the bus was on">Leg</th>
            <th>Stop</th>
            <th title="The departure time this bus left the route's first stop">Departure</th>
            <th title="The department's 1–5 scale; 5+ means people were left at the stop">Level</th>
            <th title="Optional: passengers counted getting on at this stop">Boardings</th>
            <th title="Optional: passengers counted getting off at this stop">Alightings</th>
            <th></th>
        </tr></thead>
        <tbody>${renderRows(draft, context)}</tbody>
    </table>
    <div class="editor-btn-row">
        <button class="mini-btn" data-act="add-row" ${noService ? 'disabled style="opacity:0.5;"' : ''}>＋ Add observation</button>
    </div>
    ${refusal}
    ${serviceHint}
    <div class="hint small">
        <b>5+</b> is not a level: it means the bus was full and people were left at the stop, so it is stored as
        “left behind” with no level at all. Boardings and alightings are optional — leave them empty when they were
        not counted; empty is not zero.
    </div>`;
}

/**
 * Open the observed-loads editor for the route the route-insights panel is showing.
 *
 *     openObservationEditor()
 *     openObservationEditor({ departureMin: 435, legIndex: 0, stopId: 'stop_12' })   // preset the new row
 *
 * Returns the editor handle (`{ close, refresh, body, overlay, draft, addRow, deleteRow, problems,
 * commit, context }`) or null when no route is active. `addRow`/`commit` are the same code the
 * buttons run, so a check can exercise the refusals without simulating typing.
 */
export function openObservationEditor(options = {}) {
    const context = routeContext(options);
    if (!context) {
        alert('Open a route first: observations are recorded per route.');
        return null;
    }

    const firstDeparture = context.departures.length ? context.departures[0] : 0;
    const presetDeparture = Number.isFinite(Number(options.departureMin)) && context.departures.includes(Number(options.departureMin))
        ? Number(options.departureMin)
        : firstDeparture;
    const presetLeg = context.legs.find(l => l.legIndex === Number(options.legIndex)) || context.legs[0] || null;
    const presetStop = presetLeg && presetLeg.stops.includes(options.stopId) ? options.stopId
        : (presetLeg && presetLeg.stops.length ? presetLeg.stops[0] : '');

    const draft = {
        rows: listObservations(state.observations, { opKey: context.opKey, routeKey: context.routeKey })
            .map(row => ({
                legIndex: row.legIndex,
                stopId: row.stopId,
                departureMin: row.departureMin,
                level: row.level,
                passUp: row.passUp,
                boardings: row.boardings,
                alightings: row.alightings
            })),
        refusal: ''
    };

    function rowContext(row) {
        return {
            route: context.route,
            service: context.spec,
            cycleMinutes: context.cycleMinutes,
            stopName: stopName(row && row.stopId)
        };
    }

    // The draft row carries only what the planner can change; the identity (operator + route) comes
    // from the panel this modal was opened on. One place merges them, so every path validates the
    // same row.
    function validateRow(row) {
        return validateObservation({ ...row, opKey: context.opKey, routeKey: context.routeKey }, rowContext(row));
    }

    // One list of problems, shared by the banner (editorShell's validate) and by Save, so the button
    // being enabled and the save succeeding can never disagree.
    function problems() {
        const out = [];
        draft.rows.forEach((row, i) => {
            const checked = validateRow(row);
            if (!checked.ok) out.push(`Observation ${i + 1}: ${checked.reason}`);
        });
        return out;
    }

    const ui = openEditor({
        id: 'observationEditorModal',
        title: '📝 Observed loads',
        subtitle: 'The counts the department made on the street, per departure and stop. Nothing in the model reads them yet.',
        width: '900px',
        draft,
        render: () => renderObservations(draft, context),
        validate: () => problems(),
        onSave: () => commit(),
        saveLabel: 'Save observations'
    });

    // The draft is the single source of truth; every path (button or API) goes through these.
    function addRow(candidate = {}) {
        // A candidate that NAMES a leg or a stop is taken at its word and checked, never quietly
        // swapped for a legal one: substituting the first stop would save a count against a stop the
        // planner did not choose. Only a missing value is filled from the route's defaults.
        const wantedLeg = (candidate.legIndex === undefined || candidate.legIndex === null || candidate.legIndex === '')
            ? 0 : Number(candidate.legIndex);
        const leg = context.legs.find(l => l.legIndex === wantedLeg) || { legIndex: wantedLeg, stops: [] };
        const wantedStop = (candidate.stopId === undefined || candidate.stopId === null || candidate.stopId === '')
            ? (leg.stops[0] || '') : candidate.stopId;
        const row = {
            legIndex: leg.legIndex,
            stopId: wantedStop,
            departureMin: candidate.departureMin === undefined ? presetDeparture : candidate.departureMin,
            level: candidate.level === undefined ? LEVEL_MIN : candidate.level,
            passUp: candidate.passUp === true,
            boardings: candidate.boardings,
            alightings: candidate.alightings
        };
        const checked = validateRow(row);
        if (!checked.ok) {
            draft.refusal = checked.reason;
            if (ui) ui.refresh();
            return { ok: false, reason: checked.reason };
        }
        draft.refusal = '';
        draft.rows.push({
            legIndex: checked.value.legIndex,
            stopId: checked.value.stopId,
            departureMin: checked.value.departureMin,
            level: checked.value.level,
            passUp: checked.value.passUp,
            boardings: checked.value.boardings,
            alightings: checked.value.alightings
        });
        if (ui) ui.refresh();
        return { ok: true, key: checked.value.key, row: draft.rows[draft.rows.length - 1] };
    }

    function deleteRow(index) {
        const i = Number(index);
        if (!Number.isInteger(i) || i < 0 || i >= draft.rows.length) return false;
        draft.rows.splice(i, 1);
        if (ui) ui.refresh();
        return true;
    }

    // Save = commit the draft through the store. The route's rows are REPLACED as a set (so a deleted
    // row really disappears) and every other route's observations are left untouched.
    function commit() {
        const list = problems();
        if (list.length) return list[0];
        const next = { ...(state.observations || {}) };
        for (const row of listObservations(next, { opKey: context.opKey, routeKey: context.routeKey })) {
            delete next[row.key];
        }
        for (const row of draft.rows) {
            const checked = validateRow(row);
            if (!checked.ok) return checked.reason;
            next[checked.value.key] = persistObservation(checked.value);
        }
        state.observations = next;
        saveWorkspace();
        try { if (typeof options.onSaved === 'function') options.onSaved(); } catch (e) { console.error('Observed loads saved, but the view did not refresh:', e); }
        return null;
    }

    ui.body.addEventListener('click', (event) => {
        const target = event.target.closest('[data-act]');
        if (!target) return;
        if (target.dataset.act === 'add-row') addRow({ legIndex: 0, departureMin: presetDeparture, level: LEVEL_MIN });
        else if (target.dataset.act === 'delete-row') deleteRow(Number(target.dataset.index));
    });

    // `input` AND `change`: a time field fires change on commit, a number field fires input per key.
    // Both write the draft and re-render, which is what keeps the banner (and Save) live.
    const editRow = (event) => {
        const field = event.target.dataset.field;
        if (!field) return;
        const row = draft.rows[Number(event.target.dataset.index)];
        if (!row) return;
        const value = event.target.value;
        if (field === 'legIndex') {
            row.legIndex = Number(value);
            const leg = context.legs.find(l => l.legIndex === row.legIndex);
            if (leg && !leg.stops.includes(row.stopId)) row.stopId = leg.stops[0] || '';
        } else if (field === 'stopId') {
            row.stopId = value;
        } else if (field === 'departureMin') {
            const minutes = timeToMinutes(value);
            row.departureMin = Number.isFinite(minutes) ? Math.round(minutes) : null;
        } else if (field === 'level') {
            if (value === PASS_UP_LABEL) { row.passUp = true; row.level = null; }
            else { row.passUp = false; row.level = Number(value); }
        } else if (field === 'boardings' || field === 'alightings') {
            if (value === '') delete row[field];
            else row[field] = Number(value);
        }
        ui.refresh();
    };
    ui.body.addEventListener('input', editRow);
    ui.body.addEventListener('change', editRow);

    return { ...ui, draft, context, addRow, deleteRow, problems, commit, coverageLine: () => coverageLine(draft, context) };
}

// Console access, for a one-line check on a real workspace:
//   window.openObservationEditor()
if (typeof window !== 'undefined') {
    window.openObservationEditor = openObservationEditor;
}
