// diagnostics.js — read-only demand diagnostics ladder (v2.3.12 recon aid).
//
// Measures what the existing model computes at each rung, without changing
// any model logic:
//   coverage potential  -> current POP×POI gravity figure (computeRawOD)
//   covered / unserved  -> network summary (getNetworkSummary)
//   assigned boardings  -> per-route allocation (computeRouteOD)
//   observed boardings  -> annualRidership / 365
//   anchor              -> control population × transit trips/resident/day
//
// Coverage is an index, not person-trips. The ratios are diagnostic only.
// No state is written and no schema is touched.

import { state } from './state.js';
import { computePlaces, computeRawOD } from './places.js';
import { computeRouteOD, getNetworkSummary, getProposedMaximalDemand } from './allocation.js';
import { computeDemandZones, isDemandZoneReady } from './demandzones.js';
import { computeCoverageCapture } from './allocation.js';
import {
    getDemandPlaceOD,
    getDemandRate,
    getDemandWiringSettings,
    isDemandModelEnabled,
    setDemandRate,
    setMaxAccessWalkKm
} from './demandwiring.js';
import { setBusyLabel } from './busy.js';

const DEFAULT_RATES = { low: 1.5, central: 2.0, high: 2.5 };

let _snapshot = null;
let _diagPopAuto = true;

function $(id) { return document.getElementById(id); }

function fmt(n, digits = 0) {
    const v = Number(n);
    if (!isFinite(v)) return '—';
    return v.toLocaleString(undefined, {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits
    });
}

function fmtRatio(numerator, denominator) {
    const d = Number(denominator);
    if (!isFinite(d) || d <= 0) return '—';
    const r = Number(numerator) / d;
    if (!isFinite(r)) return '—';
    return (Math.abs(r) >= 100 ? Math.round(r).toLocaleString() : r.toFixed(2)) + '×';
}

