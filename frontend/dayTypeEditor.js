// dayTypeEditor.js — what a day IS: which categories run, and which pattern each uses.
//
// Owner, 2026-02-19: "Day types only indicate which categories of POIs are active or which
// trip-generation pattern is active for them ... One of them must be available to be set as
// default", and "we should have selectors of each category ... that let us edit what pattern
// we assign to, let's say, sunday. And we shall be able to put sunday and use all patterns
// used as sundays across the categories."
//
// So this editor is a grid of switches and references — nothing else. It deliberately holds
// no blocks and no weights: a day type cannot overwrite tuned numbers, structurally.
//
// Two conveniences fall straight out of that sentence:
//   * "use all patterns used as Sunday across the categories" — the copy action, one click
//     instead of eight.
//   * a day-level default pattern, so "every category I have not listed uses the Sunday
//     pattern" is also one setting.

import { state, POI_CATEGORIES } from './state.js';
import { POI_CATEGORY_LABELS } from './poiCategories.js';
import {
    defaultDayType, normalizeDayType, normalizeOperatingModel, resolvePatternFor, DEFAULT_PATTERN_ID
} from './operatingModel.js';
import { openEditor } from './editorShell.js';
import { escapeHtml } from './utils.js';
import { saveWorkspace } from './persistence.js';

function clone(value) { return JSON.parse(JSON.stringify(value)); }

// `host` mounts the editor inside a view (Demand distribution · Days) instead of an overlay.
// `onCancel`/`onSaved` let that view re-mount itself from state after a revert or a save.
export function openDayTypeEditor(host = null, { onCancel = null, onSaved = null } = {}) {
    const draft = {
        patterns: clone(state.patterns || []),
        defaultPatternId: state.defaultPatternId || DEFAULT_PATTERN_ID,
        dayTypes: clone(state.dayTypes && state.dayTypes.length ? state.dayTypes : [defaultDayType()]),
        activeDayTypeId: state.activeDayTypeId,
        selectedDayTypeId: state.activeDayTypeId || (state.dayTypes?.[0]?.id),
        copySourceId: ''
    };
    if (!draft.dayTypes.some(d => d.id === draft.selectedDayTypeId)) {
        draft.selectedDayTypeId = draft.dayTypes[0].id;
    }

    const ui = openEditor({
        id: 'dayTypeEditorModal',
        title: '📅 Days',
        subtitle: 'Which categories run on a day, and which timing pattern each of them uses.',
        width: '900px',
        host: typeof host === 'object' && host && host.nodeType === 1 ? host : (typeof host === 'string' ? host : null),
        onCancel,
        onSaved,
        draft,
        render: renderDayTypes,
        validate: (d) => {
            const problems = [];
            if (!d.dayTypes.length) problems.push('A workspace needs at least one day type.');
            const seen = new Set();
            for (const dt of d.dayTypes) {
                if (!dt.name || !dt.name.trim()) problems.push('Every day needs a name.');
                if (seen.has(dt.id)) problems.push(`Two days share the id ${dt.id}`);
                seen.add(dt.id);
                for (const [cat, patternId] of Object.entries(dt.categoryPattern || {})) {
                    if (!d.patterns.some(p => p.id === patternId)) {
                        problems.push(`${dt.name}: the pattern for ${POI_CATEGORY_LABELS[cat]?.label || cat} no longer exists.`);
                    }
                }
            }
            return problems;
        },
        onSave: (d) => {
            const model = normalizeOperatingModel({
                patterns: d.patterns,
                defaultPatternId: d.defaultPatternId,
                dayTypes: d.dayTypes,
                activeDayTypeId: d.activeDayTypeId,
                vehicleLibrary: state.vehicleLibrary
            });
            state.dayTypes = model.dayTypes;
            state.activeDayTypeId = model.activeDayTypeId;
            state.patterns = model.patterns;
            state.defaultPatternId = model.defaultPatternId;
            saveWorkspace();
            return null;
        }
    });

    ui.body.addEventListener('click', (event) => {
        const target = event.target.closest('[data-act]');
        if (!target) return;
        const act = target.dataset.act;

        if (act === 'select-day') {
            draft.selectedDayTypeId = target.dataset.id;
            ui.refresh();
        } else if (act === 'add-day') {
            const name = prompt('Name this day type (for example "Sunday" or "Term-time weekday"):');
            if (!name) return;
            const created = normalizeDayType({ id: `dt_${Date.now().toString(36)}`, name: name.trim() });
            draft.dayTypes.push(created);
            draft.selectedDayTypeId = created.id;
            ui.refresh();
        } else if (act === 'rename-day') {
            const dt = draft.dayTypes.find(d => d.id === draft.selectedDayTypeId);
            const name = prompt('Day name:', dt.name);
            if (!name) return;
            dt.name = name.trim();
            ui.refresh();
        } else if (act === 'duplicate-day') {
            const dt = draft.dayTypes.find(d => d.id === draft.selectedDayTypeId);
            const copy = clone(dt);
            copy.id = `dt_${Date.now().toString(36)}`;
            copy.name = `${dt.name} (copy)`;
            copy.provenance = { source: null, date: null, placeholder: true };
            draft.dayTypes.push(copy);
            draft.selectedDayTypeId = copy.id;
            ui.refresh();
        } else if (act === 'delete-day') {
            if (draft.dayTypes.length <= 1) {
                alert('A workspace needs at least one day type.');
                return;
            }
            const dt = draft.dayTypes.find(d => d.id === draft.selectedDayTypeId);
            if (!confirm(`Delete "${dt.name}"? Its patterns stay in the library.`)) return;
            draft.dayTypes = draft.dayTypes.filter(d => d.id !== draft.selectedDayTypeId);
            if (draft.activeDayTypeId === dt.id) draft.activeDayTypeId = draft.dayTypes[0].id;
            draft.selectedDayTypeId = draft.dayTypes[0].id;
            ui.refresh();
        } else if (act === 'use-active') {
            draft.activeDayTypeId = draft.selectedDayTypeId;
            ui.refresh();
        } else if (act === 'copy-patterns') {
            const source = draft.dayTypes.find(d => d.id === draft.copySourceId);
            const target = draft.dayTypes.find(d => d.id === draft.selectedDayTypeId);
            if (!source || !target || source.id === target.id) {
                alert('Choose a different day to copy from.');
                return;
            }
            // "Use all patterns used as Sunday across the categories" — one action, whole map.
            target.categoryPattern = clone(source.categoryPattern || {});
            target.defaultPatternId = source.defaultPatternId || null;
            ui.refresh();
        } else if (act === 'clear-patterns') {
            const target = draft.dayTypes.find(d => d.id === draft.selectedDayTypeId);
            target.categoryPattern = {};
            target.defaultPatternId = null;
            ui.refresh();
        }
    });

    ui.body.addEventListener('change', (event) => {
        const field = event.target.dataset.field;
        if (!field) return;
        const dt = draft.dayTypes.find(d => d.id === draft.selectedDayTypeId);
        if (!dt) return;

        if (field === 'copy-source') {
            draft.copySourceId = event.target.value;
            return;
        }
        if (field === 'day-default-pattern') {
            dt.defaultPatternId = event.target.value || null;
            ui.refresh();
        } else if (field === 'enabled') {
            dt.categoryEnabled = dt.categoryEnabled || {};
            if (event.target.checked) delete dt.categoryEnabled[event.target.dataset.cat];
            else dt.categoryEnabled[event.target.dataset.cat] = false;
            ui.refresh();
        } else if (field === 'pattern') {
            dt.categoryPattern = dt.categoryPattern || {};
            if (event.target.value) dt.categoryPattern[event.target.dataset.cat] = event.target.value;
            else delete dt.categoryPattern[event.target.dataset.cat];
            ui.refresh();
        } else if (field === 'provenance-source') {
            dt.provenance = dt.provenance || {};
            dt.provenance.source = event.target.value || null;
            // Typing a real source is a claim about provenance, so it clears the placeholder
            // flag. Blanking the source puts the flag back.
            dt.provenance.placeholder = !dt.provenance.source;
        } else if (field === 'provenance-date') {
            dt.provenance = dt.provenance || {};
            dt.provenance.date = event.target.value || null;
        } else if (field === 'provenance-placeholder') {
            dt.provenance = dt.provenance || {};
            dt.provenance.placeholder = event.target.checked;
        }
    });

    return ui;
}

