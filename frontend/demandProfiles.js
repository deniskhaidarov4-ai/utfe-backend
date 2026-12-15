// demandProfiles.js — the working day as blocks, on a fixed slot grid.
//
// Two words, deliberately kept apart (AGENTS.md §8d D2/D7):
//
//   block  what the planner draws: "07:30–09:00 carries 60% of the outgoing trips".
//          Arbitrary length, 1..16 per category per direction.
//   slot   the calculation grid: 24h cut into 96 equal 15-minute ticks.
//          Blocks are snapped to slot boundaries AT ENTRY, so what the planner sees
//          is exactly what the model computes — no silent rounding later.
//
// A FLAT category is ONE block spanning a window. There is no separate "flat" type:
// one shape means one editor, one validator, one code path. The window is explicit
// because it is not cosmetic — flat over 16h (07:00–23:00) puts 6.25% of a category's
// day in the 08:00 hour, flat over 24h puts 4.17% (AGENTS.md §8d D2).
//
// Inheritance (D3): a cell's own blocks override the pattern's blocks for that category,
// which override a default flat profile. Inherit-by-default keeps the normal case free
// and puts the planner's knowledge only where reality differs from the category.
// Which PATTERN a category uses is a day-type question, answered in operatingModel.js.
//
// Conservation (D10) and refusal, not repair (owner, 2026-02-19): a profile that does not
// assign 100% of a direction's trips is NOT rescaled to look right. The planner is stopped
// from saving, and told how much is left over — "you have left 10% of the outgoing trips
// unallocated". Rescaling would silently invent trips the planner never assigned; doing
// nothing would silently delete them. Neither is acceptable, so the answer is a refusal.
//
// Each DIRECTION is its own 100%. Outgoing and incoming trips are separate distributions:
// the morning commute has no return trips in it to allocate, and an outbound peak at 08:00
// says nothing about when the return trips happen.

export const SLOT_MINUTES = 15;
export const MINUTES_PER_DAY = 24 * 60;
export const SLOTS_PER_DAY = MINUTES_PER_DAY / SLOT_MINUTES; // 96
export const MAX_BLOCKS_PER_DIRECTION = 16;
export const PROFILE_DIRECTIONS = ['out', 'in'];

// Owner decision 2026-02-18. Also the default flat window for a category, so a
// workspace with no profiles at all describes a 07:00–23:00 flat day.
export const DEFAULT_FLAT_WINDOW = [7 * 60, 23 * 60];

export function timeToMinutes(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
    const s = String(value == null ? '' : value).trim();
    if (!s) return NaN;
    const m = s.match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return NaN;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 24 || min < 0 || min > 59) return NaN;
    if (h === 24 && min !== 0) return NaN;
    return h * 60 + min;
}

export function minutesToTime(value) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return '--:--';
    const clamped = Math.max(0, Math.min(MINUTES_PER_DAY, n));
    const h = Math.floor(clamped / 60);
    const m = clamped % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// Snap to the nearest slot boundary. 08:53 snaps forward to 09:00 (8 of 15 minutes
// past the 08:45 grid line, so 09:00 is nearer); 08:52 snaps back to 08:45.
// The clock a minute reads as on a real timetable. `minutesToTime` keeps the arithmetic (24:00 is a
// legitimate model minute and 25:00 is past midnight), while a service day that runs past midnight
// needs the time a passenger sees: 1500 minutes is 01:00, the next morning.
export function clockOfDay(value) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return '--:--';
    const wrapped = ((n % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
    return minutesToTime(wrapped);
}

// How many days past the first one a minute falls (0 for a normal clock time, 1 for 01:00 next day).
export function dayOffsetOf(value) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return 0;
    return Math.floor(n / MINUTES_PER_DAY);
}

export function snapMinutes(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return NaN;
    const clamped = Math.max(0, Math.min(MINUTES_PER_DAY, n));
    return Math.round(clamped / SLOT_MINUTES) * SLOT_MINUTES;
}

