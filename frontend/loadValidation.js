// loadValidation.js — "does the model agree with the street?", asked one observation at a time.
//
// 2.4.4 (measured half). 2.4.4a gave the department's own counts a home (observations.js). This
// module is what that home was built for: it JOINS each observed row to the model's prediction for
// the SAME route, leg, stop and departure, and reports how the two compare. Nothing else.
//
// PURE AND INERT. No state import, no DOM, no allocation, no demand model, no schema. It reads an
// observations map and a capacity report (routeCapacity.buildRouteCapacity's own output) and returns
// a report. It cannot move a number anywhere in the app, which is the property that lets the
// comparison exist before anybody trusts it.
//
// ONE BAND SCHEME. The model's level for a stop is whatever capacityLoads.perDepartureLoads()
// already projected through demandLevels.assessLoad() — this module reads that figure, it does not
// re-band a head count, and it never builds a second scale. The labels a vehicle can actually reach
// come from demandLevels.levelLabels(), so a seats-only bus (1-2-5) is not scored as if 3 and 4
// existed for it.
//
// WHAT IS COMPARED WITH WHAT. An observation says "at this stop, on this departure, the bus was
// level N" — so it is compared with the model's load AT THAT STOP on THAT DEPARTURE, not with the
// departure's peak. A peak would flatter or punish a row that describes one point in the run.
//
// "5+" IS NOT A LEVEL, HERE OR THERE. observations.js stores it as `{ level: null, passUp: true }`.
// Scored, it becomes the separate column PASS_UP_LABEL, and it matches only when the model shows
// unmet demand at that stop (capacityLoads' `unmet`, i.e. people refused boarding). It is NEVER
// satisfied by a model level of 5, because a bus exactly full with nobody left behind is a different
// fact from a bus that refused people (demandLevels header). One consequence, deliberately chosen:
// an observed 5 against a model that refused people is a MISS on the exact column but counts as
// within ±1 — the tolerance treats PASS_UP_LABEL as the position just beyond level 5, and never as an
// exact match against it.
//
// UNSATURATED ROWS ARE WHERE THE MODEL IS FALSIFIABLE. Below capacity a wrong level is a wrong
// head count with room to spare, so an exact match is required there; at or above capacity the level
// saturates at 5 by construction, so exact agreement is cheap and weak evidence. The split is read
// from the capacity report (`capacityPerRun` against the stop's own `onboard`), never from a flag on
// the row: a test that sets the flag would only be testing the flag.
//
// THE GATE IS NOT PASSED, AND THIS MODULE WILL NOT SAY IT IS. Every figure here is provenance
// `uncalibrated`: the demand model's level has never been fitted to these rows (§9 slice 4), no
// tolerance has been agreed with the department in advance, and a handful of watched runs is not a
// sample. A gate is a promise made BEFORE the numbers are seen; a report that could declare itself
// passed after them is not a gate. So `gate.passed` is always false, and the blocking list says what
// is missing.
//
// ABSENT MEANS EMPTY, AND EMPTY IS NOT A RESULT. With no rows the report is `{ ready: false, reason }`
// — never an all-zero matrix, because a matrix of zeros reads as "the model agrees perfectly with
// nothing", which is the most dangerous number this feature could print. Synthetic rows are never
// substituted.

import { LEVEL_MIN, LEVEL_MAX, PASS_UP_LABEL, levelLabels } from './demandLevels.js';
import { listObservations, coverage, routeLegs, OBSERVATION_SEPARATOR } from './observations.js';
import { MINUTES_PER_DAY, minutesToTime } from './demandProfiles.js';

export const VALIDATION_PROVENANCE = 'uncalibrated';
export const GATE_ID = '2.4.4';

// The two axes of the confusion matrix, in reading order. `PASS_UP_LABEL` is the extra column.
export const OBSERVED_LABELS = Object.freeze([
    ...Array.from({ length: LEVEL_MAX - LEVEL_MIN + 1 }, (_, i) => LEVEL_MIN + i),
    PASS_UP_LABEL
]);
export const PREDICTED_LABELS = OBSERVED_LABELS;