function patternOptions(draft, selectedId, { includeInherit = true } = {}) {
    const parts = includeInherit ? [`<option value="">— inherit —</option>`] : [];
    for (const p of draft.patterns) {
        parts.push(`<option value="${escapeHtml(p.id)}" ${p.id === selectedId ? 'selected' : ''}>${escapeHtml(p.name)}${p.id === draft.defaultPatternId ? ' (default)' : ''}</option>`);
    }
    return parts.join('');
}

function renderDayTypes(draft) {
    const dayList = draft.dayTypes.map(dt => `
        <button class="pattern-row ${dt.id === draft.selectedDayTypeId ? 'active' : ''}" data-act="select-day" data-id="${escapeHtml(dt.id)}">
            <span class="pattern-name">${escapeHtml(dt.name)}</span>
            ${dt.id === draft.activeDayTypeId ? '<span class="pattern-badge">in use</span>' : ''}
            ${dt.provenance && dt.provenance.placeholder ? '<span class="pattern-badge warn">unsourced</span>' : ''}
        </button>`).join('');

    const dt = draft.dayTypes.find(d => d.id === draft.selectedDayTypeId) || draft.dayTypes[0];
    const model = { patterns: draft.patterns, defaultPatternId: draft.defaultPatternId };

    const rows = POI_CATEGORIES.map(cat => {
        const enabled = !(dt.categoryEnabled && dt.categoryEnabled[cat] === false);
        const assigned = dt.categoryPattern && dt.categoryPattern[cat];
        const resolved = resolvePatternFor(model, dt, cat);
        const source = assigned ? 'set here' :
            (resolved.source === 'dayTypeDefault' ? 'from this day’s default' : 'from the workspace default');
        return `
        <tr class="${enabled ? '' : 'row-off'}">
            <td>${POI_CATEGORY_LABELS[cat].emoji} ${escapeHtml(POI_CATEGORY_LABELS[cat].label)}</td>
            <td style="text-align:center;" title="${enabled ? 'Generates trips on this day' : 'Closed on this day: no trips'}">
                <input type="checkbox" data-field="enabled" data-cat="${cat}" ${enabled ? 'checked' : ''}>
            </td>
            <td>
                <select data-field="pattern" data-cat="${cat}" ${enabled ? '' : 'disabled'}>${patternOptions(draft, assigned || '')}</select>
            </td>
            <td class="hint small">${enabled
                ? `${escapeHtml(resolved.pattern ? resolved.pattern.name : '—')} <span class="dim">(${source})</span>`
                : '<b>closed — no trips</b>'}</td>
        </tr>`;
    }).join('');

    const openCount = POI_CATEGORIES.filter(cat => !(dt.categoryEnabled && dt.categoryEnabled[cat] === false)).length;

    const others = draft.dayTypes.filter(d => d.id !== dt.id)
        .map(d => `<option value="${escapeHtml(d.id)}" ${d.id === draft.copySourceId ? 'selected' : ''}>${escapeHtml(d.name)}</option>`).join('');

    return `
    <div class="editor-cols">
        <aside class="editor-col-left">
            <div class="editor-col-title">Days</div>
            <div class="pattern-list">${dayList}</div>
            <div class="editor-btn-row">
                <button class="mini-btn" data-act="add-day" title="New day">＋</button>
                <button class="mini-btn" data-act="rename-day" title="Rename">✏️</button>
                <button class="mini-btn" data-act="duplicate-day" title="Duplicate">📋</button>
                <button class="mini-btn danger" data-act="delete-day" title="Delete">🗑</button>
            </div>
            <button class="mini-btn wide ${dt.id === draft.activeDayTypeId ? 'active' : ''}"
                    data-act="use-active" ${dt.id === draft.activeDayTypeId ? 'disabled' : ''}>
                ${dt.id === draft.activeDayTypeId ? '✅ This is the day in use' : 'Use this day'}
            </button>
            <div class="hint small">The day in use is the one the map and the model describe.</div>
        </aside>

        <section class="editor-col-right">
            <div class="editor-col-title">Which kinds of place generate trips on ${escapeHtml(dt.name)}</div>
            <div class="hint small">
                Untick a kind of place and it produces <b>no trips at all</b> that day — offices and
                education shut on a Sunday is exactly this. It is a property of the DAY, not of the
                timing, so the same pattern can still be used by a day where they are open.
                <b>${openCount} of ${POI_CATEGORIES.length}</b> types generate trips on ${escapeHtml(dt.name)}.
            </div>
            <table class="block-table">
                <thead><tr><th>Kind of place</th><th>Generates trips</th><th>Timing pattern</th><th>What it uses</th></tr></thead>
                <tbody>${rows}</tbody>
            </table>

            <div class="editor-col-title" style="margin-top:12px;">Default pattern for categories not listed</div>
            <select data-field="day-default-pattern" style="width:100%;">
                <option value="" ${!dt.defaultPatternId ? 'selected' : ''}>— use the workspace default —</option>
                ${draft.patterns.map(p => `<option value="${escapeHtml(p.id)}" ${p.id === dt.defaultPatternId ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}
            </select>
            <div class="hint small">Set this to the Sunday pattern and every unlisted category on this day uses Sunday timing.</div>

            <div class="editor-col-title" style="margin-top:12px;">Copy another day’s patterns onto this day</div>
            <div class="editor-btn-row">
                <select data-field="copy-source" style="flex:1;">
                    <option value="">— choose a day —</option>
                    ${others}
                </select>
                <button class="mini-btn" data-act="copy-patterns">Use all of its patterns</button>
                <button class="mini-btn danger" data-act="clear-patterns">Clear this day’s patterns</button>
            </div>

            <div class="editor-col-title" style="margin-top:12px;">Where the numbers came from</div>
            <div class="editor-btn-row">
                <input type="text" placeholder="Source (document, survey, date…)" value="${escapeHtml((dt.provenance && dt.provenance.source) || '')}"
                       data-field="provenance-source" style="flex:2;">
                <input type="text" placeholder="Date" value="${escapeHtml((dt.provenance && dt.provenance.date) || '')}"
                       data-field="provenance-date" style="flex:1;">
                <label class="day-check" title="Tick while these numbers are a guess we invented, not department data">
                    <input type="checkbox" data-field="provenance-placeholder" ${dt.provenance && dt.provenance.placeholder ? 'checked' : ''}>
                    <span>placeholder</span>
                </label>
            </div>
            <div class="hint small">Anything with no source is marked a placeholder, so an invented pattern can never look measured.</div>
        </section>
    </div>`;
}
