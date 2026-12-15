// operatingModel.js — defaults and normalisers for the persisted 2.4 data.
//
// This is the shape the v7 migration writes and every load path reads. It is pure
// (no `state` import, no DOM) so the migration gate can be tested in Tier 1 without a
// map and without a live app.
//
// Four entities, all user-owned:
//
//   pattern   HOW one category's trips spread across the day: pulse blocks per category
//             per direction, plus per-cell timing overrides. Patterns are a LIBRARY —
//             named once ("Weekday commuter", "Saturday shopping"), reused by any number
//             of day types. One pattern is the default (owner, 2026-02-19).
//   dayType   WHICH categories run, and which pattern each of them uses. That is all a
//             day type is: a set of switches, not a second copy of the timetable
//             (owner, 2026-02-19 — "day types only indicate which categories of POIs are
//             active or which trip-generation pattern is active for them").
//   vehicle   seats + total capacity. Standing room is derived; the 3 pax/m² figure is a
//             tooltip in the editor, not a stored field (owner, 2026-02-19).
//   service   per route, one of three modes, expanding to one departure list (D5).
//
// Why patterns are a library rather than inline per day type: a planner who tunes
// "Weekday commuter" once should not have to re-draw it for every day type that uses it,
// and two day types sharing a pattern must genuinely share it. Duplication here would mean
// the Monday profile and the Tuesday profile quietly drifting apart.
//
// Design rules enforced here, all from §8d:
//   D4  a day type is an OVERLAY. Loading one must never overwrite tuned weights or
//       scales, so a day type contains no weights and no scales. Nothing to overwrite.
//       This is now structural: a day type holds only switches and references.
//   D12 anything unsourced is marked as a placeholder, in the data, not just in the UI.
//   No speculative bulk: a route only carries a `service` object once one is set. An
//       untouched workspace therefore gains a few small top-level fields and no per-route
//       data — which is what makes the v7 backwards-compatibility proof exact.
//
// Normalisers are idempotent and total: they never throw, never return undefined for a
// field a reader touches, and never produce a half-valid object. Re-normalising an output
// must be a no-op, which Tier 1 asserts.

import { POI_CATEGORIES } from './poiCategories.js';
import { DEFAULT_FLAT_WINDOW, PROFILE_DIRECTIONS, normalizeBlocks, resolvePatternBlocks } from './demandProfiles.js';
import { normalizeService, SERVICE_MODES } from './serviceSchedule.js';
import { vehicleCapacities, ESTIMATE_PAX_PER_M2 } from './demandLevels.js';
import { normalizeSegmentTimes } from './segmentTimes.js';

// The built-in pattern. Empty profiles resolve to a flat 07:00–23:00 day
// (demandProfiles.resolvePatternBlocks), so the default pattern describes exactly the
// pre-2.4 model. Every workspace starts with it, and it is the default.
export const DEFAULT_PATTERN_ID = 'flat';
export const DEFAULT_DAY_TYPE_ID = 'default';

