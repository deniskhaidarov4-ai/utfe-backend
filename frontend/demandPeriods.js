// demandPeriods.js — how a day's trips are spread over the reporting periods.
//
// 2.4.2, slice (b). The day is still computed ONCE, as a day: the choice of destination
// does not depend on the clock (owner, 2026-02-19: option (b)), so periods cannot change
// the daily totals. They only say WHEN each leg happens, and the timing belongs to the
// DESTINATION, never to the home:
//
//   * the leg towards a place is timed by that place's INCOMING (arrival) profile, because
//     a person leaves home early enough to BE there (owner: "departure = arrival minus the
//     journey, including waiting for the bus"). The journey-time subtraction is slice (c);
//     until then the arrival profile is read as the departure distribution, which is why
//     this slice can be switched on without moving a single figure.
//   * the leg back home is timed by that place's OUTGOING profile — "when people exit the
//     place" (owner, 2026-02-19).
//
// Homes therefore carry no profile at all: a home's departures are an emergent mixture of
// its destinations' arrival profiles. Nothing here invents a residential profile.
//
// A place is a mix of categories (a stop can hold offices and a park), so its share vector
// is the attraction-weighted mixture of its categories' vectors, using the same
// pois_attraction_* counts the attraction mass uses. A category switched off for the day
// (a closed office) simply contributes no weight.
import { state, POI_CATEGORIES } from './state.js';
import { isCategoryEnabled, resolveBlocks } from './operatingModel.js';
import { blocksToSlots, flatBlocks, SLOT_MINUTES, SLOTS_PER_DAY } from './demandProfiles.js';
import { DEFAULT_PERIODS, normalizePeriods, validatePeriods, periodSharesFromSlots } from './periods.js';

// Weighted mixture of share vectors. Returns null when there is nothing to mix, so the
// caller can fall back deliberately rather than silently receiving zeros (a zero vector
// would drop a place's trips out of every period and quietly break the daily total).
export function mixShares(entries, count) {
    const out = new Float64Array(count);
    let weightSum = 0;
    for (const entry of entries) {
        const weight = Number(entry && entry.weight) || 0;
        if (!(weight > 0) || !entry.shares) continue;
        weightSum += weight;
        for (let i = 0; i < count; i++) out[i] += weight * (Number(entry.shares[i]) || 0);
    }
    if (!(weightSum > 0)) return null;
    for (let i = 0; i < count; i++) out[i] /= weightSum;
    let total = 0;
    for (let i = 0; i < count; i++) total += out[i];
    if (!(total > 0)) return null;
    for (let i = 0; i < count; i++) out[i] /= total;
    return out;
}

// The period set the model uses. A stored set that does not tile the clock would lose or
// double-count trips, so it is replaced by the placeholders rather than trusted.
export function usablePeriods(list) {
    const periods = normalizePeriods(Array.isArray(list) && list.length ? list : DEFAULT_PERIODS);
    return validatePeriods(periods).ok ? periods : normalizePeriods(DEFAULT_PERIODS);
}

function activeDayType() {
    const list = Array.isArray(state.dayTypes) ? state.dayTypes : [];
    return list.find(d => d && d.id === state.activeDayTypeId) || list[0] || null;
}

function patternModel() {
    return { patterns: Array.isArray(state.patterns) ? state.patterns : [], defaultPatternId: state.defaultPatternId };
}

// { shares, source } for one category and one direction on the active day, at SLOT
// resolution (96 values summing to 1): the departure shift needs to move trips by a number
// of slots, which a period-level share cannot express.
function categorySlots(category, direction, dayType) {
    if (!isCategoryEnabled(dayType, category)) return { slots: null, source: 'off' };
    const blocks = resolveBlocks(patternModel(), dayType, null, category, direction);
    const slots = blocksToSlots(blocks);
    let total = 0;
    for (let i = 0; i < SLOTS_PER_DAY; i++) total += slots[i];
    // A direction with no trips at all is legal but leaves nothing to distribute.
    if (!(total > 0)) return { slots: null, source: 'empty' };
    if (Math.abs(total - 1) > 1e-9) for (let i = 0; i < SLOTS_PER_DAY; i++) slots[i] /= total;
    return { slots, source: 'profile' };
}

/**
 * How many slots earlier a departure leaves because the destination must be reached later.
 *
 * Owner, 2026-02-19: "a passenger leaves their home with time of travel taken in advance ...
 * time of leaving home must be taken with consideration of time spent on the way (including
 * waiting for the bus)". So the shift is the journey itself: riding time from the model's own
 * average speed over the pair's distance, plus the model's wait constant. It is deliberately
 * read from `modelConstants`, not invented here, so that when 2.4.3 derives real waits from
 * headways this function improves without being touched.
 */
export function journeyShiftSlots(km) {
    const c = state.modelConstants || {};
    const speed = Number(c.speedKmH) > 0 ? Number(c.speedKmH) : 18;
    const wait = Math.max(0, Number(c.waitTimeMin) || 0);
    const distance = Math.max(0, Number(km) || 0);
    const minutes = (distance / speed) * 60 + wait;
    return Math.max(0, Math.round(minutes / SLOT_MINUTES));
}

// Departure distributions, cached per (place, shift) for the life of one build.
let _shiftCache = new Map();

