// pulseEditor.js — draw a category's day: when its trips happen, in both directions.
//
// The planner's job here is one sentence: "of this category's outgoing trips, this much
// happens between 07:30 and 09:00". They draw that as BLOCKS on a 96-slot grid (AGENTS.md
// §8d D2/D7), and the editor refuses to save until every described direction adds up to
// 100%, naming the shortfall (owner, 2026-02-19).
//
// Three things this editor deliberately does NOT do:
//
//   * It never rescales a profile. A profile that sums to 90% is shown as 90% and refused.
//   * It never invents blocks for a category the planner has not described. An undescribed
//     category inherits the default flat day, and the editor says so in words rather than
//     showing an empty table that looks like "no trips".
//   * It does not touch demand. Patterns are timing only; 2.4.2 is what makes the model
//     read them, and the daily total must not move then either.
//
// Patterns are a shared library, so this editor also answers "which days does this pattern
// reach?" — the `applies to days` selector writes the day-type assignments directly, in the
// same element, because that is the question a planner asks right after drawing a peak.

import { state } from './state.js';
import { POI_CATEGORIES, POI_CATEGORY_LABELS, categoryLabel, DIRECTION_LABELS } from './poiCategories.js';
import {
    SLOT_MINUTES, SLOTS_PER_DAY, PROFILE_DIRECTIONS, DEFAULT_FLAT_WINDOW,
    normalizeBlocks, validateBlocks, blocksToSlots, flatBlocks, minutesToTime,
    resolvePatternBlocks
} from './demandProfiles.js';
import { cellKeyForStop, cellLabel, baselineGridMeta } from './placeCells.js';
import {
    DEFAULT_PATTERN_ID, defaultPattern, defaultDayType, normalizeOperatingModel
} from './operatingModel.js';
import { openEditor, dayStrip } from './editorShell.js';
import { escapeHtml } from './utils.js';
import { saveWorkspace } from './persistence.js';

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function percentText(fraction) {
    const n = Number(fraction) * 100;
    if (!Number.isFinite(n)) return '0';
    // One decimal only when it is needed, so 60 reads as "60" and 12.5 as "12.5".
    return Math.abs(n - Math.round(n)) < 0.05 ? String(Math.round(n)) : n.toFixed(1);
}

// A pattern holds two kinds of timing: the default for every place, and an override for a
// specific place. They are stored in different places but edited identically, so this pair of
// helpers takes the cell key and picks the right container. cellKey === null means "all places".
function profileEntry(draft, patternId, cellKey, category, direction) {
    const pattern = draft.patterns.find(p => p.id === patternId);
    if (!pattern) return null;
    const holder = cellKey
        ? (pattern.cellOverrides && pattern.cellOverrides[cellKey])
        : pattern.profiles;
    const perCat = holder && holder[category];
    if (!perCat) return null;
    return Array.isArray(perCat[direction]) ? perCat[direction] : null;
}

function ensureProfileEntry(draft, patternId, cellKey, category, direction, blocks) {
    const pattern = draft.patterns.find(p => p.id === patternId);
    if (!pattern) return;

    if (cellKey) {
        pattern.cellOverrides = pattern.cellOverrides || {};
        const cell = pattern.cellOverrides[cellKey] || (pattern.cellOverrides[cellKey] = {});
        cell[category] = cell[category] || {};
        if (blocks === null) {
            delete cell[category][direction];
            if (!Object.keys(cell[category]).length) delete cell[category];
            // Do not leave an empty place behind: an override that overrides nothing is noise
            // that makes the pattern look more specific than it is.
            if (!Object.keys(cell).length) delete pattern.cellOverrides[cellKey];
            return;
        }
        cell[category][direction] = blocks;
        return;
    }

    pattern.profiles = pattern.profiles || {};
    pattern.profiles[category] = pattern.profiles[category] || {};
    if (blocks === null) {
        delete pattern.profiles[category][direction];
        if (!Object.keys(pattern.profiles[category]).length) delete pattern.profiles[category];
        return;
    }
    pattern.profiles[category][direction] = blocks;
}

