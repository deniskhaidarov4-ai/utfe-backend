// periods.js — the clock windows the day is computed and reported in.
//
// 2.4.2. Until now the day was one slab: every solve produced a single daily figure and
// every readout meant "per day". A period is a named stretch of the clock, and the day's
// trips are split across them so that the morning peak can be read, planned and
// provisioned separately from the evening one.
//
// The four defaults are PLACEHOLDERS for the department's own reporting windows (owner,
// 2026-02-19: "if it's editable in the app, it's fine, placeholders are okay for now").
// They are deliberately NOT derived from the timing profiles: two months of reports have to
// stay comparable even when somebody edited a profile in between, so the reporting windows
// move only when a person moves them. Deriving them from the profiles would make last
// month's morning peak and this month's mean different things.
//
// Everything here is a PARTITION of the 96 fifteen-minute slots: each slot belongs to
// exactly one period. That is the property the 2.4.2 gate rests on — a day split into
// periods must still add up to the day — so it is validated rather than assumed. A period
// may wrap past midnight (the night window does); a gap in coverage is an error, because
// trips falling in the gap would silently leave the day's total.
//
// Pure module: no DOM, no state, no imports beyond the shared slot grid, so it can be
// tested on its own and read by the worker later without dragging the UI in.
import { SLOT_MINUTES, MINUTES_PER_DAY, SLOTS_PER_DAY } from './demandProfiles.js';

export { SLOT_MINUTES, MINUTES_PER_DAY, SLOTS_PER_DAY };

// Placeholder windows on 15-minute lines: morning peak, daytime, evening peak, night.
// Night starts at 19:00 and ends at 07:00, i.e. it wraps past midnight — the one case the
// slot maths below has to handle explicitly.
export const DEFAULT_PERIODS = [
    { id: 'am',    label: 'Morning peak', emoji: '🌅', from: 7 * 60,       to: 10 * 60 },
    { id: 'day',   label: 'Daytime',      emoji: '☀️', from: 10 * 60,      to: 16 * 60 },
    { id: 'pm',    label: 'Evening peak', emoji: '🌆', from: 16 * 60,      to: 19 * 60 },
    { id: 'night', label: 'Night',        emoji: '🌙', from: 19 * 60,      to: 7 * 60 }
];

export function snapPeriodMinute(minutes) {
    const n = Number(minutes);
    if (!Number.isFinite(n)) return NaN;
    return Math.max(0, Math.min(MINUTES_PER_DAY, Math.round(n / SLOT_MINUTES) * SLOT_MINUTES));
}

