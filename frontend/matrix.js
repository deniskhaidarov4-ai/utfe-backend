// matrix.js — v2.3.1.8: Span check via full leg stop sequence.
//   leg.stopIds is deduped; on closed loops the closure duplicate disappears,
//   so indexOf-based span checks incorrectly marked the closing segment
//   (e.g. D→A on [A,B,C,D,A]) as out-of-span. getLegStopSequence preserves
//   the full ordered sequence including the closure, and isPairInSpan scans
//   all (i, j) pairs with i < j. Multi-leg ambiguity is unchanged
//   (deferred to 2.3.2 as documented).

import { state } from './state.js';
import { computeRouteOD, getLegStopSequence, getAllocationSource } from './allocation.js';
import { legLabel } from './utils.js';

const UNIVERSAL_ZERO_TOOLTIP = 'No boardings — same place, split across other stops, or no demand at this pair.';
const OUT_OF_SPAN_TOOLTIP = 'Route cannot serve this pair (out of span).';

function resolveFilter(legs) {
    if (!legs || legs.length <= 1) return 'all';
    const f = state.matrixLegFilter;
    if (f === 'all') return 'all';
    if (typeof f === 'number' && f >= 0 && f < legs.length) return f;
    return 0;
}

function legMatrixDims(leg, od) {
    return { rowIds: [...leg.stopIds], colIds: [...leg.stopIds] };
}

// v2.3.1.8: Directionality check via full sequences. Returns true if any
// sequence has an occurrence of `so` strictly before an occurrence of `sd`.
function isPairInSpan(so, sd, sequences) {
    if (so === sd) return false;
    for (const seq of sequences) {
        for (let i = 0; i < seq.length; i++) {
            if (seq[i] !== so) continue;
            for (let j = i + 1; j < seq.length; j++) {
                if (seq[j] === sd) return true;
            }
        }
    }
    return false;
}

function renderLegToggle(toggleEl, od, activeFilter) {
    if (!toggleEl) return;
    if (!od.legs || od.legs.length <= 1) { toggleEl.innerHTML = ""; return; }
    const parts = [`<button data-leg="all" class="${activeFilter === 'all' ? 'active' : ''}">All</button>`];
    for (const leg of od.legs) {
        const label = legLabel(leg);
        parts.push(`<button data-leg="${leg.index}" class="${activeFilter === leg.index ? 'active' : ''}">${label}</button>`);
    }
    toggleEl.innerHTML = parts.join("");
    toggleEl.querySelectorAll('button').forEach(btn => {
        btn.addEventListener('click', () => {
            const v = btn.dataset.leg;
            state.matrixLegFilter = v === 'all' ? 'all' : parseInt(v);
            renderMatrix();
        });
    });
}

function renderViewToggle(toggleEl, activeView) {
    if (!toggleEl) return;
    const views = [
        { id: 'raw', label: 'Maximal' },
        { id: 'allocated', label: 'Allocated' },
        { id: 'share', label: 'Share' }
    ];
    toggleEl.innerHTML = views.map(v => `<button data-view="${v.id}" class="${activeView === v.id ? 'active' : ''}">${v.label}</button>`).join("");
    toggleEl.querySelectorAll('button').forEach(btn => {
        btn.addEventListener('click', () => {
            state.matrixView = btn.dataset.view;
            renderMatrix();
        });
    });
}

// v2.3.1.8: sequences replaces currentLeg. Span is decided by scanning
// full ordered sequences (one per leg for 'all', one for filtered leg).
function renderCell(od, so, sd, sequences) {
    if (so === sd) return { cls: 'matrix-cell-zero', text: '0', title: UNIVERSAL_ZERO_TOOLTIP };

    if (!isPairInSpan(so, sd, sequences)) {
        return { cls: 'matrix-cell-zero', text: '—', title: OUT_OF_SPAN_TOOLTIP };
    }

    const bestVal = od.flowByOD?.[so]?.[sd];
    if (bestVal !== undefined && bestVal > 0) {
        return { cls: 'matrix-cell-val', text: bestVal.toLocaleString(), val: bestVal };
    }

    return { cls: 'matrix-cell-zero', text: '0', title: UNIVERSAL_ZERO_TOOLTIP };
}