// Every direction that has been DESCRIBED must balance — at every place, and in the pattern's
// own default. Undescribed ones inherit and are not errors: that is inherit-by-default.
function collectProblems(draft) {
    const problems = [];
    const check = (where, holder, patternName) => {
        for (const cat of POI_CATEGORIES) {
            const entry = holder && holder[cat];
            if (!entry) continue;
            for (const dir of PROFILE_DIRECTIONS) {
                if (!Array.isArray(entry[dir])) continue;
                const result = validateBlocks(entry[dir]);
                if (!result.ok) {
                    for (const err of result.errors) {
                        problems.push(`${patternName} · ${where} · ${POI_CATEGORY_LABELS[cat].label} · ` +
                            `${dir === 'out' ? 'outgoing' : 'incoming'}: ${err}`);
                    }
                }
            }
        }
    };
    for (const pattern of draft.patterns) {
        check('all places', pattern.profiles, pattern.name);
        for (const cellKey of Object.keys(pattern.cellOverrides || {})) {
            check(`place ${cellKey}`, pattern.cellOverrides[cellKey], pattern.name);
        }
    }
    return problems;
}

// One entry per PLACE, not per stop: two stops inside the same 200 m cell are the same place as
// far as timing is concerned, so listing both would offer a choice that does not exist. Sorted by
// name so the list can be scanned, and each entry says which routes call there, because a planner
// thinks in routes rather than in stop ids.
function placePickerOptions(draft) {
    const byCell = new Map();
    for (const [id, stop] of Object.entries(state.stopDatabase || {})) {
        const key = cellKeyForStop(id);
        if (!key) continue;
        if (!byCell.has(key)) byCell.set(key, []);
        byCell.get(key).push({ id, name: stop.name || id });
    }
    const routeNames = new Map();
    for (const opKey of Object.keys(state.operators || {})) {
        for (const [routeKey, route] of Object.entries(state.operators[opKey].routes || {})) {
            for (const ref of (route.stopRefs || [])) {
                if (!ref || !ref.id) continue;
                const key = cellKeyForStop(ref.id);
                if (!key) continue;
                if (!routeNames.has(key)) routeNames.set(key, new Set());
                routeNames.get(key).add(routeKey);
            }
        }
    }
    const selected = draft.selectedCellKey;
    const rows = [...byCell.entries()].map(([key, stops]) => {
        const names = [...new Set(stops.map(s => s.name))].sort();
        const routes = [...(routeNames.get(key) || [])].sort();
        const label = names.join(' / ') || key;
        const extra = [];
        if (routes.length) extra.push(routes.join(', '));
        if (stops.length > 1) extra.push(`${stops.length} stops in one cell`);
        if (key === selected) extra.push('already selected');
        return { key, label, text: extra.length ? `${label} — ${extra.join(' · ')}` : label };
    }).sort((a, b) => a.label.localeCompare(b.label));
    return rows.map(row => `<option value="${escapeHtml(row.key)}">${escapeHtml(row.text)}</option>`).join('');
}

// Why the list is empty, in words. An empty dropdown with no explanation is the worst outcome:
// the planner concludes the feature is broken rather than that the grid is still loading.
function placePickerProblem() {
    if (!Object.keys(state.stopDatabase || {}).length) return 'No stops exist yet, so there is no place to list.';
    if (!baselineGridMeta()) return 'The demand grid has not loaded yet, so places cannot be located. Timing for all places still works.';
    return 'No stop falls inside the demand grid, so none can be given its own timing.';
}

function stopNameOf(id) {
    return (state.stopDatabase && state.stopDatabase[id] && state.stopDatabase[id].name) || id || 'Unnamed stop';
}

