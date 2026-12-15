// interactionMode.js — interaction-mode store (C7).
// The DOM/state flag is mirrored for compatibility, but this store is the
// single place listeners subscribe to mode changes. A10's auto-layer-select
// is a subscriber in app.js.

const listeners = new Set();
let current = 'default';

export function getInteractionMode() {
    return current;
}

export function setInteractionModeState(mode) {
    const next = mode || 'default';
    if (next === current) return;
    current = next;
    for (const fn of listeners) {
        try { fn(current); } catch (e) { console.error('interaction mode listener failed:', e); }
    }
}

export function onInteractionModeChange(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
}
