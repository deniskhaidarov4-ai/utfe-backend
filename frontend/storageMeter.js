// storageMeter.js — the sidebar's "workspace size" readout.
//
// Why: a workspace is one Firestore document capped at 1 MiB, and the app now
// holds ~100 routes / ~1,400 stops in ~55% of that. The number exists in the
// console ([save] warning) but nobody watches the console. This puts the same
// number where the decision is made, so growth is visible before a save fails.
//
// The measurement behind the thresholds lives in workspaceCodec.js
// (FIRESTORE_DOC_LIMIT / FIRESTORE_SAFE_BYTES and describeStorageUsage); this
// file only paints it. No state, no saving — callers pass the byte count of the
// envelope they just wrote or read.

import { describeStorageUsage } from './workspaceCodec.js';

/**
 * Paint the meter. `bytes` is the total stored size (envelope, or manifest plus
 * all chunk parts), `source` is a short word for the tooltip: "saved",
 * "loaded", "local backup"…, and `opts` is `{ mode: 'single'|'chunks', chunks }`
 * so a chunked workspace is never reported as "over the limit" — for chunks the
 * cap is per document, not per workspace.
 */
export function updateStorageMeter(bytes, source = '', opts = {}) {
    const el = document.getElementById('storageMeter');
    if (!el) return null;
    const usage = describeStorageUsage(bytes, opts);

    const text = document.getElementById('smText');
    const fill = document.getElementById('smFill');
    if (text) text.textContent = usage.label;
    if (fill) {
        fill.style.width = Math.max(0, Math.min(100, usage.percent)).toFixed(1) + '%';
        fill.dataset.level = usage.level;
    }
    el.dataset.level = usage.level;
    el.style.display = '';
    el.title = usage.detail + (source ? `\n\nLast ${source}.` : '');
    return usage;
}

// Called on first paint so the row does not appear as a stale "—" after a
// failed load: it stays hidden until a real byte count arrives.
export function hideStorageMeter() {
    const el = document.getElementById('storageMeter');
    if (el) el.style.display = 'none';
}