// `host` mounts the editor inside a view (Demand distribution · Trip timing) instead of an overlay.
export function openPulseEditor(host = null, { onCancel = null, onSaved = null } = {}) {
    const draft = {
        patterns: clone(state.patterns && state.patterns.length ? state.patterns : [defaultPattern()]),
        defaultPatternId: state.defaultPatternId || DEFAULT_PATTERN_ID,
        dayTypes: clone(state.dayTypes && state.dayTypes.length ? state.dayTypes : [defaultDayType()]),
        selectedPatternId: state.defaultPatternId || (state.patterns?.[0]?.id) || DEFAULT_PATTERN_ID,
        selectedCategory: 'office',
        selectedDirection: 'out',
        // null = the pattern's timing for ALL places. A cell key = the timing for that one
        // place, which overrides the pattern there and nowhere else.
        selectedCellKey: null,
        placeQuery: ''
    };
    if (!draft.patterns.some(p => p.id === draft.selectedPatternId)) {
        draft.selectedPatternId = draft.patterns[0].id;
    }

    const ui = openEditor({
        id: 'pulseEditorModal',
        title: '🕗 Trip timing — patterns',
        subtitle: 'When each category&rsquo;s trips happen. A pattern is shared by any number of days.',
        width: '980px',
        host: typeof host === 'object' && host && host.nodeType === 1 ? host : (typeof host === 'string' ? host : null),
        onCancel,
        onSaved,
        draft,
        render: renderEditor,
        validate: collectProblems,
        onSave: (d) => {
            // Commit through the SAME normaliser the load path uses, so an editor can never
            // write a shape that a reload would have to repair.
            const model = normalizeOperatingModel({
                patterns: d.patterns,
                defaultPatternId: d.defaultPatternId,
                dayTypes: d.dayTypes,
                activeDayTypeId: state.activeDayTypeId,
                vehicleLibrary: state.vehicleLibrary
            });
            state.patterns = model.patterns;
            state.defaultPatternId = model.defaultPatternId;
            state.dayTypes = model.dayTypes;
            state.activeDayTypeId = model.activeDayTypeId;
            saveWorkspace();
            return null;
        }
    });

    // Delegated once: refresh() replaces body.innerHTML, so per-row listeners would vanish.
    ui.body.addEventListener('click', (event) => {
        const target = event.target.closest('[data-act]');
        if (!target) return;
        handleClick(draft, target.dataset, ui);
    });
    ui.body.addEventListener('change', (event) => {
        const target = event.target.closest('[data-field]');
        if (!target) return;
        handleChange(draft, target, ui);
    });
    return ui;
}

