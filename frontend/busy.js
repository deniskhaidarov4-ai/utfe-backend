// busy.js — v2.3.6: extracted from app.js. Owns pending-count, label map,
// and the state.pendingFetches accessor. Import this before any module that
// mutates state.pendingFetches.

import { state } from './state.js';

let _pendingFetches = (typeof state.pendingFetches === 'number') ? state.pendingFetches : 0;
const _busyLabels = new Map();

function refreshBusyIndicator() {
    const el = document.getElementById('busyIndicator');
    if (!el) return;
    const labels = [..._busyLabels.values()].filter(l => l);
    const hasWork = _pendingFetches > 0 || labels.length > 0;
    el.classList.toggle('show', hasWork);
    if (!hasWork) return;
    el.textContent = labels.length === 0 ? "⟳ Working…" : "⟳ " + labels.join(" · ");
}

export function setBusyLabel(key, label) {
    if (label === null || label === undefined) _busyLabels.delete(key);
    else _busyLabels.set(key, label);
    refreshBusyIndicator();
}

export function incrementPending() { _pendingFetches++; refreshBusyIndicator(); }
export function decrementPending() { if (_pendingFetches > 0) _pendingFetches--; refreshBusyIndicator(); }
export function getPendingCount() { return _pendingFetches; }

Object.defineProperty(state, 'pendingFetches', {
    get() { return _pendingFetches; },
    set(v) { _pendingFetches = v; refreshBusyIndicator(); },
    configurable: true
});

window.setBusyLabel = setBusyLabel;