// A tiny, SYNCHRONOUS safety net for the one decision that must survive an immediate reload.
//
// The real workspace save stringifies synchronously but gzips asynchronously, then waits 1 s to
// coalesce writes. A planner who ticks a relief stop and hits reload in the same breath can
// therefore unload the page before the new rules are even encoded. The rules are only a few
// hundred bytes, so record them here before asking for the real save. Hydration applies this
// overlay to the decoded payload; a successful save clears it.
//
// This is a crash journal, not a second source of truth: it is namespaced per workspace, holds
// only dutyRules, and is removed as soon as the workspace record that contains them is written.

const PREFIX = 'ufa_pending_duty_rules_v1:';

function keyFor(workspaceId) {
    return PREFIX + String(workspaceId || '');
}

export function rememberDutyRules(workspaceId, rules) {
    if (!workspaceId || !rules || typeof rules !== 'object') return;
    try {
        localStorage.setItem(keyFor(workspaceId), JSON.stringify({ at: Date.now(), rules }));
    } catch (e) {
        // Quota or privacy mode: the ordinary asynchronous save is still attempted.
        console.warn('[save] could not record the pending duty rules', e);
    }
}

export function readPendingDutyRules(workspaceId) {
    if (!workspaceId) return null;
    try {
        const raw = localStorage.getItem(keyFor(workspaceId));
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return parsed && parsed.rules && typeof parsed.rules === 'object' ? parsed.rules : null;
    } catch (e) {
        return null;
    }
}

export function clearPendingDutyRules(workspaceId) {
    if (!workspaceId) return;
    try { localStorage.removeItem(keyFor(workspaceId)); } catch (e) { /* ignore */ }
}