function handleClick(draft, data, ui) {
    const act = data.act;

    if (act === 'select-pattern') {
        draft.selectedPatternId = data.id;
        ui.refresh();
        return;
    }
    if (act === 'add-place') {
        // No typing: a place is CHOSEN from the stops that exist (owner, 2026-02-19: "Text input
        // field might cause mistakes"). A typed name could be a near-miss of a real stop, and the
        // override would then be filed against a place nobody meant.
        const pick = ui.body.querySelector('[data-field="place-picker"]');
        const key = pick ? pick.value : '';
        if (!key) { ui.refresh(); return; }
        // The picker offers one entry per grid cell, so a cell holding several stops is already
        // presented as one place and cannot be double-counted here.
        const sharing = Object.entries(state.stopDatabase || {})
            .filter(([id]) => cellKeyForStop(id) === key)
            .map(([, stop]) => stop.name || '');
        draft.pickNotice = sharing.length > 1
            ? `${cellLabel(key)} covers ${sharing.join(', ')}, so this timing applies to all of them.`
            : '';
        draft.selectedCellKey = key;
        draft.pickQuery = '';
        ui.refresh();
        return;
    }
    if (act === 'clear-place') {
        const pattern = draft.patterns.find(p => p.id === draft.selectedPatternId);
        if (!pattern || !draft.selectedCellKey) return;
        if (!confirm("Remove this place's own timing? It will go back to the pattern's timing.")) return;
        delete (pattern.cellOverrides || {})[draft.selectedCellKey];
        ui.refresh();
        return;
    }
    if (act === 'start-override') {
        // Copy what the place currently inherits, so starting an override changes nothing until
        // the planner edits it. An empty override would silently mean "no trips here".
        const pattern = draft.patterns.find(p => p.id === draft.selectedPatternId);
        if (!pattern || !draft.selectedCellKey) return;
        const current = resolvePatternBlocks(pattern, draft.selectedCellKey, draft.selectedCategory, draft.selectedDirection).blocks;
        ensureProfileEntry(draft, draft.selectedPatternId, draft.selectedCellKey, draft.selectedCategory, draft.selectedDirection, JSON.parse(JSON.stringify(current)));
        ui.refresh();
        return;
    }
    if (act === 'select-category') {
        draft.selectedCategory = data.id;
        ui.refresh();
        return;
    }
    if (act === 'select-direction') {
        draft.selectedDirection = data.id;
        ui.refresh();
        return;
    }
    if (act === 'add-pattern') {
        const name = prompt('Name this pattern (for example "Weekday commuter"):');
        if (!name) return;
        const id = `pat_${Date.now().toString(36)}`;
        const created = defaultPattern(id, name.trim());
        draft.patterns.push(created);
        draft.selectedPatternId = id;
        ui.refresh();
        return;
    }
    if (act === 'rename-pattern') {
        const pattern = draft.patterns.find(p => p.id === draft.selectedPatternId);
        if (!pattern) return;
        const name = prompt('Pattern name:', pattern.name);
        if (!name) return;
        pattern.name = name.trim();
        ui.refresh();
        return;
    }
    if (act === 'duplicate-pattern') {
        const pattern = draft.patterns.find(p => p.id === draft.selectedPatternId);
        if (!pattern) return;
        const copy = clone(pattern);
        copy.id = `pat_${Date.now().toString(36)}`;
        copy.name = `${pattern.name} (copy)`;
        // A copy is a new, undescribed pattern: carrying "sourced from the department PDF"
        // across would claim a provenance the copy does not have.
        copy.provenance = { source: null, date: null, placeholder: true };
        draft.patterns.push(copy);
        draft.selectedPatternId = copy.id;
        ui.refresh();
        return;
    }
    if (act === 'delete-pattern') {
        if (draft.patterns.length <= 1) {
            alert('A workspace needs at least one pattern.');
            return;
        }
        const inUse = draft.dayTypes.filter(dt => Object.values(dt.categoryPattern || {}).includes(draft.selectedPatternId));
        if (inUse.length) {
            alert(`This pattern is used by ${inUse.map(d => d.name).join(', ')}. Change those days first.`);
            return;
        }
        const pattern = draft.patterns.find(p => p.id === draft.selectedPatternId);
        if (!confirm(`Delete the pattern "${pattern ? pattern.name : ''}"?`)) return;
        draft.patterns = draft.patterns.filter(p => p.id !== draft.selectedPatternId);
        if (draft.defaultPatternId === draft.selectedPatternId) draft.defaultPatternId = draft.patterns[0].id;
        draft.selectedPatternId = draft.patterns[0].id;
        ui.refresh();
        return;
    }
    if (act === 'make-default') {
        draft.defaultPatternId = draft.selectedPatternId;
        ui.refresh();
        return;
    }
    if (act === 'add-block') {
        const blocks = profileEntry(draft, draft.selectedPatternId, draft.selectedCellKey, draft.selectedCategory, draft.selectedDirection);
        const list = blocks ? clone(blocks) : [];
        // Append after the last block, one hour long, at zero share: the planner fills it in.
        // Starting it at a nonzero share would silently rebalance somebody else's block.
        let start = DEFAULT_FLAT_WINDOW[0];
        if (list.length) {
            const last = list.reduce((a, b) => (b.to > a.to ? b : a), list[0]);
            start = last.to;
        }
        const end = Math.min(1440, start + 60);
        if (end <= start) {
            alert('There is no room left in the day. Shorten an existing block first.');
            return;
        }
        list.push({ from: start, to: end, share: 0 });
        ensureProfileEntry(draft, draft.selectedPatternId, draft.selectedCellKey, draft.selectedCategory, draft.selectedDirection, list);
        ui.refresh();
        return;
    }
    if (act === 'flat-day') {
        ensureProfileEntry(draft, draft.selectedPatternId, draft.selectedCellKey, draft.selectedCategory, draft.selectedDirection, flatBlocks());
        ui.refresh();
        return;
    }
    if (act === 'clear-blocks') {
        ensureProfileEntry(draft, draft.selectedPatternId, draft.selectedCellKey, draft.selectedCategory, draft.selectedDirection, null);
        ui.refresh();
        return;
    }
    if (act === 'remove-block') {
        const blocks = profileEntry(draft, draft.selectedPatternId, draft.selectedCellKey, draft.selectedCategory, draft.selectedDirection);
        if (!blocks) return;
        const list = clone(blocks);
        list.splice(Number(data.index), 1);
        ensureProfileEntry(draft, draft.selectedPatternId, draft.selectedCellKey, draft.selectedCategory, draft.selectedDirection, list);
        ui.refresh();
        return;
    }
}