function renderMatrix() {
    const container = document.getElementById('matrixContainer');
    if (!container) return;

    const source = getAllocationSource();
    const sourceLabel = source === 'demand'
        ? 'Demand model'
        : source === 'coverage-fallback'
            ? 'Coverage potential (fallback)'
            : 'Coverage potential (legacy)';
    const titleEl = document.getElementById('matrixTitle');
    if (titleEl) titleEl.textContent = `🔢 O-D Trip Matrix — ${sourceLabel}`;

    const od = computeRouteOD(state.activeOperatorName, state.activeRouteName, state.matrixView);
    if (!od || od.orderedIds.length === 0) {
        container.innerHTML = '<div class="hint">No valid segments to display.</div>';
        const viewToggle = document.getElementById('matrixViewToggle');
        if (viewToggle) viewToggle.innerHTML = '';
        const legToggle = document.getElementById('matrixLegToggle');
        if (legToggle) legToggle.innerHTML = '';
        return;
    }

    renderViewToggle(document.getElementById('matrixViewToggle'), state.matrixView);

    const filter = resolveFilter(od.legs);
    state.matrixLegFilter = filter;
    renderLegToggle(document.getElementById('matrixLegToggle'), od, filter);

    let rowIds, colIds, currentLeg = null, sequences;
    if (filter === 'all') { 
        rowIds = od.orderedIds; 
        colIds = od.orderedIds; 
        sequences = (od.legs || []).map(l => getLegStopSequence(l, od.segments));
    } else {
        currentLeg = (od.legs || [])[filter];
        if (!currentLeg) { container.innerHTML = '<div class="hint">Selected leg has no stops.</div>'; return; }
        const dims = legMatrixDims(currentLeg, od);
        rowIds = dims.rowIds; 
        colIds = dims.colIds;
        sequences = [getLegStopSequence(currentLeg, od.segments)];
    }

    const stopMap = {};
    for (const id of new Set([...rowIds, ...colIds])) {
        const s = state.stopDatabase[id];
        if (s) stopMap[id] = s.name || id;
    }

    const parts = ['<table class="matrix-table"><thead><tr><th>O \\ D</th>'];
    for (const cId of colIds) parts.push(`<th>${stopMap[cId] || cId}</th>`);
    parts.push('</tr></thead><tbody>');

    let totalShown = 0;
    for (const oId of rowIds) {
        parts.push(`<tr><td>${stopMap[oId] || oId}</td>`);
        for (const dId of colIds) {
            const cell = renderCell(od, oId, dId, sequences);
            if (cell.val !== undefined) {
                totalShown += cell.val;
            }
            const titleAttr = cell.title ? ` title="${cell.title}"` : '';
            parts.push(`<td class="${cell.cls}"${titleAttr}>${cell.text}</td>`);
        }
        parts.push('</tr>');
    }
    parts.push('</tbody></table>');

    // v2.3.1.7: Hard-bind totals for Allocated view to guarantee exact sidebar sync
    if (state.matrixView === 'allocated') {
        if (filter === 'all') {
            totalShown = od.totalBoardings;
        } else {
            totalShown = od.legs[filter]?.boardings || 0;
        }
    }

    const viewLabel = state.matrixView === 'raw' ? 'Maximal' : state.matrixView === 'share' ? 'Share (%)' : 'Allocated';
    const legSuffix = filter === 'all' ? '' : ` · leg: ${legLabel(od.legs[filter])}`;
    
    let note = '';
    if (od.category === 'proposed') {
        note = `<div style="margin-top: 6px; font-size: 12px; color: #856404; background: #fff3cd; padding: 6px 8px; border-radius: 4px;">Proposed routes do not participate in allocation (Policy A). See Maximal view for this route's ceiling without competition.</div>`;
    }
    if (state.matrixView === 'share') {
        note += `<div style="margin-top: 6px; font-size: 11px; color: #6c757d;">Share is this route's allocated percentage of the demand attributed to the cell, computed from the float figures (one decimal). The other routes' shares for the same pair are on their own matrices; a few-percent share is no longer rounded away to 0.</div>`;
    }
    
    parts.push(`<div style="margin-top: 10px; font-size: 11px; color: #6c757d;">Legend: <span style="color:#adb5bd;">—</span> out of span · <span style="color:#adb5bd;">0</span> in span, no demand · <span style="color:#0d6efd; font-weight:bold;">bold blue</span> = ${viewLabel}${legSuffix}</div>`);
    parts.push(`<div style="margin-top: 4px; font-size: 12px; color: #6c757d;">Total shown: <b>${totalShown.toLocaleString()}</b>${state.matrixView === 'share' ? ' (sum of percentages across cells)' : ''}</div>`);
    if (note) parts.push(note);

    container.innerHTML = parts.join("");
}

export function openMatrixModal() {
    if (!state.activeRouteName || !state.activeOperatorName) return alert("Select a route first.");
    document.getElementById('matrixModal').classList.add('show');
    renderMatrix();
}
window.openMatrixModal = openMatrixModal;