function esc(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function routeLabel(op, rte) {
    return `${op || 'Operator'} / ${rte || 'Route'}`;
}

function buildSnapshot() {
    const places = computePlaces();
    const { matrix: rawOD, totalTrips } = computeRawOD();
    const summary = getNetworkSummary();

    const modelPopulation = places.reduce((sum, p) => sum + (Number(p.population) || 0), 0);

    // Captured coverage, per route, for the same window the allocation used. Computed once; a failure
    // here must not take the ladder down, so it degrades to "no middle rung" rather than throwing.
    let captureByRoute = {};
    try {
        const capture = computeCoverageCapture({});
        if (capture && capture.ready && capture.daily) captureByRoute = capture.daily.perRoute;
    } catch (e) {
        console.warn('Coverage capture unavailable:', e);
    }

    const rows = [];
    let assignedTotal = 0;
    let observedTotal = 0;
    let routeCoverageTotal = 0;
    let routeCoverageCurrent = 0;
    let capturedCurrent = 0;
    let currentRoutes = 0;
    let observedRoutes = 0;

    for (const op in state.operators) {
        const routes = state.operators[op]?.routes || {};
        for (const rte in routes) {
            const route = routes[rte];
            const category = route.category || 'current';
            const od = computeRouteOD(op, rte);

            const servedPairs = od?.servedPlacePairs instanceof Set ? od.servedPlacePairs : new Set();
            let coverage = 0;
            for (const pk of servedPairs) {
                const [o, d] = pk.split('||');
                coverage += rawOD[o]?.[d] || 0;
            }

            // The same pairs measured in the ACTIVE demand matrix — the figure the sidebar calls
            // "Maximal daily demand" on a proposed route, and the demand-side twin of `coverage`.
            // Without it the modal showed a proposed route's coverage in index units while the main
            // screen showed its demand in trips, with nothing to connect the two.
            let demand = 0;
            try { demand = getProposedMaximalDemand(op, rte); } catch (e) { demand = 0; }

            const annual = parseFloat(route.annualRidership) || 0;
            const observed = annual > 0 ? annual / 365 : 0;
            const assigned = Number(od?.totalBoardingsFloat) || 0;
            // The middle rung of the ladder: what of this route's spatial opportunity it actually holds
            // once the competing routes are priced in. Coverage itself never moves; this does.
            const capture = captureByRoute[`${op}||${rte}`] || null;

            rows.push({
                op,
                rte,
                category,
                pairs: servedPairs.size,
                coverage,
                demand,
                captured: capture ? capture.captured : null,
                capturedShare: capture ? capture.share : null,
                lostToCompetition: capture ? capture.lostToCompetition : null,
                assigned,
                observed,
                hasObserved: annual > 0
            });

            routeCoverageTotal += coverage;
            if (category === 'current') {
                currentRoutes++;
                routeCoverageCurrent += coverage;
                assignedTotal += assigned;
                capturedCurrent += capture ? (capture.captured || 0) : 0;
                if (annual > 0) {
                    observedRoutes++;
                    observedTotal += observed;
                }
            }
        }
    }

    rows.sort((a, b) => {
        if (a.category !== b.category) return a.category === 'current' ? -1 : 1;
        return routeLabel(a.op, a.rte).localeCompare(routeLabel(b.op, b.rte));
    });

    let zoneLayer = null;
    if (isDemandZoneReady()) {
        try {
            zoneLayer = computeDemandZones();
        } catch (e) {
            console.error('Demand zone derivation failed:', e);
            zoneLayer = { ready: false, reason: e?.message || String(e) };
        }
    } else {
        zoneLayer = { ready: false, reason: 'Grids are still loading or have not been computed.' };
    }

    let demandLayer = null;
    if (isDemandModelEnabled()) {
        try {
            demandLayer = getDemandPlaceOD({ places });
        } catch (e) {
            console.error('Demand wiring failed:', e);
            demandLayer = { ready: false, reason: e?.message || String(e) };
        }
    }

    return {
        places,
        modelPopulation,
        totalTrips,
        summary,
        rows,
        currentRoutes,
        observedRoutes,
        assignedTotal,
        observedTotal,
        routeCoverageTotal,
        routeCoverageCurrent,
        zoneLayer,
        zoneControlPopulation: zoneLayer?.ready ? zoneLayer.controlPopulation : null,
        demandLayer
    };
}

function readControls(snapshot) {
    const readNumber = (id, fallback) => {
        const raw = $(id)?.value;
        if (raw == null || String(raw).trim() === '') return fallback;
        const v = Number(raw);
        return isFinite(v) && v >= 0 ? v : fallback;
    };

    const fallbackPop = (isDemandModelEnabled() && snapshot.zoneControlPopulation != null)
        ? snapshot.zoneControlPopulation
        : snapshot.modelPopulation;
    const pop = readNumber('diagPop', fallbackPop);
    const rLow = readNumber('diagRateLow', DEFAULT_RATES.low);
    const rCentral = readNumber('diagRateCentral', DEFAULT_RATES.central);
    const rHigh = readNumber('diagRateHigh', DEFAULT_RATES.high);

    return {
        controlPopulation: pop,
        low: rLow,
        central: rCentral,
        high: rHigh,
        anchorLow: pop * rLow,
        anchorCentral: pop * rCentral,
        anchorHigh: pop * rHigh
    };
}

function zonePanelHtml(zoneLayer) {
    if (!zoneLayer) return '';
    if (!zoneLayer.ready) {
        return `<div class="diag-note">Demand zones: not available — ${esc(zoneLayer.reason || 'grids not ready')}.</div>`;
    }
    const t = zoneLayer.tierCounts || [0, 0, 0, 0];
    const rate = getDemandRate();
    const tripProduction = (zoneLayer.controlPopulation || 0) * rate;
    const tripDensity = zoneLayer.totalAreaKm2 > 0 ? tripProduction / zoneLayer.totalAreaKm2 : 0;
    const budgetText = zoneLayer.budgetMet
        ? `within the ${fmt(zoneLayer.targetMin)}–${fmt(zoneLayer.targetMax)} target`
        : `outside the ${fmt(zoneLayer.targetMin)}–${fmt(zoneLayer.targetMax)} target`;
    return `
        <div class="diag-note diag-zone-panel">
            <b>Demand zones (derived block layer).</b>
            ${fmt(zoneLayer.zoneCount)} active zones, ${fmt(zoneLayer.controlPopulation)} control population,
            ${budgetText}. Active area ${fmt(zoneLayer.totalAreaKm2, 1)} km²;
            density ${fmt(zoneLayer.populationDensity)} residents/km²,
            ${fmt(zoneLayer.poiDensity, 1)} POI/km²,
            ${fmt(zoneLayer.attractionDensity, 1)} attraction/km².
            Daily production at the current rate (origins only): ${fmt(tripProduction)} one-way trips
            (${fmt(tripDensity)}/km²).
            Tier mix: 3.2 km ${fmt(t[0])}, 1.6 km ${fmt(t[1])},
            800 m ${fmt(t[2])}, 400 m ${fmt(t[3])}.
            Zones are read-only and derived from the 200 m baseline grid; route edits do not move them.
        </div>
    `;
}

function demandPanelHtml(layer) {
    if (!isDemandModelEnabled()) {
        return `<div class="diag-note diag-demand-panel"><b>Active assignment: coverage potential (LEGACY DEVELOPER PATH).</b>
            The demand model is off only because this page was opened with ?legacy=1 or ?coverage=1.
            This path is retained for developer comparison and coverage analysis, not as a demand model.
            Load the app with <code>?legacy=1</code> to force it, or tick “Demand allocation” to return to the primary model.</div>`;
    }
    if (!layer) return '<div class="diag-note diag-demand-panel">Demand model enabled; no wiring result yet.</div>';
    if (!layer.ready) {
        return `<div class="diag-note diag-demand-panel"><b>Demand model enabled but unavailable.</b>
            ${esc(layer.reason || 'unknown reason')} — allocation falls back to coverage.</div>`;
    }
    const st = layer.stats || {};
    return `<div class="diag-note diag-demand-panel">
        <b>Active assignment: demand model (beta).</b>
        Rate ${esc(fmt(layer.rate, 1))} one-way trips/resident/day; access ≤ ${esc(fmt(layer.maxAccessWalkKm, 1))} km.
        Allocated ${esc(fmt(st.allocatedOneWayTrips))} one-way trips;
        excluded ${esc(fmt(st.excludedOneWayTrips))} (access / same place / short trip);
        control ${esc(fmt(st.controlOneWayTrips))}.
        Short trips kept as walk/other: ${esc(fmt(st.shortTripExcludedOneWayTrips || 0))};
        same-place pairs kept as walk/other: ${esc(fmt(st.samePlaceExcludedOneWayTrips || 0))}.
        ${esc(fmt(st.multiAccessZones || 0))} zones use more than one access place
        (${esc(fmt(st.accessCandidateTotal || 0))} candidate links).
        Zones with no place access: ${esc(fmt(st.originNoAccess))} origin zones
        (${esc(fmt(st.originPopulationNoAccess))} residents), ${esc(fmt(st.destinationNoAccess))} destination zones.
        Place-pair matrix sum: ${esc(fmt(st.matrixSum))}.
        Return legs are handled by the existing route-leg logic; access exclusions are reported separately from unserved place pairs.
    </div>`;
}

function render() {
    if (!_snapshot) return;
    const s = _snapshot;
    const summary = s.summary || {};
    const demandOn = isDemandModelEnabled();

    if (_diagPopAuto && $('diagPop')) {
        const autoPop = (demandOn && s.zoneControlPopulation != null)
            ? s.zoneControlPopulation
            : s.modelPopulation;
        $('diagPop').value = String(Math.round(autoPop));
    }
    const c = readControls(s);

    const netEl = $('diagNetwork');
    const routesEl = $('diagRoutes');
    const statusEl = $('diagStatus');
    if (!netEl || !routesEl) return;

    if (!s.rows.some(row => row.pairs > 0 || row.coverage > 0 || row.assigned > 0)) {
        netEl.innerHTML = '<div class="diag-note">No routes with stops yet — the ladder needs at least one route with stops and place pairs.</div>' + zonePanelHtml(s.zoneLayer) + demandPanelHtml(s.demandLayer);
        routesEl.innerHTML = '';
        if (statusEl) statusEl.textContent = '';
        return;
    }

    const coverageAll = Number(s.totalTrips) || 0;
    const covered = Number(summary.totalServed) || 0;
    const unserved = Number(summary.totalUnserved) || 0;
    const assigned = s.assignedTotal;
    const observed = s.observedTotal;
    const routeCoverage = s.routeCoverageTotal;
    const routeCoverageCurrent = s.routeCoverageCurrent;

    const unservedNote = demandOn
        ? `${fmt(summary.unservedNoRoute || 0)} no route in either direction; `
          + `${fmt(summary.unservedOneWay || 0)} one direction only; `
          + `${fmt(summary.unservedNoService || 0)} served by a route with no service in this window`
        : 'no current route on the pair';

    const rejected = Number(summary.rejected) || 0;
    const rejectedByPair = summary.rejectedByPair || {};
    const rejectedPairs = Number(summary.rejectedPairs) || Object.keys(rejectedByPair).length;
    const unattributed = Number(summary.unattributed) || 0;
    const cards = [
        ['Model population', fmt(s.modelPopulation), `${s.places.length} place${s.places.length === 1 ? '' : 's'} (sum of place.population)`],
        ['Control population', fmt(c.controlPopulation), demandOn ? 'derived demand-zone residents' : 'used for the anchor'],
        ['Coverage potential', fmt(coverageAll), 'POP × POI index — not person-trips'],
        [demandOn ? 'Covered demand' : 'Covered by current routes', fmt(covered), `${fmt(summary.servedPairs || 0)} place pairs`],
        [demandOn ? 'Unserved demand' : 'Unserved potential', fmt(unserved), unservedNote],
        ['Assigned boardings', fmt(assigned), `${s.currentRoutes} current route${s.currentRoutes === 1 ? '' : 's'}`],
        ['Rejected after reassignment', fmt(rejected), `${fmt(rejectedPairs)} place pair${rejectedPairs === 1 ? '' : 's'} with no way to travel in time`],
        ['Reassignment', summary.reassignmentConverged === false ? 'did not converge' : (summary.reassignmentConverged === true ? 'converged' : 'not run'),
            summary.reassignmentConverged === false
                ? 'the search stopped at the iteration cap; rejections are provisional'
                : `${fmt(summary.reassignmentIterations || 0)} pass${Number(summary.reassignmentIterations) === 1 ? '' : 'es'}`],
        ['Observed daily boardings', s.observedRoutes ? fmt(observed) : '—', s.observedRoutes
            ? `${s.observedRoutes} route${s.observedRoutes === 1 ? '' : 's'} with annual data`
            : 'no route has annual ridership — observation is not in the workspace'],
        ['Anchor (central)', fmt(c.anchorCentral), `${fmt(c.controlPopulation)} × ${fmt(c.central, 1)} trips/resident/day`]
    ];

    const cardHtml = cards.map(([label, value, sub]) => `
        <div class="diag-card">
            <div class="diag-card-label">${esc(label)}</div>
            <div class="diag-card-value">${esc(value)}</div>
            <div class="diag-card-sub">${esc(sub)}</div>
        </div>
    `).join('');

    const ratioRows = [
        ['Coverage potential ÷ anchor (central)', coverageAll, c.anchorCentral, 'coverage is an index; ratio is diagnostic only'],
        ['Covered potential ÷ anchor (central)', covered, c.anchorCentral, 'covered place-pair potential'],
        ['Assigned boardings ÷ anchor (central)', assigned, c.anchorCentral, 'allocation output ÷ population × rate'],
        ['Observed boardings ÷ anchor (central)', observed, c.anchorCentral, 'annual ridership ÷ 365 vs anchor'],
        ['Assigned ÷ observed', assigned, observed, 'model output vs known current ridership'],
        ['Assigned ÷ ' + (demandOn ? 'covered demand' : 'covered potential'), assigned, covered, demandOn ? 'should be 1.00 when every covered trip is assigned' : 'how much of covered potential becomes boardings'],
        ['Σ current-route coverage ÷ network covered potential', routeCoverageCurrent, demandOn ? coverageAll : covered, demandOn ? 'coverage overlap is non-additive; shown against total coverage' : 'above 1 means current-route coverages overlap (non-additive)']
    ];

    const ratioHtml = ratioRows.map(([label, num, den, note]) => `
        <tr>
            <td>${esc(label)}</td>
            <td class="diag-num">${esc(fmtRatio(num, den))}</td>
            <td class="diag-muted">${esc(note)}</td>
        </tr>
    `).join('');

    // The owner asked for rejections PER PLACE PAIR: a single network total hides which pair has no
    // way to travel in time. Sorted worst first; the table is the readable form of the summary map.
    const placeNames = new Map(s.places.map(place => [place.id, place.name]));
    const rejectedRows = Object.entries(rejectedByPair)
        .sort((a, b) => b[1] - a[1])
        .map(([pair, value]) => {
            const [origin, destination] = pair.split('||');
            return `<tr>
                <td>${esc(placeNames.get(origin) || origin || '?')}</td>
                <td>${esc(placeNames.get(destination) || destination || '?')}</td>
                <td class="diag-num">${fmt(value)}</td>
            </tr>`;
        }).join('');
    const rejectedHtml = rejectedRows
        ? `${summary.reassignmentConverged === false ? '<div class="diag-note" style="color:#842029;background:#f8d7da;border:1px solid #f5c2c7;border-radius:5px;padding:4px 6px;"><b>Reassignment did not converge.</b> The iteration cap was reached before every rider could be retried, so the rejected total is provisional and may be too high.</div>' : ''}
           <h4 class="diag-heading">Rejected demand by place pair</h4>
           <div class="diag-table-wrap">
               <table class="diag-table">
                   <thead><tr><th>Origin place</th><th>Destination place</th><th>Rejected riders</th></tr></thead>
                   <tbody>${rejectedRows}</tbody>
               </table>
           </div>
           <div class="diag-note">Riders with no route, no later departure and no same-place-pair alternative left in this period. They are counted as walking, cycling or taking a taxi; the pair is the unmet-demand signal.</div>`
        : '';
    // Wave 8 remainder: the network retry happens after the per-departure queue, so a planner
    // needs a stop-level answer beside the place-pair answer. One row per (route, leg, stop):
    // "moved" riders were carried by another same-pair route, "abandoned" had no way left.
    const stopRowsByKey = new Map();
    const addStopRows = (rows, field) => {
        for (const row of rows || []) {
            const key = row.routeKey + '|' + row.legIndex + '|' + row.stopId;
            let current = stopRowsByKey.get(key);
            if (!current) {
                current = { routeKey: row.routeKey, legIndex: row.legIndex, stopId: row.stopId, reassigned: 0, abandoned: 0 };
                stopRowsByKey.set(key, current);
            }
            current[field] += Number(row.count) || 0;
        }
    };
    addStopRows(summary.reassignmentByStop, 'reassigned');
    addStopRows(summary.rejectionByStop, 'abandoned');
    const stopRows = [...stopRowsByKey.values()]
        .filter(row => row.reassigned > 1e-9 || row.abandoned > 1e-9)
        .sort((a, b) => (b.abandoned + b.reassigned) - (a.abandoned + a.reassigned));
    const stopRowsHtml = stopRows.map(row => {
        const routeName = row.routeKey.split('||')[1] || row.routeKey;
        const stopName = state.stopDatabase?.[row.stopId]?.name || row.stopId;
        return `<tr>
            <td>${esc(routeName)}</td>
            <td class="diag-muted">${esc('leg ' + (Number(row.legIndex) + 1))}</td>
            <td>${esc(stopName)}</td>
            <td class="diag-num">${esc(fmt(row.reassigned))}</td>
            <td class="diag-num">${esc(fmt(row.abandoned))}</td>
        </tr>`;
    }).join('');
    const stopReassignmentHtml = stopRowsHtml
        ? `<h4 class="diag-heading">Refusals by stop</h4>
           <div class="diag-table-wrap">
               <table class="diag-table">
                   <thead><tr><th>Route</th><th>Leg</th><th>Stop</th><th>Moved to another route</th><th>Abandoned</th></tr></thead>
                   <tbody>${stopRowsHtml}</tbody>
               </table>
           </div>
           <div class="diag-note">The stop where the refusal happened, after that departure's pass-up. <b>Moved</b> riders were later carried by another current route on the same place pair; <b>abandoned</b> riders had no later departure or same-pair route left and are also counted in the place-pair table. Per-departure pass-up is in Routes &gt; Capacity.</div>`
        : '';

    const unattributedHtml = unattributed > 1e-9
        ? `<div class="diag-note" style="color:#842029;background:#f8d7da;border:1px solid #f5c2c7;border-radius:5px;padding:4px 6px;margin-top:6px;"><b>${fmt(unattributed)} refused riders have no place pair.</b> Their origin cells carry no named origin→destination place, so they are not in the rejected total and not printed above; the per-pair count is therefore a lower bound on refusals.</div>`
        : '';
    netEl.innerHTML = `
        <div class="diag-cards">${cardHtml}</div>
        <table class="diag-table">
            <thead><tr><th>Ladder ratio</th><th>Value</th><th>Reading</th></tr></thead>
            <tbody>${ratioHtml}</tbody>
        </table>
        ${rejectedHtml}
        ${stopReassignmentHtml}
        ${unattributedHtml}
        ${zonePanelHtml(s.zoneLayer)}
        ${demandPanelHtml(s.demandLayer)}
        <div class="diag-note">
            Anchor band: low ${esc(fmt(c.anchorLow))} / central ${esc(fmt(c.anchorCentral))} / high ${esc(fmt(c.anchorHigh))}
            (${esc(fmt(c.low, 1))} / ${esc(fmt(c.central, 1))} / ${esc(fmt(c.high, 1))} trips per resident per day).
            Rates are placeholders until a sourced trip-rate band is entered.
        </div>
    `;

    const routeRows = s.rows.map(row => {
        const isCurrent = row.category === 'current';
        const assignedText = isCurrent ? fmt(row.assigned) : '—';
        const observedText = isCurrent && row.hasObserved ? fmt(row.observed) : '—';
        const aOverO = isCurrent && row.hasObserved ? fmtRatio(row.assigned, row.observed) : '—';
        // Riders per unit of CAPTURED coverage: the one ratio that compares like with like now that
        // the middle rung exists. The old A ÷ C divided riders by raw potential and mixed two units.
        // Riders per 1,000 units of captured potential. The two are different units (riders vs a
        // coverage index), so a bare ratio printed 0.00x on every route and told nobody anything.
        const aOverC = isCurrent && row.captured
            ? `${fmt((row.assigned / row.captured) * 1000, 1)}‰`
            : '—';
        return `
            <tr>
                <td>${esc(row.op)}</td>
                <td>${esc(row.rte)}</td>
                <td>${isCurrent ? 'current' : 'proposed (design)'}</td>
                <td class="diag-num">${fmt(row.pairs)}</td>
                <td class="diag-num">${fmt(row.coverage)}</td>
                <td class="diag-num">${fmt(row.demand)}</td>
                <td class="diag-num">${row.captured == null ? '—' : fmt(row.captured)}</td>
                <td class="diag-num">${row.capturedShare == null ? '—' : (row.capturedShare * 100).toFixed(1) + '%'}</td>
                <td class="diag-num">${assignedText}</td>
                <td class="diag-num">${observedText}</td>
                <td class="diag-num">${aOverO}</td>
                <td class="diag-num">${aOverC}</td>
            </tr>
        `;
    }).join('');

    routesEl.innerHTML = `
        <h4 class="diag-heading">Per-route ladder</h4>
        <div class="diag-table-wrap">
            <table class="diag-table diag-route-table">
                <thead>
                    <tr>
                        <th>Operator</th>
                        <th>Route</th>
                        <th>Type</th>
                        <th>Pairs</th>
                        <th>Coverage (vacuum)</th>
                        <th title="The same place pairs measured in the active demand matrix. This is the figure the sidebar shows as 'Maximal daily demand' on a proposed route.">Demand on its pairs</th>
                        <th>Captured (competition)</th>
                        <th>Captured ÷ coverage</th>
                        <th>Assigned (riders)</th>
                        <th>Observed/day</th>
                        <th>Riders ÷ observed</th>
                        <th>Riders per 1,000 captured</th>
                    </tr>
                </thead>
                <tbody>${routeRows}</tbody>
                <tfoot>
                    <tr>
                        <td colspan="4">Σ current-route coverage (non-additive)</td>
                        <td class="diag-num">${fmt(routeCoverageCurrent)}</td>
                        <td class="diag-num">${fmt(s.rows.filter(r => r.category === 'current').reduce((t, r) => t + r.demand, 0))}</td>
                        <td class="diag-num">${fmt(s.rows.filter(r => r.category === 'current' && r.captured != null).reduce((t, r) => t + r.captured, 0))}</td>
                        <td class="diag-num">—</td>
                        <td class="diag-num">${fmt(assigned)}</td>
                        <td class="diag-num">${fmt(observed)}</td>
                        <td class="diag-num">${fmtRatio(assigned, observed)}</td>
                        <td class="diag-num">${capturedCurrent > 0 ? `${fmt((assigned / capturedCurrent) * 1000, 1)}‰` : '—'}</td>
                    </tr>
                </tfoot>
            </table>
        </div>
        <div class="diag-note">
            <b>Coverage (vacuum)</b> is the POP × POI potential for the place pairs a route serves, with
            nothing shared out: a spatial opportunity that does not move when headways, waiting or the
            period change. Per-route coverages overlap, so the Σ row is larger than the network total.
            <b>Demand on its pairs</b> is the same pairs measured in the active demand matrix — the
            demand-side twin of coverage, and the number the sidebar calls "Maximal daily demand" on a
            proposed route. It overlaps between routes in the same way, and it is a ceiling, not
            riders: a route with no service described serves no place pairs in this window, so every
            per-route figure for it is 0 — by design, and the same answer the main screen gives.
            <b>Captured</b> is that same potential multiplied by the route's own share once the competing
            routes are priced in — the middle rung, and the only one a timetable can move. What it does not
            capture either went to another route or to nobody. <b>Assigned (riders)</b> is the demand
            model's output from the trip-rate band, after capacity reassignment; a route can therefore
            carry more than its own captured share, and the step from captured to assigned is how many
            people there actually are plus any riders reassigned onto it.
            <b>Observed/day</b> is annual ridership ÷ 365. Proposed routes are outside allocation by design,
            so they show coverage only.
            ${routeCoverage > routeCoverageCurrent ? `<br>All-route Σ coverage (including proposed): <b>${esc(fmt(routeCoverage))}</b>.` : ''}
        </div>
    `;

    if (statusEl) statusEl.textContent = '';
}

function recompute() {
    applyDemandControls({ redraw: false });
    const statusEl = $('diagStatus');
    if (statusEl) statusEl.textContent = 'Computing ladder…';
    const netEl = $('diagNetwork');
    const routesEl = $('diagRoutes');
    if (netEl) netEl.innerHTML = '';
    if (routesEl) routesEl.innerHTML = '';
    setBusyLabel('diagnostics', 'Computing demand ladder');
    // Let the modal paint before the synchronous model pass.
    setTimeout(() => {
        try {
            _snapshot = buildSnapshot();
            render();
        } catch (e) {
            console.error('Diagnostics failed:', e);
            if (statusEl) statusEl.textContent = 'Diagnostics failed: ' + (e?.message || e);
        } finally {
            setBusyLabel('diagnostics', null);
        }
    }, 30);
}

export function openDiagnosticsModal() {
    const modal = $('diagnosticsModal');
    if (!modal) return;

    // Default the controls on open; keep them on explicit Refresh.
    try {
        const places = computePlaces();
        const modelPopulation = places.reduce((sum, p) => sum + (Number(p.population) || 0), 0);
        if ($('diagPop')) $('diagPop').value = String(Math.round(modelPopulation));
    } catch (e) {
        console.error('Diagnostics could not read places for the population default:', e);
    }
    if ($('diagRateLow')) $('diagRateLow').value = String(DEFAULT_RATES.low);
    if ($('diagRateCentral')) $('diagRateCentral').value = String(DEFAULT_RATES.central);
    if ($('diagRateHigh')) $('diagRateHigh').value = String(DEFAULT_RATES.high);

    _diagPopAuto = true;
    const demand = getDemandWiringSettings();
    if ($('diagDemandRate')) $('diagDemandRate').value = String(demand.rate);
    if ($('diagDemandWalk')) $('diagDemandWalk').value = String(demand.maxAccessWalkKm);

    modal.classList.add('show');
    recompute();
}

function applyDemandControls({ redraw = true, refresh = false } = {}) {
    const rate = Number($('diagDemandRate')?.value);
    const walk = Number($('diagDemandWalk')?.value);
    // The demand model is not a switch any more. Unchecking it used to replace the whole allocation
    // with coverage potential — a different quantity wearing the same labels — and the panel then
    // reported "ridership" that was not ridership. Coverage now has its own column and its own
    // intermediate figure (captured), so there is nothing left for the checkbox to mean. The
    // developer comparison stays reachable as ?legacy=1 and through setDemandModelEnabled in the
    // console; it is not offered to the operator.
    if (Number.isFinite(rate) && rate > 0) setDemandRate(rate);
    if (Number.isFinite(walk) && walk > 0) setMaxAccessWalkKm(walk);

    if (redraw) {
        try {
            window.recalculateModel?.();
            window.drawAllRoutes?.();
        } catch (e) {
            console.warn('Demand redraw failed:', e);
        }
    }
    if (refresh) recompute();
}

function closeDiagnosticsModal() {
    $('diagnosticsModal')?.classList.remove('show');
}

function onControlChange() {
    // Anchor-only changes do not require recomputing the model.
    if (_snapshot) render();
}

$('openDiagnosticsBtn')?.addEventListener('click', openDiagnosticsModal);
$('closeDiagnosticsBtn')?.addEventListener('click', closeDiagnosticsModal);
$('diagRefreshBtn')?.addEventListener('click', recompute);
['diagRateLow', 'diagRateCentral', 'diagRateHigh'].forEach(id => {
    $(id)?.addEventListener('input', onControlChange);
});
$('diagPop')?.addEventListener('input', () => { _diagPopAuto = false; onControlChange(); });
['diagDemandRate', 'diagDemandWalk'].forEach(id => {
    $(id)?.addEventListener('change', () => applyDemandControls({ refresh: true }));
});

window.openDiagnosticsModal = openDiagnosticsModal;
window._getDiagnosticsSnapshot = () => buildSnapshot();