function handleChange(draft, element, ui) {
    const field = element.dataset.field;

    if (field === 'block') {
        const blocks = profileEntry(draft, draft.selectedPatternId, draft.selectedCellKey, draft.selectedCategory, draft.selectedDirection);
        if (!blocks) return;
        const list = clone(blocks);
        const index = Number(element.dataset.index);
        const block = list[index];
        if (!block) return;
        if (element.dataset.prop === 'share') {
            const percent = Number(element.value);
            block.share = Number.isFinite(percent) ? percent / 100 : 0;
        } else {
            const [h, m] = String(element.value).split(':').map(Number);
            if (!Number.isFinite(h)) return;
            block[element.dataset.prop] = h * 60 + (Number.isFinite(m) ? m : 0);
            // Owner, 2026-02-19: "could blocks be automatically arranged chronologically by
            // their starting time?" They are a partition of the clock, so the table order and the
            // model order have to be the same order or the table reads as if blocks could overlap.
            // Re-sorted on COMMIT only (a change event, not per keystroke) so a row cannot jump out
            // from under the pointer while a time is still being picked.
            list.sort((a, b) => a.from - b.from || a.to - b.to);
        }
        ensureProfileEntry(draft, draft.selectedPatternId, draft.selectedCellKey, draft.selectedCategory, draft.selectedDirection, list);
        ui.refresh();
        return;
    }

    if (field === 'place') {
        draft.selectedCellKey = element.value || null;
        ui.refresh();
        return;
    }

    if (field === 'applies-day') {
        const dayType = draft.dayTypes.find(d => d.id === element.dataset.id);
        if (!dayType) return;
        dayType.categoryPattern = dayType.categoryPattern || {};
        if (element.checked) {
            dayType.categoryPattern[draft.selectedCategory] = draft.selectedPatternId;
        } else {
            delete dayType.categoryPattern[draft.selectedCategory];
        }
        ui.refresh();
        return;
    }
}

