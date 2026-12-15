// vehicleEditor.js — the fleet: what each vehicle seats and what it carries.
//
// The department describes a vehicle by SEATS and a CAPACITY it plans to (owner,
// 2026-02-19). Standing room is derived, never typed and never stored, because a stored
// derivation eventually disagrees with its source.
//
// The 3-passengers-per-square-metre figure appears here as a TOOLTIP plus a small
// "estimate from floor area" helper. The helper is a calculator: it produces a number to
// type into the Capacity field and stores nothing. That keeps the department's own estimate
// authoritative while still helping someone who only knows the floor area.
//
// Capacity is what makes the load scale mean anything: with seats 30 / capacity 66, level 4
// starts above 30 and level 5 above 48 (D14). A vehicle whose capacity is missing can never
// show a load above level 3, which is why validation refuses it rather than silently
// treating it as seats-only.

import { state } from './state.js';
import { normalizeVehicle, validateVehicle, normalizeOperatingModel } from './operatingModel.js';
import { vehicleCapacities, estimateCapacity, ESTIMATE_PAX_PER_M2, ESTIMATE_NOTE, levelBands } from './demandLevels.js';
import { openEditor } from './editorShell.js';
import { escapeHtml } from './utils.js';
import { saveWorkspace } from './persistence.js';

function clone(value) { return JSON.parse(JSON.stringify(value)); }

function blankVehicle(index) {
    return normalizeVehicle({ id: `veh_${Date.now().toString(36)}_${index}`, name: `Vehicle ${index}` }, `veh_${index}`);
}

export function openVehicleEditor(options = {}) {
    const draft = { vehicles: clone(state.vehicleLibrary || []), estimates: {} };

    const ui = openEditor({
        id: 'vehicleEditorModal',
        title: '🚌 Vehicles',
        subtitle: `Seats and the capacity you plan to. ${ESTIMATE_NOTE}`,
        width: '820px',
        // Inline mounting for the Vehicles tab: the SAME editor, same validation and Save, so the
        // tab and the modal cannot drift apart.
        host: options.host || null,
        onSaved: options.onSaved || null,
        draft,
        render: renderVehicles,
        validate: (d) => {
            const problems = [];
            const seen = new Set();
            for (const v of d.vehicles) {
                if (seen.has(v.id)) problems.push(`Two vehicles share the id ${v.id}`);
                seen.add(v.id);
                for (const err of validateVehicle(v).errors) problems.push(`${v.name || v.id}: ${err}`);
            }
            return problems;
        },
        onSave: (d) => {
            const model = normalizeOperatingModel({
                patterns: state.patterns,
                defaultPatternId: state.defaultPatternId,
                dayTypes: state.dayTypes,
                activeDayTypeId: state.activeDayTypeId,
                vehicleLibrary: d.vehicles
            });
            state.vehicleLibrary = model.vehicleLibrary;
            saveWorkspace();
            return null;
        }
    });

    ui.body.addEventListener('click', (event) => {
        const target = event.target.closest('[data-act]');
        if (!target) return;
        const act = target.dataset.act;
        if (act === 'add-vehicle') {
            draft.vehicles.push(blankVehicle(draft.vehicles.length + 1));
            ui.refresh();
        } else if (act === 'remove-vehicle') {
            const v = draft.vehicles[Number(target.dataset.index)];
            if (!v) return;
            if (!confirm(`Remove "${v.name}"?`)) return;
            draft.vehicles.splice(Number(target.dataset.index), 1);
            ui.refresh();
        } else if (act === 'estimate') {
            // Calculator only: suggests a capacity from a floor area, stores nothing.
            const index = Number(target.dataset.index);
            const v = draft.vehicles[index];
            const area = Number(draft.estimates[v.id]);
            if (!(area > 0)) {
                alert('Enter a floor area in square metres first.');
                return;
            }
            const est = estimateCapacity(v.seated, area);
            draft.vehicles[index] = { ...v, capacity: est.capacity };
            alert(`With ${v.seated} seats and ${area} m² of free floor, that is about ${est.standing} standing ` +
                  `passengers at ${ESTIMATE_PAX_PER_M2}/m², so a capacity of ${est.capacity}.`);
            ui.refresh();
        }
    });

    ui.body.addEventListener('input', (event) => {
        const field = event.target.dataset.field;
        if (!field) return;
        const index = Number(event.target.dataset.index);
        const v = draft.vehicles[index];
        if (!v) return;
        if (field === 'estimate-area') {
            draft.estimates[v.id] = event.target.value;
            return;
        }
        if (field === 'seated' || field === 'capacity') {
            v[field] = Math.max(0, Math.floor(Number(event.target.value) || 0));
            ui.refresh();
        } else if (field === 'name' || field === 'note') {
            v[field] = event.target.value;
        }
    });

    return ui;
}

function renderVehicles(draft) {
    const rows = draft.vehicles.map((v, i) => {
        const caps = vehicleCapacities(v);
        const bands = levelBands(v);
        const unknown = v.capacity <= 0;
        return `
        <tr class="${unknown ? 'row-warn' : ''}">
            <td><input type="text" value="${escapeHtml(v.name)}" data-field="name" data-index="${i}" style="width:120px;"></td>
            <td><input type="number" min="0" step="1" value="${v.seated}" data-field="seated" data-index="${i}" style="width:70px;"></td>
            <td>
                <input type="number" min="0" step="1" value="${v.capacity}" data-field="capacity" data-index="${i}"
                       style="width:80px;" title="${escapeHtml(ESTIMATE_NOTE)}">
            </td>
            <td>${unknown ? '<span class="bad">not set</span>' : caps.standing}</td>
            <td>${unknown ? '—' : `${caps.total}`}</td>
            <td class="hint small">${unknown
                ? 'no capacity set'
                : bands.map(b => `${b.level} to ${Math.round(b.max)}`).join(' · ')}</td>
            <td>
                <input type="number" min="0" step="0.5" value="${draft.estimates[v.id] || ''}" placeholder="m²"
                       data-field="estimate-area" data-index="${i}" style="width:60px;"
                       title="${escapeHtml(ESTIMATE_NOTE)}">
                <button class="mini-btn" data-act="estimate" data-index="${i}" title="${escapeHtml(ESTIMATE_NOTE)}">=</button>
            </td>
            <td><button class="mini-btn danger" data-act="remove-vehicle" data-index="${i}">✕</button></td>
        </tr>`;
    }).join('');

    return `
    <table class="block-table">
        <thead><tr>
            <th>Name</th><th>Seats</th><th>Capacity</th><th>Standing</th><th>Total</th>
            <th>Load scale</th><th title="${escapeHtml(ESTIMATE_NOTE)}">Floor area → capacity</th><th></th>
        </tr></thead>
        <tbody>${rows || '<tr><td colspan="8" class="hint">No vehicles yet. Routes cannot be given a frequency until there is something to run.</td></tr>'}</tbody>
    </table>
    <div class="editor-btn-row">
        <button class="mini-btn" data-act="add-vehicle">＋ Add vehicle</button>
    </div>
    <div class="hint small">
        <b>Capacity</b> is the total number of passengers you plan to carry, seated plus standing.
        Standing room is worked out as capacity − seats, so the two can never disagree.
        ${escapeHtml(ESTIMATE_NOTE)} The <b>=</b> button is a calculator only: it suggests a capacity and stores nothing.
    </div>
    <div class="hint small">
        The department's load scale uses these numbers: level 3 ends at the seat count, level 4 at seats
        plus half the standing room, level 5 at full capacity. “5+” is not a level — it means people were
        left behind, and it comes from demand, not from the vehicle.
    </div>`;
}
