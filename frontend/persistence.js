// persistence.js — a seam between "the editor is done" and "the workspace is saved".
//
// The 2.4 editors must not statically import firebase.js. That module pulls in BOTH backends,
// each of which imports map.js -> leaflet.js, and leaflet.js builds a real Leaflet map at
// import time. So a static import would mean an editor could only exist in a page with a
// global L and a live #map element — which is why the first version of these editors could
// not be tested by the Tier 1 harness at all, only by a scratch page that loaded Leaflet.
//
// A modal that edits a list does not need a map to exist. Saving is the only thing it needs
// from the app, so saving is the only thing it asks for, through this seam. The app registers
// the real save on startup; the harness simply never registers one, and the save becomes a
// no-op it can observe.
//
// This is deliberately tiny. It is not a state manager and it holds no data.

let saveImpl = null;
let warned = false;

export function registerSaveState(fn) {
    if (typeof fn === 'function') saveImpl = fn;
}

// Called by the editors after committing their draft into `state`.
export function saveWorkspace() {
    if (saveImpl) { saveImpl(); return true; }
    if (!warned) {
        warned = true;
        // Loud enough to notice in a dev console, quiet enough not to break a test page.
        console.warn('[persistence] No save handler registered — changes are in memory only.');
    }
    return false;
}

// For tests and for a future "are we connected?" indicator.
export function hasSaveHandler() {
    return typeof saveImpl === 'function';
}