// Minutes in a window, following the clock forward. A window that ends where it starts is
// zero, not a whole day: "07:00 to 07:00" is a typo to be reported, not a 24-hour block.
export function periodLength(from, to) {
    const a = snapPeriodMinute(from);
    const b = snapPeriodMinute(to);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    return ((b - a) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
}

// Slot indices a window covers, in clock order, wrapping at midnight when it has to.
export function periodSlots(period) {
    const from = Number(period && period.from);
    const to = Number(period && period.to);
    const out = [];
    if (!Number.isFinite(from) || !Number.isFinite(to)) return out;
    let slot = Math.round(snapPeriodMinute(from) / SLOT_MINUTES) % SLOTS_PER_DAY;
    const lengthSlots = Math.round(periodLength(from, to) / SLOT_MINUTES);
    for (let i = 0; i < lengthSlots; i++) {
        out.push(slot % SLOTS_PER_DAY);
        slot++;
    }
    return out;
}

// Drop junk, snap to the slot grid, keep the caller's order (the owner sets the order the
// windows are reported in, so this must not silently re-order them by start time the way
// profile blocks are re-ordered).
export function normalizePeriods(list) {
    const source = Array.isArray(list) && list.length ? list : DEFAULT_PERIODS;
    const kept = [];
    for (const raw of source) {
        if (!raw || typeof raw !== 'object') continue;
        const from = snapPeriodMinute(raw.from);
        const to = snapPeriodMinute(raw.to);
        if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
        if (periodLength(from, to) <= 0) continue;
        kept.push({
            id: String(raw.id || `period_${kept.length + 1}`),
            label: String(raw.label || raw.id || `Period ${kept.length + 1}`),
            emoji: String(raw.emoji || ''),
            from,
            to
        });
    }
    return kept;
}

// Which period each of the 96 slots belongs to (-1 = no period). Later windows win, but
// only after validatePeriods has approved the set, so a conflict here means the caller
// skipped validation rather than that the map is ambiguous by design.
export function periodSlotMap(periods) {
    const list = normalizePeriods(periods);
    const map = new Int8Array(SLOTS_PER_DAY).fill(-1);
    list.forEach((period, index) => {
        for (const slot of periodSlots(period)) map[slot] = index;
    });
    return map;
}

export function periodName(periods, index) {
    const list = normalizePeriods(periods);
    const period = list[index];
    return period ? period.label : `Period ${index + 1}`;
}

// A period set is usable only if it tiles the whole day exactly once. Gaps lose trips and
// overlaps count them twice, and both would break the promise that switching periods on
// cannot change the daily total — so both are refused with the slots named.
export function validatePeriods(list) {
    const errors = [];
    const periods = normalizePeriods(list);
    if (!periods.length) return { ok: false, errors: ['no periods defined'], periods };
    const counts = new Int16Array(SLOTS_PER_DAY);
    for (const period of periods) {
        for (const slot of periodSlots(period)) counts[slot] += 1;
    }
    const uncovered = [];
    const doubled = [];
    for (let slot = 0; slot < SLOTS_PER_DAY; slot++) {
        if (counts[slot] === 0) uncovered.push(slot);
        if (counts[slot] > 1) doubled.push(slot);
    }
    const clock = slot => `${String(Math.floor(slot * SLOT_MINUTES / 60)).padStart(2, '0')}:${String(slot * SLOT_MINUTES % 60).padStart(2, '0')}`;
    if (doubled.length) errors.push(`covered by more than one period: ${doubled.slice(0, 4).map(clock).join(', ')}${doubled.length > 4 ? '…' : ''}`);
    if (uncovered.length) errors.push(`not covered by any period: ${uncovered.slice(0, 4).map(clock).join(', ')}${uncovered.length > 4 ? '…' : ''}`);
    const totalMinutes = periods.reduce((sum, p) => sum + periodLength(p.from, p.to), 0);
    if (errors.length === 0 && totalMinutes !== MINUTES_PER_DAY) {
        errors.push(`periods cover ${totalMinutes} minutes, not 1440`);
    }
    return { ok: errors.length === 0, errors, periods };
}

// Shares of a day's trips that fall in each period, from the model's own slot array.
// Takes slots rather than blocks so it reads the SAME distribution the solver uses
// (blocksToSlots), instead of a second opinion about where a block's trips sit.
export function periodSharesFromSlots(slots, periods) {
    const list = normalizePeriods(periods);
    const map = periodSlotMap(list);
    const shares = new Float64Array(list.length);
    let total = 0;
    for (let slot = 0; slot < SLOTS_PER_DAY; slot++) {
        const value = Number(slots && slots[slot]) || 0;
        if (value === 0) continue;
        total += value;
        const index = map[slot];
        if (index < 0) continue;
        shares[index] += value;
    }
    // Normalised against the total actually present in the slots, so a profile that does
    // not add up to 1 (still being drawn) still yields shares that add up to 1 and a
    // comparison between periods remains meaningful.
    if (total > 0) for (let i = 0; i < shares.length; i++) shares[i] /= total;
    return { shares, total };
}

// A flat day's share of a period is just its length over the covered day — spelled out
// because slice (b) asserts exactly this, and because it is the honest baseline the
// profiles have to beat rather than a shape we invented.
export function flatPeriodShare(slots, periods) {
    const { shares } = periodSharesFromSlots(slots, periods);
    return shares;
}