export const VALIDATION_NOTE =
    'Observed-vs-predicted agreement is evidence about the model, not a calibration: nothing in the ' +
    'demand model has been fitted to these rows.';

function refuse(reason) { return { ok: false, reason }; }

// A label's position on the tolerance scale. PASS_UP_LABEL sits one step beyond the top level, so
// "observed 5, model refused people" is a near miss and never an exact match. Used ONLY by the ±1
// tolerance; equality is always compared as labels, exactly.
function scalePosition(label) {
    if (label === PASS_UP_LABEL) return LEVEL_MAX + 1;
    const n = Number(label);
    return Number.isFinite(n) ? n : null;
}

function minuteOfDay(value) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return null;
    return ((n % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
}

function clockLabel(minutes) {
    return minutesToTime(minutes);
}

// Routes/reports arrive keyed by `routeKey` or by `opKey||routeKey`, or as an array of objects
// carrying their own key. All three are indexed here so the caller can pass whichever it has.
function indexByRouteKey(source) {
    const map = new Map();
    if (!source) return map;
    if (source instanceof Map) {
        for (const [key, value] of source) if (key) map.set(String(key), value);
        return map;
    }
    const pairs = Array.isArray(source)
        ? source.map(entry => {
            if (!entry || typeof entry !== 'object') return [null, entry];
            const key = entry.opKey ? `${entry.opKey}${OBSERVATION_SEPARATOR}${entry.routeKey}` : entry.routeKey;
            return [key || null, entry];
        })
        : Object.keys(source).map(key => [key, source[key]]);
    for (const [key, value] of pairs) {
        if (key) map.set(String(key), value);
    }
    return map;
}

function lookup(index, opKey, routeKey) {
    return index.get(`${opKey}${OBSERVATION_SEPARATOR}${routeKey}`) || index.get(routeKey) || null;
}

// The departure a row names, in the window the report was solved for. A night window shifts its
// departures past midnight (capacityLoads.departureWeights), so a clock minute is matched on the
// clock first and on the wrapped minute second — never approximately, and never by nearest.
function departureFor(loads, departureMin) {
    const departures = Array.isArray(loads && loads.departures) ? loads.departures : [];
    const target = minuteOfDay(departureMin);
    if (target === null) return null;
    let wrapped = null;
    for (const departure of departures) {
        const minute = Number(departure && departure.minute);
        if (!Number.isFinite(minute)) continue;
        if (minute === target) return departure;
        if (wrapped === null && minuteOfDay(minute) === target) wrapped = departure;
    }
    return wrapped;
}

// Join one observation to the model's prediction for that exact point of that exact run.
//
// Returns `{ ok: true, value }` with the comparison, or `{ ok: false, reason }` — a row that cannot
// be joined is REPORTED, never guessed at and never dropped silently, because a dropped row would
// disappear from the denominator and quietly improve the agreement rate.
function judgeRow(row, route, report) {
    if (route) {
        const legs = routeLegs(route);
        const leg = legs.find(l => l.legIndex === row.legIndex);
        if (!leg) {
            return refuse(legs.length
                ? `leg ${row.legIndex + 1} does not exist on this route (it has ${legs.length === 1 ? '1 leg' : `${legs.length} legs`})`
                : 'this route has no stops, so it has no leg to compare with');
        }
        if (!leg.stops.includes(row.stopId)) {
            return refuse(`${row.stopId} is not on leg ${row.legIndex + 1} of this route`);
        }
    }

    if (!report) {
        return refuse('no capacity report was supplied for this route, so there is no projection to compare with');
    }
    if (report.available === false) {
        return refuse(`the model has no capacity report for this route: ${report.reason || 'not available'}`);
    }
    const loads = report.loads;
    if (!loads || !Array.isArray(loads.departures)) {
        return refuse('this capacity report carries no per-departure loads, so it projects no level');
    }
    const departure = departureFor(loads, row.departureMin);
    if (!departure) {
        return refuse(`the model has no departure at ${clockLabel(row.departureMin)} for this route in the window it was solved for`);
    }
    const legs = Array.isArray(departure.legs) ? departure.legs : [];
    const leg = legs.find(l => l && l.legIndex === row.legIndex);
    if (!leg) {
        return refuse(`the model's ${clockLabel(row.departureMin)} departure has no leg ${row.legIndex + 1}`);
    }
    const stops = (Array.isArray(leg.stops) ? leg.stops : []).filter(s => s && s.stopId === row.stopId);
    if (!stops.length) {
        return refuse(`${row.stopId} is not a stop the model visits on leg ${row.legIndex + 1} of that departure`);
    }
    // A leg that revisits a stop is joined on the FIRST visit, which is where capacityLoads charges
    // the whole flow (its legRows() rule), so the two agree about which visit carries the people.
    const stop = stops[0];

    const vehicle = report.vehicle || null;
    const capacityKnown = report.capacityKnown !== false;
    const modelLevel = Number.isFinite(stop.level) ? stop.level : null;
    if (!capacityKnown || modelLevel === null) {
        return refuse('the model has no capacity for this route (no vehicle assigned), so it projects no level to compare with');
    }

    const modelUnmet = Number(stop.unmet) || 0;
    const modelPassUp = stop.passUp === true || modelUnmet > 0;
    const observed = row.passUp ? PASS_UP_LABEL : row.level;
    const predicted = modelPassUp ? PASS_UP_LABEL : modelLevel;
    const observedAt = scalePosition(observed);
    const predictedAt = scalePosition(predicted);

    // Saturation is read from the REPORT: this stop's own head count against the capacity per run
    // the report was built with. Nothing on the observation decides it.
    const capacityPerRun = Number(report.capacityPerRun);
    const onboard = Number(stop.onboard);
    const saturated = Number.isFinite(capacityPerRun) && capacityPerRun > 0 && Number.isFinite(onboard)
        ? onboard >= capacityPerRun
        : null;

    return {
        ok: true,
        value: {
            opKey: row.opKey,
            routeKey: row.routeKey,
            legIndex: row.legIndex,
            stopId: row.stopId,
            departureMin: row.departureMin,
            observed,
            predicted,
            modelLevel,
            modelPassUp,
            modelUnmet,
            modelOnboard: Number.isFinite(onboard) ? onboard : null,
            capacityPerRun: Number.isFinite(capacityPerRun) && capacityPerRun > 0 ? capacityPerRun : null,
            saturated,
            exact: observed === predicted,
            withinOne: observedAt !== null && predictedAt !== null && Math.abs(observedAt - predictedAt) <= 1,
            // The labels this vehicle's scale actually contains (1-5, or 1-2-5 for a seats-only
            // bus). An observation outside them is scored — it cannot match — and flagged, because
            // it usually means the department and the model are describing different vehicles.
            vehicleLabels: vehicle ? levelLabels(vehicle) : null
        }
    };
}

function newConfusion() {
    return OBSERVED_LABELS.map(() => PREDICTED_LABELS.map(() => 0));
}

function addToConfusion(matrix, observed, predicted) {
    const i = OBSERVED_LABELS.indexOf(observed);
    const j = PREDICTED_LABELS.indexOf(predicted);
    if (i >= 0 && j >= 0) matrix[i][j] += 1;
}

function newTally() {
    return { scored: 0, exact: 0, withinOne: 0, confusion: newConfusion() };
}

function record(tally, judgement) {
    tally.scored += 1;
    if (judgement.exact) tally.exact += 1;
    if (judgement.withinOne) tally.withinOne += 1;
    addToConfusion(tally.confusion, judgement.observed, judgement.predicted);
}

function confusionReport(matrix) {
    return {
        provenance: VALIDATION_PROVENANCE,
        observedLabels: OBSERVED_LABELS.slice(),
        predictedLabels: PREDICTED_LABELS.slice(),
        counts: matrix.map(row => row.slice()),
        observedTotals: OBSERVED_LABELS.map((_, i) => matrix[i].reduce((a, b) => a + b, 0)),
        predictedTotals: PREDICTED_LABELS.map((_, j) => matrix.reduce((a, row) => a + row[j], 0))
    };
}

function agreementReport(tally, extra = {}) {
    return {
        provenance: VALIDATION_PROVENANCE,
        scored: tally.scored,
        exact: tally.exact,
        withinOne: tally.withinOne,
        // Null, not zero: no rows is "not measured", and 0 would read as a measured failure.
        exactRate: tally.scored ? tally.exact / tally.scored : null,
        withinOneRate: tally.scored ? tally.withinOne / tally.scored : null,
        ...extra
    };
}

// Which routes the department KNOWS are saturated, against what the model says. Both lists are
// route keys (`op||route` when the caller knows the operator, else `route`), so a route that appears
// in one list and not the other is visible without a fuzzy match.
function normalizeRouteList(list) {
    if (!Array.isArray(list)) return null;
    const keys = [];
    for (const entry of list) {
        if (typeof entry === 'string' && entry.trim()) keys.push(entry.trim());
        else if (entry && typeof entry === 'object' && entry.routeKey) {
            keys.push(entry.opKey ? `${entry.opKey}${OBSERVATION_SEPARATOR}${entry.routeKey}` : String(entry.routeKey));
        }
    }
    return [...new Set(keys)].sort();
}

function modelSaturatedRoutes(reportIndex) {
    const out = [];
    for (const [key, report] of reportIndex) {
        const totals = report && report.loads && report.loads.totals;
        if (!totals) continue;
        const runs = Number(totals.saturated);
        const capacityPerRun = Number(report && report.capacityPerRun);
        const peakLoad = Number(totals.peakLoad);
        const saturated = Number.isFinite(runs) && totals.saturated !== null
            ? runs > 0
            : (Number.isFinite(capacityPerRun) && capacityPerRun > 0 && Number.isFinite(peakLoad) ? peakLoad >= capacityPerRun : false);
        if (saturated) out.push(key);
    }
    return out.sort();
}

function saturatedRouteComparison(departmentList, reportIndex) {
    if (departmentList === null) {
        return {
            status: 'unmeasured',
            provenance: VALIDATION_PROVENANCE,
            note: 'the department has not supplied the routes it knows are saturated, so "is the model right about saturation" cannot be asked'
        };
    }
    const model = modelSaturatedRoutes(reportIndex);
    const modelSet = new Set(model);
    const departmentSet = new Set(departmentList);
    const measured = new Set(reportIndex.keys());
    return {
        status: 'measured',
        provenance: VALIDATION_PROVENANCE,
        department: departmentList.slice(),
        model,
        agree: departmentList.filter(key => modelSet.has(key)),
        // The model is quiet where the department saw people left behind: crowding understated.
        departmentOnly: departmentList.filter(key => !modelSet.has(key)),
        // The model refuses passengers on a route the department does not list as saturated.
        modelOnly: model.filter(key => !departmentSet.has(key)),
        // Routes in the department's list the model has no capacity report for, so nothing was
        // compared — reported rather than counted as disagreement.
        unmeasured: departmentList.filter(key => !measured.has(key) && !modelSet.has(key)),
        note: 'model saturation is a departure whose peak head count reached the vehicle capacity in the window the report covers'
    };
}

/**
 * Compare the department's observed loads with the model's projection.
 *
 *     validateObservations({
 *         observations,              // the persisted map (observations.normalizeObservations shape)
 *         routes,                    // routeKey (or opKey||routeKey) -> route object; used to check
 *                                    // the leg/stop the row names. Optional.
 *         capacityReports,           // routeKey (or opKey||routeKey) -> buildRouteCapacity() output,
 *                                    // or an array of them. Rows without one are reported unscorable.
 *         departmentSaturatedRoutes  // the routes the department KNOWS are saturated. Optional: omit
 *                                    // it and the comparison says `unmeasured` rather than guessing.
 *     })
 *
 * Returns `{ ready: false, reason }` when there is nothing observed — never an empty matrix — or a
 * report whose every figure carries provenance 'uncalibrated' and whose gate is NOT passed.
 */
export function validateObservations({ observations, routes, capacityReports, departmentSaturatedRoutes } = {}) {
    const rows = listObservations(observations);
    const cov = coverage(observations);
    const departmentList = normalizeRouteList(departmentSaturatedRoutes);

    if (!rows.length) {
        return {
            ready: false,
            provenance: VALIDATION_PROVENANCE,
            reason: 'no observed loads have been entered, so the model has nothing to be compared with. '
                + 'Record what the department counted for a route, leg, stop and departure first.',
            coverage: { count: 0, routes: [], departures: 0, scorable: 0, unscorable: 0 },
            gate: gateReport({ scorable: 0, unsaturated: null, saturatedRoutes: departmentList === null ? 'unmeasured' : 'measured' })
        };
    }

    const routeIndex = indexByRouteKey(routes);
    const reportIndex = indexByRouteKey(capacityReports);
    const overall = newTally();
    const unsaturated = newTally();
    const saturated = newTally();
    const unmeasuredSaturation = newTally();
    const perRoute = new Map();
    const unscorable = [];
    const offScale = [];
    const passUpMisses = [];
    let passUpMatched = 0;
    let observedPassUp = 0;
    let modelPassUpNotObserved = 0;

    for (const row of rows) {
        const judgement = judgeRow(row, lookup(routeIndex, row.opKey, row.routeKey), lookup(reportIndex, row.opKey, row.routeKey));
        if (!judgement.ok) {
            unscorable.push({
                opKey: row.opKey, routeKey: row.routeKey, legIndex: row.legIndex,
                stopId: row.stopId, departureMin: row.departureMin, reason: judgement.reason
            });
            continue;
        }
        const value = judgement.value;
        const routeTally = perRoute.get(`${row.opKey}${OBSERVATION_SEPARATOR}${row.routeKey}`)
            || { key: `${row.opKey}${OBSERVATION_SEPARATOR}${row.routeKey}`, opKey: row.opKey, routeKey: row.routeKey, tally: newTally() };

        record(overall, value);
        record(routeTally.tally, value);
        perRoute.set(routeTally.key, routeTally);

        if (value.saturated === true) record(saturated, value);
        else if (value.saturated === false) record(unsaturated, value);
        else record(unmeasuredSaturation, value);

        if (value.vehicleLabels && value.observed !== PASS_UP_LABEL && !value.vehicleLabels.includes(value.observed)) {
            offScale.push({
                opKey: row.opKey, routeKey: row.routeKey, legIndex: row.legIndex, stopId: row.stopId,
                departureMin: row.departureMin, observed: value.observed, vehicleLabels: value.vehicleLabels
            });
        }

        if (value.observed === PASS_UP_LABEL) {
            observedPassUp += 1;
            const miss = {
                opKey: row.opKey, routeKey: row.routeKey, legIndex: row.legIndex, stopId: row.stopId,
                departureMin: row.departureMin,
                modelLevel: value.modelLevel, modelUnmet: value.modelUnmet, modelOnboard: value.modelOnboard
            };
            if (value.modelPassUp) passUpMatched += 1;
            else passUpMisses.push(miss);
        } else if (value.modelPassUp) {
            modelPassUpNotObserved += 1;
        }
    }

    // Deterministic order: the per-route table and every miss list are sorted by identity.
    const routeRows = [...perRoute.values()]
        .sort((a, b) => a.key.localeCompare(b.key))
        .map(entry => ({
            key: entry.key,
            opKey: entry.opKey,
            routeKey: entry.routeKey,
            ...agreementReport(entry.tally),
            confusion: confusionReport(entry.tally.confusion)
        }));

    const unsaturatedReport = agreementReport(unsaturated, {
        // Below capacity the band is falsifiable: a wrong level there is a wrong head count.
        required: 'exact',
        exactShortfall: unsaturated.scored - unsaturated.exact,
        note: 'below capacity the level is a band with room to spare, so an exact match is required'
    });
    const saturatedReport = agreementReport(saturated, {
        required: null,
        note: 'at or above capacity the level saturates at the top band, so agreement here is weak evidence'
    });

    const gate = gateReport({
        scorable: overall.scored,
        unsaturated: unsaturatedReport,
        saturatedRoutes: departmentList === null ? 'unmeasured' : 'measured'
    });

    return {
        ready: true,
        provenance: VALIDATION_PROVENANCE,
        gate,
        coverage: {
            count: cov.count,
            routes: cov.routes.slice(),
            departures: cov.departures,
            scorable: overall.scored,
            unscorable: unscorable.length
        },
        confusion: confusionReport(overall.confusion),
        agreement: agreementReport(overall),
        routes: routeRows,
        split: {
            provenance: VALIDATION_PROVENANCE,
            unsaturated: unsaturatedReport,
            saturated: saturatedReport,
            // A row whose report states no capacity per run cannot be placed in either bucket. It is
            // counted here, never folded into "unsaturated" where a miss would look worse than it is,
            // nor into "saturated" where it would look better.
            unmeasured: agreementReport(unmeasuredSaturation)
        },
        passUp: {
            provenance: VALIDATION_PROVENANCE,
            observed: observedPassUp,
            matched: passUpMatched,
            missed: passUpMisses.length,
            // Every observed pass-up the model does NOT reproduce, with the model's own figures for
            // that stop so the row can be argued with rather than merely counted.
            misses: passUpMisses,
            // The other direction: the model refuses passengers where the department recorded a bus
            // at a level and nobody left behind. Overstated crowding.
            modelOnly: modelPassUpNotObserved,
            note: 'an observed 5+ is matched only by unmet demand at the same stop on the same departure; a model level of 5 with nobody refused is NOT a match'
        },
        saturatedRoutes: saturatedRouteComparison(departmentList, reportIndex),
        unscorable,
        offScale,
        assumptions: [
            'an observation is compared with the model\'s load at that stop on that departure, not with the departure\'s peak',
            'the model\'s level is capacityLoads.perDepartureLoads()\' own projection through demandLevels.assessLoad(); no second band scheme exists here',
            'the match is exact on route, leg, stop and departure minute; nothing is interpolated between departures',
            '5+ is scored as a position beyond level 5 for the ±1 tolerance only, and is never an exact match against a model level of 5',
            'saturated/unsaturated is read from the capacity report (this stop\'s head count against capacity per run), not from the observation',
            '"Only riders with no later departure and no same-place-pair route left in this period are rejected; walking, cycling and taxis are not modelled."'
        ],
        note: VALIDATION_NOTE
    };
}

// The gate, stated once. `passed` is false by construction: see the header. The criteria are listed
// so a reader can see which of them the current table actually meets, without any of them being
// allowed to flip the verdict.
function gateReport({ scorable, unsaturated, saturatedRoutes }) {
    const exact = unsaturated && unsaturated.scored > 0 ? unsaturated.exactRate === 1 : null;
    const criteria = [
        {
            id: 'observed-rows',
            label: 'the department has entered observed loads',
            state: scorable > 0 ? 'met' : 'not met',
            detail: scorable > 0 ? `${scorable} rows can be compared with the model` : 'no row could be joined to a projection'
        },
        {
            id: 'unsaturated-exact',
            label: 'every unsaturated observation is an exact level match',
            state: exact === null ? 'unmeasured' : (exact ? 'met' : 'not met'),
            detail: unsaturated && unsaturated.scored
                ? `${unsaturated.exact} of ${unsaturated.scored} unsaturated rows are exact`
                : 'no unsaturated row has been observed'
        },
        {
            id: 'saturated-routes',
            label: 'the routes the department knows are saturated have been supplied',
            state: saturatedRoutes === 'measured' ? 'met' : 'not met',
            detail: saturatedRoutes === 'measured' ? 'supplied' : 'not supplied, so the model\'s saturation is unmeasured'
        },
        {
            id: 'calibration',
            label: 'the demand model has been calibrated against these rows',
            state: 'not met',
            detail: 'the level factor and the distance decay are unfitted defaults; nothing has been calibrated'
        }
    ];
    const blocking = criteria.filter(c => c.state !== 'met').map(c => c.detail);
    return {
        id: GATE_ID,
        passed: false,
        status: 'not passed',
        provenance: VALIDATION_PROVENANCE,
        note: 'The 2.4.4 gate is NOT passed and stays unpassed until the department\'s own counts exist ' +
            'and the model has been calibrated against them. Agreement over uncalibrated rows is evidence ' +
            'to act on, not a pass: a tolerance must be agreed BEFORE it is measured.',
        criteria,
        blocking
    };
}