// Slot index holding this minute. 24:00 belongs to the end of slot 95.
export function slotOf(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return -1;
    const idx = Math.floor(Math.max(0, Math.min(MINUTES_PER_DAY - 1, n)) / SLOT_MINUTES);
    return Math.max(0, Math.min(SLOTS_PER_DAY - 1, idx));
}

export function slotStartMinutes(slot) {
    return Math.max(0, Math.min(SLOTS_PER_DAY, Math.round(Number(slot)))) * SLOT_MINUTES;
}

// One block spanning a window at 100% — the "flat category" shortcut (D2).
export function flatBlocks(from = DEFAULT_FLAT_WINDOW[0], to = DEFAULT_FLAT_WINDOW[1]) {
    return [{ from, to, share: 1 }];
}

// Snap, clamp, sort, clip overlaps, drop empties, then rescale shares to sum 1.
// Returns the repaired blocks plus what had to be repaired, so the editor can tell
// the planner instead of silently absorbing it.
export function normalizeBlocks(blocks) {
    const list = Array.isArray(blocks) ? blocks : [];
    let shareTotalBefore = 0;
    const kept = [];

    for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const from = snapMinutes(raw.from);
        const to = snapMinutes(raw.to);
        const share = Number(raw.share);
        if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
        if (!(to > from)) continue;
        if (!Number.isFinite(share) || share < 0) continue;
        shareTotalBefore += share;
        kept.push({ from, to, share });
    }

    kept.sort((a, b) => a.from - b.from || a.to - b.to);

    const repaired = [];
    let cursor = 0;
    let clipped = 0;
    for (const b of kept) {
        const from = Math.max(b.from, cursor);
        if (b.from < cursor) clipped++;
        if (b.to <= from) { clipped++; continue; }
        repaired.push({ from, to: b.to, share: b.share });
        cursor = b.to;
    }

    const shareTotal = repaired.reduce((s, b) => s + b.share, 0);

    return {
        blocks: repaired,
        shareTotalBefore,
        shareTotal,
        // How much of this direction's day has NOT been assigned. The editor shows this as
        // a banner and refuses to save while it is above zero.
        unallocated: Math.max(0, 1 - shareTotal),
        overAllocated: Math.max(0, shareTotal - 1),
        sharesBalanced: Math.abs(shareTotal - 1) <= 1e-6,
        clipped,
        dropped: list.length - kept.length
    };
}

export function validateBlocks(blocks) {
    const errors = [];
    const list = Array.isArray(blocks) ? blocks : [];
    if (list.length === 0) {
        // Legal: an empty profile means "this category makes no trips in this
        // direction", which is different from "undefined" (which falls back to flat).
        return { ok: true, errors, empty: true };
    }
    if (list.length > MAX_BLOCKS_PER_DIRECTION) {
        errors.push(`${list.length} blocks exceeds the maximum of ${MAX_BLOCKS_PER_DIRECTION}`);
    }
    let sum = 0;
    let prevTo = -Infinity;
    for (const [i, b] of list.entries()) {
        const from = Number(b && b.from);
        const to = Number(b && b.to);
        const share = Number(b && b.share);
        if (!Number.isFinite(from) || !Number.isFinite(to)) { errors.push(`block ${i + 1}: bad times`); continue; }
        if (!(to > from)) errors.push(`block ${i + 1}: ends before it starts`);
        if (to - from < SLOT_MINUTES) errors.push(`block ${i + 1}: shorter than one ${SLOT_MINUTES}-minute slot`);
        if (!Number.isFinite(share) || share < 0) errors.push(`block ${i + 1}: bad share`);
        if (from < prevTo) errors.push(`block ${i + 1}: overlaps the previous block`);
        if (from % SLOT_MINUTES !== 0 || to % SLOT_MINUTES !== 0) errors.push(`block ${i + 1}: not on a slot boundary`);
        sum += Number.isFinite(share) ? share : 0;
        prevTo = to;
    }
    if (sum < 1 - 1e-6) {
        errors.push(`${((1 - sum) * 100).toFixed(1)}% of this direction\u2019s trips are unallocated ` +
            `(${(sum * 100).toFixed(1)}% assigned of 100%)`);
    } else if (sum > 1 + 1e-6) {
        errors.push(`${((sum - 1) * 100).toFixed(1)}% too much is assigned (${(sum * 100).toFixed(1)}% of one day)`);
    }
    return { ok: errors.length === 0, errors, empty: false, shareTotal: sum };
}

