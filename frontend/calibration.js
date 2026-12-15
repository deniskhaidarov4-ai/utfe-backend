// calibration.js — the one number that can tell us whether the distance decay is right.
//
// The deterrence form (demandmodel.js) has a shape but not yet an anchor: the peaked form needs a
// travel time to peak at, and inventing one is exactly the tuning this project refuses to do. The
// anchor that exists outside the model is the city's OBSERVED average bus trip length, boarding to
// alighting. If the department ever measures it, it belongs here rather than in a console variable
// that nobody writes down — so it has a persisted home (modelConstants.observedTripKm, schema v13) and
// two functions that use it.
//
// What a single observation can and cannot do:
//   · it anchors the PEAK of the peaked form, by converting the observed distance to a travel time
//     with the model's own speed and wait;
//   · it does NOT anchor the decay beyond the peak. That needs a second observation (for instance the
//     share of trips longer than X km), so `decay` stays a stated assumption and the report says so
//     instead of implying a calibration that has not happened.
//
// Pure functions, so the harness can check them without a map or a grid.

import { getDistance } from './geo.js';

export const DEFAULT_SPEED_KMH = 18.0;
export const DEFAULT_WAIT_MIN = 1.5;

function finitePositive(value, fallback = null) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * The travel time, in minutes, that the observed average trip length corresponds to.
 * Returns null when nothing has been measured — an unmeasured anchor must never silently become a
 * number the model then reports as if it were observed.
 */
export function anchorPeakMinutes({ observedTripKm, speedKmH, waitTimeMin } = {}) {
    const km = finitePositive(observedTripKm, null);
    if (km == null) return null;
    const speed = finitePositive(speedKmH, DEFAULT_SPEED_KMH);
    const wait = Number.isFinite(Number(waitTimeMin)) ? Number(waitTimeMin) : DEFAULT_WAIT_MIN;
    const minutes = (km / speed) * 60 + wait;
    return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

/**
 * The model's implied board-to-board trip length, from a wiring result's tour matrix.
 * This is the number to hold against the observation: it is what the model actually does, weighted by
 * how many tours go each way, not what its parameters were set to.
 *
 * Returns { meanKm, medianKm, tours, ready }.
 */
export function meanTourLengthKm(wiring, places) {
    const empty = { meanKm: 0, medianKm: 0, tours: 0, ready: false };
    if (!wiring?.ready || !wiring.tourMatrix) return empty;
    const byId = new Map();
    for (const p of (places || [])) {
        if (p?.centroid) byId.set(p.id, p.centroid);
    }
    const legs = [];
    let tours = 0;
    let kmTotal = 0;
    for (const from in wiring.tourMatrix) {
        const a = byId.get(from);
        if (!a) continue;
        const row = wiring.tourMatrix[from] || {};
        for (const to in row) {
            const b = byId.get(to);
            if (!b) continue;
            const count = Number(row[to]) || 0;
            if (!(count > 0)) continue;
            const km = getDistance(a.lat, a.lon, b.lat, b.lon);
            if (!Number.isFinite(km)) continue;
            tours += count;
            kmTotal += km * count;
            legs.push([km, count]);
        }
    }
    if (!(tours > 0)) return empty;
    legs.sort((x, y) => x[0] - y[0]);
    let running = 0;
    let medianKm = 0;
    for (const [km, count] of legs) {
        running += count;
        if (running >= tours / 2) { medianKm = km; break; }
    }
    return { meanKm: kmTotal / tours, medianKm, tours, ready: true };
}

/**
 * Observed against implied, with the honest verdict.
 *
 * `tolerancePct` is how close counts as agreement. It is a stated rule rather than a judgement call
 * made after seeing the numbers: 15% is wide enough for a four-route network and a POI-derived
 * attraction field, and narrow enough that a wrong shape (3.5 km against an observed 6) fails loudly.
 */
export function calibrationReport({ wiring, places, observedTripKm, speedKmH, waitTimeMin, tolerancePct = 15 } = {}) {
    const implied = meanTourLengthKm(wiring, places);
    const observed = finitePositive(observedTripKm, null);
    const anchor = anchorPeakMinutes({ observedTripKm: observed, speedKmH, waitTimeMin });
    const report = {
        observedKm: observed,
        anchorMinutes: anchor,
        impliedKm: implied.meanKm,
        impliedMedianKm: implied.medianKm,
        tours: implied.tours,
        ready: implied.ready && observed != null,
        differencePct: null,
        verdict: 'unmeasured'
    };
    if (observed == null) {
        report.verdict = 'unmeasured';
        return report;
    }
    if (!implied.ready) {
        report.verdict = 'no model';
        return report;
    }
    const differencePct = (implied.meanKm - observed) / observed * 100;
    report.differencePct = differencePct;
    report.verdict = Math.abs(differencePct) <= tolerancePct ? 'agrees' : (differencePct > 0 ? 'too long' : 'too short');
    return report;
}

if (typeof window !== 'undefined') {
    // One call in the console while the app is open, rather than a script that has to be kept in step
    // with the app. Reads the current workspace, says plainly which of the two forms is on and
    // whether its peak came from an observation or from a placeholder.
    window.calibrationCheck = async ({ tolerancePct = 15 } = {}) => {
        const [{ state }, { computePlaces }, { getDemandPlaceOD, getDeterrence }] = await Promise.all([
            import('./state.js'),
            import('./places.js'),
            import('./demandwiring.js')
        ]);
        const places = computePlaces();
        const wiring = getDemandPlaceOD({ places });
        const constants = state.modelConstants || {};
        const report = calibrationReport({
            wiring,
            places,
            observedTripKm: constants.observedTripKm,
            speedKmH: constants.speedKmH,
            waitTimeMin: constants.waitTimeMin,
            tolerancePct
        });
        const peaks = getDeterrence();
        const lines = [
            `deterrence form: ${peaks.form}${peaks.form === 'peaked' ? ` · peak ${Number(peaks.peakMin).toFixed(1)} min (${peaks.source})` : ''}`,
            report.observedKm == null
                ? 'observed average bus trip length: NOT MEASURED — enter it in Model Settings when it exists'
                : `observed average bus trip length: ${report.observedKm.toFixed(2)} km`,
            report.ready
                ? `model implies: ${report.impliedKm.toFixed(2)} km mean (median ${report.impliedMedianKm.toFixed(2)} km) over ${Math.round(report.tours).toLocaleString()} tours`
                : 'model implies: nothing to compare yet',
            report.differencePct == null
                ? 'verdict: unmeasured — the shape is a hypothesis, and the app says so'
                : `verdict: ${report.verdict} (${report.differencePct > 0 ? '+' : ''}${report.differencePct.toFixed(1)}%, tolerance ±${tolerancePct}%)`
        ];
        console.log(lines.join('\n'));
        return report;
    };
}
