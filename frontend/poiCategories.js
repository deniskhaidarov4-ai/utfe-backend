// poiCategories.js — the eight POI categories, as their own module.
//
// Extracted from state.js in v7. `state.js` is the hub that imports stateful things; pure
// modules (demandProfiles, operatingModel) need the category list but must not import the
// hub, because state.js imports them for its defaults and that would form a cycle. This
// project has already paid for an import cycle once (a deadlocked start with every module
// downloaded and nothing running), so the rule is: a pure module never imports state.js.
//
// state.js re-exports this, so every existing `import { POI_CATEGORIES } from './state.js'`
// keeps working unchanged. Add or remove a category HERE only — the order is meaningful
// (it indexes the 8-wide POI and attraction grids).

export const POI_CATEGORIES = ['office', 'retail', 'factory', 'health', 'edu', 'park', 'culture', 'transport'];

// Display names in one place. The planners see these in the pulse editor, the day-type
// editor and the calibration modal, so a category that reads "🎓 Education" in one screen
// and "edu" in another is a support call waiting to happen.
export const POI_CATEGORY_LABELS = {
    office:    { emoji: '🏢', label: 'Office' },
    retail:    { emoji: '🛍️', label: 'Retail & Food' },
    factory:   { emoji: '🏭', label: 'Factory' },
    health:    { emoji: '🏥', label: 'Health' },
    edu:       { emoji: '🎓', label: 'Education' },
    park:      { emoji: '🌳', label: 'Park' },
    culture:   { emoji: '🎭', label: 'Culture & Stadiums' },
    transport: { emoji: '🚉', label: 'Transport Hubs' }
};

export function categoryLabel(category) {
    const entry = POI_CATEGORY_LABELS[category];
    return entry ? `${entry.emoji} ${entry.label}` : String(category);
}

export const DIRECTION_LABELS = {
    out: { emoji: '➡️', label: 'Outgoing (trips starting here)' },
    in:  { emoji: '⬅️', label: 'Incoming (trips ending here)' }
};
