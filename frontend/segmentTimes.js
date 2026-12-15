// segmentTimes.js — how long a bus actually takes over each link, when the default is wrong.
//
// The default is honest and cheap: a link's time is its length divided by the speed. But real
// networks have a bridge, a level crossing, a market street that takes four minutes to cross
// 400 metres. The department knows those places and we do not, so they can be typed in.
//
// KEYED BY STOP PAIR — "fromStopId||toStopId" — and deliberately shared across routes. That is
// the cross-route propagation the owner asked for (2026-02-19): a segment is the same piece of
// road whichever route runs over it, so a slow junction typed once on route 39 applies on
// route 12 the moment it uses the same link. Storing the time per ROUTE would let the same
// road take four minutes on one route and two on another, which is never true and is the kind
// of inconsistency nobody notices until the numbers disagree.
//
// DERIVED VALUES ARE NEVER WRITTEN BACK. Only typed values are stored. If we persisted
// length ÷ speed, then changing the speed would silently do nothing, and the workspace would
// carry a frozen copy of a global assumption.
//
// Direction: the key is ordered (from, to), so a one-way street can be slow in one direction
// and normal in the other. A reverse link with no override simply gets the default.

export const SEGMENT_TIME_KEY_SEPARATOR = '||';
// WHOLE MINUTES (owner, 2026-02-19: "Can we round segment times to whole minutes?"). A planner
// reads a timetable in minutes, never in 3.7, and half-minute precision on a link is false
// precision: the length is measured from road geometry and the speed is a global assumption, so
// the second decimal place was never real. A link therefore takes at least one whole minute.
export const MIN_SEGMENT_MINUTES = 1;
export const MAX_SEGMENT_MINUTES = 240;

// The one rounding used everywhere a link time is produced, derived or typed. Kept here so the
// editor, the preview and the model cannot round differently — a link shown as 6 min and used as
// 5.4 min is exactly the kind of disagreement nobody can debug later.
export function roundSegmentMinutes(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return MIN_SEGMENT_MINUTES;
    return Math.min(MAX_SEGMENT_MINUTES, Math.max(MIN_SEGMENT_MINUTES, Math.round(n)));
}

export function segmentKey(fromStopId, toStopId) {
    if (!fromStopId || !toStopId) return null;
    return `${fromStopId}${SEGMENT_TIME_KEY_SEPARATOR}${toStopId}`;
}

export function splitSegmentKey(key) {
    const text = String(key || '');
    const at = text.indexOf(SEGMENT_TIME_KEY_SEPARATOR);
    if (at <= 0 || at >= text.length - SEGMENT_TIME_KEY_SEPARATOR.length) return null;
    return {
        fromStopId: text.slice(0, at),
        toStopId: text.slice(at + SEGMENT_TIME_KEY_SEPARATOR.length)
    };
}

function cleanMinutes(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return null;
    return roundSegmentMinutes(n);
}

// Total, idempotent normaliser: unknown keys, junk values and self-links are dropped rather
// than carried forward where a later reader would have to defend against them.
export function normalizeSegmentTimes(raw) {
    if (!raw || typeof raw !== 'object') return {};
    const out = {};
    for (const key of Object.keys(raw)) {
        const parts = splitSegmentKey(key);
        if (!parts) continue;
        if (parts.fromStopId === parts.toStopId) continue;
        const minutes = cleanMinutes(raw[key]);
        if (minutes == null) continue;
        out[key] = minutes;
    }
    return out;
}

// The time to use for one link: the typed value if there is one, otherwise the default.
// `defaultMinutes` comes from the caller, which is the only thing that knows the length and
// the speed. Returns the source as well, so the UI can show which links are the planner's.
export function segmentMinutes(overrides, fromStopId, toStopId, defaultMinutes) {
    const key = segmentKey(fromStopId, toStopId);
    if (key && overrides && Number.isFinite(Number(overrides[key])) && Number(overrides[key]) > 0) {
        return { minutes: Number(overrides[key]), source: 'manual', key };
    }
    const fallback = Number(defaultMinutes);
    return {
        minutes: Number.isFinite(fallback) && fallback > 0 ? fallback : 0,
        source: 'derived',
        key
    };
}

export function setSegmentTime(overrides, fromStopId, toStopId, minutes) {
    const key = segmentKey(fromStopId, toStopId);
    if (!key) return overrides;
    const cleaned = cleanMinutes(minutes);
    if (cleaned == null) delete overrides[key];
    else overrides[key] = cleaned;
    return overrides;
}

// How many links in a route carry a typed time, so the UI can say "3 of 14 links are yours"
// instead of implying the whole route was measured.
export function countOverrides(overrides, links) {
    let manual = 0;
    for (const link of Array.isArray(links) ? links : []) {
        const key = segmentKey(link.fromStopId, link.toStopId);
        if (key && overrides && Number(overrides[key]) > 0) manual++;
    }
    return { manual, total: Array.isArray(links) ? links.length : 0 };
}