function text(value, fallback = '') {
    return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function nextId(prefix, used) {
    let n = 1;
    while (used.has(`${prefix}${n}`)) n++;
    return `${prefix}${n}`;
}

function normalizeProvenance(raw) {
    const p = (raw && typeof raw === 'object') ? raw : {};
    const source = text(p.source, '') || null;
    // Three cases, in this order: an explicit flag always wins, in both directions;
    // otherwise a stated source means the planner recorded where the numbers came from;
    // otherwise it is unsourced, and unsourced is a PLACEHOLDER. Defaulting the
    // unmarked-and-sourceless case the other way would let an invented profile ship
    // looking measured (D12).
    const placeholder = p.placeholder === true
        ? true
        : (p.placeholder === false ? false : !source);
    return { source, date: text(p.date, '') || null, placeholder };
}

function normalizeProfileEntry(raw) {
    const entry = (raw && typeof raw === 'object') ? raw : {};
    const out = {};
    for (const dir of PROFILE_DIRECTIONS) {
        // Only keep a direction that was actually described; absent means "inherit".
        if (Array.isArray(entry[dir])) out[dir] = normalizeBlocks(entry[dir]).blocks;
    }
    return out;
}

// ── Patterns ─────────────────────────────────────────────────────
export function defaultPattern(id = DEFAULT_PATTERN_ID, name = 'Flat day (07:00–23:00)') {
    return {
        id,
        name,
        // Empty, not pre-filled: absent means "flat", which is today's model, and it
        // keeps a workspace that never draws a profile exactly as small as before.
        profiles: {},
        cellOverrides: {},
        provenance: { source: null, date: null, placeholder: true }
    };
}

export function normalizePattern(raw, fallbackId = DEFAULT_PATTERN_ID) {
    const pat = (raw && typeof raw === 'object') ? raw : {};
    const out = defaultPattern(text(pat.id, fallbackId), text(pat.name, 'Pattern'));

    if (pat.profiles && typeof pat.profiles === 'object') {
        for (const cat of POI_CATEGORIES) {
            const entry = pat.profiles[cat];
            if (entry && typeof entry === 'object') {
                const normalised = normalizeProfileEntry(entry);
                if (Object.keys(normalised).length) out.profiles[cat] = normalised;
            }
        }
    }

    if (pat.cellOverrides && typeof pat.cellOverrides === 'object') {
        for (const cellKey of Object.keys(pat.cellOverrides)) {
            const cell = pat.cellOverrides[cellKey];
            if (!cell || typeof cell !== 'object') continue;
            const perCell = {};
            for (const cat of POI_CATEGORIES) {
                const entry = cell[cat];
                if (entry && typeof entry === 'object') {
                    const normalised = normalizeProfileEntry(entry);
                    if (Object.keys(normalised).length) perCell[cat] = normalised;
                }
            }
            if (Object.keys(perCell).length) out.cellOverrides[cellKey] = perCell;
        }
    }

    out.provenance = normalizeProvenance(pat.provenance);
    return out;
}

// The library must never be empty: a workspace with no pattern has no answer for "how do
// this category's trips spread across the day", and resolvePatternFor would have to
// invent one. So the flat pattern is re-created instead.
export function normalizePatternLibrary(list) {
    const out = [];
    const used = new Set();
    for (const raw of Array.isArray(list) ? list : []) {
        const pat = normalizePattern(raw, nextId('pat', used));
        if (used.has(pat.id)) pat.id = nextId('pat', used);
        used.add(pat.id);
        out.push(pat);
    }
    if (!out.length) out.push(defaultPattern());
    return out;
}

export function findPattern(model, id) {
    const list = Array.isArray(model && model.patterns) ? model.patterns : [];
    return list.find(p => p.id === id) || null;
}

// ── Day types: switches and references only ──────────────────────
export function defaultDayType(id = DEFAULT_DAY_TYPE_ID, name = 'Default day') {
    return {
        id,
        name,
        // false switches a whole category off for this day ("schools closed"). Absent
        // means active, so a new day type runs everything exactly as today's model does.
        categoryEnabled: {},
        // Which pattern each category uses. Absent means "this day type's default",
        // which in turn means the global default pattern.
        categoryPattern: {},
        // Optional per-day-type default. Lets "Sunday" mean "the Sunday pattern for
        // everything" with one setting instead of eight.
        defaultPatternId: null,
        provenance: { source: null, date: null, placeholder: true }
    };
}

export function normalizeDayType(raw, fallbackId = DEFAULT_DAY_TYPE_ID) {
    const dt = (raw && typeof raw === 'object') ? raw : {};
    const out = defaultDayType(text(dt.id, fallbackId), text(dt.name, 'Day type'));

    if (dt.categoryEnabled && typeof dt.categoryEnabled === 'object') {
        for (const cat of POI_CATEGORIES) {
            if (dt.categoryEnabled[cat] === false) out.categoryEnabled[cat] = false;
        }
    }

    if (dt.categoryPattern && typeof dt.categoryPattern === 'object') {
        for (const cat of POI_CATEGORIES) {
            const id = dt.categoryPattern[cat];
            if (typeof id === 'string' && id) out.categoryPattern[cat] = id;
        }
    }

    out.defaultPatternId = (typeof dt.defaultPatternId === 'string' && dt.defaultPatternId) ? dt.defaultPatternId : null;
    out.provenance = normalizeProvenance(dt.provenance);
    return out;
}

// A preset can switch a whole category off for a day type.
export function isCategoryEnabled(dayType, category) {
    const dt = (dayType && typeof dayType === 'object') ? dayType : {};
    const map = dt.categoryEnabled;
    if (!map || typeof map !== 'object') return true;
    return map[category] !== false;
}

// Which pattern applies to a category on a day type, and why. The source is returned so
// the editor can say "inherited from the default pattern" rather than implying the
// planner set it. Order: the category's own pattern, then the day type's default, then
// the workspace default, then the first pattern in the library (which cannot happen after
// normalising, but makes the function total).
export function resolvePatternFor(model, dayType, category) {
    const patterns = Array.isArray(model && model.patterns) ? model.patterns : [];
    const dt = (dayType && typeof dayType === 'object') ? dayType : {};

    const ownId = dt.categoryPattern && dt.categoryPattern[category];
    if (ownId) {
        const found = patterns.find(p => p.id === ownId);
        if (found) return { pattern: found, id: found.id, source: 'category' };
    }

    const dayDefault = dt.defaultPatternId;
    if (dayDefault) {
        const found = patterns.find(p => p.id === dayDefault);
        if (found) return { pattern: found, id: found.id, source: 'dayTypeDefault' };
    }

    const globalDefault = (model && model.defaultPatternId) || DEFAULT_PATTERN_ID;
    const found = patterns.find(p => p.id === globalDefault) || patterns[0] || null;
    return { pattern: found, id: found ? found.id : null, source: 'default' };
}

// The one call the model needs: what timing does this category have, in this cell, on
// this day? Combines the day-type question (which pattern) with the pattern question
// (cell override, then category profile, then flat).
export function resolveBlocks(model, dayType, cellKey, category, direction) {
    const { pattern } = resolvePatternFor(model, dayType, category);
    return resolvePatternBlocks(pattern, cellKey, category, direction);
}

// ── Vehicles: seats + capacity, and nothing derived ──────────────
// The record holds exactly what the department entered. Standing room and total capacity
// are computed from it by demandLevels.vehicleCapacities() and never stored, because a
// stored derivation is a second copy that will eventually disagree with its source.
export function normalizeVehicle(raw, fallbackId = 'veh1') {
    const v = (raw && typeof raw === 'object') ? raw : {};
    return {
        id: text(v.id, fallbackId),
        name: text(v.name, 'Unnamed vehicle'),
        seated: Math.max(0, Math.floor(Number(v.seated) || 0)),
        // The department's own estimate of what the vehicle carries. Deliberately NOT
        // stored as a standing area: the 3 pax/m² rule lives in the editor tooltip only
        // (owner, 2026-02-19).
        capacity: Math.max(0, Math.floor(Number(v.capacity) || 0)),
        note: text(v.note, '') || null
    };
}

// A vehicle must carry somebody. Rejecting here (rather than at divide time) keeps a
// zero-capacity vehicle from silently reporting level 1 forever.
export function isUsableVehicle(vehicle) {
    return vehicleCapacities(vehicle).total > 0;
}

export function normalizeVehicleLibrary(list) {
    const out = [];
    const used = new Set();
    for (const raw of Array.isArray(list) ? list : []) {
        const v = normalizeVehicle(raw, nextId('veh', used));
        if (used.has(v.id)) v.id = nextId('veh', used);
        used.add(v.id);
        out.push(v);
    }
    return out;
}

export function findVehicle(library, id) {
    if (!id) return null;
    return (Array.isArray(library) ? library : []).find(v => v.id === id) || null;
}

// What the vehicle editor must refuse to save, in words a planner can act on.
export function validateVehicle(vehicle) {
    const errors = [];
    const caps = vehicleCapacities(vehicle);
    if (caps.seated <= 0 && caps.total <= 0) errors.push('a vehicle must carry somebody');
    if (caps.capacityMissing) errors.push('capacity is empty, so the vehicle would never show a load above level 3');
    // Total capacity below the seat count is impossible, not merely unusual: there cannot be
    // fewer places than seats. Equal is fine (a seats-only vehicle).
    if (caps.capacityBelowSeats) {
        errors.push(`total capacity ${caps.typedCapacity} is below the ${caps.seated} seats — capacity can be equal to or above the seat count, never below`);
    }
    return { ok: errors.length === 0, errors };
}

// ── Per-route service ────────────────────────────────────────────
// Shape: { base: <service spec>, byDayType: { [dayTypeId]: <service spec> } }. `base` is
// what a route runs when a day type says nothing, so a day-type service override is
// additive later, not another schema bump (D5).
export function normalizeRouteService(raw) {
    if (!raw || typeof raw !== 'object') return null;
    // Tolerate a bare service spec (no base/byDayType wrapper) so a hand-written import,
    // or an editor that posts the spec directly, still lands correctly.
    const looksWrapped = ('base' in raw) || ('byDayType' in raw);
    const baseRaw = looksWrapped ? raw.base : raw;
    const base = baseRaw ? normalizeService(baseRaw) : null;
    const byDayType = {};
    if (looksWrapped && raw.byDayType && typeof raw.byDayType === 'object') {
        for (const id of Object.keys(raw.byDayType)) {
            const spec = raw.byDayType[id];
            if (spec && typeof spec === 'object') byDayType[id] = normalizeService(spec);
        }
    }
    if (!base && !Object.keys(byDayType).length) return null;
    return { base, byDayType };
}

export function resolveService(route, dayTypeId = DEFAULT_DAY_TYPE_ID) {
    const wrapped = normalizeRouteService(route && route.service);
    if (!wrapped) return { spec: null, source: 'none' };
    const byDay = wrapped.byDayType[dayTypeId];
    if (byDay) return { spec: byDay, source: 'dayType' };
    if (wrapped.base) return { spec: wrapped.base, source: 'base' };
    return { spec: null, source: 'none' };
}

// The planning threshold, expressed as a level rather than a load factor (D14).
export function normalizeTargetLevel(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    const level = Math.round(n);
    if (level < 1 || level > 5) return null;
    return level;
}

// ── The container ────────────────────────────────────────────────
export function defaultOperatingModel() {
    const patterns = [defaultPattern()];
    const dayTypes = [defaultDayType()];
    return {
        patterns,
        defaultPatternId: patterns[0].id,
        dayTypes,
        activeDayTypeId: dayTypes[0].id,
        vehicleLibrary: []
    };
}

export function normalizeOperatingModel(raw) {
    const src = (raw && typeof raw === 'object') ? raw : {};
    const fallback = defaultOperatingModel();

    const patterns = normalizePatternLibrary(
        Array.isArray(src.patterns) && src.patterns.length ? src.patterns : fallback.patterns
    );
    const patternIds = new Set(patterns.map(p => p.id));

    // The default pattern must exist. A dangling id would silently fall through to the
    // first pattern, which is a different profile than the planner chose.
    const requestedDefault = text(src.defaultPatternId, '');
    const defaultPatternId = patternIds.has(requestedDefault) ? requestedDefault : patterns[0].id;

    const dayTypes = [];
    const usedIds = new Set();
    const rawList = Array.isArray(src.dayTypes) && src.dayTypes.length ? src.dayTypes : fallback.dayTypes;
    for (const rawDay of rawList) {
        const dt = normalizeDayType(rawDay, nextId('dt', usedIds));
        if (usedIds.has(dt.id)) dt.id = nextId('dt', usedIds);
        usedIds.add(dt.id);
        // Drop references to patterns that no longer exist. resolvePatternFor would
        // otherwise quietly fall back and hide the fact that a pattern was deleted; the
        // editor must refuse to delete a pattern that is in use.
        for (const cat of Object.keys(dt.categoryPattern)) {
            if (!patternIds.has(dt.categoryPattern[cat])) delete dt.categoryPattern[cat];
        }
        if (dt.defaultPatternId && !patternIds.has(dt.defaultPatternId)) dt.defaultPatternId = null;
        dayTypes.push(dt);
    }

    const requested = text(src.activeDayTypeId, '');
    const activeDayTypeId = dayTypes.some(d => d.id === requested) ? requested : dayTypes[0].id;

    return {
        patterns,
        defaultPatternId,
        dayTypes,
        activeDayTypeId,
        vehicleLibrary: normalizeVehicleLibrary(src.vehicleLibrary)
    };
}

export function findDayType(model, id) {
    const list = Array.isArray(model && model.dayTypes) ? model.dayTypes : [];
    return list.find(d => d.id === id) || list[0] || null;
}

// ── Applying a persisted payload to live state ───────────────────
// ONE function for every path that turns a stored payload into live state: the cold load
// (hydration.js) and the import button (workspace.js). It exists because they drifted: hydration
// restored the operating model and the import path's hand-written field list did not, so exporting
// a workspace and importing it back silently dropped the vehicle library, the pattern library, the
// day types and the per-segment travel times. Duplicating an assignment list is how that happens,
// so the list lives in exactly one place now.
//
// `target` is passed in rather than imported: a pure module never imports `state.js` (§8e A1).
export function applyPersistedOperatingModel(target, payload) {
    const src = (payload && typeof payload === 'object') ? payload : {};
    const model = normalizeOperatingModel(src);
    target.patterns = model.patterns;
    target.defaultPatternId = model.defaultPatternId;
    target.dayTypes = model.dayTypes;
    target.activeDayTypeId = model.activeDayTypeId;
    target.vehicleLibrary = model.vehicleLibrary;
    // v8: travel-time overrides. Normalised on the way in so a payload that skipped the migration
    // still yields an object rather than undefined.
    target.segmentTimes = normalizeSegmentTimes(src.segmentTimes);
    return model;
}

export { normalizeService, SERVICE_MODES, DEFAULT_FLAT_WINDOW, ESTIMATE_PAX_PER_M2, resolvePatternBlocks };