function renderEditor(draft, refresh) {
    const pattern = draft.patterns.find(p => p.id === draft.selectedPatternId) || draft.patterns[0];
    const blocks = profileEntry(draft, pattern.id, draft.selectedCellKey, draft.selectedCategory, draft.selectedDirection);
    const isDefault = pattern.id === draft.defaultPatternId;
    const normalised = blocks ? normalizeBlocks(blocks) : null;
    // At a place that has no override yet, show what it currently INHERITS rather than an empty
    // grid, so the planner can see what they are about to change.
    const inherited = (draft.selectedCellKey && !blocks)
        ? resolvePatternBlocks(pattern, draft.selectedCellKey, draft.selectedCategory, draft.selectedDirection).blocks
        : null;
    const displayBlocks = blocks || inherited;
    const slots = displayBlocks ? blocksToSlots(displayBlocks) : blocksToSlots(flatBlocks());
    const drawn = Boolean(blocks);
    const total = normalised ? normalised.shareTotal : 1;
    const overrideCells = Object.keys(pattern.cellOverrides || {});

    const patternList = draft.patterns.map(p => `
        <button class="pattern-row ${p.id === pattern.id ? 'active' : ''}" data-act="select-pattern" data-id="${escapeHtml(p.id)}">
            <span class="pattern-name">${escapeHtml(p.name)}</span>
            ${p.id === draft.defaultPatternId ? '<span class="pattern-badge">default</span>' : ''}
            ${p.provenance && p.provenance.placeholder ? '<span class="pattern-badge warn" title="No source recorded">unsourced</span>' : ''}
        </button>`).join('');

    const categoryTabs = POI_CATEGORIES.map(cat => {
        const entry = pattern.profiles && pattern.profiles[cat];
        const described = entry && (Array.isArray(entry.out) || Array.isArray(entry.in));
        return `<button class="cat-tab ${cat === draft.selectedCategory ? 'active' : ''} ${described ? 'described' : ''}"
                    data-act="select-category" data-id="${cat}" title="${described ? 'Has its own timing' : 'Inherits the default flat day'}">
                    ${POI_CATEGORY_LABELS[cat].emoji} ${POI_CATEGORY_LABELS[cat].label}${described ? ' •' : ''}
                </button>`;
    }).join('');

    const directionTabs = PROFILE_DIRECTIONS.map(dir => {
        const has = Array.isArray(blocks_for(pattern, draft.selectedCategory, dir));
        return `<button class="dir-tab ${dir === draft.selectedDirection ? 'active' : ''} ${has ? 'described' : ''}"
                    data-act="select-direction" data-id="${dir}">
                    ${DIRECTION_LABELS[dir].emoji} ${dir === 'out' ? 'Outgoing' : 'Incoming'}${has ? ' •' : ''}
                </button>`;
    }).join('');

    const blockRows = drawn ? blocks.map((b, i) => `
        <tr>
            <td>${i + 1}</td>
            <td><input type="time" step="900" value="${minutesToTime(b.from)}" data-field="block" data-index="${i}" data-prop="from"></td>
            <td><input type="time" step="900" value="${minutesToTime(b.to)}" data-field="block" data-index="${i}" data-prop="to"></td>
            <td><input type="number" min="0" max="100" step="0.5" value="${percentText(b.share)}" data-field="block" data-index="${i}" data-prop="share"> %</td>
            <td><button class="mini-btn danger" data-act="remove-block" data-index="${i}" title="Remove this block">✕</button></td>
        </tr>`).join('') : '';

    const dayChecks = draft.dayTypes.map(dt => {
        const explicit = dt.categoryPattern && dt.categoryPattern[draft.selectedCategory] === pattern.id;
        const inheritsBecauseDefault = !explicit && (dt.defaultPatternId || draft.defaultPatternId) === pattern.id;
        return `<label class="day-check">
            <input type="checkbox" data-field="applies-day" data-id="${escapeHtml(dt.id)}" ${explicit ? 'checked' : ''}>
            <span>${escapeHtml(dt.name)}</span>
            ${inheritsBecauseDefault ? '<span class="pattern-badge dim">by default</span>' : ''}
        </label>`;
    }).join('');

    const totalLine = drawn
        ? `<div class="total-line ${Math.abs(total - 1) > 1e-6 ? 'bad' : 'ok'}">
               ${percentText(total)}% of the ${draft.selectedDirection === 'out' ? 'outgoing' : 'incoming'} day assigned
               ${Math.abs(total - 1) > 1e-6
                    ? `<strong> — ${percentText(1 - total)}% left unallocated</strong>`
                    : ''}
           </div>`
        : `<div class="total-line dim">Not described — this category inherits the default flat day, 07:00–23:00 (6.25% of the day in the peak hour).</div>`;

    return `
    <div class="editor-cols">
        <aside class="editor-col-left">
            <div class="editor-col-title">Patterns</div>
            <div class="pattern-list">${patternList}</div>
            <div class="editor-btn-row">
                <button class="mini-btn" data-act="add-pattern" title="New pattern">＋</button>
                <button class="mini-btn" data-act="rename-pattern" title="Rename">✏️</button>
                <button class="mini-btn" data-act="duplicate-pattern" title="Duplicate">📋</button>
                <button class="mini-btn danger" data-act="delete-pattern" title="Delete">🗑</button>
            </div>
            <button class="mini-btn wide ${isDefault ? 'active' : ''}" data-act="make-default" ${isDefault ? 'disabled' : ''}>
                ${isDefault ? '⭐ This is the default pattern' : '⭐ Make default'}
            </button>
            <div class="hint small">The default pattern is what a category uses when its day says nothing else.</div>
        </aside>

        <section class="editor-col-right">
            <div class="tab-strip">${categoryTabs}</div>
            <div class="tab-strip">${directionTabs}</div>

            <div class="place-bar">
                <label class="field-label">Timing for</label>
                <select data-field="place" style="flex:1;">
                    <option value="" ${!draft.selectedCellKey ? 'selected' : ''}>All places — this pattern's default</option>
                    ${overrideCells.map(key => `<option value="${escapeHtml(key)}" ${key === draft.selectedCellKey ? 'selected' : ''}>${escapeHtml(cellLabel(key))}</option>`).join('')}
                    ${draft.selectedCellKey && !overrideCells.includes(draft.selectedCellKey)
                        ? `<option value="${escapeHtml(draft.selectedCellKey)}" selected>${escapeHtml(cellLabel(draft.selectedCellKey))} (no override yet)</option>`
                        : ''}
                </select>
                ${draft.selectedCellKey ? `<button class="mini-btn danger" data-act="clear-place" title="Drop this place's override">✕</button>` : ''}
            </div>
            <div class="place-bar">
                <label class="field-label">Add a place</label>
                <select data-field="place-picker" style="flex:1;" title="Choose the stop whose timing you want to set">
                    <option value="">— choose a stop —</option>
                    ${placePickerOptions(draft)}
                </select>
                <button class="mini-btn" data-act="add-place" title="Give the chosen place its own timing">＋</button>
                ${placePickerOptions(draft) ? '' : `<span class="hint small">${escapeHtml(placePickerProblem())}</span>`}
            </div>
            ${draft.pickNotice ? `<div class="hint small">${escapeHtml(draft.pickNotice)}</div>` : ''}

            ${draft.selectedCellKey ? `
                <div class="hint small">
                    Overriding <b>${escapeHtml(cellLabel(draft.selectedCellKey))}</b> only. Every other place keeps the pattern&rsquo;s timing.
                    This applies on <b>every day that uses this pattern</b> — the day list at the bottom shows which.
                </div>` : ''}

            ${draft.selectedCellKey && !drawn ? `
                <div class="total-line dim">
                    This place is not overridden yet, so it uses the timing above
                    ${inherited && inherited.length ? '(shown here)' : '(the flat 07:00–23:00 day)'}.
                </div>
                <div class="editor-btn-row">
                    <button class="mini-btn" data-act="start-override">Give this place its own timing</button>
                </div>` : ''}

            <div class="hint small">Outgoing and incoming are separate days: each must add up to 100% on its own.</div>
            <div class="hint small">
                A pattern is WHEN trips happen. Whether a kind of place generates any trips at all on a
                given day — offices closed on a Sunday — is set in <b>📅 Days</b>. The same pattern can be
                used by a day where a kind of place is shut, and then it simply does not run.
            </div>

            <div class="day-strip-wrap">${dayStrip(slots)}</div>
            <div class="day-strip-scale"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>24:00</span></div>

            ${drawn ? `
            <table class="block-table" title="Blocks are listed in time order and cannot overlap.">
                <thead><tr><th>#</th><th>From</th><th>To</th><th>Share of the day</th><th></th></tr></thead>
                <tbody>${blockRows}</tbody>
            </table>
            <div class="hint small">
                Blocks are always listed in <b>time order by their start</b>, and they cannot overlap:
                together they cut the day into consecutive stretches that add up to 100%. For a place with
                steady demand plus a one-off event, give the event window a <b>single</b> block whose share
                is the steady rate <b>plus</b> the event — two blocks covering the same hour are refused,
                because the day would then add up to more than 100%.
            </div>` : ''}

            ${totalLine}

            <div class="editor-btn-row">
                <button class="mini-btn" data-act="add-block">＋ Add block</button>
                <button class="mini-btn" data-act="flat-day">Flat 07:00–23:00</button>
                ${drawn ? '<button class="mini-btn danger" data-act="clear-blocks">Stop describing this direction</button>' : ''}
            </div>

            <div class="editor-col-title" style="margin-top:12px;">Which days does this pattern reach?</div>
            <div class="day-check-list">${dayChecks}</div>
            <div class="hint small">Ticking a day applies this pattern to ${escapeHtml(categoryLabel(draft.selectedCategory))} on that day.</div>
        </section>
    </div>`;
}

// The direction of an existing profile entry, or undefined. Small helper so the tab strip
// can mark a direction as described without repeating the lookup.
function blocks_for(pattern, category, direction) {
    const entry = pattern.profiles && pattern.profiles[category];
    return entry ? entry[direction] : undefined;
}
