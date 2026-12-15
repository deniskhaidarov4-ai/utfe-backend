// simulationClock.js — the one "what time is it?" the whole screen agrees on.
//
// Owner, 2026-02-19: "Can we put the simulation time selector on the sidebar? And synchronize the
// routes." Two things were wrong before this: the only clock lived inside the movement preview
// (so the map had no time of its own), and each preview drew buses for one route only, clearing
// whatever was there. "Synchronised" means every route currently shown on the map is asked the
// same question — where are your buses at 08:14 — and answers together.
//
// The time is VIEW state, not model data: it is never persisted and never touches the demand
// chain. So it lives in state (like the active route name) but is deliberately absent from the
// workspace payload, which is why adding it needed no schema bump.
//
// A plain listener set, not an event bus: the number of listeners is known (the map layer, the
// sidebar read-out, the preview), and a Set makes the ordering obvious and the unsubscription
// reliable.

import { state } from './state.js';

export const DEFAULT_SIMULATION_MINUTE = 480; // 08:00
export const SIMULATION_STEP_MINUTES = 5;

export function clampSimulationMinute(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return DEFAULT_SIMULATION_MINUTE;
    return Math.max(0, Math.min(1439, Math.round(n)));
}

export function simulationMinute() {
    const stored = Number(state.simulationMinute);
    return Number.isFinite(stored) ? clampSimulationMinute(stored) : DEFAULT_SIMULATION_MINUTE;
}

const listeners = new Set();

// Change the clock. Returns the minute actually set, so a caller can put a slider back where the
// clock really is rather than where it thought it was.
export function setSimulationMinute(value) {
    const minute = clampSimulationMinute(value);
    if (minute === simulationMinute()) {
        // Still notify: a caller may be asking to redraw after something else changed (a route
        // was switched on, a schedule saved) at the same minute.
        notify(minute);
        return minute;
    }
    state.simulationMinute = minute;
    notify(minute);
    return minute;
}

function notify(minute) {
    for (const fn of [...listeners]) {
        try { fn(minute); } catch (e) { console.warn('[simulation] listener failed', e); }
    }
}

// Returns an unsubscribe function. Callers that live as long as the page can ignore it; modal
// callers must use it, or a closed preview keeps reacting.
export function onSimulationMinute(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
}
