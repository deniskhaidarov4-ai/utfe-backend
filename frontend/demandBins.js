// demandBins.js — bin edges and colours for the demand heatmap layers.
//
// Pure: no Leaflet, no state, no DOM. Lives apart from mapLayers.js so the
// harness can pin the binning without booting a map.
//
// Why not plain quantiles: destination density is heavy-tailed (measured on
// the 126-stop workspace: median 42, q75 522, q90 4,108, max 98,736
// trips/km²/day). Quantile bins put the entire top quintile — a 100× range
// covering the whole central city — into one darkest colour, and the map
// reads as a uniform wash exactly where the differences matter. These edges
// are concentration-weighted instead: median, upper quartile, then decile and
// percentile breaks. Half the zones (the outskirts) share the palest bin, and
// the tail is split where its mass actually changes: residential core /
// commercial strips / CBD / peaks.

export const TRIP_COLORS = [
    [255, 245, 200], // palest — the outskirts, where most zones sit
    [254, 217, 118],
    [253, 175, 77],
    [242, 112, 58],
    [217, 58, 43],
    [158, 18, 45],
    [92, 10, 34]     // darkest — the peaks
];

export function demandQuantile(sorted, q) {
    const pos = Math.max(0, Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1))));
    return sorted[pos];
}

/**
 * Bin edges for a demand density sample. `bins` colours → bins-1 edges.
 *
 * SEVEN classes use the concentration-weighted schedule: median, upper quartile, top
 * decile, and then the tail above the top decile split into four classes of EQUAL RATIO.
 * FIVE classes keep their original schedule (median / q75 / q90 / q97), which the Tier 1
 * gate pins. Any other count falls back to even quantiles. Edges are de-duplicated and
 * kept strictly ascending, so a flat distribution never produces an empty class; fewer
 * edges simply means fewer classes, which tripBin handles.
 *
 * Why the tail is split by ratio and not by quantile (owner, 2026-02-19: the high-value
 * zones had no contrast, worst of all on total trip density). Quantiles at median / q75 /
 * q90 / q97 left everything above the 97th percentile — the whole city centre — in ONE
 * colour, and on a heavy-tailed layer that class spans more than an order of magnitude in
 * value. Splitting the tail geometrically between q90 and the maximum gives each of the
 * four top classes the same multiplicative width, so they can actually be told apart.
 * Half the zones (the outskirts) still share the palest class, which is the property the
 * earlier quantile design was protecting.
 */
export function demandBinThresholds(values, bins = TRIP_COLORS.length) {
    if (!values.length) return [];
    const sorted = values.slice().sort((a, b) => a - b);
    const thresholds = [];
    // Strictly ascending, so a repeated edge can never create an empty class.
    const push = (t) => {
        if (!Number.isFinite(t)) return;
        const last = thresholds[thresholds.length - 1];
        if (last !== undefined && !(t > last)) return;
        thresholds.push(t);
    };

    if (bins === 7) {
        // The new seven-class schedule: median, upper quartile, then the tail above the
        // top decile as four classes of EQUAL RATIO between q90 and the maximum.
        push(demandQuantile(sorted, 0.5));
        push(demandQuantile(sorted, 0.75));
        const tailBase = demandQuantile(sorted, 0.9);
        const tailTop = sorted[sorted.length - 1];
        const tailClasses = 4; // tailBase .. tailTop as four classes of equal ratio
        if (tailBase > 0 && tailTop > tailBase) {
            push(tailBase);
            const ratio = tailTop / tailBase;
            for (let k = 1; k < tailClasses; k++) push(tailBase * Math.pow(ratio, k / tailClasses));
            return thresholds;
        }
        // Degenerate tail — most zones zero, or no spread at all. Fall back to even
        // quantiles so the classes still partition the sample instead of collapsing to two.
        thresholds.length = 0;
    } else if (bins === 5) {
        // The pre-7-class schedule, unchanged. The Tier 1 gate pins it (four edges, top
        // bin ≤5% of zones), and a caller that asks for five classes should get the five
        // class behaviour rather than a scheme shaped for seven.
        for (const q of [0.5, 0.75, 0.9, 0.97]) push(demandQuantile(sorted, q));
        return thresholds;
    }

    for (let i = 1; i < bins; i++) push(demandQuantile(sorted, i / bins));
    return thresholds;
}

/** Bin index for `value` against ascending thresholds; bins = thresholds+1. */
export function tripBin(value, thresholds) {
    for (let i = 0; i < thresholds.length; i++) {
        if (value <= thresholds[i]) return i;
    }
    return thresholds.length;
}