// Both directions of one category. Outgoing and incoming are separate 100% distributions, so
// a category can be complete outbound and incomplete inbound; the editor must say which.
export function validateProfileDirections(entry) {
    const out = {};
    for (const dir of PROFILE_DIRECTIONS) {
        const blocks = entry && entry[dir];
        if (!Array.isArray(blocks)) {
            // No blocks at all means "inherit" (or, at the top of the chain, flat). That is
            // legal; an empty ARRAY is the one that means "no trips" and must be a choice.
            out[dir] = { ok: true, errors: [], empty: true, missing: true, shareTotal: 0 };
        } else {
            out[dir] = validateBlocks(blocks);
        }
    }
    return out;
}

// The blocks as per-slot shares. Each block's share is spread evenly over the slots
// it covers, so a block is a rate, not a batch.
export function blocksToSlots(blocks) {
    const out = new Float64Array(SLOTS_PER_DAY);
    const { blocks: list } = normalizeBlocks(blocks);
    for (const b of list) {
        const first = slotOf(b.from);
        const lastExclusive = Math.max(first + 1, Math.ceil(b.to / SLOT_MINUTES));
        const count = lastExclusive - first;
        if (count <= 0) continue;
        for (let s = first; s < Math.min(SLOTS_PER_DAY, lastExclusive); s++) out[s] += b.share / count;
    }
    return out;
}

// Slot indices where the rate changes. This is the model's knowledge resolution: the
// number of distinct demand states is bounded by the grid (96), and in practice by
// these boundaries, which is why an animation scrubber marks them (D13).
export function blockBoundaries(blocks) {
    const { blocks: list } = normalizeBlocks(blocks);
    const set = new Set();
    for (const b of list) {
        set.add(slotOf(b.from));
        set.add(Math.min(SLOTS_PER_DAY, Math.ceil(b.to / SLOT_MINUTES)));
    }
    return Array.from(set).sort((a, b) => a - b);
}

// ── Inheritance: cell → pattern → default flat ──────────────────
// A pattern describes how one category's trips spread across the day. A cell that has
// its own blocks wins; otherwise the pattern's blocks for that category; otherwise a
// flat 07:00–23:00 day. Always returns normalized blocks, never undefined.
//
// Which PATTERN applies to a category is a day-type question, answered in
// operatingModel.js (resolvePatternFor). This function only resolves timing within one
// pattern, so the two questions never get tangled.
export function resolvePatternBlocks(pattern, cellKey, category, direction) {
    const pat = (pattern && typeof pattern === 'object') ? pattern : {};

    if (cellKey != null && pat.cellOverrides && typeof pat.cellOverrides === 'object') {
        const cell = pat.cellOverrides[cellKey];
        const perCat = cell && cell[category];
        const blocks = perCat && perCat[direction];
        if (Array.isArray(blocks)) return normalizeBlocks(blocks);
    }

    const perCat = pat.profiles && pat.profiles[category];
    const blocks = perCat && perCat[direction];
    if (Array.isArray(blocks)) return normalizeBlocks(blocks);

    return normalizeBlocks(flatBlocks());
}

// The share of a category's day that falls inside [fromMinute, toMinute), which is
// how the editor shows the consequence of a flat window instead of leaving it implied.
export function shareWithinWindow(blocks, fromMinute, toMinute) {
    const slots = blocksToSlots(blocks);
    const first = slotOf(fromMinute);
    const lastExclusive = Math.max(first, Math.min(SLOTS_PER_DAY, Math.ceil(toMinute / SLOT_MINUTES)));
    let total = 0;
    for (let s = first; s < lastExclusive; s++) total += slots[s];
    return total;
}