/**
 * The distribution of DEPARTURES implied by an arrival distribution.
 *
 * Every arrival slot s departs at s - shift. Slots that would fall before midnight fold into
 * the first slot instead of being discarded: a trip cannot leave before the day starts, but it
 * must not leave the day's total either, so folding keeps the vector summing to 1.
 */
export function departureSlotShares(placeId, arrivalSlots, shiftSlots, periods) {
    const shift = Math.max(0, Math.round(Number(shiftSlots) || 0));
    const key = `${placeId}|${shift}`;
    if (_shiftCache.has(key)) return _shiftCache.get(key);
    const shifted = new Float64Array(SLOTS_PER_DAY);
    for (let s = 0; s < SLOTS_PER_DAY; s++) {
        const value = Number(arrivalSlots && arrivalSlots[s]) || 0;
        if (value === 0) continue;
        const target = s - shift;
        shifted[target < 0 ? 0 : target] += value;
    }
    const { shares } = periodSharesFromSlots(shifted, periods);
    _shiftCache.set(key, shares);
    return shares;
}

/**
 * Per-place period share vectors for the active day.
 *
 * Returns { periods, byPlace: Map(placeId -> { in, out }), fallbacks } where `in` is the
 * distribution of journeys ARRIVING at that place and `out` of journeys LEAVING it, each
 * summing to 1 (or null if the place has nothing to mix, which callers treat as "use the
 * flat day", counted in `fallbacks`).
 *
 * Per-place timing overrides are NOT consulted yet: `resolveBlocks` is called with a null
 * cell key, so every place follows its category. Place-level overrides arrive with slice
 * (c), together with the journey-time shift, because both are read at the same point.
 */
export function placePeriodShareTable(places, options = {}) {
    const periods = usablePeriods(options.periods);
    const dayType = options.dayType !== undefined ? options.dayType : activeDayType();
    const byPlace = new Map();
    const cache = new Map();
    // Every place must come back with a vector. A place with nothing to mix (no POI records, or
    // every category switched off for the day) falls back to the flat day and is COUNTED, rather
    // than being silently absent — an absent place would drop its legs out of every period and
    // the periods would no longer add back to the day, which is the one thing 2.4.2 must not do.
    const flatSlots = blocksToSlots(flatBlocks());
    _shiftCache = new Map();
    let fallbacks = 0;

    const vectorFor = (category, direction) => {
        const key = `${category}|${direction}`;
        if (cache.has(key)) return cache.get(key);
        const result = categorySlots(category, direction, dayType);
        cache.set(key, result.slots);
        return result.slots;
    };

    for (const place of places || []) {
        if (!place || !place.id) continue;
        const weights = new Map();
        for (const stopId of place.memberStopIds || []) {
            const stop = state.stopDatabase ? state.stopDatabase[stopId] : null;
            if (!stop) continue;
            for (const category of POI_CATEGORIES) {
                const count_ = Number(stop['pois_attraction_' + category]) || 0;
                if (count_ > 0) weights.set(category, (weights.get(category) || 0) + count_);
            }
        }

        const entries = { in: [], out: [] };
        for (const [category, weight] of weights) {
            for (const direction of ['in', 'out']) {
                const shares = vectorFor(category, direction);
                if (shares && shares.some(v => v > 0)) entries[direction].push({ shares, weight });
            }
        }
        const inSlots = mixShares(entries.in, SLOTS_PER_DAY);
        const outSlots = mixShares(entries.out, SLOTS_PER_DAY);
        if (!inSlots || !outSlots) {
            fallbacks++;
            byPlace.set(place.id, {
                inSlots: flatSlots,
                outSlots: flatSlots,
                in: periodSharesFromSlots(flatSlots, periods).shares,
                out: periodSharesFromSlots(flatSlots, periods).shares,
                fallback: true
            });
            continue;
        }
        byPlace.set(place.id, {
            inSlots,
            outSlots,
            in: periodSharesFromSlots(inSlots, periods).shares,
            out: periodSharesFromSlots(outSlots, periods).shares,
            fallback: false
        });
    }

    return { periods, byPlace, fallbacks };
}

// The flat day's own split, for callers that need the baseline rather than a place.
export function flatPeriodShares(periods = DEFAULT_PERIODS) {
    return periodSharesFromSlots(blocksToSlots(flatBlocks()), usablePeriods(periods)).shares;
}

// What the cached place-pair matrices depend on besides places and zones: the reporting
// windows and the day's timing. Kept cheap and stable - it is read on every cache lookup - but
// it must change whenever an edit could change which period a leg falls in.
export function periodSignature(periods = DEFAULT_PERIODS) {
    const list = usablePeriods(periods);
    const dt = activeDayType();
    const dayPart = dt ? `${dt.id}:${JSON.stringify(dt.categoryPattern || {})}` : 'none';
    const patterns = Array.isArray(state.patterns) ? state.patterns : [];
    const patternPart = patterns.map(p => {
        const profiles = (p && p.profiles) || {};
        const described = Object.keys(profiles).map(cat => `${cat}:${profiles[cat] ? Object.keys(profiles[cat]).join('+') : ''}`).join(',');
        const overrides = p && p.cellOverrides ? Object.keys(p.cellOverrides).length : 0;
        return `${p && p.id}:${described}:${overrides}`;
    }).join(';');
    return `per=${list.map(p => `${p.id}@${p.from}-${p.to}`).join(',')}|dt=${state.activeDayTypeId || ''}:${dayPart}|pat=${patternPart}`;
}
