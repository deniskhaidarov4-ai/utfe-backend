// tabs.js — 2.4.7: ONE surface, every tab, ONE stage.
//
// The shell. Seven tabs (Map · Routes · Stops · Places · Stats · Calibration · Demand
// distribution) over one stage, with the EXISTING views moved into them rather than rebuilt:
//
//   Map                the existing #map container and its controls. Leaflet creates the instance
//                      once (leaflet.js at module load) and NOTHING here creates, clones or
//                      destroys it: the tab panels overlap and inactive ones only lose
//                      `visibility`, so the map's box keeps its measured size and a tab switch
//                      never needs a resize or a rebuild.
//   Routes             the network table (riders, boardings, peak load, load factor, unmet,
//                      vehicles, operator, minimum interval, cost) plus four views: Capacity &
//                      demand, Segment load, Route service (the schedule editor, inline) and Shifts
//                      (the duties editor, inline; Wave 5 replaces what is inside it).
//   Stops              EVERY stop in the workspace: Overview lists name, type, coordinates to 4
//                      decimals, the place it belongs to, its flows in the active period, and its
//                      whole-day bus passages and busiest hour (independent of the period selector);
//                      Schedules unfolds each stop's exact hh:mm calls, grouped by clock hour.
//   Places             every place cluster the model computes: the stops it groups, the routes
//                      that call there, the demand model's tours in and out, and its walk-radius
//                      coverage. Read-only: there is no place editor, and no second attraction
//                      formula (see the notes in the Places section below).
//   Stats              Pivot / Report / Demand diagnostics, all from the same collectors, with an
//                      operator filter and a proposed-route filter that say what they exclude.
//   Calibration        Calibrate model / Ridership calibration / Observed loads / Vehicles — the
//                      existing modals' own bodies, ids unchanged, so their handlers keep working,
//                      plus the fleet the timetable and the duty engine actually derive.
//   Demand distribution Trip timing / Days — the pulse and day-type editors, inline.
//
// THE SIDEBAR IS THE EDITING SURFACE. Manage stops, the active route's segment list (with the
// pencil that opens the manual segment editor) and every model editor stay there, so reordering a
// stop or drawing a segment NEVER requires switching tabs. The tabs are for reading.
//
// ONE NUMBER, ONE FUNCTION. Nothing here re-implements allocation, capacity or level arithmetic:
// computeRouteOD() is the solver's own read-out, routeCapacityReport() is the panel's own builder,
// displayDeparture() is the panel's own row-rounding, assessLoad() is the department's own level
// scale, and getNetworkSummary() is the sidebar's own network total. This module only arranges,
// sums and labels them — summing printed rows is arrangement, not a second model.
//
// The model imports (allocation.js) are dynamic on purpose: this module must load on a page with no
// Leaflet and no grids (devtests.html imports it), and pulling the solver in at import time would
// pull the whole map chain in with it.

import { state } from './state.js';
import { partnerZoneFlows } from './desireLines.js';
import { canEditRole } from './globalRoles.js';
import { escapeHtml } from './utils.js';
import { routeCapacityReport } from './routeCapacity.js';
import { resolveService } from './operatingModel.js';
import { buildTrack } from './vehiclePositions.js';
import { displayDeparture } from './capacityLoads.js';
import { assessLoad } from './demandLevels.js';
import { buildRouteProfile } from './routeProfile.js';
import { DEFAULT_PERIODS } from './periods.js';
import { setBusyLabel } from './busy.js';
import { coverage } from './observations.js';
import { operatingCost } from './operatingCost.js';
import { validateObservations } from './loadValidation.js';
import { openObservationEditor } from './observationEditor.js';
import { mountAnimationPanel } from './animationPanel.js';
import { simulationMinute } from './simulationClock.js';
import { syncActiveEditors, mountedEditor } from './tabEditors.js';
import { dutyReport } from './duties.js';
import { decodeWorkspaceData } from './workspaceCodec.js';

export const TABS = ['map', 'routes', 'stops', 'vehicles', 'places', 'schemes', 'stats', 'calibration', 'demandDistribution', 'roles', 'history'];

// Every tab that has views, in the order its sub-view buttons appear. A tab without an entry has no
// sub-view nav at all (Map). The first entry is the view its button opens on.
export const SUBVIEWS = {
    routes: ['capacity', 'segment', 'service', 'shifts'],
    stops: ['overview', 'schedules'],
    vehicles: ['models', 'fleet'],
    places: ['clusters', 'coverage'],
    stats: ['pivot', 'report', 'demand', 'charts'],
    calibration: ['model', 'ridership', 'loads'],
    demandDistribution: ['timing', 'days']
};
export const SUBVIEW_DEFAULTS = Object.fromEntries(Object.keys(SUBVIEWS).map((tab) => [tab, SUBVIEWS[tab][0]]));

// The three provenance states the brief allows, plus one honest non-number for cost (no fare or
// cost-per-vehicle-km exists in the workspace yet, so there is nothing to badge as a figure).
export const PROVENANCE = {
    measured: { kind: 'measured', label: 'measured', title: 'Counted or observed: a number somebody recorded, not one the demand model produced.' },
    assumed: { kind: 'assumed', label: 'assumed', title: 'An operating assumption typed into the workspace (speed, wait, dwell, capacity, headway). Defensible, not measured.' },
    uncalibrated: { kind: 'uncalibrated', label: 'uncalibrated', title: 'The demand model is not calibrated (Phase 3/4). Every head count it produces is uncalibrated.' },
    unpriced: { kind: 'unpriced', label: 'not priced', title: 'No cost per vehicle-km and no fare have been typed in this workspace, so no cost can be shown without inventing one.' }
};

export function provenanceBadge(kind, title) {
    const p = PROVENANCE[kind] || PROVENANCE.uncalibrated;
    return `<span class="prov-badge prov-${p.kind}" title="${escapeHtml(title || p.title)}">${p.label}</span>`;
}

// ── Tab / sub-view state (pure DOM, so the page checks can drive it) ──────────────
// Both functions take a root so devtests.html can run them against a parsed copy of index.html
// without a live app and assert that switching tabs never adds a second map container.
// Roles & Users belongs to whoever sets roles: the workspace owner (Workspace
// owner), the app owner (Overwatch, the app-wide seat) and the global roles admin.
// A global Planner is only an Editor on a workspace it does not own, so it does not
// get the tab there; an editor or viewer never gets it, and neither does a read-only
// view.
export function rolesTabAllowed() {
    if (!state || state.isViewingShared) return false;
    if (state.isGlobalAdmin) return true;
    return state.currentUserRole === 'owner' || state.currentUserRole === 'overwatch';
}

export function refreshRolesTab() {
    if (typeof document === 'undefined') return;
    const btn = document.getElementById('tabBtn-roles');
    if (!btn) return;
    const allowed = rolesTabAllowed();
    btn.style.display = allowed ? '' : 'none';
    btn.disabled = !allowed;
    // Leaving a hidden tab active would show its panel with no way back.
    if (!allowed && _activeTab === 'roles') activateTab('map');
}

// History tab visibility follows the same rule as the Roles tab:
// - App owner (global) sees History for any workspace
// - Overwatch (global) sees History for any workspace
// - Workspace owner sees History for their workspace
// - Planner (global) sees History for workspaces they own
export function historyTabAllowed() {
    if (!state || state.isViewingShared) return false;
    // App owner sees it for any workspace
    if (state.isGlobalAdmin) return true;
    // Overwatch sees it for any workspace
    if (state.currentUserRole === 'overwatch') return true;
    // Workspace owner sees it
    if (state.currentUserRole === 'owner') return true;
    // Planner sees it for workspaces they own
    if (state.globalRole === 'planner'
        && state.activeWorkspaceId
        && state.currentWorkspaceOwnerId === state.currentUserId) {
        return true;
    }
    return false;
}

export function refreshHistoryTab() {
    if (typeof document === 'undefined') return;
    const btn = document.getElementById('tabBtn-history');
    if (!btn) return;
    const allowed = historyTabAllowed();
    btn.style.display = allowed ? '' : 'none';
    btn.disabled = !allowed;
    if (!allowed && _activeTab === 'history') activateTab('map');
}

export function applyTab(root, id) {
    const doc = root || (typeof document !== 'undefined' ? document : null);
    const tab = TABS.includes(id) ? id : 'map';
    if (!doc || typeof doc.querySelectorAll !== 'function') return tab;
    doc.querySelectorAll('.tab-btn').forEach((btn) => {
        const on = btn.dataset && btn.dataset.tab === tab;
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
        // The bar is wider than a narrow window, so the active tab may be scrolled out of sight when
        // a sidebar control selects it. Bring it into view (inline only: the page must not jump).
        if (on && typeof btn.scrollIntoView === 'function') btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    doc.querySelectorAll('.tab-panel').forEach((panel) => {
        const on = panel.dataset && panel.dataset.tab === tab;
        panel.classList.toggle('is-active', on);
        panel.setAttribute('aria-hidden', on ? 'false' : 'true');
    });
    return tab;
}

/**
 * Show one view of one tab. Scoped by `data-subview-group` because three tabs now carry a sub-view
 * nav: an unscoped querySelectorAll('.subview-btn') would switch every tab's views at once and leave
 * one panel visible in each. The group is a data attribute rather than a container id so a page
 * check can assert it on the parsed index.html without knowing the markup around it.
 */
export function applySubview(root, group, id) {
    const doc = root || (typeof document !== 'undefined' ? document : null);
    const list = SUBVIEWS[group] || [];
    const view = list.includes(id) ? id : (SUBVIEW_DEFAULTS[group] || '');
    if (!doc || typeof doc.querySelectorAll !== 'function') return view;
    const nav = doc.querySelector(`[data-subview-group="${group}"]`);
    // The nav carries the attribute and the panels are its SIBLINGS inside the tab panel. Scoping to
    // the nav alone would switch the buttons and leave every panel where it was, so widen to the tab,
    // and only touch the panels that belong to THIS group (a tab may carry more than one group).
    const scope = (nav && nav.closest && nav.closest('.tab-panel')) || doc;
    scope.querySelectorAll('.subview-btn').forEach((btn) => {
        const on = btn.dataset && btn.dataset.subview === view;
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    scope.querySelectorAll('.subview-panel').forEach((panel) => {
        if (!list.includes(panel.dataset && panel.dataset.subview)) return;
        const on = panel.dataset && panel.dataset.subview === view;
        panel.classList.toggle('is-active', on);
        panel.setAttribute('aria-hidden', on ? 'false' : 'true');
    });
    return view;
}

// ── Small formatting helpers ─────────────────────────────────────────────────────
function clockLabel(minutes) {
    const total = ((Math.round(Number(minutes) || 0) % 1440) + 1440) % 1440;
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function fmtInt(value) {
    return Number.isFinite(Number(value)) && value !== null ? Math.round(Number(value)).toLocaleString() : '—';
}

function fmtDec(value, digits = 2) {
    const n = Number(value);
    return Number.isFinite(n) ? n.toFixed(digits) : '—';
}

function stopName(id) {
    return state.stopDatabase?.[id]?.name || id || '?';
}

function activePeriodInfo() {
    const id = state.period || 'daily';
    if (id === 'daily') return { id: 'daily', label: 'Whole day', clock: 'all day' };
    const list = Array.isArray(state.periods) && state.periods.length ? state.periods : DEFAULT_PERIODS;
    const period = list.find((p) => p && p.id === id);
    if (!period) return { id: 'daily', label: 'Whole day', clock: 'all day' };
    return { id, label: period.label, clock: `${clockLabel(period.from)}–${clockLabel(period.to)}` };
}

function periodChoices() {
    const list = Array.isArray(state.periods) && state.periods.length ? state.periods : DEFAULT_PERIODS;
    return [{ id: 'daily', label: 'Whole day', emoji: '📅' }, ...list.map((p) => ({ id: p.id, label: p.label, emoji: p.emoji || '' }))];
}

function directionLabel(leg) {
    const stops = Array.isArray(leg?.stopIds) ? leg.stopIds : [];
    if (!stops.length) return `Leg ${Number(leg?.index ?? 0) + 1}`;
    const from = stopName(stops[0]);
    const to = stopName(stops[stops.length - 1]);
    return from === to ? `${from} (loop)` : `${from} → ${to}`;
}

// ── One collector, used by Answers AND Report ────────────────────────────────────
// Every row comes from routeCapacityReport(), the builder the route-insights panel itself uses.
// `records` is the panel's own per-departure, per-stop rows (displayDeparture's whole numbers), so
// the Stop view and the Pivot cannot disagree with the capacity table by so much as one passenger.
let _dataSource = null;
let _buildPromise = null;
let _buildKey = null;

function dataKey() {
    const routes = [];
    for (const op in state.operators || {}) {
        for (const rte in state.operators[op].routes || {}) {
            const route = state.operators[op].routes[rte];
            routes.push([
                op, rte, route.category || '',
                (route.stopRefs || []).map((r) => `${r.id}${r.isEndStop ? '*' : ''}`).join(','),
                JSON.stringify(route.service || null)
            ].join('|'));
        }
    }
    return [
        state.period || 'daily',
        state.activeDayTypeId || 'default',
        state.modelVersion || 0,
        state.segmentCacheVersion || 0,
        state.allocationSensitivity ?? 5,
        JSON.stringify(state.vehicleLibrary || null),
        JSON.stringify(state.patterns || null),
        JSON.stringify(state.dayTypes || null),
        routes.join(';')
    ].join('~');
}

export async function collectAnswerData({ force = false } = {}) {
    const key = dataKey();
    if (!force && _dataSource && _dataSource.key === key) return _dataSource.value;
    if (_buildPromise && _buildKey === key) return _buildPromise;
    _buildKey = key;
    const promise = (_buildPromise = buildAnswerData());
    try {
        const value = await promise;
        _dataSource = { key, value };
        return value;
    } finally {
        if (_buildPromise === promise) { _buildPromise = null; _buildKey = null; }
    }
}

async function buildAnswerData() {
    const period = activePeriodInfo();
    const empty = { ready: false, reason: '', period, routes: [], records: [], routeCount: 0, stopCount: 0, capacityReports: new Map(), routeObjects: new Map() };
    if (typeof window === 'undefined' || typeof document === 'undefined') {
        return { ...empty, reason: 'No browser page is running.' };
    }

    let computeRouteOD = null;
    try {
        ({ computeRouteOD } = await import('./allocation.js'));
    } catch (e) {
        return { ...empty, reason: `The allocation model could not be loaded: ${e?.message || e}` };
    }

    const routes = [];
    const records = [];
    // The report objects themselves, and the route objects, kept for this one window: the cost seam
    // and the observed-vs-predicted join both read them, so neither can be built against a different
    // window (or a second solve) than the figures printed beside it.
    const capacityReports = new Map();
    const routeObjects = new Map();
    let routeCount = 0;
    let stopCount = 0;

    for (const opKey in state.operators || {}) {
        const routesOfOperator = state.operators[opKey]?.routes || {};
        for (const routeKey in routesOfOperator) {
            routeCount++;
            const route = routesOfOperator[routeKey];
            let od = null;
            let report = null;
            try {
                od = computeRouteOD(opKey, routeKey);
            } catch (e) {
                od = null;
            }
            try {
                report = od ? routeCapacityReport(opKey, routeKey, od) : null;
            } catch (e) {
                report = null;
            }

            const available = Boolean(report && report.available && report.loads);
            if (available) {
                capacityReports.set(`${opKey}||${routeKey}`, report);
                routeObjects.set(`${opKey}||${routeKey}`, route);
            }
            const totals = available ? report.loads.totals || {} : {};
            const vehicle = report && report.vehicle
                ? { seated: report.vehicle.seated, capacity: report.vehicle.total }
                : null;
            const loadFactor = available && vehicle && Number.isFinite(totals.peakLoad)
                ? assessLoad(totals.peakLoad, vehicle).loadFactor
                : null;

            // The smallest gap between two consecutive departures the WINDOW was actually solved
            // with. That is a reading of the service the solver saw, not a second service model: a
            // fixed-frequency route returns its own headway, a timetable returns its tightest pair.
            // null when the window has fewer than two departures (one bus has no interval).
            const minIntervalMin = minGapMinutes(od && od.departureMinutes);

            routes.push({
                opKey,
                routeKey,
                // The operator key is the operator's name in this workspace (state.operators is keyed
                // by it), so the table prints it rather than inventing a second label.
                operator: opKey,
                category: route.category || 'current',
                minIntervalMin,
                departuresInWindow: Array.isArray(od && od.departureMinutes) ? od.departureMinutes.length : null,
                active: opKey === state.activeOperatorName && routeKey === state.activeRouteName,
                available,
                reason: available ? '' : (report && report.reason) || (od ? 'no capacity for this route in this window' : 'this route could not be solved'),
                windowLabel: available && report.window ? report.window.label : '',
                windowClock: available && report.window ? report.window.clock : '',
                riders: available ? totals.boardings : null,
                boardings: available ? totals.boarded : null,
                peakLoad: available ? totals.peakLoad : null,
                loadFactor,
                unmet: available ? totals.unmet : null,
                vehicles: available && report.fleet ? report.fleet.vehicles : null,
                busHours: available && report.fleet ? report.fleet.busHours : null,
                capacityPerRun: available ? report.capacityPerRun : null
            });

            if (!available) continue;

            const legLabels = new Map();
            for (const leg of od.legs || []) legLabels.set(leg.index, directionLabel(leg));

            for (const departure of report.loads.departures || []) {
                const shown = displayDeparture(departure, vehicle);
                for (const leg of shown.legs || []) {
                    const direction = legLabels.get(leg.legIndex) || `Leg ${Number(leg.legIndex) + 1}`;
                    for (const stop of leg.stops || []) {
                        if (stop.in === 0 && stop.out === 0 && stop.onboard === 0 && stop.unmet === 0) {
                            // A call where nothing happened is still a real row in the panel; it is
                            // not evidence of anything in a cross-query, so the pivot skips it while
                            // the Stop view still counts the stop as served.
                            stopCount++;
                            continue;
                        }
                        records.push({
                            opKey,
                            routeKey,
                            routeLabel: routeKey,
                            direction,
                            stopId: stop.stopId,
                            stopName: stopName(stop.stopId),
                            hour: stop.minute == null ? null : Math.floor((((Number(stop.minute) % 1440) + 1440) % 1440) / 60),
                            minute: stop.minute == null ? null : stop.minute,
                            in: stop.in,
                            out: stop.out,
                            onboard: stop.onboard,
                            unmet: stop.unmet
                        });
                        stopCount++;
                    }
                }
            }
        }
    }

    // What the cost seam reads: one report per route, for this window, built once. Replaced (not
    // mutated) so a stale entry can never outlive the solve that produced it.
    _answerReports = capacityReports;

    return {
        ready: routes.length > 0,
        reason: routes.length ? '' : 'This workspace has no routes yet.',
        period,
        routes,
        records,
        stops: await buildStopRows(records),
        capacityReports,
        routeObjects,
        routeCount,
        stopCount
    };
}

// The smallest gap between consecutive departures, in minutes, or null when there are fewer than
// two. Used by the Routes table's "min interval" column; it reads the departure list the window was
// solved with, so it cannot disagree with the headway the capacity report prints.
function minGapMinutes(list) {
    const minutes = [...new Set((Array.isArray(list) ? list : []).map(Number).filter(Number.isFinite))].sort((a, b) => a - b);
    let best = null;
    for (let i = 1; i < minutes.length; i++) {
        const gap = minutes[i] - minutes[i - 1];
        if (gap > 0 && (best === null || gap < best)) best = gap;
    }
    return best;
}

// Per stop, summed over every route that calls there in the selected window. The busiest single
// departure is kept as "load passing": adding two buses' head counts would be a made-up third bus.
export function aggregateStops(records = []) {
    const byStop = new Map();
    for (const row of records) {
        const id = row.stopId;
        if (!id) continue;
        let entry = byStop.get(id);
        if (!entry) {
            entry = {
                stopId: id,
                name: row.stopName || stopName(id),
                routes: new Set(),
                boardings: 0,
                alightings: 0,
                loadPassing: 0,
                unmet: 0,
                calls: 0
            };
            byStop.set(id, entry);
        }
        entry.routes.add(row.routeKey);
        entry.boardings += Number(row.in) || 0;
        entry.alightings += Number(row.out) || 0;
        entry.loadPassing = Math.max(entry.loadPassing, Number(row.onboard) || 0);
        entry.unmet += Number(row.unmet) || 0;
        entry.calls += 1;
    }
    return [...byStop.values()].sort((a, b) => b.boardings - a.boardings || a.name.localeCompare(b.name));
}

// ── Stops tab · passing buses per day, and the hour they are busiest ───────────
// Owner, 2026-02-20: *"In addition to the number of routes through a stop we also need to see how
// many passing buses are in a day and in the busiest hour."* The window's flows cannot answer
// either question — they describe one period — so this section reads the WHOLE DAY from each
// route's own timetable. Nothing here looks at state.period.
//
// ONE CLOCK, ONE DEPARTURE LIST. A passage is one run AT the stop: vehiclePositions.buildTrack()
// is the engine the map's dots, the capacity panel's stop clock and the departure editor all time
// a run with. Its `runs` are the route's own departure list for the day — expandDepartures() was
// already called inside it with the route's own cycle — and its `schedule.arrive` is
// routeRunClock()'s array, so a run reaches stop i at run.departureMinute + arrive[i] with the
// typed link times and the end-stop dwell rule (stopDwell.dwellPauses) that everything else uses.
// Nothing is re-timed here, so a passage cannot disagree with the dot on the map.
//
// A stop visited twice in one run (A…B…A) counts twice: the vehicle really does pass it twice.
// A run that reaches a stop after midnight lands in the early-morning hour it actually passes at.
//
// NOTHING HERE IS A GUESS. A route whose service is not described, that has fewer than two mapped
// stops, or whose service expands to no departures contributes no passage and is recorded as
// UNTIMED. If even one route calling at a stop is untimed, that stop's day total is UNKNOWN and
// the two columns print '—' with the reason: a partial day is not the day. A stop no route calls
// at also prints '—', matching the Routes column's convention. A computed zero is refused for
// the same reason: the only way a timed run misses its own stop list is a stop with no
// coordinates, and that prints '—' too (buildStopRows says why).
const PASSAGE_HOURS = 24;
const DAY_MINUTES = 24 * 60;

function passageHour(minute) {
    return Math.floor((((Number(minute) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES) / 60);
}

/**
 * Every stop's whole-day vehicle passages, from each route's own departure list and run clock.
 * Exported so a check can assert the count and the argmax against the same function the table is
 * built from. Returns `{ byStop: Map<stopId, passage>, routes: [...] }`, where a passage is
 * `{ perDay, busiest: {hour, count}|null, buckets: number[24], calls, timedRoutes, untimedRoutes,
 * reason }`. `perDay` is null whenever the day cannot be totalled, never 0.
 *
 * This is the OVERVIEW's count only. The Schedules view deliberately does NOT read it: that view
 * needs the planned runs (dutyReport) because a meal, a rest stop or a service-end split moves the
 * clock after buildTrack() has produced it. See plannedStopEvents() below.
 */
export function stopPassages(operators = state.operators || {}, dayTypeId = state.activeDayTypeId) {
    const byStop = new Map();
    const routeRows = [];
    const entryFor = (id) => {
        let entry = byStop.get(id);
        if (!entry) {
            entry = {
                stopId: id, calls: new Set(), timed: new Set(), untimed: new Set(),
                passages: 0, buckets: new Array(PASSAGE_HOURS).fill(0)
            };
            byStop.set(id, entry);
        }
        return entry;
    };

    for (const opKey in operators || {}) {
        const routeMap = (operators[opKey] && operators[opKey].routes) || {};
        for (const routeKey in routeMap) {
            const route = routeMap[routeKey];
            const key = `${opKey}||${routeKey}`;
            const routeLabel = String((route && route.name) || routeKey || '?');
            const operatorLabel = String((operators[opKey] && operators[opKey].name) || opKey || '?');
            const refs = (Array.isArray(route && route.stopRefs) ? route.stopRefs : [])
                .filter((ref) => ref && ref.id);
            // A route CALLS at every stop in its list, whatever its timetable says. Recording that
            // first is what lets an untimed route turn a 0 into a '—' instead of a silent zero.
            for (const ref of refs) entryFor(ref.id).calls.add(key);

            let timed = false;
            let departures = 0;
            let reason = '';
            try {
                const { spec } = resolveService(route, dayTypeId);
                const track = spec ? buildTrack(route, spec) : null;
                const runs = Array.isArray(track && track.runs) ? track.runs : [];
                const stops = Array.isArray(track && track.stops) ? track.stops : [];
                const arrive = track && track.schedule ? track.schedule.arrive : null;
                if (!spec) {
                    reason = 'no service is described for it on the active day type';
                } else if (!track || track.serviceSource === 'none' || !Array.isArray(arrive) || stops.length < 2) {
                    reason = 'it has fewer than two mapped stops, so it has no timed run';
                } else if (!runs.length) {
                    reason = 'its service expands to no departures';
                } else {
                    timed = true;
                    departures = runs.length;
                    for (const run of runs) {
                        const departure = Number(run.slotMinute != null ? run.slotMinute : run.departureMinute);
                        if (!Number.isFinite(departure)) continue;
                        // A mid-route run passes ONLY the stops between its start and end; the stop
                        // before its start is not a call, and crediting it would inflate that stop.
                        const from = Number.isFinite(run.startIndex) ? run.startIndex : 0;
                        const to = Number.isFinite(run.endIndex) ? run.endIndex : stops.length - 1;
                        for (let i = from; i <= to && i < stops.length; i++) {
                            const offset = Number(arrive[i]);
                            if (!Number.isFinite(offset)) continue;
                            const entry = entryFor(stops[i].id);
                            const at = (((departure + offset) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
                            entry.passages += 1;
                            entry.buckets[passageHour(at)] += 1;
                        }
                    }
                }
            } catch (e) {
                reason = `its timetable could not be read: ${e && e.message ? e.message : e}`;
            }

            for (const ref of refs) entryFor(ref.id)[timed ? 'timed' : 'untimed'].add(key);
            routeRows.push({ key, opKey, routeKey, timed, departures, reason });
        }
    }

    // ONE RULE for both columns: the busiest hour is the argmax of the SAME buckets the total is
    // summed from, earliest hour on a tie. A separate calculation could disagree with the count.
    const out = new Map();
    for (const [stopId, entry] of byStop) {
        const calls = entry.calls.size;
        const timedRoutes = entry.timed.size;
        const untimedRoutes = entry.untimed.size;
        let perDay = null;
        let busiest = null;
        let reason = '';
        if (!calls) {
            reason = 'no route calls at this stop, so no bus passes it';
        } else if (untimedRoutes) {
            reason = `${untimedRoutes} of ${calls} route${calls === 1 ? '' : 's'} calling here `
                + `${untimedRoutes === 1 ? 'has' : 'have'} no timed service, so the day's total is `
                + 'unknown — a partial count would understate it';
        } else if (entry.passages > 0) {
            perDay = entry.passages;
            let best = 0;
            for (let hour = 1; hour < entry.buckets.length; hour++) {
                if (entry.buckets[hour] > entry.buckets[best]) best = hour;
            }
            busiest = { hour: best, count: entry.buckets[best] };
        } else {
            reason = 'its timed runs do not reach this stop, so no clock can be read for it';
        }
        out.set(stopId, {
            perDay,
            busiest,
            buckets: entry.buckets.slice(),
            calls,
            timedRoutes,
            untimedRoutes,
            reason
        });
    }
    return { byStop: out, routes: routeRows };
}

// The row-level passage for one stop: the map's answer, or WHY there is none. Kept beside
// stopPassages() so the table prints the same reason a check reads.
function passageForStop(id, passages, error, lat, lon) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return {
            perDay: null, busiest: null, buckets: [], calls: 0, timedRoutes: 0, untimedRoutes: 0,
            reason: 'this stop has no coordinates, so no run clock can time a bus at it', events: []
        };
    }
    if (error) {
        return {
            perDay: null, busiest: null, buckets: [], calls: 0, timedRoutes: 0, untimedRoutes: 0,
            reason: `the whole-day timetable could not be read: ${error}`, events: []
        };
    }
    return passages.get(id) || {
        perDay: null, busiest: null, buckets: [], calls: 0, timedRoutes: 0, untimedRoutes: 0,
        reason: 'no route calls at this stop, so no bus passes it', events: []
    };
}

// ── Stops tab · every stop, joined to its place and its flows ───────────────────
// The Stops tab lists EVERY stop in the workspace, not only the ones a route calls at in this
// window: a planner looking for "the stop by the market" must find it even when no service runs
// there in the morning peak. The flows come from aggregateStops() — the same rows the Routes table
// was built from — so a stop's boardings and the route's boardings cannot disagree.
//
// The PLACE column is the model's own place cluster (places.js, the same object the Places layer and
// the coverage modal use), because that is the only "place" this tool knows: a place is a member
// cluster of stops, not a city district, and the column says so in its tooltip. A stop belongs to at
// most one cluster by construction.
//
// The TYPE is stop.stopType, the field the stop editor already toggles between 'bus' and 'tram'.
// It is NOT measured: hydration.js fills 'bus' for every stop that has never been given a kind, so
// the column is badged 'assumed' rather than 'measured'. Turning that default into a measurement is
// somebody else's slice; printing it as one would be a lie about where the number came from.
export async function buildStopRows(records = []) {
    const flows = new Map(aggregateStops(records).map((row) => [row.stopId, row]));
    // The whole-day columns are computed once per build, beside the window's flows: sorting must
    // never recompute them, and the period selector must never move them. A failure here leaves
    // every stop's two cells at '—' with the reason, never at zero.
    let passageMap = new Map();
    let passageError = '';
    try {
        passageMap = stopPassages().byStop;
    } catch (e) {
        passageError = e && e.message ? e.message : String(e);
    }
    const placeByStop = new Map();
    let placeError = '';
    try {
        // Dynamic, like the solver: places.js reaches the map chain through its modal, and this
        // module must stay loadable on a page with no Leaflet (devtests.html imports it).
        const places = await import('./places.js');
        for (const place of places.computePlaces() || []) {
            const name = places.getPlaceName(place);
            for (const id of place.memberStopIds || []) placeByStop.set(id, { id: place.id, name });
        }
    } catch (e) {
        placeError = e?.message || String(e);
    }
    const rows = [];
    for (const id of Object.keys(state.stopDatabase || {})) {
        const stop = state.stopDatabase[id];
        if (!stop) continue;
        // A waypoint is a shape point on a polyline, not a stop a passenger can wait at; the map
        // hides it and the route editor marks it 🔄. Listing it here would invent a place to board.
        if (stop.isWaypoint) continue;
        const place = placeByStop.get(id) || null;
        const lat = Number(stop.lat);
        const lon = Number(stop.lon);
        rows.push({
            stopId: id,
            name: stop.name || id,
            stopType: stop.stopType || 'bus',
            lat,
            lon,
            placeName: place ? place.name : '',
            placeId: place ? place.id : '',
            placeError,
            flow: flows.get(id) || null,
            passage: passageForStop(id, passageMap, passageError, lat, lon)
        });
    }
    rows.sort((a, b) => String(a.name).localeCompare(String(b.name)) || a.stopId.localeCompare(b.stopId));
    return rows;
}

// ── 2.4.4 · operating cost: the two numbers only the department can supply ──────
// The rate and the fare are TYPED by the planner. `_costInputs` holds the RAW values, because '' must
// stay distinguishable from 0 — a free service is a legal fare, a blank is not a fare at all.
//
// While either figure is blank the seam answers `{ unpriced: true, reason }` and every cost cell
// keeps its dash. There is deliberately no default rate: a guessed ₽/km would print a confident
// subsidy figure that nobody could trace back to a decision.
//
// v18: a route's own figures, SAVED in the workspace, take precedence over this fallback.
// `state.routePricing` is keyed `opKey||routeKey`, so the cost column has one resolution order
// instead of two competing sources. Read the order in assumptionsForRoute() below.
//
// v19 (owner, 2026-02-20): the fallback itself is now SAVED too — `state.costAssumptions`, written
// by persistCostAssumptions() on every keystroke and re-read on hydrate. A fallback that vanishes on
// reload is the same defect as a price that does, which is exactly what v18 existed to fix one level
// down. Null still means "nobody typed it": a pair of nulls is stored as NOTHING (no key in the
// payload), a half-typed pair is stored with the other half null and still prices nothing.
const _costInputs = { costPerVehicleKm: '', farePerPassenger: '' };

export const COST_ASSUMPTION_NOTE = 'workspace fallback — uncalibrated, saved with this workspace';

function typedAmount(raw) {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'boolean') return null;
    if (typeof raw === 'string' && raw.trim() === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
}

export function getCostAssumptions() { return { ..._costInputs }; }

// ── v18 · per-route pricing, persisted ──────────────────────────────────────────
// One mutator, one reader, one key function. The Routes tab's two inputs per row are the only
// writers; every reader (the cost column, the report, a console check) goes through the same pair.
export function routePricingKey(opKey, routeKey) { return `${opKey}||${routeKey}`; }

/** The RAW persisted entry for a route — possibly partial — or null when the route has none. */
export function getRoutePricingRaw(opKey, routeKey) {
    const map = state.routePricing;
    if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
    const entry = map[routePricingKey(opKey, routeKey)];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    return entry;
}

/**
 * The persisted figures for a route, when they are USABLE: a rate > 0 and a fare >= 0. A route with
 * no entry, or with half an entry, is unpriced — never priced at 0, and never priced from a mix of a
 * stored rate and a fallback fare, which would print a recovery figure nobody could trace.
 */
export function getRoutePricing(opKey, routeKey) {
    const raw = getRoutePricingRaw(opKey, routeKey);
    if (!raw) return null;
    const rate = typedAmount(raw.costPerVehicleKm);
    const fare = typedAmount(raw.farePerPassenger);
    if (rate === null || !(rate > 0)) return null;
    if (fare === null || fare < 0) return null;
    return { costPerVehicleKm: rate, farePerPassenger: fare };
}

/**
 * Save one route's pricing. `next` may carry either half; a half left out is left alone, and an
 * empty or illegal value CLEARS that half (so a cleared form is unpriced again, not priced at 0).
 * Returns the stored entry, or null when nothing is left. Saves the workspace: a price that does not
 * survive a reload would be the same throwaway assumption this field exists to replace.
 */
export function setRoutePricing(opKey, routeKey, next = {}) {
    const key = routePricingKey(opKey, routeKey);
    if (!state.routePricing || typeof state.routePricing !== 'object' || Array.isArray(state.routePricing)) {
        state.routePricing = {};
    }
    const entry = { ...(getRoutePricingRaw(opKey, routeKey) || {}) };
    const put = (field, valid) => {
        if (!(field in next)) return;
        const value = typedAmount(next[field]);
        if (value !== null && valid(value)) entry[field] = value;
        else delete entry[field];
    };
    put('costPerVehicleKm', (v) => v > 0);
    put('farePerPassenger', (v) => v >= 0);
    if (Object.keys(entry).length) state.routePricing[key] = entry;
    else delete state.routePricing[key];
    if (!Object.keys(state.routePricing).length) state.routePricing = {};
    try { if (typeof window !== 'undefined' && typeof window.saveState === 'function') window.saveState(); }
    catch (e) { console.error('Routing the price to the workspace failed:', e); }
    return getRoutePricingRaw(opKey, routeKey);
}

/**
 * Which pair prices this route: the route's own SAVED figures, else the workspace fallback, else the
 * reason nothing can be shown. One order, so the table, the report and a console call agree.
 * `source` names WHICH pair was used ('route' or 'fallback'), never whether it was saved: since v19
 * both are persisted, so a caller can no longer infer persistence from it.
 */
export function assumptionsForRoute(opKey, routeKey) {
    const persisted = getRoutePricing(opKey, routeKey);
    if (persisted) return { ok: true, inputs: persisted, source: 'route' };
    const fallback = readCostAssumptions();
    return fallback.ok ? { ...fallback, source: 'fallback' } : { ...fallback, source: null };
}

/** The typed figures, validated — or the reason there are none. Never a default. */
export function readCostAssumptions(raw = _costInputs) {
    const rate = typedAmount(raw && raw.costPerVehicleKm);
    const fare = typedAmount(raw && raw.farePerPassenger);
    if (rate === null || !(rate > 0)) {
        return { ok: false, reason: 'no cost per vehicle-km has been typed, so the cost column stays [not priced]: a guessed rate would print a made-up subsidy' };
    }
    if (fare === null || fare < 0) {
        return { ok: false, reason: 'no fare per passenger has been typed, so the cost column stays [not priced]: a guessed fare would print a made-up recovery rate (0 is a legal fare — a free service)' };
    }
    return { ok: true, inputs: { costPerVehicleKm: rate, farePerPassenger: fare } };
}

/**
 * The one pricing decision, on a capacity report the caller already has.
 * operatingCost()'s result, or `{ unpriced: true, reason }` — never a figure.
 */
export function priceRoute({ route, capacityReport, assumptions } = {}) {
    const read = readCostAssumptions(assumptions || _costInputs);
    if (!read.ok) return { unpriced: true, reason: read.reason };
    const result = operatingCost({ route, capacityReport, ...read.inputs });
    if (!result || result.ok !== true) {
        return { unpriced: true, reason: (result && result.reason) || 'the operating cost could not be computed for this route' };
    }
    return result;
}

// The capacity report the cost multiplies. The Answers tables have already built one per route for
// the active window, so the seam REUSES that report rather than solving a second time: the cost is
// then made of the very riders and departures the row beside it prints. Only when nothing has been
// built yet does the seam ask the solver, and only about the route it was asked about.
let _answerReports = new Map();

let _odEngine = null;
let _odEnginePromise = null;

// The solver itself is imported lazily, exactly like collectAnswerData's import: this module must
// stay loadable on a page with no grids (devtests.html imports it).
export function primeOperatingCost() {
    if (_odEngine) return Promise.resolve(true);
    if (_odEnginePromise) return _odEnginePromise;
    _odEnginePromise = import('./allocation.js')
        .then((mod) => { _odEngine = mod; return true; })
        .catch((e) => { console.error('The allocation model could not be loaded for operating cost:', e); return false; })
        .finally(() => { _odEnginePromise = null; });
    return _odEnginePromise;
}

function capacityReportFor(opKey, routeKey) {
    const cached = _answerReports.get(`${opKey}||${routeKey}`);
    if (cached) return { ok: true, report: cached };
    const computeRouteOD = _odEngine && _odEngine.computeRouteOD;
    if (typeof computeRouteOD !== 'function') {
        return { ok: false, reason: 'the allocation model has not finished loading, so this route has no capacity report to cost yet' };
    }
    let od = null;
    try {
        od = computeRouteOD(opKey, routeKey);
    } catch (e) {
        return { ok: false, reason: `this route could not be solved in the active window: ${e?.message || e}` };
    }
    if (!od || !Array.isArray(od.legs) || !od.legs.length) {
        return { ok: false, reason: 'this route has no allocated segments in the active window, so there is nothing to cost' };
    }
    const report = routeCapacityReport(opKey, routeKey, od);
    if (!report || report.available === false) {
        return { ok: false, reason: (report && report.reason) || 'this route has no capacity report in the active window' };
    }
    return { ok: true, report };
}

/**
 * The seam the shell agreed with 2.4.4: `window.getRouteOperatingCost(opKey, routeKey)`.
 *
 * Returns operatingCost()'s result for the route's CURRENT window (or `{ unpriced: true, reason }`).
 * `capacityReport` is optional and exists so a caller that already holds the report — the tests, or
 * a future panel — can hand it over instead of paying for a second solve.
 */
export function routeOperatingCost(opKey, routeKey, capacityReport) {
    // v18: the route's own saved figures first, then the workspace fallback. One resolution order,
    // used by the cost column and the report, so the two cannot price the same route differently.
    const priced = assumptionsForRoute(opKey, routeKey);
    if (!priced.ok) return { unpriced: true, reason: priced.reason };
    const route = state.operators?.[opKey]?.routes?.[routeKey] || null;
    if (!route) return { unpriced: true, reason: `route ${routeKey} is not in this workspace` };
    let report = capacityReport || null;
    if (!report) {
        const built = capacityReportFor(opKey, routeKey);
        if (!built.ok) return { unpriced: true, reason: built.reason };
        report = built.report;
    }
    const result = priceRoute({ route, capacityReport: report, assumptions: priced.inputs });
    return result && result.ok === true ? { ...result, pricingSource: priced.source } : result;
}

/** Put the seam on the page. Idempotent: initTabs calls it once, a test may call it again. */
export function installCostSeam() {
    if (typeof window === 'undefined') return;
    window.getRouteOperatingCost = (opKey, routeKey) => routeOperatingCost(opKey, routeKey);
    primeOperatingCost();
}

/**
 * Type the two figures. v19: the values are WRITTEN THROUGH to `state.costAssumptions` and saved,
 * because a fallback that vanishes on reload is the same defect as a price that does. `next` carries
 * RAW values (the inputs' strings), so '' still means cleared and 0 still means free — the raw form is
 * what keeps "blank" and "zero" distinguishable all the way to the reader.
 */
export function setCostAssumptions(next = {}) {
    if (next && 'costPerVehicleKm' in next) _costInputs.costPerVehicleKm = next.costPerVehicleKm;
    if (next && 'farePerPassenger' in next) _costInputs.farePerPassenger = next.farePerPassenger;
    persistCostAssumptions();
    syncCostInputs();
    repaintCost();
    return getCostAssumptions();
}

/**
 * The one writer of `state.costAssumptions`. NULL, never 0, for a figure that is blank or illegal: a
 * pair of nulls is the honest "nothing typed" state and the payload writer drops it entirely. Debounced
 * because it runs on every keystroke, and a workspace write per character is a write nobody asked for.
 */
let _costSaveTimer = null;
function persistCostAssumptions() {
    const rate = typedAmount(_costInputs.costPerVehicleKm);
    const fare = typedAmount(_costInputs.farePerPassenger);
    state.costAssumptions = {
        costPerVehicleKm: rate !== null && rate > 0 ? rate : null,
        farePerPassenger: fare !== null && fare >= 0 ? fare : null
    };
    if (_costSaveTimer) clearTimeout(_costSaveTimer);
    _costSaveTimer = setTimeout(() => {
        _costSaveTimer = null;
        try { if (typeof window !== 'undefined' && typeof window.saveState === 'function') window.saveState(); }
        catch (e) { console.error('Routing the cost fallback to the workspace failed:', e); }
    }, 600);
}

/**
 * Re-read the persisted pair into the two inputs. Called on hydrate and on every Routes repaint. A
 * focused input is left alone: it holds keystrokes the write-through has already recorded, and
 * overwriting a field under the cursor is the one thing a form must never do.
 */
export function refreshCostAssumptions() {
    if (typeof document === 'undefined') return;
    const stored = (state.costAssumptions && typeof state.costAssumptions === 'object') ? state.costAssumptions : {};
    for (const id of ['costPerVehicleKm', 'farePerPassenger']) {
        const input = document.getElementById(id);
        if (input && document.activeElement === input) continue;
        const value = stored[id];
        _costInputs[id] = (value === null || value === undefined) ? '' : String(value);
    }
    syncCostInputs();
}

function renderCostAssumptionStatus() {
    const el = typeof document !== 'undefined' ? document.getElementById('costAssumptionStatus') : null;
    if (!el) return;
    const read = readCostAssumptions();
    const pricedRoutes = state.routePricing && typeof state.routePricing === 'object'
        ? Object.keys(state.routePricing).length : 0;
    if (read.ok) {
        el.innerHTML = `${provenanceBadge('assumed')} ${pricedRoutes
            ? `a route with its own saved figures is priced from those; every other route falls back to these two workspace figures`
            : 'no route has saved figures yet, so every cost cell is priced from these two workspace figures'}`;
        return;
    }
        // No fallback typed: say why the remaining cells stay unpriced, and — when some routes
        // DO carry their own figures — say so here, or the badge would claim the whole column is
        // unpriced while a saved route is priced right below it.
        if (pricedRoutes) {
            el.innerHTML = `${provenanceBadge('assumed')} ${escapeHtml(read.reason)} — but ${pricedRoutes} route(s) are priced from their own saved figures; every other cost cell stays [not priced].`;
            return;
        }
        el.innerHTML = `${provenanceBadge('unpriced')} ${escapeHtml(read.reason)}`;
}

function syncCostInputs() {
    if (typeof document === 'undefined') return;
    for (const id of ['costPerVehicleKm', 'farePerPassenger']) {
        const input = document.getElementById(id);
        if (!input) continue;
        const value = _costInputs[id] == null ? '' : String(_costInputs[id]);
        if (input.value !== value) input.value = value;
    }
    renderCostAssumptionStatus();
}

function repaintCost() {
    if (typeof document === 'undefined') return;
    renderCostAssumptionStatus();
    const data = _dataSource && _dataSource.value;
    if (data) renderRouteTable(data);
    if (_activeTab === 'report') ensureReport(false);
}

// ── Answers · Route (network table) ─────────────────────────────────────────────
// Both the Answers table and the Report read the SAME seam, so they cannot disagree about what
// cost says for a route in a window: same report, same figures, one function.
export function routeCost(row) {
    const seam = typeof window !== 'undefined' ? window.getRouteOperatingCost : null;
    if (typeof seam !== 'function') {
        return { text: '—', recovery: '—', cask: '—', caskValue: null, prov: 'unpriced', title: PROVENANCE.unpriced.title };
    }
    let result = null;
    try {
        result = seam(row.opKey, row.routeKey);
    } catch (e) {
        result = { unpriced: true, reason: e?.message || String(e) };
    }
    const raw = result ? result.cost : null;
    const cost = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
    if (Number.isFinite(cost)) {
        const recovery = result.fareboxRecovery === null || result.fareboxRecovery === undefined ? NaN : Number(result.fareboxRecovery);
        const caskRaw = result.cask === null || result.cask === undefined ? NaN : Number(result.cask);
        const caskValue = Number.isFinite(caskRaw) && caskRaw >= 0 ? caskRaw : null;
        const capacityPlaces = result.capacity && Number.isFinite(Number(result.capacity.places)) ? Number(result.capacity.places) : null;
        const inputs = result.inputs || {};
        const persisted = result.pricingSource === 'route';
        return {
            text: fmtInt(cost),
            recovery: Number.isFinite(recovery) ? `${Math.round(recovery * 100)}%` : '—',
            cask: caskValue !== null ? fmtDec(caskValue, 2) : '—',
            caskValue,
            prov: 'assumed',
            source: persisted ? 'route' : 'fallback',
            title: (persisted
                ? `Priced with THIS ROUTE'S SAVED figures: ₽${fmtDec(inputs.costPerVehicleKm, 2)}/vehicle-km and ₽${fmtDec(inputs.farePerPassenger, 2)}/passenger. `
                : `Priced with the WORKSPACE fallback (saved in this workspace): ₽${fmtDec(inputs.costPerVehicleKm, 2)}/vehicle-km and ₽${fmtDec(inputs.farePerPassenger, 2)}/passenger. `)
                + 'Vehicle-km is the route\'s own length × its departures/day; passengers are the riders the report says boarded. '
                + (caskValue !== null
                    ? `CASK is the day's cost ÷ (${capacityPlaces !== null ? capacityPlaces : 'the route vehicle\'s total'} total places × vehicle-km) — ₽ per capacity-km.${result.capacity && result.capacity.vehicleName ? ` Vehicle: ${result.capacity.vehicleName}.` : ''}`
                    : 'CASK has no figure: this route has no vehicle capacity in the report (assign a vehicle in Route service).')
        };
    }
    return { text: '—', recovery: '—', cask: '—', caskValue: null, prov: 'unpriced', title: (result && result.reason) || PROVENANCE.unpriced.title };
}

function costColumnBadge() {
    const saved = state.routePricing && typeof state.routePricing === 'object'
        ? Object.keys(state.routePricing).length : 0;
    const read = readCostAssumptions();
    if (read.ok) {
        return provenanceBadge('assumed', `Cost = vehicle-km × a ₽/vehicle-km rate. A route with its own saved figures (${saved}) is priced from those; every other route uses the workspace fallback. The distance is the route's own; the rate is an assumption, not a measurement.`);
    }
    return provenanceBadge('unpriced', saved
        ? `${saved} route(s) carry saved figures; the rest have no rate, so their cost stays [not priced] rather than printing a made-up subsidy.`
        : read.reason);
}

// The one EDITING cell in a read-only table: the route's own rate and fare, saved with the route.
// `change` (not `input`) commits, because repainting the table on every keystroke would destroy the
// field the planner is typing in.
function routePriceCell(row) {
    const raw = getRoutePricingRaw(row.opKey, row.routeKey) || {};
    const value = (field) => (raw[field] === null || raw[field] === undefined ? '' : String(raw[field]));
    const attrs = `data-op="${escapeHtml(row.opKey)}" data-rte="${escapeHtml(row.routeKey)}"`;
    return `<td class="price-cell">
        <input class="price-input" type="number" min="0" step="1" ${attrs} data-field="costPerVehicleKm"
            value="${escapeHtml(value('costPerVehicleKm'))}" placeholder="₽/veh-km"
            title="₽ per vehicle-km for this route. Saved in the workspace; blank = not priced.">
        <input class="price-input" type="number" min="0" step="1" ${attrs} data-field="farePerPassenger"
            value="${escapeHtml(value('farePerPassenger'))}" placeholder="₽ fare"
            title="Average fare per passenger for this route. 0 is a legal fare (a free route); blank = not priced.">
    </td>`;
}

function routeCostCell(row) {
    const cost = routeCost(row);
    const badge = provenanceBadge(cost.prov, cost.title);
    return `<td class="num">${escapeHtml(cost.text)}${badge}${cost.source === 'route' ? '<span class="saved-mark" title="Priced from this route\'s own saved figures">💾</span>' : ''}</td>
            <td class="num">${escapeHtml(cost.cask)}</td>
            <td class="num">${escapeHtml(cost.recovery)}</td>`;
}

// ── The capacity table's sort and its proposed-route filter ─────────────────────
// Both are VIEW state on purpose: they change the order of the rows and which rows are shown,
// never a number. Nothing here reads or writes state.*, so no saved payload can disagree with
// what the model computes. The default order (riders, descending) is the one this table shipped
// with, so a planner who never touches a header sees exactly what they saw before.
const ROUTE_SORT = { key: 'riders', dir: -1 };
let _routeHideProposed = true;

export const ROUTE_SORT_KEYS = ['route', 'operator', 'minInterval', 'riders', 'boardings',
    'peakLoad', 'loadFactor', 'unmet', 'vehicles', 'cost', 'cask', 'recovery'];

const ROUTE_SORT_LABELS = {
    route: 'Route', operator: 'Operator', minInterval: 'Min interval', riders: 'Riders',
    boardings: 'Boardings', peakLoad: 'Peak load', loadFactor: 'Load factor', unmet: 'Unmet',
    vehicles: 'Vehicles', cost: 'Cost', cask: 'CASK', recovery: 'Recovery'
};

function _sortNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

const ROUTE_SORT_EXTRACT = {
    route: (row) => String(row.routeKey || '').toLowerCase(),
    operator: (row) => String(row.operator || '').toLowerCase(),
    minInterval: (row) => _sortNumber(row.minIntervalMin),
    riders: (row) => _sortNumber(row.riders),
    boardings: (row) => _sortNumber(row.boardings),
    peakLoad: (row) => _sortNumber(row.peakLoad),
    loadFactor: (row) => _sortNumber(row.loadFactor),
    unmet: (row) => _sortNumber(row.unmet),
    vehicles: (row) => _sortNumber(row.vehicles),
    cost: (row) => {
        const text = routeCost(row).text;
        return text === '—' ? null : _sortNumber(String(text).replace(/[^0-9.-]/g, ''));
    },
    cask: (row) => {
        const value = routeCost(row).caskValue;
        return value === null || value === undefined ? null : _sortNumber(value);
    },
    recovery: (row) => {
        const text = routeCost(row).recovery;
        return text === '—' ? null : _sortNumber(String(text).replace('%', ''));
    }
};

/** Read or set the capacity table's sort. No argument returns a copy; `(key)` flips direction when
 *  the key is already active and sorts descending on a new one, which is what a header click does. */
export function routeTableSort(key, dir) {
    if (key === undefined) return { key: ROUTE_SORT.key, dir: ROUTE_SORT.dir };
    if (!ROUTE_SORT_KEYS.includes(key)) return { key: ROUTE_SORT.key, dir: ROUTE_SORT.dir };
    if (dir === 1 || dir === -1) {
        ROUTE_SORT.key = key;
        ROUTE_SORT.dir = dir;
    } else if (key === ROUTE_SORT.key) {
        ROUTE_SORT.dir = -ROUTE_SORT.dir;
    } else {
        ROUTE_SORT.key = key;
        ROUTE_SORT.dir = -1;
    }
    return { key: ROUTE_SORT.key, dir: ROUTE_SORT.dir };
}

/** Hide proposed routes in the table. True by default: a proposed route is a sketch, and a network
 *  total that silently includes sketches is the number the owner asked not to see by accident. */
export function setRouteHideProposed(flag) {
    _routeHideProposed = flag !== false;
    return _routeHideProposed;
}

export function routeHideProposed() {
    return _routeHideProposed;
}

/** The rows the table shows, in the order it shows them. Exported so a check can assert the order
 *  and the filter against the same function the DOM is built from, not against a second copy. */
export function sortedRouteRows(routes) {
    const visible = (routes || []).filter((row) => !(_routeHideProposed && row.category === 'proposed'));
    const extract = ROUTE_SORT_EXTRACT[ROUTE_SORT.key] || ROUTE_SORT_EXTRACT.riders;
    const dir = ROUTE_SORT.dir;
    return visible.slice().sort((a, b) => {
        const av = extract(a);
        const bv = extract(b);
        // A value the route does not have sorts last whichever way the column is pointing: an
        // unreadable cell must never be presented as the smallest or the largest.
        const aNull = av === null || av === undefined;
        const bNull = bv === null || bv === undefined;
        if (aNull || bNull) {
            if (aNull && bNull) return String(a.routeKey).localeCompare(String(b.routeKey));
            return aNull ? 1 : -1;
        }
        let cmp;
        if (typeof av === 'string' || typeof bv === 'string') {
            cmp = String(av).localeCompare(String(bv));
        } else {
            cmp = av - bv;
        }
        if (cmp === 0) cmp = String(a.routeKey).localeCompare(String(b.routeKey));
        return cmp * dir;
    });
}

function routeSortHeader(key, label) {
    const active = ROUTE_SORT.key === key;
    const mark = active ? (ROUTE_SORT.dir === -1 ? ' ▼' : ' ▲') : '';
    const next = active && ROUTE_SORT.dir === -1 ? 'ascending' : 'descending';
    const name = ROUTE_SORT_LABELS[key] || label;
    return '<button class="sort-btn' + (active ? ' is-sorted' : '') + '" data-sort="' + key
        + '" title="Sort by ' + name + ' (' + next + ')" aria-label="Sort by ' + name
        + '" aria-sort="' + (active ? (ROUTE_SORT.dir === -1 ? 'descending' : 'ascending') : 'none')
        + '">' + label + mark + '</button>';
}

export function routeTableHtml(data) {
    if (!data.ready) {
        return `<div class="hint small">${escapeHtml(data.reason || 'No routes to report.')}</div>`;
    }
    const proposedTotal = data.routes.filter((row) => row.category === 'proposed').length;
    const excluded = _routeHideProposed ? proposedTotal : 0;
    const rows = sortedRouteRows(data.routes);

    const body = rows.map((row) => {
        const interval = row.minIntervalMin == null
            ? `<td class="num">—</td>`
            : `<td class="num" title="Smallest gap between two consecutive departures in this window">${fmtInt(row.minIntervalMin)} min</td>`;
        if (!row.available) {
            return `<tr${row.active ? ' class="is-active-route"' : ''}>
                <td><span class="route-link">${escapeHtml(row.routeKey)}</span></td>
                <td>${escapeHtml(row.operator || '')}</td>
                ${interval}
                <td colspan="6" class="view-note">${escapeHtml(row.reason)}${provenanceBadge('uncalibrated')}</td>
                ${routePriceCell(row)}
                <td class="num">—</td><td class="num">—</td>
            </tr>`;
        }
        return `<tr${row.active ? ' class="is-active-route"' : ''}>
            <td><button class="route-link" data-op="${escapeHtml(row.opKey)}" data-rte="${escapeHtml(row.routeKey)}" title="Show this route in the panel below">${escapeHtml(row.routeKey)}</button>
                <span class="badge ${row.category}">${escapeHtml(row.category)}</span></td>
            <td>${escapeHtml(row.operator || '')}</td>
            ${interval}
            <td class="num">${fmtInt(row.riders)}</td>
            <td class="num">${fmtInt(row.boardings)}</td>
            <td class="num">${fmtInt(row.peakLoad)}</td>
            <td class="num">${fmtDec(row.loadFactor)}</td>
            <td class="num">${row.unmet == null ? 'unknown' : fmtInt(row.unmet)}</td>
            <td class="num">${fmtInt(row.vehicles)}</td>
            ${routePriceCell(row)}
            ${routeCostCell(row)}
        </tr>`;
    }).join('');

    return `<div class="view-note"><b>${escapeHtml(data.period.label)}</b> (${escapeHtml(data.period.clock)}) ·
            ${rows.filter((r) => r.available).length} of ${rows.length} route${rows.length === 1 ? '' : 's'} with a capacity read-out.
            ${excluded ? `${excluded} proposed route${excluded === 1 ? '' : 's'} hidden by the filter beside the table.`
                : (proposedTotal ? `${proposedTotal} proposed route${proposedTotal === 1 ? '' : 's'} INCLUDED.` : '')}
            <label class="view-note small" style="display:inline-flex;align-items:center;gap:4px"><input type="checkbox" id="routeHideProposed"${_routeHideProposed ? ' checked' : ''}> hide proposed routes</label>
            Riders = demand in the window; Boardings = people who got on; Peak load = busiest single departure;
            Load factor = peak ÷ seats; Unmet is what this route's later departures could not absorb; Vehicles = minimum fleet for the day.
            Operator is the workspace's own operator key; Min interval is the smallest gap between two departures
            in this window. <b>Price</b> holds this route's own ₽/vehicle-km and fare, saved with the workspace —
            a route with neither stays <b>[not priced]</b> and is never given a 0. Cost is vehicle-km × the rate,
            CASK is that cost per capacity-km (the route vehicle's total places × vehicle-km; — when the route
            has no vehicle), Recovery is fare revenue ÷ that cost.</div>
        <div class="answers-scroll"><table class="answers-table">
            <thead><tr>
                <th>${routeSortHeader('route', 'Route')}</th>
                <th>${routeSortHeader('operator', 'Operator')}</th>
                <th class="num">${routeSortHeader('minInterval', 'Min interval')}${provenanceBadge('assumed', 'Computed from the departures the window was solved with: the smallest gap between two consecutive departures. Not a published service frequency.')}</th>
                <th class="num">${routeSortHeader('riders', 'Riders')}${provenanceBadge('uncalibrated')}</th>
                <th class="num">${routeSortHeader('boardings', 'Boardings')}${provenanceBadge('uncalibrated')}</th>
                <th class="num">${routeSortHeader('peakLoad', 'Peak load')}${provenanceBadge('uncalibrated')}</th>
                <th class="num">${routeSortHeader('loadFactor', 'Load factor')}${provenanceBadge('uncalibrated')}</th>
                <th class="num">${routeSortHeader('unmet', 'Unmet')}${provenanceBadge('uncalibrated')}</th>
                <th class="num">${routeSortHeader('vehicles', 'Vehicles')}${provenanceBadge('assumed')}</th>
                <th>Price <span class="prov-badge prov-assumed" title="Saved with the workspace. A route with no saved figures inherits the fallback typed above (also saved, since schema 19); with neither it stays not priced.">saved</span></th>
                <th class="num">${routeSortHeader('cost', 'Cost ₽')}${costColumnBadge()}</th>
                <th class="num">${routeSortHeader('cask', 'CASK ₽')}${costColumnBadge()}</th>
                <th class="num">${routeSortHeader('recovery', 'Recovery')}</th>
            </tr></thead>
            <tbody>${body || '<tr><td colspan="13" class="view-note">No routes.</td></tr>'}</tbody>
        </table></div>`;
}

function renderRouteTable(data) {
    const host = document.getElementById('routeTableHost');
    if (!host) return;
    host.innerHTML = routeTableHtml(data);
    // A header click sorts through the same state the table renders from, then repaints once: no
    // second ordering exists anywhere, and aria-sort moves with the direction.
    host.querySelectorAll('.sort-btn[data-sort]').forEach((btn) => {
        btn.addEventListener('click', () => {
            routeTableSort(btn.dataset.sort);
            renderRouteTable(data);
        });
    });
    const hideToggle = host.querySelector('#routeHideProposed');
    if (hideToggle) {
        hideToggle.addEventListener('change', () => {
            setRouteHideProposed(hideToggle.checked);
            renderRouteTable(data);
        });
    }
    host.querySelectorAll('.route-link[data-op]').forEach((btn) => {
        btn.addEventListener('click', () => {
            if (typeof window.selectRoute === 'function') window.selectRoute(btn.dataset.op, btn.dataset.rte);
        });
    });
    wirePriceInputs(host);
}

// `change`, not `input`: a save repaints the whole table, and repainting on a keystroke would take
// the caret out from under the planner. One mutator (setRoutePricing), then one repaint.
function wirePriceInputs(host) {
    host.querySelectorAll('input.price-input').forEach((input) => {
        input.addEventListener('change', () => {
            const field = input.dataset.field;
            if (field !== 'costPerVehicleKm' && field !== 'farePerPassenger') return;
            setRoutePricing(input.dataset.op, input.dataset.rte, { [field]: input.value });
            repaintCost();
        });
    });
}

// ── 2.4.4 · observed vs predicted: what the model says, beside what the street said ──
// One call to loadValidation.validateObservations(), over the SAME reports the route table above
// was built from, so a row is compared with the projection this window printed and not with a
// second one. Nothing here moves a model number: the readout is inert by construction, and the
// 2.4.4 gate stays NOT PASSED whatever the matrix says.
export function observedVsPredicted(data) {
    return validateObservations({
        observations: state.observations,
        routes: (data && data.routeObjects) || {},
        capacityReports: (data && data.capacityReports) || new Map()
        // departmentSaturatedRoutes is deliberately NOT supplied: the department has not given the
        // routes it knows are saturated, and inventing a list would be inventing the comparison.
    });
}

function pct(rate) {
    return Number.isFinite(rate) ? `${(rate * 100).toFixed(1)}%` : '—';
}

function gateBadge(gate) {
    const passed = Boolean(gate && gate.passed === true);
    const label = `${(gate && gate.id) || '2.4.4'} — ${String((gate && gate.status) || 'not passed').toUpperCase()}`;
    return `<span class="gate-badge gate-${passed ? 'passed' : 'not-passed'}" title="${escapeHtml((gate && gate.note) || '')}">${escapeHtml(label)}</span>`;
}

function gateCriteriaHtml(gate) {
    const criteria = Array.isArray(gate && gate.criteria) ? gate.criteria : [];
    if (!criteria.length) return '';
    return `<ul class="gate-criteria">${criteria.map((c) => {
        const state = c && c.state === 'met' ? 'met' : 'not-met';
        return `<li class="gate-criterion is-${state}">${state === 'met' ? '✓' : '✗'} ${escapeHtml(c && c.label)} — ${escapeHtml(c && c.detail)}</li>`;
    }).join('')}</ul>`;
}

// The 6×6 table (levels 1-5 plus the separate `5+` column), read as observed ↓ / predicted →.
function confusionHtml(confusion) {
    const observed = Array.isArray(confusion && confusion.observedLabels) ? confusion.observedLabels : [];
    const predicted = Array.isArray(confusion && confusion.predictedLabels) ? confusion.predictedLabels : [];
    const counts = (confusion && confusion.counts) || [];
    let grand = 0;
    const head = `<tr><th>Observed ↓ / predicted →</th>${predicted.map((l) => `<th class="num">${escapeHtml(String(l))}</th>`).join('')}<th class="num">Total</th></tr>`;
    const body = observed.map((label, i) => {
        const row = counts[i] || [];
        return `<tr><td>${escapeHtml(String(label))}</td>${predicted.map((_, j) => {
            const n = Number(row[j]) || 0;
            grand += n;
            return `<td class="num${n ? ' confused' : ''}">${n || ''}</td>`;
        }).join('')}<td class="num">${fmtInt((confusion && confusion.observedTotals && confusion.observedTotals[i]) || 0)}</td></tr>`;
    }).join('');
    const foot = `<tr><td>Total</td>${predicted.map((_, j) => `<td class="num">${fmtInt((confusion && confusion.predictedTotals && confusion.predictedTotals[j]) || 0)}</td>`).join('')}<td class="num">${fmtInt(grand)}</td></tr>`;
    return `<div class="answers-scroll"><table class="confusion-table"><thead>${head}</thead><tbody>${body}</tbody><tfoot>${foot}</tfoot></table></div>`;
}

function scoredListHtml(title, rows, line) {
    if (!Array.isArray(rows) || !rows.length) return '';
    const shown = rows.slice(0, 20);
    const more = rows.length > shown.length ? `<div class="view-note">…and ${rows.length - shown.length} more.</div>` : '';
    return `<div class="view-note"><b>${escapeHtml(title)}</b> ${rows.length} row${rows.length === 1 ? '' : 's'}${rows.length > shown.length ? `, first ${shown.length} shown` : ''}</div>
        <ul class="obs-row-list">${shown.map((r) => `<li>${escapeHtml(line(r))}</li>`).join('')}</ul>${more}`;
}

/** The readout, as HTML. Says "not passed" in words whether or not any row exists. */
export function validationReadoutHtml(result) {
    const gate = result && result.gate ? result.gate : null;
    const head = `<div class="obs-validation-head">
            <h3>Observed vs predicted ${provenanceBadge('uncalibrated')}</h3>
            ${gateBadge(gate)}
        </div>
        <div class="view-note">${escapeHtml((gate && gate.note) || 'The 2.4.4 gate is not passed.')}</div>`;
    const criteria = gateCriteriaHtml(gate);

    if (!result || !result.ready) {
        return `<section class="obs-validation" id="obsValidation">
            ${head}
            <div class="view-note"><b>No observations have been entered</b>, so there is nothing to compare the model with. ${escapeHtml((result && result.reason) || '')}</div>
            <div class="view-note">Nothing synthetic is substituted: with no rows there is no matrix, because a matrix of zeros would read as
                perfect agreement with nothing. The gate is not passed and cannot be until the department's own counts exist.</div>
            ${criteria}
        </section>`;
    }

    const coverageInfo = result.coverage || {};
    const agreement = result.agreement || {};
    const split = result.split || {};
    const passUp = result.passUp || {};
    const saturatedRoutes = result.saturatedRoutes || {};

    return `<section class="obs-validation" id="obsValidation">
        ${head}
        <div class="view-note"><b>${fmtInt(coverageInfo.count)} observed row${coverageInfo.count === 1 ? '' : 's'}</b>
            over ${fmtInt((coverageInfo.routes || []).length)} route${(coverageInfo.routes || []).length === 1 ? '' : 's'}
            · ${fmtInt(coverageInfo.departures)} departure${coverageInfo.departures === 1 ? '' : 's'}
            · ${fmtInt(coverageInfo.scorable)} scored
            · ${fmtInt(coverageInfo.unscorable)} could not be joined to the model.</div>
        ${agreement.scored ? '' : '<div class="view-note"><b>Nothing could be joined</b>, so the table below is empty on purpose: an empty matrix measures nothing, and the reasons are listed further down rather than folded into a zero.</div>'}
        ${confusionHtml(result.confusion)}
        <div class="obs-rates">
            <span>exact <b>${pct(agreement.exactRate)}</b> (${fmtInt(agreement.exact)} of ${fmtInt(agreement.scored)})</span>
            <span>within ±1 <b>${pct(agreement.withinOneRate)}</b> (${fmtInt(agreement.withinOne)} of ${fmtInt(agreement.scored)})</span>
            <span>below capacity, exact required <b>${pct(split.unsaturated && split.unsaturated.exactRate)}</b> (${fmtInt(split.unsaturated && split.unsaturated.scored)} rows)</span>
            <span>at/above capacity, weak evidence <b>${pct(split.saturated && split.saturated.exactRate)}</b> (${fmtInt(split.saturated && split.saturated.scored)} rows)</span>
        </div>
        <div class="view-note"><b>5+</b> observed ${fmtInt(passUp.observed)}, matched ${fmtInt(passUp.matched)}, missed ${fmtInt(passUp.missed)}.
            A model level of 5 with nobody left behind is not a match; the model refused passengers where the department recorded nobody
            left behind on ${fmtInt(passUp.modelOnly)} row${passUp.modelOnly === 1 ? '' : 's'}.</div>
        ${scoredListHtml('5+ misses (the model did not reproduce the pass-up)', passUp.misses, (m) =>
            `${m.routeKey} leg ${Number(m.legIndex) + 1} · ${m.stopId} · ${clockLabel(m.departureMin)} — model level ${m.modelLevel == null ? '—' : m.modelLevel}, unmet ${fmtInt(m.modelUnmet)}, onboard ${fmtInt(m.modelOnboard)}`)}
        ${scoredListHtml('Rows that could not be scored (reported, never dropped)', result.unscorable, (r) =>
            `${r.routeKey} leg ${Number(r.legIndex) + 1} · ${r.stopId} · ${clockLabel(r.departureMin)} — ${r.reason}`)}
        ${scoredListHtml('Observations outside the vehicle\'s own scale', result.offScale, (r) =>
            `${r.routeKey} leg ${Number(r.legIndex) + 1} · ${r.stopId} · ${clockLabel(r.departureMin)} — observed ${r.observed}, this vehicle carries ${(r.vehicleLabels || []).join('/')}`)}
        <div class="view-note">${escapeHtml(saturatedRoutes.status === 'measured'
            ? 'Saturation compared against the department\'s supplied list.'
            : (saturatedRoutes.note || 'the department has not supplied the routes it knows are saturated'))}.</div>
        ${criteria}
        <div class="view-note">${escapeHtml(result.note || '')} Every figure above is uncalibrated: nothing in the demand model has been fitted to these rows.</div>
    </section>`;
}

// 2.4.4a: the counts are ENTERED here now — the panel carries the route choice and one button into
// the same modal editor. The editor validates against the chosen route, saves through the workspace,
// and asks this view to repaint so the read-out below is never a row behind.
let _obsEditorBound = false;

function renderObservedVsPredicted(data) {
    const host = document.getElementById('obsValidationHost');
    if (!host) return;
    const select = document.getElementById('obsRouteSelect');
    const choices = (data && data.routes ? data.routes : []).map((r) => ({
        key: `${r.opKey}||${r.routeKey}`,
        label: `${r.routeKey} · ${r.operator}`
    }));
    if (select) {
        const sig = choices.map((c) => c.key).join('|');
        const current = select.value;
        if (select.dataset.sig !== sig) {
            select.innerHTML = choices.length
                ? choices.map((c) => `<option value="${escapeHtml(c.key)}">${escapeHtml(c.label)}</option>`).join('')
                : '<option value="">No routes in this workspace</option>';
            select.dataset.sig = sig;
            if (current && choices.some((c) => c.key === current)) select.value = current;
        }
    }
    const button = document.getElementById('obsOpenEditorBtn');
    if (button && !_obsEditorBound) {
        _obsEditorBound = true;
        button.addEventListener('click', () => {
            const [opKey, routeKey] = String(select ? select.value : '').split('||');
            if (!opKey || !routeKey) { window.alert('This workspace has no routes to observe yet.'); return; }
            openObservationEditor({ opKey, routeKey, onSaved: () => renderObservedVsPredicted(data) });
        });
    }
    let result = null;
    try {
        result = observedVsPredicted(data);
    } catch (e) {
        host.innerHTML = `<div class="hint small">The observed-vs-predicted readout could not be built: ${escapeHtml(e?.message || e)}</div>`;
        return;
    }
    host.innerHTML = validationReadoutHtml(result);
}

// ── Calibration · Vehicles: the fleet the timetable and the duty engine derive ──
// The owner asked for the fleet the model actually produces as a list a planner can read. One row is
// one PHYSICAL BUS: `vehicles` in duties.dutyReport() is the distinct `busId` over the block
// partition assignBlocks() built. Since schema 21 a block is the whole of a bus's day (no time cap),
// so one bus is one block, but a bus may still appear in more than one duty (a declared split shift).
// Nothing here is a second fleet, a second block
// partition or a second head count: the plan, the blocks, the duties and the per-departure loads are
// the existing functions' own output, and this section only groups them by bus and prints them.
//
// A LOAD IS READ, NOT GUESSED. The head count is routeCapacityReport()'s own per-departure `peakLoad`,
// matched to the bus's runs by departure minute. A run outside the active window, a route the solve
// did not include, a minute the report does not list: each prints an em dash and carries the reason
// in its title. A real empty bus prints 0, because an empty bus is a reading too.
//
// THE TWO FLEET NUMBERS ARE DIFFERENT QUESTIONS. The Routes table's 'Vehicles' column is
// routeCapacity's minimum-fleet floor (busKinematics.routeFleet: peak overlapping runs, no spares);
// this list is the duty engine's block partition of the day. The panel says so rather than quietly
// showing one as the other.
const VEHICLE_SORT = { key: 'route', dir: 1 };

export const VEHICLE_SORT_KEYS = ['vehicle', 'route', 'first', 'last', 'blocks', 'duties', 'distance', 'load'];

// The printed value is what a sort reads, exactly as the other tables do it. A missing figure returns
// null, so orderStatsRows() puts it last whichever way the column points.
const VEHICLE_SORT_EXTRACT = {
    // A bus id is a NAME WITH A NUMBER IN IT, not a word. A plain string compare puts V10 before V2
    // because '1' < '2'; the owner reads the fleet as V2, V9, V10. A label that is a prefix, a number
    // and an optional suffix sorts by that number; anything else stays a string and sorts last only
    // when it is absent.
    vehicle: (row) => {
        const text = String(row.busId || '');
        const match = /^(\D*)(\d+)(\D*)$/.exec(text);
        return match ? Number(match[2]) : text.toLowerCase();
    },
    route: (row) => String(row.routeKey || '').toLowerCase(),
    first: (row) => (Number.isFinite(row.firstMinute) ? row.firstMinute : null),
    last: (row) => (Number.isFinite(row.lastMinute) ? row.lastMinute : null),
    blocks: (row) => (row.blockIds && row.blockIds.length ? row.blockIds.join(', ').toLowerCase() : null),
    duties: (row) => (row.dutyIds && row.dutyIds.length ? row.dutyIds.join(', ').toLowerCase() : null),
    distance: (row) => (row.distanceKnown ? row.distanceKm : null),
    load: (row) => (row.loadKnown ? row.load : null)
};

/** Read or set the fleet table's order. No argument returns a copy; a new column starts descending
 *  and a second click on the active one reverses it — the same click every other table uses. */
export function vehicleTableSort(key, dir) {
    if (key === undefined) return { key: VEHICLE_SORT.key, dir: VEHICLE_SORT.dir };
    if (!VEHICLE_SORT_KEYS.includes(key)) return { key: VEHICLE_SORT.key, dir: VEHICLE_SORT.dir };
    if (dir === 1 || dir === -1) {
        VEHICLE_SORT.key = key;
        VEHICLE_SORT.dir = dir;
    } else if (key === VEHICLE_SORT.key) {
        VEHICLE_SORT.dir = -VEHICLE_SORT.dir;
    } else {
        VEHICLE_SORT.key = key;
        VEHICLE_SORT.dir = -1;
    }
    return { key: VEHICLE_SORT.key, dir: VEHICLE_SORT.dir };
}

// The Fleet view's filters are VIEW state, like the sort: they never change a figure, only which of
// the engine's own rows are shown. An empty string means "all".
const VEHICLE_FILTER = { opKey: '', routeKey: '' };

/** Read or set the Fleet filters. A new operator clears a route that belongs to another operator;
 *  no argument returns a copy. Exported so the page and its checks read one rule. */
export function vehicleTableFilter(opKey, routeKey) {
    if (opKey === undefined) return { opKey: VEHICLE_FILTER.opKey, routeKey: VEHICLE_FILTER.routeKey };
    if (typeof opKey === 'string') {
        if (opKey !== VEHICLE_FILTER.opKey) VEHICLE_FILTER.routeKey = '';
        VEHICLE_FILTER.opKey = opKey;
    }
    if (typeof routeKey === 'string') VEHICLE_FILTER.routeKey = routeKey;
    return { opKey: VEHICLE_FILTER.opKey, routeKey: VEHICLE_FILTER.routeKey };
}

/** The rows a filter leaves, before ordering. Route keys are not unique across operators, so a route
 *  filter also names its operator. */
export function filteredVehicleRows(rows, filter = VEHICLE_FILTER) {
    const opKey = String((filter && filter.opKey) || '');
    const routeKey = String((filter && filter.routeKey) || '');
    return (Array.isArray(rows) ? rows : []).filter((row) => {
        if (opKey && String(row.opKey || '') !== opKey) return false;
        if (routeKey && String(row.routeKey || '') !== routeKey) return false;
        return true;
    });
}

/** The rows the fleet table prints, in the order it prints them, after the Fleet view's filters.
 *  Exported so a check reads the same comparator the DOM is built from instead of a second copy. */
export function sortedVehicleRows(fleet, filter = VEHICLE_FILTER) {
    const extract = VEHICLE_SORT_EXTRACT[VEHICLE_SORT.key] || VEHICLE_SORT_EXTRACT.route;
    return orderStatsRows(filteredVehicleRows((fleet && fleet.rows) || [], filter), extract, VEHICLE_SORT.dir,
        (a, b) => String(a.key || '').localeCompare(String(b.key || '')));
}

let _vehicleSource = null;

// dutyReport() is the expensive call (one route profile per route), so the fleet is built once per
// answer window and rebuilt when the rules that shape the partition move. It is a cache of the
// engine's own output, never a second computation: the sort above is the only thing a click redoes.
function vehicleFleet(data) {
    const sig = [state.activeDayTypeId || 'default', JSON.stringify(state.dutyRules || null)].join('~');
    if (_vehicleSource && _vehicleSource.data === data && _vehicleSource.sig === sig) return _vehicleSource.value;
    const value = buildVehicleRows(data);
    _vehicleSource = { data, sig, value };
    return value;
}

/**
 * Build the fleet list from the duty engine and the routes' capacity reports.
 *
 * Exported for the page harness. `rows` are physical buses; `missing` names every route the engine
 * could not plan and why (a route with no timetabled service is evidence, not an empty row).
 */
export function buildVehicleRows(data) {
    const capacityReports = (data && data.capacityReports) || new Map();
    const status = new Map(((data && data.routes) || []).map((row) => [`${row.opKey}||${row.routeKey}`, row]));
    const rows = [];
    const planned = [];
    const missing = [];
    let routeCount = 0;

    for (const opKey of Object.keys(state.operators || {})) {
        const routes = state.operators[opKey]?.routes || {};
        for (const routeKey of Object.keys(routes)) {
            routeCount++;
            const route = routes[routeKey];
            let report = null;
            try {
                report = dutyReport(route, route.service, state.dutyRules || {}, {
                    dayTypeId: state.activeDayTypeId,
                    routeKey: `${opKey}||${routeKey}`,
                    stopLabel: (id) => stopName(id)
                });
            } catch (e) {
                report = null;
            }
            if (!report || !Array.isArray(report.blocks) || !report.blocks.length) {
                const reason = report
                    ? ((report.verdict && report.verdict.reasons && report.verdict.reasons[0])
                        || (report.violations && report.violations[0] && report.violations[0].reason)
                        || 'the duty engine produced no block for this route')
                    : 'the duty engine could not read this route';
                missing.push({ opKey, routeKey, reason });
                continue;
            }
            planned.push({
                opKey, routeKey,
                vehicles: report.vehicles,
                blocks: report.blocks.length,
                duties: (report.duties || []).length
            });

            // A declared split shift may hold two blocks, so one duty can belong to two buses. The
            // map is block -> duties, and both rows print it: that is the engine's own split, not a
            // duplicate introduced here.
            const dutiesByBlock = new Map();
            for (const duty of report.duties || []) {
                for (const blockId of duty.blockIds || []) {
                    if (!dutiesByBlock.has(blockId)) dutiesByBlock.set(blockId, []);
                    dutiesByBlock.get(blockId).push(duty);
                }
            }
            const byBus = new Map();
            for (const block of report.blocks) {
                const busId = block.busId || block.id;
                if (!byBus.has(busId)) byBus.set(busId, { busId, blocks: [], duties: new Map(), runs: [] });
                const group = byBus.get(busId);
                group.blocks.push(block);
                group.runs.push(...(block.runs || []));
                for (const duty of dutiesByBlock.get(block.id) || []) group.duties.set(duty.id, duty);
            }

            const capacity = capacityReports.get(`${opKey}||${routeKey}`) || null;
            const routeStatus = status.get(`${opKey}||${routeKey}`) || null;
            const loadByMinute = new Map();
            if (capacity && capacity.available && capacity.loads) {
                for (const departure of capacity.loads.departures || []) {
                    const minute = Number(departure && departure.minute);
                    if (Number.isFinite(minute)) loadByMinute.set(minute, departure);
                }
            }
            const window = capacity && capacity.window ? capacity.window : null;

            for (const group of byBus.values()) {
                const starts = group.runs
                    .map((run) => Number(run && run.startMinute))
                    .filter((minute) => Number.isFinite(minute));
                const firstMinute = starts.length ? Math.min(...starts) : null;
                const lastMinute = starts.length ? Math.max(...starts) : null;

                let load = null;
                let matched = 0;
                let loadReason = null;
                if (!capacity || !capacity.available) {
                    loadReason = `no capacity read-out for this route in the active window${routeStatus && routeStatus.reason ? `: ${routeStatus.reason}` : ''}`;
                } else if (!loadByMinute.size) {
                    loadReason = 'the capacity report lists no departure in the active window';
                } else {
                    for (const run of group.runs) {
                        const departure = loadByMinute.get(Number(run && run.startMinute));
                        const peak = Number(departure && departure.peakLoad);
                        if (!departure || !Number.isFinite(peak)) continue;
                        matched++;
                        load = load === null ? peak : Math.max(load, peak);
                    }
                    if (!matched) {
                        const clock = window && window.label && window.clock ? ` (${window.label} ${window.clock})` : '';
                        // A run whose minute is inside the window but absent from the report's departure
                        // list is not 'outside the window' — it is the two read-outs disagreeing on the
                        // clock. Say that instead of blaming the window.
                        const winStart = Number(window && window.startMin);
                        const winLength = Number(window && window.lengthMin);
                        const inside = Number.isFinite(winStart) && Number.isFinite(winLength)
                            ? group.runs.filter((run) => {
                                const minute = Number(run && run.startMinute);
                                return Number.isFinite(minute) && minute >= winStart && minute < winStart + winLength;
                            }).length
                            : 0;
                        loadReason = inside
                            ? `${inside} of this vehicle's ${group.runs.length} departure(s) fall inside the solved window${clock}, but the route's departure list has no row at their minutes — the two read-outs disagree on the clock, so no head count is attributed`
                            : `none of this vehicle's ${group.runs.length} departure(s) appears in the route's solved window${clock}`;
                    }
                }

                rows.push({
                    key: `${opKey}||${routeKey}||${group.busId}`,
                    opKey,
                    routeKey,
                    // Printed names for the filters; the row still carries the keys the engine uses.
                    opName: (state.operators[opKey] && state.operators[opKey].name) || opKey,
                    routeName: route.name || routeKey,
                    busId: group.busId,
                    firstMinute,
                    lastMinute,
                    blockIds: group.blocks.map((block) => block.id),
                    dutyIds: [...group.duties.keys()],
                    dutyBlocks: [...group.duties.values()].map((duty) => ({ id: duty.id, blockIds: duty.blockIds || [] })),
                    departureCount: group.runs.length,
                    matchedDepartures: matched,
                    // The bus's whole day: every block it works, summed from the route profile's own
                    // link lengths. Missing lengths print a dash rather than a made-up zero.
                    distanceKnown: group.blocks.length > 0
                        && group.blocks.every((block) => Number.isFinite(Number(block.distanceKm))),
                    distanceKm: group.blocks.reduce((sum, block) => sum + (Number(block.distanceKm) || 0), 0),
                    load,
                    loadKnown: load !== null,
                    loadReason,
                    window
                });
            }
        }
    }

    return { rows, planned, missing, routeCount };
}

function vehicleClockCell(minutes, title) {
    if (!Number.isFinite(minutes)) return `<td class='num vehicle-missing' title='${escapeHtml(title)}'>—</td>`;
    return `<td class='num'>${clockLabel(minutes)}${provenanceBadge('uncalibrated', title)}</td>`;
}

function vehicleLoadCell(row) {
    if (!row.loadKnown) {
        return `<td class='num vehicle-missing' title='${escapeHtml(row.loadReason || 'no load could be read')}'>—</td>`;
    }
    const scope = row.window && row.window.label ? `${row.window.label} ${row.window.clock}` : 'the active window';
    const title = `Peak head count among the ${row.matchedDepartures} of this vehicle's ${row.departureCount} departure(s) that fall in ${scope} — routeCapacityReport()'s own per-departure peak, not a second count. Uncalibrated: the demand model is not fitted to observations.`;
    return `<td class='num'>${fmtInt(row.load)}${provenanceBadge('uncalibrated', title)}</td>`;
}

function idListCell(ids, emptyTitle, title) {
    if (!ids || !ids.length) return `<td class='vehicle-missing' title='${escapeHtml(emptyTitle)}'>—</td>`;
    return `<td class='vehicle-ids'${title ? ` title='${escapeHtml(title)}'` : ''}>${ids.map((id) => escapeHtml(String(id))).join(', ')}</td>`;
}

/** The fleet panel. No rows = a sentence, never a table with headers over nothing. */
function vehicleDistanceCell(row) {
    if (!row.distanceKnown) {
        return "<td class='num vehicle-missing' title='No block distance is available for this bus, so no figure is printed.'>—</td>";
    }
    const title = "Distance this bus travels on its whole day: the sum of its blocks' distanceKm, built from the route profile's link lengths. It is not a deadhead or a garage movement.";
    return "<td class='num' title='" + escapeHtml(title) + "'>" + row.distanceKm.toFixed(1) + " km</td>";
}

export function vehicleFleetHtml(fleet, filter = VEHICLE_FILTER) {
    const rows = (fleet && fleet.rows) || [];
    const missing = (fleet && fleet.missing) || [];
    if (!rows.length) {
        if (!fleet || !fleet.routeCount) {
            return '<div class=\'view-note\'><b>No vehicles.</b> This workspace has no routes, so there is no timetable and no fleet to derive.</div>';
        }
        const shown = missing.slice(0, 12);
        const more = missing.length > shown.length ? `<div class='view-note'>…and ${missing.length - shown.length} more route(s) without a fleet.</div>` : '';
        const reasons = shown.length
            ? `<ul class='obs-row-list'>${shown.map((m) => `<li>${escapeHtml(`${m.opKey} · ${m.routeKey}`)} — ${escapeHtml(m.reason)}</li>`).join('')}</ul>`
            : '';
        return `<div class='view-note'><b>No vehicles.</b> Every route in this workspace is without timetabled service, so the timetable and the duty engine derive no bus to list. Nothing is shown rather than an empty table.</div>${reasons}${more}`;
    }

    // Filters are VIEW state: options come from the engine's own rows and the table still prints the
    // same figures, only fewer of them. Route keys repeat across operators, so a route option names
    // its operator and selecting one also selects that operator.
    const active = {
        opKey: String((filter && filter.opKey) || ''),
        routeKey: String((filter && filter.routeKey) || '')
    };
    const opNames = new Map();
    for (const row of rows) {
        if (!opNames.has(row.opKey)) opNames.set(row.opKey, row.opName || row.opKey);
    }
    if (active.opKey && !opNames.has(active.opKey)) active.opKey = '';
    const routeChoices = rows.filter((row) => !active.opKey || row.opKey === active.opKey);
    if (active.routeKey && !routeChoices.some((row) => row.routeKey === active.routeKey)) active.routeKey = '';
    const ordered = sortedVehicleRows(fleet, active);

    const option = (value, label, selected) =>
        `<option value='${escapeHtml(String(value))}'${selected ? ' selected' : ''}>${escapeHtml(String(label))}</option>`;
    const opOptions = [option('', 'All operators', !active.opKey)];
    for (const [key, name] of [...opNames.entries()].sort((a, b) => String(a[1]).localeCompare(String(b[1])))) {
        opOptions.push(option(key, name, key === active.opKey));
    }
    const routeOptions = [option('', active.opKey ? 'All routes for this operator' : 'All routes', !active.routeKey)];
    const seenRoutes = new Set();
    for (const row of routeChoices) {
        const key = `${row.opKey}||${row.routeKey}`;
        if (seenRoutes.has(key)) continue;
        seenRoutes.add(key);
        routeOptions.push(option(key,
            row.opKey === active.opKey ? (row.routeName || row.routeKey)
                : `${row.opName || row.opKey} · ${row.routeName || row.routeKey}`,
            row.opKey === active.opKey && row.routeKey === active.routeKey));
    }
    const filtersHtml = `<div class='fleet-filters' style='display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;margin:0 0 8px;'>
        <label class='hint small'>Operator<select data-vehicle-filter='op' aria-label='Filter the fleet by operator' style='display:block;margin-top:2px;max-width:16rem;'>${opOptions.join('')}</select></label>
        <label class='hint small'>Route<select data-vehicle-filter='route' aria-label='Filter the fleet by route' style='display:block;margin-top:2px;max-width:20rem;'>${routeOptions.join('')}</select></label>
        <span class='hint small'>${ordered.length} of ${rows.length} bus${rows.length === 1 ? '' : 'es'} shown</span>
    </div>`;
    if (!ordered.length) {
        return `${filtersHtml}<div class='view-note'><b>No bus matches these filters.</b> The fleet has ${rows.length} bus${rows.length === 1 ? '' : 'es'}; clear the operator or route filter to see them.</div>`;
    }
    const period = activePeriodInfo();
    const badgeTitle = 'A model output from the timetable and the duty engine, not an observation: the service and duty rules have not been calibrated against observed operations (Phase 3/4).';
    const loadBadge = provenanceBadge('uncalibrated', 'Head counts are the demand model projection, not observed loads.');
    const blocksBadge = provenanceBadge('uncalibrated', 'Block ids come from duties.assignBlocks() under the uncalibrated 2.5.0 block rules; since schema 21 a block is the whole of one bus day, so one physical bus works one block.');
    const dutiesBadge = provenanceBadge('uncalibrated', 'Duty ids come from duties.buildDuties() under the uncalibrated 2.5.0 shift rules; ids are numbered per route, and a declared split shift can put one duty on two buses.');
    const distanceBadge = provenanceBadge('uncalibrated', "Sum of this bus's block distances from the route profile's link lengths; it excludes deadheads and garage movements, which the model does not schedule.");

    const body = ordered.map((row) => {
        const firstTitle = `First departure this vehicle works, from duties.buildRuns() run.startMinute (whole day). ${badgeTitle}`;
        const lastTitle = `Last DEPARTURE this vehicle works, from duties.buildRuns() run.startMinute — its last run may still be on the road after this minute. ${badgeTitle}`;
        const routeTitle = `${row.opKey} · route ${row.routeKey}. Each route's duty plan is its own: ${row.busId} is this route's bus, and the same label on another route is a different vehicle.`;
        return `<tr>
            <td><span class='vehicle-id' title='Physical bus from the route block partition; it works this one block for the whole day.'>${escapeHtml(String(row.busId))}</span></td>
            <td title='${escapeHtml(routeTitle)}'>${escapeHtml(row.routeKey)}<span class='hint small'> · ${escapeHtml(row.opKey)}</span></td>
            ${vehicleClockCell(row.firstMinute, firstTitle)}
            ${vehicleClockCell(row.lastMinute, lastTitle)}
            ${idListCell(row.blockIds, 'the duty engine gave this bus no block')}
            ${idListCell(row.dutyIds, 'no duty covers this bus, so no driver is assigned to it',
                `Driver shifts from duties.buildDuties(), with the blocks each covers: ${row.dutyBlocks.map((duty) => `${duty.id} → ${duty.blockIds.join(', ') || 'no block'}`).join('; ')}`)}
            ${vehicleDistanceCell(row)}
            ${vehicleLoadCell(row)}
        </tr>`;
    }).join('');

    const shownMissing = missing.slice(0, 8);
    const missingHtml = missing.length
        ? `<div class='view-note'><b>${missing.length} route(s) with no vehicle in this list:</b>
            ${shownMissing.map((m) => `${escapeHtml(m.opKey)} · ${escapeHtml(m.routeKey)} — ${escapeHtml(m.reason)}`).join('; ')}${missing.length > shownMissing.length ? `; …and ${missing.length - shownMissing.length} more.` : '.'}</div>`
        : '';

    return `${filtersHtml}
        <div class='view-note'><b>${ordered.length.toLocaleString()} vehicle${ordered.length === 1 ? '' : 's'}</b>${ordered.length === rows.length ? '' : ` of ${rows.length.toLocaleString()}`} in the duty engine's block partition across ${fleet.planned.length} route${fleet.planned.length === 1 ? '' : 's'} with timetabled service — the whole day's timetable, not a slice.
        ${provenanceBadge('uncalibrated', 'The fleet is derived from the timetable and the duty engine, and neither has been calibrated against the department observations (Phase 3/4).')}
        The Peak load column is the busiest departure's head count in the active period (<b>${escapeHtml(period.label)}</b> ${escapeHtml(period.clock)}), read from that route's own capacity report.</div>
        <div class='answers-scroll'><table class='answers-table vehicle-table'>
        <thead><tr>
            <th aria-sort='${statsSortAria(VEHICLE_SORT, 'vehicle')}'>${statsSortButton(VEHICLE_SORT, 'vehicle', 'Vehicle')}</th>
            <th aria-sort='${statsSortAria(VEHICLE_SORT, 'route')}'>${statsSortButton(VEHICLE_SORT, 'route', 'Route')}</th>
            <th class='num' aria-sort='${statsSortAria(VEHICLE_SORT, 'first')}'>${statsSortButton(VEHICLE_SORT, 'first', 'First departure')} ${provenanceBadge('uncalibrated', badgeTitle)}</th>
            <th class='num' aria-sort='${statsSortAria(VEHICLE_SORT, 'last')}'>${statsSortButton(VEHICLE_SORT, 'last', 'Last departure')} ${provenanceBadge('uncalibrated', badgeTitle)}</th>
            <th aria-sort='${statsSortAria(VEHICLE_SORT, 'blocks')}'>${statsSortButton(VEHICLE_SORT, 'blocks', 'Blocks')} ${blocksBadge}</th>
            <th aria-sort='${statsSortAria(VEHICLE_SORT, 'duties')}'>${statsSortButton(VEHICLE_SORT, 'duties', 'Duties')} ${dutiesBadge}</th>
            <th class='num' aria-sort='${statsSortAria(VEHICLE_SORT, 'distance')}'>${statsSortButton(VEHICLE_SORT, 'distance', 'Distance')} ${distanceBadge}</th>
            <th class='num' aria-sort='${statsSortAria(VEHICLE_SORT, 'load')}'>${statsSortButton(VEHICLE_SORT, 'load', 'Peak load')} ${loadBadge}</th>
        </tr></thead>
        <tbody>${body}</tbody>
        </table></div>
        ${missingHtml}
        <div class='view-note'>One row is one physical bus: <b>dutyReport()</b> groups its blocks by <b>busId</b>, so the Blocks column lists every stint that bus works, Duties lists every driver shift it appears in, and <b>Distance</b> is the day's run distance summed from the route profile. The Routes table's <b>Vehicles</b> column is the minimum-fleet floor (peak overlapping runs, no spares) — a different question from this block partition, so the two counts are not expected to match.</div>`;
}

function renderVehicleTable(data) {
    const host = document.getElementById('vehicleFleetHost');
    if (!host) return;
    let fleet = null;
    try {
        fleet = vehicleFleet(data);
    } catch (e) {
        host.innerHTML = `<div class='hint small'>The fleet could not be derived: ${escapeHtml(e?.message || e)}</div>`;
        return;
    }
    host.innerHTML = vehicleFleetHtml(fleet);
    // One order, one repaint: the click sets the same state the render reads, so no second ordering
    // exists anywhere and aria-sort moves with the arrow.
    host.querySelectorAll('.sort-btn[data-sort]').forEach((btn) => {
        btn.addEventListener('click', () => {
            vehicleTableSort(btn.dataset.sort);
            renderVehicleTable(data);
        });
    });
    host.querySelectorAll('[data-vehicle-filter]').forEach((select) => {
        select.addEventListener('change', () => {
            if (select.dataset.vehicleFilter === 'op') {
                vehicleTableFilter(select.value, '');
            } else {
                const [opKey, routeKey] = String(select.value || '').split('||');
                if (select.value) vehicleTableFilter(opKey, routeKey);
                else vehicleTableFilter(vehicleTableFilter().opKey, '');
            }
            renderVehicleTable(data);
        });
    });
}

// ── Stops tab · every stop in the workspace ─────────────────────────────────────
// data.stops is built once by buildStopRows(): every non-waypoint stop, whether or not a route calls
// at it in this window. A stop with no calls prints '—' rather than 0 — "no service ran" and "nobody
// boarded" are different statements and only the first one is known here.
function stopCoordinate(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n.toFixed(4) : '—';
}

// ── The stops table's sort ──────────────────────────────────────────────
// VIEW state only, on purpose: it changes the order of the rows, never a number. It is separate
// from the capacity table's sort (ROUTE_SORT above) because the two tables answer different
// questions and a planner who sorts one must not reorder the other behind their back.
// The default is name ascending — the order this table has always shown — so a planner who
// never touches a header sees exactly what they saw before.
const STOP_SORT = { key: 'name', dir: 1 };

export const STOP_SORT_KEYS = ['name', 'type', 'coordinates', 'place', 'routes', 'perDay',
    'busiest', 'boardings', 'alightings', 'loadPassing', 'unmet'];

const STOP_SORT_LABELS = {
    name: 'Stop', type: 'Type', coordinates: 'Coordinates', place: 'Place', routes: 'Routes',
    perDay: 'Buses/day', busiest: 'Busiest hour', boardings: 'Boardings', alightings: 'Alightings',
    loadPassing: 'Load passing', unmet: 'Unmet'
};

const STOP_SORT_EXTRACT = {
    name: (row) => String(row.name || row.stopId || ''),
    type: (row) => String(row.stopType || ''),
    // Latitude: "north to south" is the only meaningful coordinate order for a stop list, and a
    // composite of lat/lon would sort by the decimal nobody reads.
    coordinates: (row) => (Number.isFinite(Number(row.lat)) ? Number(row.lat) : null),
    place: (row) => (row.placeName ? String(row.placeName) : null),
    routes: (row) => (row.flow && row.flow.routes ? row.flow.routes.size : null),
    perDay: (row) => (row.passage && row.passage.perDay != null ? _sortNumber(row.passage.perDay) : null),
    // The busiest hour is a VOLUME, not a time: the planner sorts it to find the stop where the most
    // buses pass in one clock hour. Sorting by the hour of day answered a question nobody asks.
    busiest: (row) => (row.passage && row.passage.busiest ? _sortNumber(row.passage.busiest.count) : null),
    boardings: (row) => (row.flow ? _sortNumber(row.flow.boardings) : null),
    alightings: (row) => (row.flow ? _sortNumber(row.flow.alightings) : null),
    loadPassing: (row) => (row.flow ? _sortNumber(row.flow.loadPassing) : null),
    unmet: (row) => (row.flow ? _sortNumber(row.flow.unmet) : null)
};

/**
 * Read or set the stops table's sort. With no argument it returns a copy; `(key)` flips direction
 * when the key is already active and sorts descending on a new one, which is what a header click
 * does. The two tables' sorts are separate state on purpose.
 */
export function stopTableSort(key, dir) {
    if (key === undefined) return { key: STOP_SORT.key, dir: STOP_SORT.dir };
    if (!STOP_SORT_KEYS.includes(key)) return { key: STOP_SORT.key, dir: STOP_SORT.dir };
    if (dir === 1 || dir === -1) {
        STOP_SORT.key = key;
        STOP_SORT.dir = dir;
    } else if (key === STOP_SORT.key) {
        STOP_SORT.dir = -STOP_SORT.dir;
    } else {
        STOP_SORT.key = key;
        STOP_SORT.dir = -1;
    }
    return { key: STOP_SORT.key, dir: STOP_SORT.dir };
}

/**
 * The rows the table shows, in the order it shows them. Exported so a check can assert the order
 * against the same function the DOM is built from, not against a second copy.
 */
export function sortedStopRows(stops) {
    const extract = STOP_SORT_EXTRACT[STOP_SORT.key] || STOP_SORT_EXTRACT.name;
    const dir = STOP_SORT.dir;
    return (Array.isArray(stops) ? stops : []).slice().sort((a, b) => {
        const av = extract(a);
        const bv = extract(b);
        // A value the stop does not have sorts last whichever way the column points: an unreadable
        // cell must never be presented as the smallest or the largest.
        const aNull = av === null || av === undefined;
        const bNull = bv === null || bv === undefined;
        if (aNull || bNull) {
            if (aNull && bNull) return String(a.stopId).localeCompare(String(b.stopId));
            return aNull ? 1 : -1;
        }
        let cmp;
        if (typeof av === 'string' || typeof bv === 'string') {
            cmp = String(av).localeCompare(String(bv));
        } else {
            cmp = av - bv;
        }
        // The stopId breaks ties, so rows that share a figure still have ONE deterministic order
        // instead of whatever order the engine's sort happened to leave them in. Like the capacity
        // table's, that tie order turns over with the arrow.
        if (cmp === 0) cmp = String(a.stopId).localeCompare(String(b.stopId));
        return cmp * dir;
    });
}

// aria-sort belongs on the column header itself here (a `th` with aria-sort is the ARIA columnheader
// pattern); the capacity table puts it on its button, and the pins assert each table's own element.
function stopSortAria(key) {
    if (STOP_SORT.key !== key) return 'none';
    return STOP_SORT.dir === -1 ? 'descending' : 'ascending';
}

function stopSortHeader(key, label) {
    const active = STOP_SORT.key === key;
    const mark = active ? (STOP_SORT.dir === -1 ? ' ▼' : ' ▲') : '';
    const next = active && STOP_SORT.dir === -1 ? 'ascending' : 'descending';
    const name = STOP_SORT_LABELS[key] || label;
    return '<button class="sort-btn' + (active ? ' is-sorted' : '') + '" data-sort="' + key
        + '" title="Sort by ' + name + ' (' + next + ')" aria-label="Sort by ' + name
        + '">' + label + mark + '</button>';
}

export function stopTableHtml(data) {
    if (!data.ready) {
        return `<div class="hint small">${escapeHtml(data.reason || 'No stops to report.')}</div>`;
    }
    const rows = sortedStopRows(Array.isArray(data.stops) ? data.stops : []);
    const flowCell = (row, key) => (row.flow ? fmtInt(row.flow[key]) : '—');
    const clockRange = (hour) => `${clockLabel(hour * 60)}–${String(hour + 1).padStart(2, '0')}:00`;
    const body = rows.map((row) => {
        const flow = row.flow;
        const routeNames = flow ? [...flow.routes].join(', ') : '';
        const placeTitle = row.placeError
            ? `Places could not be computed: ${row.placeError}`
            : (row.placeName ? `Place cluster ${row.placeId} — a group of stops the model treats as one destination` : 'This stop is not a member of any place cluster');
        // The whole-day columns are not the window's flow: they are the timetable's own count, and
        // they print '—' with a reason when the day cannot be totalled — never a 0 for 'unknown'.
        const passage = row.passage || null;
        const dayKnown = Boolean(passage && passage.perDay != null);
        const busiest = passage && passage.busiest;
        const dayText = dayKnown ? fmtInt(passage.perDay) : '—';
        // 07:00 alone is ambiguous - it can read as 06:00-07:00. The cell prints the window it means,
        // 07:00-08:00, so the label and the arithmetic cannot disagree.
        const busiestText = busiest ? `${clockRange(busiest.hour)} (${fmtInt(busiest.count)})` : '—';
        const dayTitle = (passage && passage.reason)
            ? passage.reason
            : (dayKnown
                ? `Vehicle passages at this stop across the whole day, from ${fmtInt(passage.timedRoutes)} timed route${passage.timedRoutes === 1 ? '' : 's'} — each route's own departure list, timed by the run clock the map uses. Not the selected period.`
                : 'The whole-day total is unknown.');
        const busiestTitle = busiest
            ? `${fmtInt(busiest.count)} of this stop's ${fmtInt(passage.perDay)} whole-day passages fall in ${clockRange(busiest.hour)}: the busiest of the 24 hourly buckets the day total is summed from, earliest hour on a tie.`
            : dayTitle;
        return `<tr>
            <td>${escapeHtml(row.name)}${provenanceBadge('assumed', 'The stop name as it stands in the workspace. Rename it in the sidebar (Manage stops) or on the map popup — the same mutation writes both.')}</td>
            <td>${escapeHtml(row.stopType)}${provenanceBadge('assumed', 'stop.stopType, the field the stop editor toggles. It is NOT measured: hydration fills \'bus\' for any stop that was never given a kind.')}</td>
            <td class="num mono">${stopCoordinate(row.lat)}, ${stopCoordinate(row.lon)}</td>
            <td${row.placeName ? '' : ' class="view-note"'} title="${escapeHtml(placeTitle)}">${row.placeName ? escapeHtml(row.placeName) : '—'}</td>
            <td class="num" title="${escapeHtml(routeNames || 'No route calls here in this window')}">${flow ? flow.routes.size : '—'}</td>
            <td class="num" title="${escapeHtml(dayTitle)}">${dayText}</td>
            <td class="num" title="${escapeHtml(busiestTitle)}">${busiestText}</td>
            <td class="num">${flowCell(row, 'boardings')}</td>
            <td class="num">${flowCell(row, 'alightings')}</td>
            <td class="num">${flowCell(row, 'loadPassing')}</td>
            <td class="num">${flowCell(row, 'unmet')}</td>
            <td class="num"><button class="mini-btn stop-rename-btn" data-stop-id="${escapeHtml(row.stopId)}"
                title="Rename this stop — the same renameStop() the sidebar's Manage stops and the map popup call, so there is nothing to synchronise">✏️</button></td>
        </tr>`;
    }).join('');

    const served = rows.filter((r) => r.flow).length;
    const dayRows = rows.filter((r) => r.passage && r.passage.perDay != null).length;
    // The whole-day columns follow the ACTIVE DAY TYPE (weekday and Saturday can have different
    // timetables), so the note names it: a count that silently changed with a selector elsewhere
    // on the page would be worse than no count.
    const dayType = (() => {
        const id = state.activeDayTypeId || 'default';
        const list = Array.isArray(state.dayTypes) ? state.dayTypes : [];
        const found = list.find((d) => d && d.id === id);
        return (found && found.name) ? String(found.name) : id;
    })();
    const dayUnknown = rows.length - dayRows;
    return `<div class="view-note"><b>${escapeHtml(data.period.label)}</b> (${escapeHtml(data.period.clock)}) ·
            ${rows.length.toLocaleString()} stop${rows.length === 1 ? '' : 's'} in this workspace, ${served.toLocaleString()} called at in this window.
            <b>Routes</b>, <b>Boardings</b>, <b>Alightings</b>, <b>Load passing</b> and <b>Unmet</b> are the SELECTED
            WINDOW's figures: Routes = how many routes call here, the rest summed over those routes (load passing is the
            busiest single departure), and — means no route called here.
            <b>Buses/day</b> and <b>Busiest hour</b> are the WHOLE DAY on the active calendar, <b>${escapeHtml(dayType)}</b>,
            and do not move with the period selector: they count every vehicle passage at the stop from each route's
            own departure list, timed by the same run clock the map and the capacity panel use. <b>Busiest hour</b> prints
            the whole hour as a window — <b>07:00–08:00 (40)</b> is the hour starting at 07:00 holding 40 passages, not
            40 rows between 06:00 and 07:00 — and the column sorts by that count of buses, never by the clock. Both are
            schedule assumptions — they are only
            as good as the service described in Route service, not observations. ${dayUnknown
                ? `${dayUnknown.toLocaleString()} stop${dayUnknown === 1 ? '' : 's'} print — because the day cannot be totalled: no route calls there, or at least one route calling there has no timed service (a partial day is not the day).`
                : (rows.length ? 'Every stop here has a timed service on every route that calls at it.' : '')}
            <b>Renaming</b> is an edit: use the pencil in the sidebar's Manage stops (or the map popup) — both call the
            same renameStop(), so there is nothing to synchronise. <b>Coordinates</b> are the stop's stored WGS84 point,
            four decimals (~11 m). <b>Place</b> is the model's own place cluster, not a city district; a stop with no
            cluster shows —.</div>
        <table class="answers-table stops-table">
            <thead><tr>
                <th aria-sort="${stopSortAria('name')}">${stopSortHeader('name', 'Stop')}</th>
                <th aria-sort="${stopSortAria('type')}">${stopSortHeader('type', 'Type')}</th>
                <th class="num" aria-sort="${stopSortAria('coordinates')}">${stopSortHeader('coordinates', 'Coordinates')}</th>
                <th aria-sort="${stopSortAria('place')}">${stopSortHeader('place', 'Place')}</th>
                <th class="num" aria-sort="${stopSortAria('routes')}">${stopSortHeader('routes', 'Routes')}</th>
                <th class="num" aria-sort="${stopSortAria('perDay')}">${stopSortHeader('perDay', 'Buses/day')}${provenanceBadge('assumed', 'Vehicle passages at this stop across the whole day: each route\'s own departure list and the run clock, not the selected period.')}</th>
                <th class="num" aria-sort="${stopSortAria('busiest')}">${stopSortHeader('busiest', 'Busiest hour')}${provenanceBadge('assumed', 'The clock hour with the most of this stop\'s whole-day passages, printed as the WINDOW it covers (07:00–08:00 means the hour starting at 07:00, not 06:00–07:00), with the count in brackets. The argmax of the same 24 hourly buckets the day total is summed from, and the column sorts by that COUNT, not by the hour of day.')}</th>
                <th class="num" aria-sort="${stopSortAria('boardings')}">${stopSortHeader('boardings', 'Boardings')}${provenanceBadge('uncalibrated')}</th>
                <th class="num" aria-sort="${stopSortAria('alightings')}">${stopSortHeader('alightings', 'Alightings')}${provenanceBadge('uncalibrated')}</th>
                <th class="num" aria-sort="${stopSortAria('loadPassing')}">${stopSortHeader('loadPassing', 'Load passing')}${provenanceBadge('uncalibrated')}</th>
                <th class="num" aria-sort="${stopSortAria('unmet')}">${stopSortHeader('unmet', 'Unmet')}${provenanceBadge('uncalibrated')}</th>
                <th class="num" title="Renaming is an edit: it writes through renameStop(), the mutation the sidebar and the map popup already use">Rename</th>
            </tr></thead>
            <tbody>${body || '<tr><td colspan="12" class="view-note">This workspace has no stops.</td></tr>'}</tbody>
        </table>`;
}

// ── Stops tab · Schedules ──────────────────────────────────────────────────────
// The Overview answers "how many buses a day". This view answers "which bus, at what minute, on
// which route" — the question a planner asks when the shift plan has moved a bus. One fold per
// stop, in the same style as the runs list: the summary is the stop and its call count, the open
// body is ONE table whose first column is the clock hour (rowspan) and whose sub-columns are the
// exact hh:mm and the route. No operator: the route label already identifies the service, and the
// owner asked for the operator to be left out.
//
// THE TIMES COME FROM THE SHIFT PLAN, NOT FROM THE HEADWAY. stopPassages() walks buildTrack(),
// which is the service's raw clock; a lunch, a rest stop or a service-end split moves or removes
// runs AFTER that clock is built. This view therefore reads dutyReport() for every route — the same
// report the Shifts panel prints — so a gap caused by a meal is visible here as a gap, and a time
// can be clicked through to the run and duty that own it.
export function plannedStopEvents(operators = state.operators || {}, dayTypeId = state.activeDayTypeId, rules = state.dutyRules || {}) {
    const byStop = new Map();
    const routes = [];
    const failures = [];
    const entryFor = (id) => {
        let entry = byStop.get(id);
        if (!entry) {
            entry = { stopId: id, events: [], untimedRoutes: 0, reason: '' };
            byStop.set(id, entry);
        }
        return entry;
    };
    for (const opKey in (operators || {})) {
        const routeMap = (operators[opKey] && operators[opKey].routes) || {};
        for (const routeKey in routeMap) {
            const route = routeMap[routeKey];
            const routeLabel = String((route && route.name) || routeKey || '?');
            const refs = (Array.isArray(route && route.stopRefs) ? route.stopRefs : [])
                .filter((ref) => ref && ref.id);
            if (!refs.length) continue;
            let report = null;
            let reason = '';
            try {
                report = dutyReport(route, route.service, rules, { dayTypeId, routeKey: `${opKey}||${routeKey}` });
            } catch (e) {
                reason = `the shift plan could not be built: ${e?.message || e}`;
            }
            const runs = report && Array.isArray(report.runs) ? report.runs : [];
            if (!runs.length) {
                const why = reason || (report && report.violations && report.violations[0] && report.violations[0].reason)
                    || 'no planned runs on this day type';
                for (const ref of refs) {
                    const entry = entryFor(ref.id);
                    entry.untimedRoutes += 1;
                    if (!entry.reason) entry.reason = `${routeLabel}: ${why}`;
                }
                failures.push({ opKey, routeKey, routeLabel, reason: why });
                routes.push({ opKey, routeKey, routeLabel, runs: 0, timed: false, reason: why });
                continue;
            }
            const blockByRun = new Map();
            for (const block of (report.blocks || [])) {
                for (const run of (block.runs || [])) blockByRun.set(run.id, block.id);
            }
            const dutyByRun = new Map();
            for (const duty of (report.duties || [])) {
                for (const id of (duty.runIds || [])) dutyByRun.set(id, duty.id);
            }
            let calls = 0;
            for (const run of runs) {
                for (const time of (Array.isArray(run.stopTimes) ? run.stopTimes : [])) {
                    if (!time || !time.stopId) continue;
                    const minute = Number(time.arriveMinute);
                    if (!Number.isFinite(minute)) continue;
                    const entry = entryFor(time.stopId);
                    entry.events.push({
                        minute,
                        stopId: time.stopId,
                        opKey,
                        routeKey,
                        routeLabel,
                        runId: run.id,
                        dutyId: dutyByRun.get(run.id) || null,
                        blockId: blockByRun.get(run.id) || null
                    });
                    calls += 1;
                }
            }
            routes.push({ opKey, routeKey, routeLabel, runs: runs.length, calls, timed: true, reason: '' });
        }
    }
    for (const entry of byStop.values()) {
        entry.events.sort((a, b) => Number(a.minute) - Number(b.minute)
            || String(a.routeLabel || '').localeCompare(String(b.routeLabel || ''), undefined, { numeric: true })
            || String(a.runId || '').localeCompare(String(b.runId || ''), undefined, { numeric: true }));
    }
    return { byStop, routes, failures };
}

// The Schedules view is rebuilt on every refresh; dutyReport() is the expensive part. The key must
// cover EVERY input that can move a run clock, not just the service: a typed segment time, a drawn
// link, a stop position, a stop's dwell or the model speed all change the profile dutyReport reads.
// Missing one here would print a stale schedule after a real edit, which is the bug this view was
// built to end — so the runtime half is deliberately conservative.
let _stopScheduleCache = { signature: null, value: null };
function stopScheduleSignature() {
    const parts = [];
    for (const opKey in (state.operators || {})) {
        const operator = state.operators[opKey] || {};
        const routeMap = operator.routes || {};
        for (const routeKey in routeMap) {
            const route = routeMap[routeKey] || {};
            parts.push([
                opKey, routeKey, operator.name || '', route.name || '', route.speedKmH || '',
                JSON.stringify(route.service || null),
                JSON.stringify(route.startBoundaries || []),
                JSON.stringify(route.endBoundaries || []),
                JSON.stringify(route.stopDwell || null),
                (route.stopRefs || []).map((ref) => ref ? `${ref.id}${ref.isEndStop ? '*' : ''}` : '').join(',')
            ].join('|'));
        }
    }
    const stops = state.stopDatabase || {};
    const geometry = Object.keys(stops).sort().map((id) => `${id}:${stops[id]?.lat},${stops[id]?.lon}`).join(';');
    const runtime = [
        JSON.stringify(state.segmentTimes || null),
        JSON.stringify(state.segmentOverrides || null),
        JSON.stringify(state.modelConstants || null),
        geometry
    ].join('~');
    return [state.activeDayTypeId || '', JSON.stringify(state.dutyRules || null), runtime, parts.join(';')].join('~');
}
function activePlannedStopEvents() {
    const signature = stopScheduleSignature();
    if (_stopScheduleCache.signature === signature) return _stopScheduleCache.value;
    const value = plannedStopEvents(state.operators || {}, state.activeDayTypeId, state.dutyRules || {});
    _stopScheduleCache = { signature, value };
    return value;
}

// The body of ONE stop's schedule. Kept separate from the fold so a closed stop costs only its
// summary: a real workspace can hold 50,000 calls, and building every row up front made opening
// Schedules take seconds of layout for tables nobody had unfolded.
function stopScheduleBodyHtml(stop) {
    const passage = stop.passage || {};
    const events = Array.isArray(passage.events) ? passage.events.slice().sort((a, b) =>
        Number(a.minute) - Number(b.minute)
        || String(a.routeLabel || '').localeCompare(String(b.routeLabel || ''), undefined, { numeric: true })
        || String(a.runId || '').localeCompare(String(b.runId || ''), undefined, { numeric: true })) : [];
    const groups = new Map();
    for (const event of events) {
        const minute = ((Math.round(Number(event.minute) || 0) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
        const hour = Math.floor(minute / 60);
        if (!groups.has(hour)) groups.set(hour, []);
        groups.get(hour).push({ ...event, minute });
    }
    const bodyRows = [...groups.keys()].sort((a, b) => a - b).map((hour) => {
        const list = groups.get(hour);
        const hourLabel = `${clockLabel(hour * 60)}–${String(hour + 1).padStart(2, '0')}:00`;
        return list.map((event, index) => {
            const time = clockLabel(event.minute);
            const canOpen = Boolean(event.opKey && event.routeKey && event.runId);
            const timeCell = canOpen
                ? `<button type="button" class="stop-call-time" data-op-key="${escapeHtml(event.opKey)}"
                        data-route-key="${escapeHtml(event.routeKey)}" data-run-id="${escapeHtml(event.runId)}"
                        title="Open ${escapeHtml(event.runId)}${event.dutyId ? ` (${escapeHtml(event.dutyId)})` : ''} in Shifts">${time}</button>`
                : time;
            return `<tr>
                ${index === 0 ? `<th class="stop-hour" rowspan="${list.length}" scope="row">${escapeHtml(hourLabel)}</th>` : ''}
                <td class="num">${timeCell}</td>
                <td>${escapeHtml(event.routeLabel || event.routeKey || '?')}</td>
            </tr>`;
        }).join('');
    }).join('');
    const table = bodyRows
        ? `<table class="block-table stop-schedule-table">
            <thead><tr><th>Hour</th><th>Time</th><th>Route</th></tr></thead>
            <tbody>${bodyRows}</tbody>
        </table>`
        : '';
    const missing = Number(passage.untimedRoutes) || 0;
    const missingNote = missing
        ? `<p class="hint small" style="margin:8px 0 0;">${fmtInt(missing)} route${missing === 1 ? '' : 's'} calling here ${missing === 1 ? 'has' : 'have'} no planned shift runs, so this list is partial.</p>`
        : '';
    if (events.length) return table + missingNote;
    return `<p class="view-note" style="margin:8px 0 0;">${escapeHtml(passage.reason || 'No planned run calls at this stop.')}</p>`;
}

export function stopScheduleHtml(rows, options = {}) {
    const lazy = Boolean(options && options.lazy);
    const stops = (Array.isArray(rows) ? rows : []).slice().sort((a, b) =>
        String(a.name || '').localeCompare(String(b.name || '')) || String(a.stopId || '').localeCompare(String(b.stopId || '')));
    const sections = stops.map((stop) => {
        const passage = stop.passage || {};
        const calls = Array.isArray(passage.events) ? passage.events.length : 0;
        return `<details class="stop-schedule" data-stop-id="${escapeHtml(stop.stopId || '')}">
            <summary class="stop-schedule-summary">
                <span class="stop-schedule-name">${escapeHtml(stop.name || stop.stopId || '?')}</span>
                <span class="dim">${escapeHtml(stop.stopId || '')}</span>
                <span class="stop-schedule-count">${calls ? `${fmtInt(calls)} calls` : 'no planned calls'}</span>
            </summary>
            <div class="stop-schedule-body"${lazy ? ' data-lazy="1"' : ''}>${lazy ? '' : stopScheduleBodyHtml(stop)}</div>
        </details>`;
    }).join('');
    const total = stops.reduce((sum, stop) => sum + (Array.isArray(stop.passage && stop.passage.events)
        ? stop.passage.events.length : 0), 0);
    return `<p class="view-note" style="margin:0 0 6px;">Every planned call at every stop across the active day type, read from the same planned runs
        the Shifts panel builds — so a meal break, rest stop or service-end split appears here as the gap it really is. Unfold a stop to read
        its calls by clock hour, with their route; click a time to open that run in Shifts. ${fmtInt(stops.length)} stops · ${fmtInt(total)} calls.</p>
        <div class="stop-schedule-list">${sections || '<p class="view-note">This workspace has no stops.</p>'}</div>`;
}

function renderStopAnswers(data) {
    const host = document.getElementById('stopTableHost');
    if (!host) return;
    host.innerHTML = stopTableHtml(data);
    // A header click sorts through the same state the table renders from, then repaints once. The
    // stops table's order is its own: the capacity table's sort is not touched.
    host.querySelectorAll('.sort-btn[data-sort]').forEach((btn) => {
        btn.addEventListener('click', () => {
            stopTableSort(btn.dataset.sort);
            renderStopAnswers(data);
        });
    });
    // One handler per render: the table is rebuilt on every refresh, so a delegated listener on the
    // host would need removing first; rebinding the fresh buttons is simpler and cannot double-fire.
    host.querySelectorAll('.stop-rename-btn').forEach((btn) => {
        btn.addEventListener('click', () => window.renameStop?.(btn.dataset.stopId));
    });
}

function renderStopSchedules(data) {
    const host = document.getElementById('stopScheduleHost');
    if (!host) return;
    const stops = data && Array.isArray(data.stops) ? data.stops : [];
    // Overview does not need every call, so buildStopRows() leaves events out. This view asks the
    // SHIFT PLAN for them on demand, not the raw service clock, and only while Schedules is open.
    let planned = { byStop: new Map() };
    try {
        planned = activePlannedStopEvents();
    } catch (e) {
        planned = { byStop: new Map() };
    }
    const rows = stops.map((stop) => {
        const entry = planned.byStop && planned.byStop.get(stop.stopId);
        if (!entry) return { ...stop, passage: stop.passage || { events: [] } };
        return {
            ...stop,
            passage: {
                ...(stop.passage || {}),
                events: entry.events || [],
                untimedRoutes: Number(entry.untimedRoutes) || 0,
                reason: (entry.events && entry.events.length) ? '' : (entry.reason || (stop.passage && stop.passage.reason) || '')
            }
        };
    });
    host.innerHTML = stopScheduleHtml(rows, { lazy: true });
    const rowById = new Map(rows.map((row) => [String(row.stopId || ''), row]));
    // Folded stops carry no rows at all. A toggle fills just that stop's body from the same planned
    // events the summary counted, so opening one stop is one small parse instead of 50,000 rows.
    const paintBody = (details) => {
        if (!details || !details.open) return;
        const body = details.querySelector('.stop-schedule-body[data-lazy="1"]');
        if (!body) return;
        const row = rowById.get(String(details.dataset.stopId || ''));
        body.innerHTML = row ? stopScheduleBodyHtml(row) : '';
        body.removeAttribute('data-lazy');
    };
    if (host._stopScheduleToggle) host.removeEventListener('toggle', host._stopScheduleToggle, true);
    host._stopScheduleToggle = (event) => {
        const details = event.target;
        if (details && details.classList && details.classList.contains('stop-schedule')) paintBody(details);
    };
    host.addEventListener('toggle', host._stopScheduleToggle, true);
    // One delegated handler: the table is rebuilt on every refresh, and binding thousands of
    // individual buttons would be both slower and impossible to keep in step. Clicking a time hands
    // the run to the Shifts sub-tab; the handler itself never edits the plan.
    host.onclick = (event) => {
        const button = event.target && typeof event.target.closest === 'function'
            ? event.target.closest('.stop-call-time')
            : null;
        if (!button || !host.contains(button)) return;
        event.preventDefault();
        openRunInShifts(button.dataset.opKey, button.dataset.routeKey, button.dataset.runId);
    };
}

// A scheduled call is a link, not a label: select the route, switch to Routes · Shifts and open the
// run the call belongs to. The duty is selected first by the editor (it filters the runs table), so
// the row is guaranteed to be on screen. Returns false when the route or editor is not available —
// a test page, or a stale click while the workspace is reloading.
export function openRunInShifts(opKey, routeKey, runId) {
    if (!opKey || !routeKey || !runId) return false;
    if (!state.operators?.[opKey]?.routes?.[routeKey]) return false;
    // Remember the route for THIS sub-view as well as making it active: the next visit to Shifts
    // should still be looking at the route whose call was clicked.
    rememberSubviewRoute('shifts', `${opKey}||${routeKey}`);
    if (typeof window !== 'undefined' && typeof window.selectRoute === 'function') {
        window.selectRoute(opKey, routeKey);
    } else {
        state.activeOperatorName = opKey;
        state.activeRouteName = routeKey;
    }
    activateTab('routes', 'shifts');
    // activateTab() syncs the editors; call it once more explicitly so a route-shape change that
    // remounted the panel still leaves a live editor to receive the run.
    syncActiveEditors('routes', 'shifts');
    const editor = mountedEditor('routes', 'shifts');
    return Boolean(editor && typeof editor.selectRun === 'function' && editor.selectRun(runId));
}

// ── Places ──────────────────────────────────────────────────────────────────────
// What the model already knows about a place, in ONE table. Every figure here is another module's
// own read-out, CALLED rather than copied:
//
//   name, member stops    places.js computePlaces() / getPlaceName() — the clustering the map's
//                         Places layer paints, the Stops table names, and the coverage index sums.
//   walk-radius coverage  placesLayer.js placePartitionFor() over demandzones.js
//                         computeDemandZones() — the SAME partition the Places layer paints and its
//                         popup reads, down to the cells that fall beyond the model's walk radius.
//   tours in / out        demandwiring.js getDemandPlaceOD() + placesLayer.js placeTradeFlows() —
//                         the same per-place trade the popup's "Modelled trade" line prints, in the
//                         same window. Inside a window a leg's direction is the traveller's.
//   routes serving it     each route's own stopRefs, the list the timetable and the map read. There
//                         is no "routes for a place" function in this repo and this is not one: it
//                         is the same membership test the Stops table's Routes column already does.
//
// A place's ATTRACTION is deliberately NOT printed from a stop formula. places.js already returns
// one (its strongest member's mass, what the coverage index uses) and the Places popup prints another
// (the sum over its members). A third expression in this tab would be exactly the drift this repo has
// spent weeks removing, so the table prints the demand layer's OWN catchment figure instead and says
// in the cell's title what it is and what it leaves out.
//
// Nothing here is persisted: the order, the filter and the rows are view state, like every other
// table in this file, so no saved payload can disagree with a model run.

let _placeModules = null;

/**
 * The four modules this tab reads, imported together and only on demand. places.js imports
 * firebase.js and placesLayer.js belongs to the map chain, so a page that only needs the shell
 * (devtests.html imports this file) must not pull either in at module load. The promise is cached,
 * so two calls cannot import twice and a failed import is not retried forever.
 */
function placeModules() {
    if (!_placeModules) {
        _placeModules = Promise.all([
            import('./places.js'),
            import('./placesLayer.js'),
            import('./demandzones.js'),
            import('./demandwiring.js')
        ]).then(([places, layer, zones, wiring]) => ({ places, layer, zones, wiring }))
            .catch((e) => { _placeModules = null; throw e; });
    }
    return _placeModules;
}

const PLACE_SORT = { key: 'stops', dir: -1 };
let _placeMinStops = 1;

/** Every column is sortable, so this list is also the header list. */
export const PLACE_SORT_KEYS = ['name', 'stops', 'toursOut', 'toursIn', 'routes', 'cells', 'residents', 'attraction'];

const PLACE_SORT_LABELS = {
    name: 'Place', stops: 'Stops', toursOut: 'Tours out', toursIn: 'Tours in',
    routes: 'Routes', cells: 'Cells in reach', residents: 'Residents in reach',
    attraction: 'Attraction in reach'
};

const PLACE_SORT_EXTRACT = {
    name: (row) => String(row.name || '').toLowerCase(),
    stops: (row) => _sortNumber(row.stopCount),
    toursOut: (row) => _sortNumber(row.toursOut),
    toursIn: (row) => _sortNumber(row.toursIn),
    routes: (row) => _sortNumber(row.routeCount),
    cells: (row) => _sortNumber(row.cellsServed),
    residents: (row) => _sortNumber(row.residentsServed),
    attraction: (row) => _sortNumber(row.attractionServed)
};

/** Read or set the Places table's sort. No argument returns a copy; `(key)` flips direction when the
 *  key is already active and sorts a new column descending, which is what a header click does. This
 *  table keeps its OWN order: sorting Places never reorders Routes or Stops. */
export function placeTableSort(key, dir) {
    if (key === undefined) return { key: PLACE_SORT.key, dir: PLACE_SORT.dir };
    if (!PLACE_SORT_KEYS.includes(key)) return { key: PLACE_SORT.key, dir: PLACE_SORT.dir };
    if (dir === 1 || dir === -1) {
        PLACE_SORT.key = key;
        PLACE_SORT.dir = dir;
    } else if (key === PLACE_SORT.key) {
        PLACE_SORT.dir = -PLACE_SORT.dir;
    } else {
        PLACE_SORT.key = key;
        PLACE_SORT.dir = -1;
    }
    return { key: PLACE_SORT.key, dir: PLACE_SORT.dir };
}

/** The rows in the order the table prints them, through the ONE comparator the Stats tables use: a
 *  figure a place does not have sorts last whichever way the column points, and a tie breaks on the
 *  place id, which turns over with the arrow. */
function sortedPlaceRows(rows) {
    const extract = PLACE_SORT_EXTRACT[PLACE_SORT.key] || PLACE_SORT_EXTRACT.stops;
    return orderStatsRows(rows,
        extract,
        PLACE_SORT.dir,
        (a, b) => String(a.id).localeCompare(String(b.id)));
}

/** The one row filter: it hides places that group fewer than N stops and nothing else. */
export function placeMinStops() { return _placeMinStops; }

export function setPlaceMinStops(value) {
    const n = Number(value);
    _placeMinStops = Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
    return _placeMinStops;
}

/** The rows the table shows, and how many the filter removed — a filter that hides rows must be able
 *  to say how many, so the caller never has to infer it from two counts. */
export function filteredPlaceRows(rows) {
    const sorted = sortedPlaceRows(rows || []);
    if (_placeMinStops <= 1) return { rows: sorted, hidden: 0, total: sorted.length };
    const kept = sorted.filter((row) => (Number(row.stopCount) || 0) >= _placeMinStops);
    return { rows: kept, hidden: sorted.length - kept.length, total: sorted.length };
}

export function placeFilterNote(data) {
    const rows = Array.isArray(data && data.rows) ? data.rows : [];
    if (_placeMinStops <= 1) {
        return `${rows.length} place${rows.length === 1 ? '' : 's'} in view — no place is hidden. The filter hides places that group fewer stops; it never changes a figure.`;
    }
    const kept = rows.filter((row) => (Number(row.stopCount) || 0) >= _placeMinStops).length;
    const hidden = rows.length - kept;
    return `${kept} of ${rows.length} place${rows.length === 1 ? '' : 's'} in view — ${hidden} hidden by "minimum ${_placeMinStops} stops"`
        + ` (${hidden === 0 ? 'every place here groups at least that many' : 'each of those groups fewer stops'}). The filter changes which rows are shown, never a figure.`;
}

/**
 * Every place, with every figure resolved to a number or to null. `null` is the only "unknown" in this
 * tab: it prints as an em dash with the reason in the title, never as a 0.
 *
 * No `force`: every cache this tab reads is keyed by the inputs it depends on (the zone signature,
 * the wiring signature, the place-cache signature), so a model edit invalidates it without anybody
 * asking. Forcing here would rebuild identical output on every slider pause.
 */
export async function buildPlaceRows() {
    const mods = await placeModules();
    const period = activePeriodInfo();
    const places = mods.places.computePlaces() || [];
    const notes = { partition: '', trade: '', routes: '' };
    // The radius the model is actually using (a setting, or the derived default): one read, so the
    // partition and every cell title quote the same number.
    const reachSetting = Number(mods.wiring.walkAccessKmInForce());
    const reachKm = reachSetting > 0 ? reachSetting : 1.0;

    // Coverage first: the partition needs the demand zones, and the zones need both grids.
    let zoneResult = null;
    try {
        zoneResult = mods.zones.computeDemandZones();
    } catch (e) {
        notes.partition = `The demand zones could not be computed: ${e && e.message ? e.message : e}`;
    }
    let partition = null;
    if (zoneResult && zoneResult.ready) {
        try {
            partition = mods.layer.placePartitionFor(zoneResult.zones, places, { maxAccessKm: reachKm });
        } catch (e) {
            notes.partition = `The walk-radius partition could not be computed: ${e && e.message ? e.message : e}`;
        }
    } else if (!notes.partition) {
        notes.partition = (zoneResult && zoneResult.reason) || 'The demand zones are not ready.';
    }

    // Then the trade. The window is honoured exactly as the Places popup honours it: inside a window
    // a leg's direction is the traveller's direction; the whole day uses the tour matrix.
    let wiring = null;
    if (mods.wiring.isDemandModelEnabled()) {
        try {
            wiring = mods.wiring.getDemandPlaceOD({ places });
        } catch (e) {
            notes.trade = `The demand model could not produce a place matrix: ${e && e.message ? e.message : e}`;
        }
    } else {
        notes.trade = 'The demand model is off (?legacy=1 or ?demand=0), so no tours are computed.';
    }
    if (wiring && !wiring.ready) notes.trade = wiring.reason || 'The demand model has not produced a place matrix.';
    let trade = null;
    if (wiring && wiring.ready) {
        try {
            const periodId = state.period && state.period !== 'daily' ? state.period : null;
            trade = mods.layer.placeTradeFlows(wiring, periodId);
            if (!trade || trade.size === 0) {
                trade = null;
                notes.trade = `The demand model moved no tours through any place in ${period.label.toLowerCase()}, so there is no per-place trade to print.`;
            }
        } catch (e) {
            notes.trade = `The per-place trade could not be read: ${e && e.message ? e.message : e}`;
        }
    }

    // Which routes call at a place: the union, over its member stops, of each route's own stop list.
    // The key is the one stopPassages() uses (`op||route`), so two operators that both run a "1" count
    // as two routes here exactly as they do in the Stops table's Routes column.
    const routesByStop = new Map();
    try {
        for (const opKey in (state.operators || {})) {
            const routeMap = (state.operators[opKey] && state.operators[opKey].routes) || {};
            for (const routeKey in routeMap) {
                const refs = Array.isArray(routeMap[routeKey] && routeMap[routeKey].stopRefs)
                    ? routeMap[routeKey].stopRefs : [];
                for (const ref of refs) {
                    if (!ref || !ref.id) continue;
                    if (!routesByStop.has(ref.id)) routesByStop.set(ref.id, new Set());
                    routesByStop.get(ref.id).add(`${opKey}||${routeKey}`);
                }
            }
        }
    } catch (e) {
        notes.routes = `The route lists could not be read: ${e && e.message ? e.message : e}`;
    }

    const rows = places.map((place, index) => {
        const stopIds = Array.isArray(place.memberStopIds) ? place.memberStopIds.slice() : [];
        const stopNames = stopIds
            .map((id) => (state.stopDatabase && state.stopDatabase[id] ? state.stopDatabase[id].name : ''))
            .filter(Boolean);
        const part = partition && partition.rows ? partition.rows[index] : null;
        const flows = trade ? trade.get(place.id) : null;
        let routes = [];
        if (!notes.routes) {
            const found = new Set();
            for (const id of stopIds) {
                const keys = routesByStop.get(id);
                if (keys) keys.forEach((key) => found.add(key));
            }
            const keys = [...found].sort((a, b) => String(a).localeCompare(String(b)));
            // A route is named by its operator ONLY when two operators run the same route name in this
            // place; otherwise the name alone is unambiguous, which is how the map labels it.
            const opByRoute = new Map();
            for (const key of keys) {
                const [opKey, routeKey] = key.split('||');
                if (!opByRoute.has(routeKey)) opByRoute.set(routeKey, []);
                opByRoute.get(routeKey).push(opKey);
            }
            routes = keys.map((key) => {
                const [opKey, routeKey] = key.split('||');
                return opByRoute.get(routeKey).length > 1 ? `${opKey} · ${routeKey}` : routeKey;
            });
        }
        return {
            id: place.id,
            // The member set, not the index: renaming writes an override under this key, and the
            // tab, the popup and the coverage modal all resolve the same place through it.
            key: mods.places.placeKey(place),
            name: mods.places.getPlaceName(place),
            stopIds,
            stopNames,
            stopCount: stopIds.length,
            toursOut: flows && Number.isFinite(Number(flows.out)) ? Number(flows.out) : null,
            toursIn: flows && Number.isFinite(Number(flows.inbound)) ? Number(flows.inbound) : null,
            // A place the trade map has no entry for is not a place with zero tours: the matrix only
            // records pairs, so an isolated place simply has no entry. The reason says that, rather than
            // printing a 0 the model never produced (the popup omits its trade line for the same case).
            toursNote: flows ? '' : (notes.trade
                || `The demand model records no tour starting or ending at this place in ${period.label.toLowerCase()}, so it has no trade to print.`),
            routes,
            routeCount: notes.routes ? null : routes.length,
            cellsServed: part ? Math.max(0, part.zones - part.unreachableZones) : null,
            residentsServed: part ? Math.max(0, part.population - part.unreachablePopulation) : null,
            attractionServed: part ? Math.max(0, part.attraction - part.unreachableAttraction) : null,
            part,
            coverageNote: part ? '' : (notes.partition || 'The walk-radius coverage could not be computed.')
        };
    });

    return {
        ready: places.length > 0,
        reason: places.length ? '' : 'This workspace has no places: the clustering runs over stops, and none is mapped yet.',
        period,
        reachKm: partition && partition.totals && Number(partition.totals.maxAccessKm) > 0
            ? Number(partition.totals.maxAccessKm) : reachKm,
        notes,
        rows,
        places: places.length,
        zones: zoneResult && zoneResult.ready ? zoneResult.zones.length : null
    };
}

function placeSortAria(key) {
    if (PLACE_SORT.key !== key) return 'none';
    return PLACE_SORT.dir === -1 ? 'descending' : 'ascending';
}

function placeSortHeader(key, label) {
    const active = PLACE_SORT.key === key;
    const mark = active ? (PLACE_SORT.dir === -1 ? ' ▼' : ' ▲') : '';
    const next = active && PLACE_SORT.dir === -1 ? 'ascending' : 'descending';
    const name = PLACE_SORT_LABELS[key] || label;
    return '<button class="sort-btn' + (active ? ' is-sorted' : '') + '" data-sort="' + key
        + '" title="Sort by ' + escapeHtml(name) + ' (' + next + ')" aria-label="Sort by ' + escapeHtml(name)
        + '">' + label + mark + '</button>';
}

/**
 * The Places table. Every cell that can be missing prints an em dash and carries the reason in its
 * title; a figure that IS zero prints 0 and says so. The filter bar sits above the table so the
 * note that counts the hidden rows is beside the control that hid them.
 */
export function placeTableHtml(data) {
    if (!data || !data.ready) {
        return `<div class="hint small">${escapeHtml((data && data.reason) || 'No places to report.')}</div>`;
    }
    const shown = filteredPlaceRows(data.rows);
    const period = data.period || { label: 'Whole day', clock: 'all day' };
    const reachKm = Number(data.reachKm) > 0 ? Number(data.reachKm) : 1;
    const reachText = `${reachKm.toFixed(2)} km`;
    const figure = (value) => (value === null || value === undefined ? '—' : fmtInt(value));

    const body = shown.rows.map((row) => {
        const part = row.part || null;
        const stopCount = Number(row.stopCount) || 0;
        const nameTitle = `The model's own place cluster (${row.id}), named by getPlaceName(): the`
            + ` highest-population member stop's name unless a planner renamed the place. A label, not a measurement.`;
        const stopsTitle = `${fmtInt(stopCount)} stop${stopCount === 1 ? '' : 's'} in this place:`
            + ` ${row.stopNames.length ? row.stopNames.join(' · ') : 'none named'}.`
            + ' Membership comes from places.js computePlaces(): a stop joins the place whose spread stays'
            + ' inside twice the trip-penalty minimum (state.tripPenalty.minKm). A geometry rule typed into'
            + ' the workspace, not a measurement.';
        const tradeTitle = (row.toursOut === null || row.toursIn === null)
            ? row.toursNote
            : `${period.label} per-place trade from the demand model: ${fmtInt(row.toursOut)} tours start`
                + ` here and ${fmtInt(row.toursIn)} arrive (one-way legs). Read by placeTradeFlows() — the`
                + ` same figure the Places popup's "Modelled trade" line prints. Uncalibrated: calibration is`
                + ' Phase 3/4.';
        const routesTitle = row.routeCount === null
            ? (data.notes.routes || 'The route lists could not be read.')
            : `${fmtInt(row.routeCount)} route${row.routeCount === 1 ? '' : 's'} call at a stop in this place`
                + `${row.routes.length ? ': ' + row.routes.join(', ') : ''}. Read from each route's own stop list`
                + ' (route.stopRefs) — an operating decision typed into the workspace, not a measurement.';
        const beyondCells = part ? part.unreachableZones : 0;
        const beyondResidents = part ? part.unreachablePopulation : 0;
        const beyondAttraction = part ? part.unreachableAttraction : 0;
        const cellsTitle = part
            ? `${fmtInt(row.cellsServed)} of the ${fmtInt(part.zones)} demand cells nearest this place lie`
                + ` within ${reachText} of its centroid, the walk radius in force.`
                + (beyondCells
                    ? ` ${fmtInt(beyondCells)} further cell${beyondCells === 1 ? '' : 's'} belong to it on paper`
                        + ' only — beyond the radius the model cannot reach, so they are not counted here.'
                    : ' No cell nearest this place is beyond the radius.')
                + (data.zones ? ` The same partition the Places layer paints, over ${fmtInt(data.zones)} zones.` : '')
            : row.coverageNote;
        const residentsTitle = part
            ? `${fmtInt(row.residentsServed)} residents live in the cells this place would be responsible`
                + ` for inside ${reachText}. Summed over the demand layer's own zone population (effective`
                + ' population, ghost distribution included) through the same partition the Places layer paints.'
                + (beyondResidents
                    ? ` ${fmtInt(beyondResidents)} more live in cells beyond the radius, which the model does`
                        + ' not let travel through this place, so they are left out.'
                    : ' No resident beyond the radius belongs to it.')
            : row.coverageNote;
        const attractionTitle = part
            ? `${fmtInt(row.attractionServed)} attraction mass sits in the cells this place would be`
                + ` responsible for inside ${reachText}. This is the demand layer's own zone attraction mass,`
                + ' not a stop-level formula: places.js also reports a per-place figure (its strongest member)'
                + ' and the map popup prints a sum over members, and this tab deliberately does not add a'
                + ' third expression of it.'
                + (beyondAttraction
                    ? ` ${fmtInt(beyondAttraction)} more sit beyond the radius and are left out.`
                    : ' No attraction beyond the radius belongs to it.')
            : row.coverageNote;
        return `<tr>`
            + `<td class="place-name" title="${escapeHtml(nameTitle)}">${escapeHtml(row.name)}</td>`
            + `<td class="num"><button class="mini-btn place-rename-btn" data-place-key="${escapeHtml(row.key)}"
                title="Rename this place &#8212; the same renamePlace() the map popup and the coverage modal call, so there is nothing to synchronise">&#9998;</button></td>`
            + `<td class="num" title="${escapeHtml(stopsTitle)}">${fmtInt(stopCount)}</td>`
            + `<td class="num" title="${escapeHtml(tradeTitle)}">${figure(row.toursOut)}</td>`
            + `<td class="num" title="${escapeHtml(tradeTitle)}">${figure(row.toursIn)}</td>`
            + `<td class="num" title="${escapeHtml(routesTitle)}">${figure(row.routeCount)}</td>`
            + `<td class="num" title="${escapeHtml(cellsTitle)}">${figure(row.cellsServed)}</td>`
            + `<td class="num" title="${escapeHtml(residentsTitle)}">${figure(row.residentsServed)}</td>`
            + `<td class="num" title="${escapeHtml(attractionTitle)}">${figure(row.attractionServed)}</td>`
            + `</tr>`;
    }).join('');

    const emptyRow = `<tr><td colspan="9" class="view-note">All ${fmtInt(shown.total)}`
        + ` place${shown.total === 1 ? '' : 's'} are hidden: none groups at least ${_placeMinStops} stops.`
        + ' Choose "any" to see them all.</td></tr>';

    const options = [1, 2, 3, 5].map((n) => {
        const text = n === 1 ? 'any' : `${n} or more`;
        return `<option value="${n}"${n === _placeMinStops ? ' selected' : ''}>${text}</option>`;
    }).join('');

    const note = `<b>Places</b> are the model's own clusters, not city districts: places.js groups stops`
        + ` whose pairwise spread stays inside twice the trip-penalty minimum (state.tripPenalty.minKm, a`
        + ` value typed in the workspace), which is why a place can group several stops or one.`
        + ` <b>Stops</b> is how many stops it groups, and <b>Routes</b> how many routes call at any of them`
        + ` (read from each route's own stop list). <b>Tours out</b> and <b>Tours in</b> are the demand`
        + ` model's per-place trade in <b>${escapeHtml(period.label)}</b> (${escapeHtml(period.clock)}) — the`
        + ` same read-out the Places map popup prints, so a row and its popup cannot disagree.`
        + ` <b>Cells in reach</b>, <b>Residents in reach</b> and <b>Attraction in reach</b> are the part of`
        + ` this place's territory inside the model's walk radius (${reachText}), from the same partition the`
        + ` Places layer paints; cells beyond it belong to the place on paper only and are named in each`
        + ` cell's title. The coverage columns do not follow the period. An em dash means the figure could`
        + ` not be computed — hover it for the reason; it is never a zero.`
        + ` <span class="prov-badge prov-assumed">assumed</span> marks a rule or a name typed into the`
        + ` workspace, <span class="prov-badge prov-uncalibrated">uncalibrated</span> a demand-model`
        + ` magnitude (calibration is Phase 3/4, not scaffolding). Clicking a row does not select the place`
        + ` on the map: the app has no place-selection entry point (place markers open popups, partner focus`
        + ` is a zone), and a highlight here that nothing else read would be a second truth.`;

    // One title per column, worn by the header badge and repeated on every cell of that column, so a
    // badge can never be explained by a different sentence than the figure beside it.
    const badge = {
        name: "The place as the model clusters it (places.js computePlaces / getPlaceName). The name is a"
            + ' label taken from its highest-population member stop unless a planner renamed it — not a measurement.',
        stops: 'How many stops the clustering puts in this place. Membership is a geometry rule typed into'
            + ' the workspace (state.tripPenalty.minKm), so it is assumed by construction, not measured.',
        trade: "The demand model's per-place trade in the selected window, from placeTradeFlows() — the same"
            + ' read-out the Places popup prints. Uncalibrated: calibration is Phase 3/4.',
        routes: "How many routes call at any stop in this place, read from each route's own stop list"
            + ' (route.stopRefs). An operating decision typed into the workspace, not a measurement.',
        cells: 'How many demand cells get this place as their nearest, within the walk radius in force'
            + ' (walkAccessKmInForce()). A geometry rule over the demand layer\'s 3.2 km zone grid, typed into the'
            + ' workspace at most — not a measurement.',
        coverage: 'The zone population and attraction mass of the cells this place owns inside the walk radius,'
            + ' from the partition the Places layer paints. Uncalibrated: both carry the model\'s ghost'
            + ' distribution and POI weights, and calibration is Phase 3/4. Not a stop-level formula.'
    };

    return `<div class="stats-filters place-filters">`
            + `<label class="diag-field" for="placeMinStops">Minimum stops`
            + `<select id="placeMinStops" title="Hide the places that group fewer stops. The note beside it`
            + ` says exactly how many rows that removed — the filter changes which rows are shown, never a`
            + ` figure.">${options}</select></label>`
            + `<span class="stats-filter-note" id="placeFilterNote">${escapeHtml(placeFilterNote(data))}</span>`
        + `</div>`
        + `<div class="view-note">${note}</div>`
        + `<table class="answers-table places-table">`
            + `<thead><tr>`
            + `<th aria-sort="${placeSortAria('name')}">${placeSortHeader('name', 'Place')}${provenanceBadge('assumed', badge.name)}</th>`
            + `<th class="num" aria-sort="${placeSortAria('stops')}">${placeSortHeader('stops', 'Stops')}${provenanceBadge('assumed', badge.stops)}</th>`
            + `<th class="num" aria-sort="${placeSortAria('toursOut')}">${placeSortHeader('toursOut', 'Tours out')}${provenanceBadge('uncalibrated', badge.trade)}</th>`
            + `<th class="num" aria-sort="${placeSortAria('toursIn')}">${placeSortHeader('toursIn', 'Tours in')}${provenanceBadge('uncalibrated', badge.trade)}</th>`
            + `<th class="num" aria-sort="${placeSortAria('routes')}">${placeSortHeader('routes', 'Routes')}${provenanceBadge('assumed', badge.routes)}</th>`
            + `<th class="num" aria-sort="${placeSortAria('cells')}">${placeSortHeader('cells', 'Cells in reach')}${provenanceBadge('assumed', badge.cells)}</th>`
            + `<th class="num" aria-sort="${placeSortAria('residents')}">${placeSortHeader('residents', 'Residents in reach')}${provenanceBadge('uncalibrated', badge.coverage)}</th>`
            + `<th class="num" aria-sort="${placeSortAria('attraction')}">${placeSortHeader('attraction', 'Attraction in reach')}${provenanceBadge('uncalibrated', badge.coverage)}</th>`
            + `<th class="num" title="Renaming is an edit: it writes through renamePlace(), the mutation the map popup and the coverage modal already use">Rename</th>`
            + `</tr></thead>`
            + `<tbody>${body || emptyRow}</tbody>`
        + `</table>`;
}

/** Paint the table and wire its two live controls. A sort or a filter re-renders from the SAME data
 *  object, so a click never re-solves the model and can never disagree with the row it came from. */
function renderPlaces(data) {
    const host = document.getElementById('placeTableHost');
    if (!host) return;
    host.innerHTML = placeTableHtml(data);
    host.querySelectorAll('.sort-btn[data-sort]').forEach((btn) => {
        btn.addEventListener('click', () => {
            placeTableSort(btn.dataset.sort);
            renderPlaces(data);
        });
    });
    // The pencil writes through places.js's renamePlace() and then rebuilds the rows: a name is part
    // of the row, so the table has to read it again rather than patch the cell it already painted.
    host.querySelectorAll('.place-rename-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const mods = await import('./places.js');
            const key = btn.dataset.placeKey;
            if (mods.renamePlaceByKey(key)) ensurePlacesData();
        });
    });
    const select = document.getElementById('placeMinStops');
    if (select) {
        select.addEventListener('change', () => {
            setPlaceMinStops(select.value);
            renderPlaces(data);
        });
    }
}

/** Build and paint. The sequence guard is the shell's: a build that finishes after a newer one (or
 *  after a tab switch that started another) must not paint over it. */
function ensurePlacesData() {
    const seq = ++_answerSeq;
    setBusyLabel('tabs', 'Reading the places');
    buildPlaceRows()
        .then((data) => {
            if (seq !== _answerSeq) return;
            renderPlaces(data);
            renderAnswersPeriodButtons();
            renderAnswersPeriodNote();
            // Coverage potential is a PLACES VIEW now, not a dialog. It is still the one renderer
            // places.js owns; the shell only asks it to paint when its sub-view is the one on screen.
            if (_activeTab === 'places' && currentSubview() === 'coverage') {
                import('./places.js')
                    .then(mod => { if (seq === _answerSeq && _activeTab === 'places') mod.renderCoveragePotential(); })
                    .catch(e => console.error('Coverage potential could not be painted:', e));
            }
        })
        .catch((e) => {
            console.error('The Places view could not be built:', e);
            if (seq !== _answerSeq) return;
            const host = document.getElementById('placeTableHost');
            if (host) host.innerHTML = `<div class="hint small">These figures could not be computed: ${escapeHtml(e?.message || e)}</div>`;
        })
        .finally(() => {
            if (seq === _answerSeq) setBusyLabel('tabs', null);
        });
}

// ── Stats · filters ─────────────────────────────────────────────────────────────
// Two filters, applied to the SAME rows the Routes tab shows: an operator, and "hide proposed".
// The proposed filter is ON by default because a proposed route is a sketch, and a network total that
// silently includes sketches reads as a statement about the city. The control says exactly what it
// excludes (category === 'proposed') instead of saying "draft routes", and the status line prints how
// many routes each filter removed — a filter that hides rows must be able to say which ones.
export function defaultStatsFilters() { return { operator: '', hideProposed: true }; }

let _statsFilters = defaultStatsFilters();

export function getStatsFilters() { return { ..._statsFilters }; }

export function setStatsFilters(next = {}) {
    if (next && 'operator' in next) _statsFilters.operator = String(next.operator || '');
    if (next && 'hideProposed' in next) _statsFilters.hideProposed = Boolean(next.hideProposed);
    return getStatsFilters();
}

export function filterStatsRoutes(routes = [], filters = _statsFilters) {
    const operator = (filters && filters.operator) || '';
    const hideProposed = Boolean(filters && filters.hideProposed);
    return (Array.isArray(routes) ? routes : []).filter((row) => {
        if (operator && row.operator !== operator) return false;
        if (hideProposed && row.category === 'proposed') return false;
        return true;
    });
}

/** The stop-call rows that belong to the routes the filters kept. Filtering routes OR rows alone
 *  would let the pivot and the report disagree with the table about which network they describe. */
export function filterStatsRecords(records = [], keptRoutes = []) {
    const allowed = new Set((keptRoutes || []).map((row) => `${row.opKey}||${row.routeKey}`));
    return (Array.isArray(records) ? records : []).filter((row) => allowed.has(`${row.opKey}||${row.routeKey}`));
}

export function statsFilterCounts(data, filters = _statsFilters) {
    const routes = (data && data.routes) || [];
    const kept = filterStatsRoutes(routes, filters);
    const operator = (filters && filters.operator) || '';
    return {
        total: routes.length,
        kept: kept.length,
        byOperator: operator ? routes.filter((r) => r.operator !== operator).length : 0,
        proposed: routes.filter((r) => r.category === 'proposed').length,
        operators: [...new Set(routes.map((r) => r.operator).filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b)))
    };
}

export function statsFilterNote(data, filters = _statsFilters) {
    const counts = statsFilterCounts(data, filters);
    const parts = [];
    parts.push(filters && filters.operator ? `operator ${filters.operator} only (${counts.byOperator} route(s) from other operators excluded)` : 'all operators');
    parts.push(filters && filters.hideProposed
        ? `proposed routes hidden (category === 'proposed': ${counts.proposed} of ${counts.total} route(s) excluded)`
        : `proposed routes INCLUDED (${counts.proposed} route(s) with category === 'proposed')`);
    return `${counts.kept} of ${counts.total} route(s) in view — ${parts.join(' · ')}.`;
}

function renderStatsFilters(data) {
    const select = document.getElementById('statsFilterOperator');
    const status = document.getElementById('statsFilterStatus');
    const counts = statsFilterCounts(data);
    if (select) {
        const current = _statsFilters.operator;
        select.innerHTML = `<option value="">All operators</option>` + counts.operators
            .map((op) => `<option value="${escapeHtml(op)}"${op === current ? ' selected' : ''}>${escapeHtml(op)}</option>`)
            .join('');
        if (select.value !== current) select.value = current;
    }
    const hide = document.getElementById('statsHideProposed');
    if (hide) hide.checked = Boolean(_statsFilters.hideProposed);
    if (status) status.innerHTML = escapeHtml(statsFilterNote(data));
}

// ── Stats · one order per table ─────────────────────────────────────────────────
// Every table in this tab keeps its OWN order and its OWN filter. The ordering rule is the capacity
// table's, unchanged: a value a row does not have sorts last whichever way the column points (an
// unreadable cell must never be presented as the smallest or the largest), a tie is broken by a
// stable key and turns over with the arrow, and a new column starts descending while a second click
// on the same one reverses it. What is NOT shared is the state: the pivot, the report's routes, the
// report's stops and the demand ladder answer different questions, so a planner who sorts one must
// not reorder another behind their back. All of it is view state — nothing here is persisted, so no
// saved payload can disagree with a model run.

/** The one comparator every Stats table sorts through. Exported so a check reads the same function
 *  the DOM is built from rather than a second copy of the rule. */
export function orderStatsRows(rows, extract, dir, tie) {
    const direction = dir === 1 ? 1 : -1;
    return (Array.isArray(rows) ? rows : []).slice().sort((a, b) => {
        const av = extract(a);
        const bv = extract(b);
        const aNull = av === null || av === undefined || (typeof av === 'number' && !Number.isFinite(av));
        const bNull = bv === null || bv === undefined || (typeof bv === 'number' && !Number.isFinite(bv));
        if (aNull || bNull) {
            if (aNull && bNull) return typeof tie === 'function' ? tie(a, b) : 0;
            return aNull ? 1 : -1;
        }
        let cmp;
        if (typeof av === 'string' || typeof bv === 'string') cmp = String(av).localeCompare(String(bv));
        else cmp = av - bv;
        if (cmp === 0 && typeof tie === 'function') cmp = tie(a, b);
        return cmp * direction;
    });
}

/** One printed cell as the number it shows, or null when it shows no number at all. The demand
 *  ladder's cells carry thousands separators, a % or ‰ or × suffix, or an em dash for "no figure",
 *  so the text on screen is what a sort has to read: there is no second copy of those numbers here. */
export function cellSortValue(text) {
    const raw = String(text == null ? '' : text).replace(/\u00a0/g, ' ').trim();
    if (!raw || raw === '—' || raw === '-') return null;
    const cleaned = raw.replace(/,/g, '').replace(/[^0-9eE.+-]/g, '');
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
}

// aria-sort belongs on the column header itself (the ARIA columnheader pattern the stops table
// already uses), and the caret is the same ▲/▼ the other tables print.
function statsSortAria(state, key) {
    if (state.key !== key) return 'none';
    return state.dir === -1 ? 'descending' : 'ascending';
}

function statsSortButton(state, key, label) {
    const active = state.key === key;
    const mark = active ? (state.dir === -1 ? ' ▼' : ' ▲') : '';
    const next = active && state.dir === -1 ? 'ascending' : 'descending';
    return '<button class="sort-btn' + (active ? ' is-sorted' : '') + '" data-sort="' + escapeHtml(String(key))
        + '" title="Sort by ' + escapeHtml(label) + ' (' + next + ')" aria-label="Sort by ' + escapeHtml(label)
        + '">' + escapeHtml(label) + mark + '</button>';
}

// ── Answers · Pivot ─────────────────────────────────────────────────────────────
const PIVOT_DIMS = {
    route: { label: 'Route', value: (r) => r.routeLabel },
    direction: { label: 'Direction', value: (r) => r.direction },
    stop: { label: 'Stop', value: (r) => r.stopName },
    // `order` is the clock rank a chronological axis sorts on. It is read from the record, never from
    // the label, because the label is what gets PRINTED ("07:00", a period's name) and sorting on a
    // printed string is how the hour axis used to come out as 07,08,…,23,00,01,02,05 — first-seen
    // order, not clock order. A row with no clock ranks last.
    hour: { label: 'Hour', value: (r) => (r.hour == null ? '(no clock)' : `${String(r.hour).padStart(2, '0')}:00`),
        // Number(null) is 0, so the presence test comes first: a bar with no clock must rank LAST,
        // not at midnight.
        order: (r) => (r.hour == null || !Number.isFinite(Number(r.hour)) ? null : Number(r.hour)) },
    period: { label: 'Period', value: (r) => r.periodLabel,
        order: (r) => (r.periodFrom == null || !Number.isFinite(Number(r.periodFrom)) ? null : Number(r.periodFrom)) }
};

const PIVOT_MEASURES = {
    boardings: { label: 'Boardings (got on)', value: (r) => r.in, agg: 'sum' },
    alightings: { label: 'Alightings (got off)', value: (r) => r.out, agg: 'sum' },
    loadpassing: { label: 'Load passing (busiest departure)', value: (r) => r.onboard, agg: 'max' },
    unmet: { label: 'Passed up at this stop (this departure)', value: (r) => r.unmet, agg: 'sum' },
    riders: { label: 'Riders (loads every reporting period)', value: (r) => r.riders, agg: 'sum', periodSource: true }
};

const PIVOT_DIMS_FOR_RIDERS = ['route', 'period'];
const PIVOT_DIMS_FOR_ROWS = ['route', 'direction', 'stop', 'hour'];

const _pivot = { rows: 'route', cols: 'hour', measure: 'boardings' };
let _pivotSeq = 0;

function pivotOptionsHtml(select, keys) {
    return keys.map((key) => `<option value="${key}"${key === select ? ' selected' : ''}>${escapeHtml(PIVOT_DIMS[key].label)}</option>`).join('');
}

function syncPivotDims() {
    const measure = PIVOT_MEASURES[_pivot.measure] || PIVOT_MEASURES.boardings;
    const dims = measure.periodSource ? PIVOT_DIMS_FOR_RIDERS : PIVOT_DIMS_FOR_ROWS;
    if (!dims.includes(_pivot.rows)) _pivot.rows = 'route';
    if (!dims.includes(_pivot.cols)) _pivot.cols = measure.periodSource ? 'period' : 'hour';
    const rowsSel = document.getElementById('pivotRows');
    const colsSel = document.getElementById('pivotCols');
    const measureSel = document.getElementById('pivotMeasure');
    if (rowsSel) rowsSel.innerHTML = pivotOptionsHtml(_pivot.rows, dims);
    if (colsSel) colsSel.innerHTML = pivotOptionsHtml(_pivot.cols, dims.filter((d) => d !== _pivot.rows));
    if (measureSel && !measureSel.options.length) {
        measureSel.innerHTML = Object.keys(PIVOT_MEASURES)
            .map((key) => `<option value="${key}"${key === _pivot.measure ? ' selected' : ''}>${escapeHtml(PIVOT_MEASURES[key].label)}</option>`)
            .join('');
    }
}

// Aggregate flat rows into a row × column grid. `sum` adds the records; `max` keeps the largest
// single record (a bus, not the sum of buses). This is the only arithmetic in the Pivot, and it
// operates on rows the panel already printed.
export function aggregatePivot(records = [], rowsDim = 'route', colsDim = 'hour', measureId = 'boardings') {
    const rowDef = PIVOT_DIMS[rowsDim] || PIVOT_DIMS.route;
    const colDef = PIVOT_DIMS[colsDim] || PIVOT_DIMS.hour;
    const measure = PIVOT_MEASURES[measureId] || PIVOT_MEASURES.boardings;
    const rowOrder = new Map();
    const colOrder = new Map();
    const rowRank = new Map();
    const colRank = new Map();
    const cells = new Map();
    const rowTotals = new Map();
    const colTotals = new Map();
    let grand = measure.agg === 'max' ? 0 : 0;

    const put = (map, key, value) => {
        if (measure.agg === 'max') map.set(key, Math.max(map.get(key) || 0, value));
        else map.set(key, (map.get(key) || 0) + value);
    };

    for (const record of records) {
        const raw = measure.value(record);
        if (!Number.isFinite(raw)) continue;
        const rowKey = String(rowDef.value(record) ?? '');
        const colKey = String(colDef.value(record) ?? '');
        if (!rowKey || !colKey) continue;
        if (!rowOrder.has(rowKey)) rowOrder.set(rowKey, rowOrder.size);
        if (!colOrder.has(colKey)) colOrder.set(colKey, colOrder.size);
        if (rowDef.order && !rowRank.has(rowKey)) rowRank.set(rowKey, rowDef.order(record));
        if (colDef.order && !colRank.has(colKey)) colRank.set(colKey, colDef.order(record));
        if (!cells.has(rowKey)) cells.set(rowKey, new Map());
        put(cells.get(rowKey), colKey, raw);
        put(rowTotals, rowKey, raw);
        put(colTotals, colKey, raw);
        if (measure.agg === 'max') grand = Math.max(grand, raw);
        else grand += raw;
    }

    const rowChrono = rowsDim === 'hour' || rowsDim === 'period';
    const colChrono = colsDim === 'hour' || colsDim === 'period';
    // A chronological axis is ordered by the clock, full stop: 00..23 for hours, the period's own
    // start for windows. Two keys that tie (or carry no clock at all) keep first-seen order, so the
    // sort is stable and a row without a time still has a place.
    const chronoSort = (rank, keys) => keys.sort((a, b) => {
        const ra = rank.get(a);
        const rb = rank.get(b);
        const ha = ra == null;
        const hb = rb == null;
        if (ha !== hb) return ha ? 1 : -1;
        if (!ha && ra !== rb) return ra - rb;
        return 0;
    });
    const rows = [...rowOrder.keys()].sort((a, b) => (rowChrono
        ? rowOrder.get(a) - rowOrder.get(b)
        : (rowTotals.get(b) - rowTotals.get(a)) || a.localeCompare(b)));
    const cols = [...colOrder.keys()].sort((a, b) => (colChrono
        ? colOrder.get(a) - colOrder.get(b)
        : (colTotals.get(b) - colTotals.get(a)) || a.localeCompare(b)));
    if (rowChrono) chronoSort(rowRank, rows);
    if (colChrono) chronoSort(colRank, cols);

    return { rows, cols, cells, rowTotals, colTotals, grand, measure, rowDef, colDef };
}

// ── Stats · the pivot's own order and its row filter ────────────────────────────
// A header click sorts the ROWS by that column: the row-dimension header sorts by the row's label,
// a column header by that column's value in the row, and Total by the row total. The COLUMN order is
// never touched — a cross-tab whose axes moved under the pointer would be a different table — and
// this order is the pivot's own, never the capacity table's.
const PIVOT_SORT = { key: null, dir: -1 };
let _pivotMinTotal = 0;

/** Read or set the pivot's order. No argument returns a copy; a new column starts descending and a
 *  second click on the same one reverses it, which is what a header click does. */
export function pivotTableSort(key, dir) {
    if (key === undefined) return { key: PIVOT_SORT.key, dir: PIVOT_SORT.dir };
    if (dir === 1 || dir === -1) {
        PIVOT_SORT.key = key;
        PIVOT_SORT.dir = dir;
    } else if (key === PIVOT_SORT.key) {
        PIVOT_SORT.dir = -PIVOT_SORT.dir;
    } else {
        PIVOT_SORT.key = key;
        PIVOT_SORT.dir = -1;
    }
    return { key: PIVOT_SORT.key, dir: PIVOT_SORT.dir };
}

function pivotRowSortValue(pivot, row) {
    const key = PIVOT_SORT.key;
    if (key === 'label') return String(row).toLowerCase();
    if (key === 'total') return _sortNumber(pivot.rowTotals.get(row));
    if (!String(key).startsWith('col:')) return null;
    const cells = pivot.cells.get(row);
    return cells ? _sortNumber(cells.get(String(key).slice(4))) : null;
}

/** The rows the pivot prints, in the order it prints them, so a check asserts the order the DOM is
 *  built from and the two cannot drift apart. */
export function sortedPivotRows(pivot) {
    if (!pivot || !Array.isArray(pivot.rows)) return [];
    if (!PIVOT_SORT.key) return pivot.rows.slice();
    return orderStatsRows(pivot.rows, (row) => pivotRowSortValue(pivot, row), PIVOT_SORT.dir,
        (a, b) => String(a).localeCompare(String(b)));
}

export function pivotMinTotal() {
    return _pivotMinTotal;
}

/** Set the row filter's threshold: a row whose TOTAL is below it is hidden, and the caller is told
 *  how many. It never changes a cell — the footer is recomputed from the rows still printed rather
 *  than left covering a set the planner cannot see. */
export function setPivotMinTotal(value) {
    const n = Number(value);
    _pivotMinTotal = Number.isFinite(n) && n > 0 ? n : 0;
    return _pivotMinTotal;
}

export function filteredPivotRows(pivot) {
    const sorted = sortedPivotRows(pivot);
    if (!_pivotMinTotal) return { rows: sorted, hidden: 0, total: sorted.length };
    const rows = sorted.filter((row) => (_sortNumber(pivot.rowTotals.get(row)) || 0) >= _pivotMinTotal);
    return { rows, hidden: sorted.length - rows.length, total: sorted.length };
}

// The footer, summed over the rows the table actually prints: with a filter on, a total that still
// covered the hidden rows would quietly disagree with the column printed above it.
function pivotShownTotals(pivot, rows) {
    const max = pivot.measure.agg === 'max';
    const colTotals = new Map(pivot.cols.map((col) => [col, null]));
    let grand = null;
    for (const row of rows) {
        const cells = pivot.cells.get(row) || new Map();
        for (const col of pivot.cols) {
            const value = _sortNumber(cells.get(col));
            if (value === null) continue;
            const prev = colTotals.get(col);
            colTotals.set(col, prev === null ? value : (max ? Math.max(prev, value) : prev + value));
        }
        const total = _sortNumber(pivot.rowTotals.get(row));
        if (total === null) continue;
        grand = grand === null ? total : (max ? Math.max(grand, total) : grand + total);
    }
    return { colTotals, grand: grand === null ? 0 : grand };
}

export function baselinePivotFor(pivot, snapshot, keptRoutes, measureId, { includeStatusChanged = false } = {}) {
    if (!snapshot || !snapshot.routeHour || pivot.rowDef.label !== 'Route' || pivot.colDef.label !== 'Hour') return null;
    const byKey = new Map((snapshot.routes || []).map(r => [r.key, r]));
    const records = [];
    for (const route of keptRoutes) {
        const key = `${route.opKey}||${route.routeKey}`;
        const base = byKey.get(key);
        // A route that did not exist in the Baseline, or whose current/proposed status changed,
        // has no honest comparison cell. The FOOTER is the exception (2026-12-03): a switched route
        // must still contribute its Baseline volume, or the total's delta is the survivors' delta and
        // a scenario that switched a route off reads as ridership GROWING.
        if (!base) continue;
        if (!includeStatusChanged && (base.category || 'current') !== (route.category || 'current')) continue;
        const hours = snapshot.routeHour[key] || {};
        // Seed every hour this pivot prints, including hours the Baseline route did not call at.
        // An absent hour is a real zero, not "unknown": otherwise a new trip in that hour has no
        // delta and the table looks as if nothing changed.
        for (const hour of (Array.isArray(pivot.cols) ? pivot.cols : [])) {
            // Pivot columns are printed labels ('07:00'), while the snapshot keys the numeric hour
            // ('7'). Using the label here seeded NaN rows and compared every cell with zero.
            const hourNumber = Number(String(hour).split(':')[0]);
            if (!Number.isFinite(hourNumber)) continue;
            const cell = hours[String(hourNumber)] || { in: 0, out: 0, onboard: 0, unmet: 0 };
            records.push({
                opKey: route.opKey,
                routeKey: route.routeKey,
                routeLabel: route.routeKey,
                hour: hourNumber,
                in: cell.in,
                out: cell.out,
                onboard: cell.onboard,
                unmet: cell.unmet
            });
        }
    }
    return aggregatePivot(records, 'route', 'hour', measureId);
}

export function pivotTableHtml(pivot, { limit = 300 } = {}) {
    const basePivot = pivot && pivot.baseline;
    const baseCell = (row, col) => {
        if (!basePivot) return undefined;
        const cells = basePivot.cells.get(row);
        return cells ? cells.get(col) : undefined;
    };
    const baseTotal = (row) => basePivot ? basePivot.rowTotals.get(row) : undefined;
    const cellDelta = (value, base) => (base === undefined || value === undefined ? null : makeDelta(value, base));
    if (!pivot || !pivot.rows.length) {
        return '<div class="view-note">Nothing to cross-tabulate in this window.</div>';
    }
    const filtered = filteredPivotRows(pivot);
    const shownRows = filtered.rows.slice(0, limit);
    const totals = pivotShownTotals(pivot, shownRows);
    const baseTotals = basePivot ? pivotShownTotals(basePivot, shownRows) : null;
    // The FOOTER's Baseline covers a wider population than the rows printed: every route in view the
    // Baseline ran, including the ones this scenario switched off and which therefore have no current
    // row at all. Summing the Baseline over the current rows alone is what made a switched-off route
    // look like growth in the total — its whole Baseline volume fell out of the comparison.
    const baseAll = pivot.baselineAll || null;
    const baseCoverRows = baseAll
        ? [...shownRows, ...(pivot.baselineOnlyRows || []).filter(row => !shownRows.includes(row))]
        : shownRows;
    const baseFoot = baseAll ? pivotShownTotals(baseAll, baseCoverRows) : baseTotals;
    const lostRows = baseAll ? (pivot.baselineOnlyRows || []).length : 0;
    const rowLabel = `${pivot.rowDef.label} \\ ${pivot.colDef.label}`;
    const head = `<tr><th aria-sort="${statsSortAria(PIVOT_SORT, 'label')}">${statsSortButton(PIVOT_SORT, 'label', rowLabel)}</th>`
        + pivot.cols.map((c) => `<th class="num" aria-sort="${statsSortAria(PIVOT_SORT, `col:${c}`)}">${statsSortButton(PIVOT_SORT, `col:${c}`, c)}</th>`).join('')
        + `<th class="num" aria-sort="${statsSortAria(PIVOT_SORT, 'total')}">${statsSortButton(PIVOT_SORT, 'total', 'Total')}</th></tr>`;
    const body = shownRows.map((row) => {
        const cells = pivot.cells.get(row) || new Map();
        const rowDelta = cellDelta(pivot.rowTotals.get(row), baseTotal(row));
        return `<tr><td>${escapeHtml(row)}</td>`
            + pivot.cols.map((col) => {
                const v = cells.get(col);
                const delta = cellDelta(v, baseCell(row, col));
                return `<td class="num">${v === undefined ? '' : fmtInt(v)}${delta ? deltaBadge(delta) : ''}</td>`;
            }).join('')
            + `<td class="num">${fmtInt(pivot.rowTotals.get(row))}${rowDelta ? deltaBadge(rowDelta) : ''}</td></tr>`;
    }).join('');
    const trimmed = filtered.rows.length > shownRows.length;
    // The label says which rows the footer covers: a total that silently keeps covering hidden rows
    // is the one way a filter here could make a figure lie.
    const footLabel = filtered.hidden || trimmed
        ? `Total — ${shownRows.length} row${shownRows.length === 1 ? '' : 's'} shown`
        : 'Total';
    // A total the scenario no longer prints rows for still has a Baseline, and the footer says so
    // rather than leaving the reader to wonder where the negative delta came from.
    const lostNote = lostRows
        ? `<div class="view-note">${escapeHtml(`${lostRows} route${lostRows === 1 ? '' : 's'} in view ran in the Baseline and produces no rows in this scenario; its Baseline volume is counted in the footer, so the total's delta is the change in the network, not in the survivors.`)}</div>`
        : '';
    // The footer covers the rows still printed, so its Baseline must cover those rows at least:
    // using basePivot.grand under a threshold filter would compare a filtered total with an
    // unfiltered one and call the difference a scenario change. `baseFoot` (defined above) adds the
    // routes the scenario no longer runs, which the printed table cannot show and the total must.
    const baseShownGrand = baseFoot ? baseFoot.grand : null;
    const foot = `<tr><td>${escapeHtml(footLabel)}</td>`
        + pivot.cols.map((col) => {
            const delta = baseFoot ? makeDelta(totals.colTotals.get(col), baseFoot.colTotals.get(col)) : null;
            return `<td class="num">${fmtInt(totals.colTotals.get(col))}${delta ? deltaBadge(delta) : ''}</td>`;
        }).join('')
        + `<td class="num">${fmtInt(totals.grand)}${baseFoot ? deltaBadge(makeDelta(totals.grand, baseShownGrand)) || '' : ''}</td></tr>`;
    const filters = `<div class="pivot-filters">
        <label class="stats-filter-check" title="Hides a row whose TOTAL is below this figure. No cell is recalculated: the footer is summed over the rows still printed.">
            Hide rows whose total is below <input type="number" id="pivotMinTotal" min="0" step="1" value="${escapeHtml(String(_pivotMinTotal))}">
        </label>
    </div>`;
    const hiddenNote = filtered.hidden
        ? `<div class="view-note">${escapeHtml(`${filtered.hidden} of ${filtered.total} row${filtered.total === 1 ? '' : 's'} hidden by the row filter (total below ${fmtInt(_pivotMinTotal)}); the footer is summed over the ${shownRows.length} rows shown.`)}</div>`
        : '';
    const trimNote = trimmed
        ? `<div class="view-note">${escapeHtml(`Showing the first ${shownRows.length} of ${filtered.rows.length} ${pivot.rowDef.label.toLowerCase()} rows in the order chosen; the rest are not printed.`)}</div>`
        : '';
    return `${filters}${hiddenNote}${trimNote}${lostNote}<div class="pivot-scroll"><table class="pivot-table"><thead>${head}</thead><tbody>${body}</tbody><tfoot>${foot}</tfoot></table></div>
        <div class="view-note">${escapeHtml(pivot.measure.label)} · ${pivot.measure.agg === 'max' ? 'largest single departure at a stop' : 'records added together'}.
        Every cell is a sum of rows the route capacity table already printed.
        ${PIVOT_SORT.key ? 'A header click sorts the rows by that column; a second click on the same one reverses it.' : 'Click a column header to sort the rows by it.'}
        ${basePivot ? ' Small deltas are current minus the saved Baseline for the same route and hour; a route whose current/proposed status changed omits its cells.' : ''}</div>`;
}

// One pivot object, repainted on a header click or a threshold change. The aggregating is NOT redone
// — a sort or a filter must never cost a solve, and must never produce a different figure than the
// pass that filled the cells.
let _lastPivot = null;

function renderPivot(pivot) {
    const host = document.getElementById('pivotHost');
    if (!host) return;
    _lastPivot = pivot || null;
    host.innerHTML = pivot ? pivotTableHtml(pivot) : '';
    if (!pivot) return;
    host.querySelectorAll('.sort-btn[data-sort]').forEach((btn) => {
        btn.addEventListener('click', () => {
            pivotTableSort(btn.dataset.sort);
            renderPivot(_lastPivot);
        });
    });
    const minTotal = host.querySelector('#pivotMinTotal');
    if (minTotal) {
        minTotal.addEventListener('change', () => {
            setPivotMinTotal(minTotal.value);
            renderPivot(_lastPivot);
        });
    }
}

let _periodRiders = { key: null, value: null };

async function loadPeriodRiders(force = false) {
    if (typeof window.getPeriodAllocations !== 'function') {
        return { ready: false, reason: 'The period report is not available on this page.' };
    }
    const key = dataKey();
    if (!force && _periodRiders.key === key && _periodRiders.value) return _periodRiders.value;
    setBusyLabel('pivot', 'Solving every reporting period');
    await new Promise((resolve) => setTimeout(resolve, 0));
    try {
        const result = window.getPeriodAllocations({ force });
        if (!result || !result.ready) {
            return { ready: false, reason: (result && result.reason) || 'No period split is available for this workspace.' };
        }
        const records = [];
        for (const period of result.periods || []) {
            for (const routeId in period.routes || {}) {
                // The Stats filters are about WHICH ROUTES are in view, so they apply to the riders
                // measure too — otherwise hiding a proposed route there would still add its riders
                // to the network's period column.
                const [opKey, routeKey] = String(routeId).split('||');
                const route = state.operators?.[opKey]?.routes?.[routeKey] || null;
                const category = (route && route.category) || 'current';
                if (_statsFilters.operator && _statsFilters.operator !== opKey) continue;
                if (_statsFilters.hideProposed && category === 'proposed') continue;
                records.push({
                    opKey,
                    routeKey: routeKey || routeId,
                    routeLabel: routeKey || routeId,
                    periodLabel: period.label,
                    periodFrom: period.from,
                    riders: period.routes[routeId].boardings
                });
            }
        }
        const value = {
            ready: records.length > 0,
            reason: records.length ? '' : 'No route has riders in any reporting period.',
            records,
            note: `${(result.periods || []).length} windows solved in ${Math.round(result.periodMs || 0)} ms` +
                (result.costRatio ? ` (${result.costRatio.toFixed(1)}× the whole-day solve)` : '') +
                `. Each window is solved and rounded on its own, so the column total can differ from the whole day` +
                ` (${fmtInt(result.dailyFloat)}) by a head or two.`
        };
        _periodRiders = { key, value };
        return value;
    } catch (e) {
        return { ready: false, reason: e?.message || String(e) };
    } finally {
        setBusyLabel('pivot', null);
    }
}

async function buildPivot(force = false) {
    const seq = ++_pivotSeq;
    const measure = PIVOT_MEASURES[_pivot.measure] || PIVOT_MEASURES.boardings;
    const status = document.getElementById('pivotStatus');
    const host = document.getElementById('pivotHost');
    if (!host || !status) return;
    status.textContent = measure.periodSource ? 'Solving every reporting period…' : 'Aggregating the selected window…';

    let records = [];
    let note = '';
    let keptRoutes = [];
    if (measure.periodSource) {
        const loaded = await loadPeriodRiders(force);
        if (seq !== _pivotSeq) return;
        if (!loaded.ready) {
            status.textContent = loaded.reason;
            renderPivot(null);
            return;
        }
        records = loaded.records;
        note = loaded.note || '';
    } else {
        let data = null;
        try {
            data = await collectAnswerData({ force });
        } catch (e) {
            if (seq !== _pivotSeq) return;
            status.textContent = `Could not read the route rows: ${e?.message || e}`;
            renderPivot(null);
            return;
        }
        if (seq !== _pivotSeq) return;
        if (!data.ready) {
            status.textContent = data.reason || 'No rows to cross-tabulate.';
            renderPivot(null);
            return;
        }
        // One filter, applied to routes and to their rows, so the pivot cannot describe a network
        // different from the one the Routes tab and the report show.
        keptRoutes = filterStatsRoutes(data.routes);
        records = filterStatsRecords(data.records, keptRoutes);
        note = `${data.period.label} (${data.period.clock}) · ${records.length.toLocaleString()} stop-call rows from ${keptRoutes.filter((r) => r.available).length} routes. ${statsFilterNote(data)}`;
        renderStatsFilters(data);
    }

    if (seq !== _pivotSeq) return;
    const pivot = aggregatePivot(records, _pivot.rows, _pivot.cols, _pivot.measure);
    const activeId = state.scenarioBar && state.scenarioBar.activeId;
    const snapshot = state.scenarioStatsBase;
    if (activeId && activeId !== 'baseline' && snapshot && snapshot.version
        && !_pivot.measure.periodSource
        && (!snapshot.period || !note || note.indexOf(snapshot.period) === 0)) {
        pivot.baseline = baselinePivotFor(pivot, snapshot, keptRoutes, _pivot.measure);
        // The footer compares TOTALS, so its Baseline has to be the same population as the scenario's:
        // every route in view that the Baseline ran, including the ones this scenario switched off.
        // Their current contribution is nothing, which is exactly what the delta should say.
        const all = baselinePivotFor(pivot, snapshot, keptRoutes, _pivot.measure, { includeStatusChanged: true });
        pivot.baselineAll = all;
        pivot.baselineOnlyRows = all ? all.rows.filter(row => !pivot.rows.includes(row)) : [];
    }
    status.textContent = note;
    renderPivot(pivot);
}

// ── Report ──────────────────────────────────────────────────────────────────────
// Same collectors, printed. Nothing in this section computes a transport number: it formats the
// rows the Answers tabs show and the constants the workspace carries, each with its provenance.
function figure(label, value, prov, note) {
    return { label, value: value == null || value === '' ? '—' : String(value), prov, note: note || '' };
}

// The gate, printed as a sentence rather than a rate: the Report must not leave a reader thinking
// the model has been checked off. The readout in Answers carries the matrix; this carries the verdict.
function validationValue(validation) {
    const gate = validation && validation.gate;
    return `${(gate && gate.id) || '2.4.4'} — ${String((gate && gate.status) || 'not passed').toUpperCase()}`;
}

function validationNote(validation, observedCount) {
    if (!validation || !validation.ready) {
        return 'No observed loads have been entered, so nothing was compared and no matrix exists. '
            + 'Nothing synthetic is substituted: the gate stays unpassed until the department\'s own counts exist.';
    }
    const agreement = validation.agreement || {};
    return `${fmtInt(agreement.scored)} observed row${agreement.scored === 1 ? '' : 's'} joined to the model projection `
        + `(${pct(agreement.exactRate)} exact, ${pct(agreement.withinOneRate)} within ±1). Agreement is evidence to act on, `
        + 'not a pass: no tolerance was agreed in advance and the model is not fitted to these rows.';
}

function networkSummary() {
    try {
        return typeof window._getNetworkSummary === 'function' ? window._getNetworkSummary() : null;
    } catch (e) {
        return null;
    }
}

// ── Baseline deltas ───────────────────────────────────────────────────────────
// A scenario is read against the Baseline the owner saved, not against an earlier scenario. The
// snapshot is captured from the SAME collector the report uses, so a delta cannot be a second
// calculation; it is current minus Baseline for a matching figure/route. When a route's category
// differs (current vs proposed), the delta is omitted: two different statuses are not a change.
function finiteText(text) {
    const raw = String(text == null ? '' : text).replace(/\u00a0/g, ' ').trim();
    if (!raw || raw === '—' || raw === '-') return null;
    const cleaned = raw.replace(/,/g, '').replace(/[^0-9eE.+-]/g, '');
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
}

function makeDelta(current, baseline, { inverse = false } = {}) {
    const a = Number(current);
    const b = Number(baseline);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    const diff = a - b;
    if (Math.abs(diff) < 1e-9) return null;
    const pct = Math.abs(b) > 1e-9 ? (diff / Math.abs(b)) * 100 : null;
    return { diff, pct, good: inverse ? diff < 0 : diff > 0 };
}

function deltaBadge(delta) {
    if (!delta) return '';
    const cls = delta.good ? 'is-up' : 'is-down';
    const text = `${delta.diff > 0 ? '+' : ''}${fmtDec(delta.diff, Math.abs(delta.diff) < 10 ? 1 : 0)}`
        + (delta.pct == null ? '' : ` (${delta.pct > 0 ? '+' : ''}${delta.pct.toFixed(1)}%)`);
    return `<span class="delta-badge ${cls}" title="Change against the saved Baseline for the same period and status">${escapeHtml(text)}</span>`;
}

function captureRouteHour(records = []) {
    const out = {};
    for (const row of records) {
        if (!row || !row.routeKey || row.hour == null) continue;
        const key = `${row.opKey}||${row.routeKey}`;
        const hour = String(row.hour);
        if (!out[key]) out[key] = {};
        if (!out[key][hour]) out[key][hour] = { in: 0, out: 0, onboard: 0, unmet: 0 };
        const cell = out[key][hour];
        cell.in += Number(row.in) || 0;
        cell.out += Number(row.out) || 0;
        cell.onboard = Math.max(cell.onboard, Number(row.onboard) || 0);
        cell.unmet += Number(row.unmet) || 0;
    }
    return out;
}

// Called by the scenario bar while Baseline is active, before a switch writes the target payload.
// Returns a compact snapshot: per-route report figures plus the route × hour cells the default
// pivot prints. It is deliberately not every raw stop call: that would multiply the payload by the
// number of departures, while the figures the owner compares are route-level and the default pivot.
export async function captureScenarioBaselineStats() {
    const data = await collectAnswerData({ force: true });
    if (!data || !data.ready) return null;
    const keptRoutes = filterStatsRoutes(data.routes);
    const keptRecords = filterStatsRecords(data.records, keptRoutes);
    const figures = reportFigures(data);
    return {
        version: 1,
        capturedAt: Date.now(),
        period: data.period ? data.period.label : '',
        network: figures.network.map(f => ({ label: f.label, value: f.value })),
        assumptions: figures.assumptions.map(f => ({ label: f.label, value: f.value })),
        routes: keptRoutes.map(r => ({
            key: `${r.opKey}||${r.routeKey}`,
            opKey: r.opKey,
            routeKey: r.routeKey,
            category: r.category || 'current',
            riders: r.riders,
            boardings: r.boardings,
            peakLoad: r.peakLoad,
            loadFactor: r.loadFactor,
            unmet: r.unmet,
            vehicles: r.vehicles,
            costPerPax: (() => {
                try {
                    const c = routeOperatingCost(r.opKey, r.routeKey, data.capacityReports && data.capacityReports.get(`${r.opKey}||${r.routeKey}`));
                    return c && c.ok === true && Number.isFinite(Number(c.costPerCarriedPassenger)) ? Number(c.costPerCarriedPassenger) : null;
                } catch (e) { return null; }
            })()
        })),
        routeHour: captureRouteHour(keptRecords)
    };
}

function baselineForReport(data, figures, routes) {
    const activeId = state.scenarioBar && state.scenarioBar.activeId;
    const snapshot = state.scenarioStatsBase;
    if (!activeId || activeId === 'baseline' || !snapshot || !snapshot.version) return null;
    if (snapshot.period && data.period && snapshot.period !== data.period.label) return null;
    const previous = new Map((snapshot.routes || []).map(r => [r.key, r]));
    const network = new Map((snapshot.network || []).map(f => [f.label, finiteText(f.value)]));
    for (const f of figures.network) {
        f.delta = makeDelta(finiteText(f.value), network.get(f.label));
    }
    const assumptions = new Map((snapshot.assumptions || []).map(f => [f.label, finiteText(f.value)]));
    for (const f of figures.assumptions) {
        f.delta = makeDelta(finiteText(f.value), assumptions.get(f.label));
    }
    for (const row of routes) {
        const key = `${row.opKey}||${row.routeKey}`;
        const base = previous.get(key);
        if (!base || (base.category || 'current') !== (row.category || 'current')) continue;
        row.delta = {
            riders: makeDelta(row.riders, base.riders),
            boardings: makeDelta(row.boardings, base.boardings),
            peakLoad: makeDelta(row.peakLoad, base.peakLoad),
            loadFactor: makeDelta(row.loadFactor, base.loadFactor),
            unmet: makeDelta(row.unmet, base.unmet, { inverse: true }),
            vehicles: makeDelta(row.vehicles, base.vehicles)
        };
    }
    return snapshot;
}

function reportFigures(data) {
    const summary = networkSummary();
    const validation = observedVsPredicted(data);
    const routeCount = Object.keys(state.operators || {}).reduce((sum, op) => sum + Object.keys(state.operators[op].routes || {}).length, 0);
    const stopCount = state.stopDatabase ? Object.keys(state.stopDatabase).length : 0;
    const observed = coverage(state.observations);
    let observedDaily = 0;
    for (const op in state.operators || {}) {
        for (const rte in state.operators[op].routes || {}) {
            const route = state.operators[op].routes[rte];
            if ((route.category || 'current') !== 'current') continue;
            const annual = parseFloat(route.annualRidership) || 0;
            if (annual > 0) observedDaily += annual / 365;
        }
    }

    return {
        network: [
            figure('Riders served', summary ? fmtInt(summary.totalServed) : '—', 'uncalibrated', 'Demand the network can serve in the selected window, before capacity.'),
            figure('Demand in the matrix', summary ? fmtInt(summary.totalRawAll) : '—', 'uncalibrated', 'Every O-D pair in the demand matrix for this window.'),
            figure('Unserved demand', summary ? fmtInt(summary.totalUnserved) : '—', 'uncalibrated', 'Pairs no route serves in this window.'),
            figure('Routes', routeCount.toLocaleString(), 'measured', 'Counted from the workspace.'),
            figure('Stops', stopCount.toLocaleString(), 'measured', 'Counted from the workspace.'),
            figure('Observed load rows', observed.count.toLocaleString(), 'measured', 'Counts the department recorded on the street (2.4.4a). The observed-vs-predicted readout joins them to the model projection; nothing in the model is fitted to them.'),
            figure('Observed vs predicted (2.4.4)', validationValue(validation), 'uncalibrated', validationNote(validation, observed.count)),
            figure('Observed ridership / day', observedDaily > 0 ? fmtInt(observedDaily) : '—', observedDaily > 0 ? 'measured' : 'uncalibrated',
                observedDaily > 0 ? 'Annual ridership ÷ 365, as entered in Ridership Calibration.' : 'No annual ridership entered, so the model is anchored to nothing observed.')
        ],
        assumptions: [
            figure('Average speed', `${fmtDec(state.modelConstants?.speedKmH, 1)} km/h`, 'assumed', 'Travel-time assumption in Model Calibration.'),
            figure('Wait time', `${fmtDec(state.modelConstants?.waitTimeMin, 1)} min`, 'assumed', 'Wait penalty assumption in Model Calibration.'),
            figure('Walk radius', `${fmtDec(typeof window.getMaxAccessWalkKm === 'function' ? window.getMaxAccessWalkKm() : state.modelConstants?.walkAccessKm, 2)} km`, 'assumed', 'How far a resident will walk to a stop.'),
            figure('Observed trip length', Number(state.modelConstants?.observedTripKm) > 0 ? `${fmtDec(state.modelConstants.observedTripKm, 2)} km` : 'not measured',
                Number(state.modelConstants?.observedTripKm) > 0 ? 'measured' : 'assumed',
                'The one external anchor. While it is blank the distance decay peak is a placeholder.'),
            figure('Deterrence form', state.deterrence?.form === 'power' ? 'falls steadily' : 'peaks, then falls', 'assumed', 'The decay form travels with the workspace (schema 15).')
        ]
    };
}

// ── Report · the two printed tables' own order and filters ──────────────────────
// The report prints the same rows the Answers views print, so a reader who sorts one must not be
// silently reordered in the other: each printed table keeps its own state, the order is never the
// capacity table's, and none of it is persisted. The filters are the report's own too — the Stats
// filters above decide WHICH network is printed, these decide which of its printed rows are.
const REPORT_ROUTE_SORT = { key: null, dir: -1 };
const REPORT_STOP_SORT = { key: null, dir: -1 };
let _reportHideUnavailable = false;
let _reportStopLimit = 12;

export const REPORT_ROUTE_SORT_KEYS = ['route', 'riders', 'boardings', 'peakLoad', 'loadFactor', 'unmet', 'vehicles', 'cost', 'cask', 'recovery'];
export const REPORT_STOP_SORT_KEYS = ['stop', 'routes', 'boardings', 'alightings', 'loadPassing', 'unmet'];

/** Read or set one printed table's order: 'routes' or 'stops'. No argument returns a copy; a new
 *  column starts descending and a second click on the same one reverses it, which is the click. */
export function reportTableSort(which, key, dir) {
    const state = which === 'stops' ? REPORT_STOP_SORT : (which === 'routes' ? REPORT_ROUTE_SORT : null);
    if (!state) return { key: null, dir: -1 };
    if (key === undefined) return { key: state.key, dir: state.dir };
    const keys = which === 'stops' ? REPORT_STOP_SORT_KEYS : REPORT_ROUTE_SORT_KEYS;
    if (!keys.includes(key)) return { key: state.key, dir: state.dir };
    if (dir === 1 || dir === -1) {
        state.key = key;
        state.dir = dir;
    } else if (key === state.key) {
        state.dir = -state.dir;
    } else {
        state.key = key;
        state.dir = -1;
    }
    return { key: state.key, dir: state.dir };
}

const REPORT_ROUTE_EXTRACT = {
    route: (row) => String(row.routeKey || '').toLowerCase(),
    riders: (row) => _sortNumber(row.riders),
    boardings: (row) => _sortNumber(row.boardings),
    peakLoad: (row) => _sortNumber(row.peakLoad),
    loadFactor: (row) => _sortNumber(row.loadFactor),
    unmet: (row) => _sortNumber(row.unmet),
    vehicles: (row) => _sortNumber(row.vehicles),
    // The ₽ and % a reader sorts by are the ones routeCost() printed, so a route the report could not
    // price reads as no figure and sorts last rather than as zero.
    cost: (row) => _sortNumber(String(routeCost(row).text).replace(/[^0-9.-]/g, '')),
    cask: (row) => (routeCost(row).caskValue === null || routeCost(row).caskValue === undefined ? null : _sortNumber(routeCost(row).caskValue)),
    recovery: (row) => _sortNumber(String(routeCost(row).recovery).replace(/[^0-9.-]/g, ''))
};

const REPORT_STOP_EXTRACT = {
    stop: (row) => String(row.name || row.stopId || '').toLowerCase(),
    routes: (row) => (row.routes && typeof row.routes.size === 'number' ? row.routes.size : null),
    boardings: (row) => _sortNumber(row.boardings),
    alightings: (row) => _sortNumber(row.alightings),
    loadPassing: (row) => _sortNumber(row.loadPassing),
    unmet: (row) => _sortNumber(row.unmet)
};

/** Hide a route the window could not solve. Off by default: a reason is evidence, not noise, and a
 *  report that drops rows without being asked is the failure this control is here to allow. */
export function reportHideUnavailable() {
    return _reportHideUnavailable;
}

export function setReportHideUnavailable(flag) {
    _reportHideUnavailable = flag === true;
    return _reportHideUnavailable;
}

/** How many stops the printed table keeps: 12 was what the report printed before this control
 *  existed, null means every one. It hides rows, so the note beside the heading counts them. */
export function reportStopLimit() {
    return _reportStopLimit;
}

export function setReportStopLimit(value) {
    if (value === null || value === 'all') {
        _reportStopLimit = null;
        return _reportStopLimit;
    }
    const n = Number(value);
    _reportStopLimit = Number.isFinite(n) && n > 0 ? Math.floor(n) : 12;
    return _reportStopLimit;
}

/** The route rows the report prints, in the order it prints them. Exported so a check reads the
 *  same function the DOM is built from rather than a second copy of the rule. */
export function reportRouteRows(rows) {
    const list = Array.isArray(rows) ? rows : [];
    const kept = _reportHideUnavailable ? list.filter((row) => !!row.available) : list;
    const extract = REPORT_ROUTE_EXTRACT[REPORT_ROUTE_SORT.key];
    const ordered = extract
        ? orderStatsRows(kept, extract, REPORT_ROUTE_SORT.dir, (a, b) => String(a.routeKey || '').localeCompare(String(b.routeKey || '')))
        : kept.slice();
    return { rows: ordered, hidden: list.length - kept.length, total: list.length };
}

/** The stop rows the report prints: ordered, then cut to the limit. One function for both steps, so
 *  the count printed beside the heading cannot disagree with the rows below it. */
export function reportStopRows(rows) {
    const list = Array.isArray(rows) ? rows : [];
    const extract = REPORT_STOP_EXTRACT[REPORT_STOP_SORT.key];
    const ordered = extract
        ? orderStatsRows(list, extract, REPORT_STOP_SORT.dir, (a, b) => String(a.stopId || a.name || '').localeCompare(String(b.stopId || b.name || '')))
        : list.slice();
    const shown = _reportStopLimit === null ? ordered : ordered.slice(0, _reportStopLimit);
    return { rows: shown, hidden: ordered.length - shown.length, total: ordered.length };
}

// ── Wave 10 (2.5.2) · scenario comparison: Baseline vs current/saved ──────────
// One function builds the rows, one renders them, one serialises them to CSV — so the
// Report table, the downloadable export and the devtests check cannot disagree about a
// delta. Deltas are current minus Baseline for the SAME route and the SAME status
// (current vs proposed): when the category differs the delta is omitted, exactly as
// baselineForReport() does for the figures above. Baseline lives in
// state.scenarioStatsBase (captured by captureScenarioBaselineStats()); its route rows
// are keyed opKey||routeKey with top-level figures.
export function scenarioMetrics(routes, baselineSnapshot = state.scenarioStatsBase, currentPeriodLabel = null) {
    // Period matching: a Baseline snapshot captured for a different window is not comparable,
    // so it is dropped rather than printing deltas across two different windows.
    let snapshot = baselineSnapshot;
    if (snapshot && snapshot.period && currentPeriodLabel && String(snapshot.period) !== String(currentPeriodLabel)) {
        snapshot = null;
    }
    const baseRoutes = Array.isArray(snapshot && snapshot.routes) ? snapshot.routes : [];
    const byKey = new Map();
    for (const r of baseRoutes) {
        if (!r) continue;
        const key = r.key || (r.opKey != null && r.routeKey != null ? `${r.opKey}||${r.routeKey}` : null);
        if (key) byKey.set(key, r);
    }
    const num = (v) => (v === null || v === undefined || v === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
    const rows = [];
    for (const route of Array.isArray(routes) ? routes : []) {
        if (!route) continue;
        const key = `${route.opKey}||${route.routeKey}`;
        const baseRoute = byKey.get(key) || null;
        const sameStatus = Boolean(baseRoute) && (baseRoute.category || 'current') === (route.category || 'current');
        const base = sameStatus ? {
            unmet: num(baseRoute.unmet),
            loadFactor: num(baseRoute.loadFactor),
            vehicles: num(baseRoute.vehicles),
            costPerPax: num(baseRoute.costPerPax)
        } : { unmet: null, loadFactor: null, vehicles: null, costPerPax: null };
        let currentCost = num(route.costPerPax);
        if (currentCost === null) {
            try {
                const c = routeOperatingCost(route.opKey, route.routeKey);
                if (c && c.ok === true) currentCost = num(c.costPerCarriedPassenger);
            } catch (e) { currentCost = null; }
        }
        const current = {
            unmet: num(route.unmet),
            loadFactor: num(route.loadFactor),
            vehicles: num(route.vehicles),
            costPerPax: currentCost
        };
        const delta = (a, b) => (a !== null && b !== null ? a - b : null);
        rows.push({
            opKey: route.opKey, routeKey: route.routeKey, key,
            category: route.category || 'current',
            hasBaseline: Boolean(baseRoute),
            unmetBase: base.unmet, unmetCurrent: current.unmet, unmetDelta: delta(current.unmet, base.unmet),
            loadFactorBase: base.loadFactor, loadFactorCurrent: current.loadFactor, loadFactorDelta: delta(current.loadFactor, base.loadFactor),
            vehiclesBase: base.vehicles, vehiclesCurrent: current.vehicles, vehiclesDelta: delta(current.vehicles, base.vehicles),
            costPerPaxBase: base.costPerPax, costPerPaxCurrent: current.costPerPax, costPerPaxDelta: delta(current.costPerPax, base.costPerPax)
        });
    }
    return rows;
}

export function scenarioComparisonCsv(rows) {
    const esc = (v) => {
        const text = v === null || v === undefined ? '' : String(v);
        return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const head = ['Op/Route', 'Operator', 'Route', 'Metric',
        'Baseline (unmet)', 'Current (unmet)', 'Delta (unmet)',
        'Baseline (load factor)', 'Current (load factor)', 'Delta (load factor)',
        'Baseline (vehicles)', 'Current (vehicles)', 'Delta (vehicles)',
        'Baseline (cost per carried pax)', 'Current (cost per carried pax)', 'Delta (cost per carried pax)'];
    const lines = [head.join(',')];
    for (const r of Array.isArray(rows) ? rows : []) {
        lines.push([
            `${r.opKey}||${r.routeKey}`, r.opKey, r.routeKey, 'comparison',
            r.unmetBase, r.unmetCurrent, r.unmetDelta,
            r.loadFactorBase, r.loadFactorCurrent, r.loadFactorDelta,
            r.vehiclesBase, r.vehiclesCurrent, r.vehiclesDelta,
            r.costPerPaxBase, r.costPerPaxCurrent, r.costPerPaxDelta
        ].map(esc).join(','));
    }
    return lines.join('\n') + '\n';
}

export function comparisonTableHtml(rows, meta = {}) {
    if (!Array.isArray(rows) || !rows.length) return '<p class="view-note">No routes with metrics found for the selected window.</p>';
    const fmt = (v, d = 2) => (v === null || v === undefined ? '—' : Number(v).toFixed(d));
    const fmtIntOr = (v) => (v === null || v === undefined ? '—' : fmtInt(v));
    const fmtDelta = (v, d = 2) => (v === null || v === undefined ? '—' : `Δ${Number(v).toFixed(d)}`);
    const thead = `<thead><tr>
        <th>Op/Route</th>
        <th class="num">Unmet (Base / Current / Δ)</th>
        <th class="num">Load Factor (Base / Current / Δ)</th>
        <th class="num">Vehicles (Base / Current / Δ)</th>
        <th class="num">Cost/Pax (Base / Current / Δ)</th>
      </tr></thead>`;
    const tbody = rows.map((r) => `<tr>
        <td>${escapeHtml(r.opKey)}||${escapeHtml(r.routeKey)}</td>
        <td class="num">${fmtIntOr(r.unmetBase)} / ${fmtIntOr(r.unmetCurrent)} / ${fmtDelta(r.unmetDelta, 0)}</td>
        <td class="num">${fmt(r.loadFactorBase)} / ${fmt(r.loadFactorCurrent)} / ${fmtDelta(r.loadFactorDelta)}</td>
        <td class="num">${fmtIntOr(r.vehiclesBase)} / ${fmtIntOr(r.vehiclesCurrent)} / ${fmtDelta(r.vehiclesDelta, 0)}</td>
        <td class="num">${fmt(r.costPerPaxBase)} / ${fmt(r.costPerPaxCurrent)} / ${fmtDelta(r.costPerPaxDelta)}</td>
      </tr>`).join('');
    return `<div class="answers-scroll"><table class="answers-table report-table" data-report-table="scenario-comparison">${thead}<tbody>${tbody}</tbody></table></div>`;
}

export function addScenarioComparisonToReport(model = {}, currentPeriodLabel = null) {
    const rows = scenarioMetrics(model.routeRows || [], state.scenarioStatsBase, currentPeriodLabel);
    model.scenarioComparison = rows;
    model.scenarioComparisonCsv = scenarioComparisonCsv(rows);
    // Keep the snapshot period on the model so the Report note can say which window it covers.
    model.scenarioBaselinePeriod = (state.scenarioStatsBase && state.scenarioStatsBase.period) ? state.scenarioStatsBase.period : null;
    return rows;
}

export function reportHtml(model = {}) {
    const meta = model.meta || {};
    const network = Array.isArray(model.network) ? model.network : [];
    const assumptions = Array.isArray(model.assumptions) ? model.assumptions : [];
    const routeRows = Array.isArray(model.routeRows) ? model.routeRows : [];
    const stopRows = Array.isArray(model.stopRows) ? model.stopRows : [];

    const figureHtml = (f) => `<div class="report-figure">
        <div class="report-figure-label">${escapeHtml(f.label)}${provenanceBadge(f.prov, f.title || f.note)}</div>
        <div class="report-figure-value">${escapeHtml(f.value)}${f.delta ? deltaBadge(f.delta) : ''}</div>
        ${f.note ? `<div class="report-figure-note">${escapeHtml(f.note)}</div>` : ''}
    </div>`;

    const cell = (value, prov, title, delta = null) => `<td class="num">${value == null ? '—' : escapeHtml(String(value))}${delta ? deltaBadge(delta) : ''}${provenanceBadge(prov, title)}</td>`;

    const routeSet = reportRouteRows(routeRows);
    const stopSet = reportStopRows(stopRows);

    const routeTable = routeSet.total ? `<div class="report-section">
        <h3>Routes in the selected window${meta.period ? ` — ${escapeHtml(meta.period)}` : ''}</h3>
        <div class="report-controls">
            <label class="stats-filter-check"><input type="checkbox" id="reportHideUnavailable"${_reportHideUnavailable ? ' checked' : ''}> hide routes with no capacity read-out</label>
            <span class="view-note">${routeSet.hidden
                ? `${routeSet.hidden} of ${routeSet.total} route${routeSet.total === 1 ? '' : 's'} hidden by this filter; their reason is not printed while it is on.`
                : `${routeSet.rows.length} of ${routeSet.total} route${routeSet.total === 1 ? '' : 's'} printed.`}</span>
        </div>
        <div class="answers-scroll"><table class="answers-table report-table" data-report-table="routes">
            <thead><tr>
                <th aria-sort="${statsSortAria(REPORT_ROUTE_SORT, 'route')}">${statsSortButton(REPORT_ROUTE_SORT, 'route', 'Route')}</th>
                <th class="num" aria-sort="${statsSortAria(REPORT_ROUTE_SORT, 'riders')}">${statsSortButton(REPORT_ROUTE_SORT, 'riders', 'Riders')}</th>
                <th class="num" aria-sort="${statsSortAria(REPORT_ROUTE_SORT, 'boardings')}">${statsSortButton(REPORT_ROUTE_SORT, 'boardings', 'Boardings')}</th>
                <th class="num" aria-sort="${statsSortAria(REPORT_ROUTE_SORT, 'peakLoad')}">${statsSortButton(REPORT_ROUTE_SORT, 'peakLoad', 'Peak load')}</th>
                <th class="num" aria-sort="${statsSortAria(REPORT_ROUTE_SORT, 'loadFactor')}">${statsSortButton(REPORT_ROUTE_SORT, 'loadFactor', 'Load factor')}</th>
                <th class="num" aria-sort="${statsSortAria(REPORT_ROUTE_SORT, 'unmet')}">${statsSortButton(REPORT_ROUTE_SORT, 'unmet', 'Unmet')}</th>
                <th class="num" aria-sort="${statsSortAria(REPORT_ROUTE_SORT, 'vehicles')}">${statsSortButton(REPORT_ROUTE_SORT, 'vehicles', 'Vehicles')}</th>
                <th class="num" aria-sort="${statsSortAria(REPORT_ROUTE_SORT, 'cost')}">${statsSortButton(REPORT_ROUTE_SORT, 'cost', 'Cost ₽')}${costColumnBadge()}</th>
                <th class="num" aria-sort="${statsSortAria(REPORT_ROUTE_SORT, 'cask')}">${statsSortButton(REPORT_ROUTE_SORT, 'cask', 'CASK ₽')}${costColumnBadge()}</th>
                <th class="num" aria-sort="${statsSortAria(REPORT_ROUTE_SORT, 'recovery')}">${statsSortButton(REPORT_ROUTE_SORT, 'recovery', 'Recovery')}</th>
            </tr></thead>
            <tbody>${routeSet.rows.map((row) => {
                if (!row.available) {
                    return `<tr><td>${escapeHtml(row.routeKey)}</td><td colspan="9" class="view-note">${escapeHtml(row.reason)}</td></tr>`;
                }
                const cost = routeCost(row);
                return `<tr><td>${escapeHtml(row.routeKey)}</td>
                    ${cell(fmtInt(row.riders), 'uncalibrated', 'Demand in the window, before capacity.', row.delta && row.delta.riders)}
                    ${cell(fmtInt(row.boardings), 'uncalibrated', 'People who actually got on a bus.', row.delta && row.delta.boardings)}
                    ${cell(fmtInt(row.peakLoad), 'uncalibrated', 'Busiest single departure.', row.delta && row.delta.peakLoad)}
                    ${cell(fmtDec(row.loadFactor), 'uncalibrated', 'Peak load ÷ seats.', row.delta && row.delta.loadFactor)}
                    ${cell(row.unmet == null ? 'unknown' : fmtInt(row.unmet), 'uncalibrated', 'Riders this route\'s later departures could not absorb. Cross-route reassignment is reported in Diagnostics.', row.delta && row.delta.unmet)}
                    ${cell(fmtInt(row.vehicles), 'assumed', 'Minimum fleet from the timetable, cycle and headway.', row.delta && row.delta.vehicles)}
                    ${cell(cost.text, cost.prov, cost.title)}
                    ${cell(cost.cask, cost.prov, cost.title)}
                    <td class="num">${escapeHtml(cost.recovery)}</td>
                </tr>`;
            }).join('')}</tbody>
        </table></div>
    </div>` : '';

    const stopTable = stopSet.total ? `<div class="report-section">
        <h3>Stops in the selected window${meta.period ? ` — ${escapeHtml(meta.period)}` : ''}</h3>
        <div class="report-controls">
            <label class="stats-filter-check">Stops printed
                <select id="reportStopLimit">
                    <option value="12"${_reportStopLimit === 12 ? ' selected' : ''}>12</option>
                    <option value="25"${_reportStopLimit === 25 ? ' selected' : ''}>25</option>
                    <option value="50"${_reportStopLimit === 50 ? ' selected' : ''}>50</option>
                    <option value="all"${_reportStopLimit === null ? ' selected' : ''}>all</option>
                </select>
            </label>
            <span class="view-note">${stopSet.hidden
                ? `${stopSet.rows.length} of ${stopSet.total} stops printed — the first ${stopSet.rows.length} in the order below; ${stopSet.hidden} hidden by this limit.`
                : `All ${stopSet.total} stop${stopSet.total === 1 ? '' : 's'} printed.`}</span>
        </div>
        <div class="answers-scroll"><table class="answers-table report-table" data-report-table="stops">
            <thead><tr>
                <th aria-sort="${statsSortAria(REPORT_STOP_SORT, 'stop')}">${statsSortButton(REPORT_STOP_SORT, 'stop', 'Stop')}</th>
                <th class="num" aria-sort="${statsSortAria(REPORT_STOP_SORT, 'routes')}">${statsSortButton(REPORT_STOP_SORT, 'routes', 'Routes')}</th>
                <th class="num" aria-sort="${statsSortAria(REPORT_STOP_SORT, 'boardings')}">${statsSortButton(REPORT_STOP_SORT, 'boardings', 'Boardings')}</th>
                <th class="num" aria-sort="${statsSortAria(REPORT_STOP_SORT, 'alightings')}">${statsSortButton(REPORT_STOP_SORT, 'alightings', 'Alightings')}</th>
                <th class="num" aria-sort="${statsSortAria(REPORT_STOP_SORT, 'loadPassing')}">${statsSortButton(REPORT_STOP_SORT, 'loadPassing', 'Load passing')}</th>
                <th class="num" aria-sort="${statsSortAria(REPORT_STOP_SORT, 'unmet')}">${statsSortButton(REPORT_STOP_SORT, 'unmet', 'Unmet')}</th>
            </tr></thead>
            <tbody>${stopSet.rows.map((stop) => `<tr>
                <td>${escapeHtml(stop.name)}</td>
                <td class="num">${stop.routes.size}${provenanceBadge('measured', 'Routes counted in the workspace that call here.')}</td>
                ${cell(fmtInt(stop.boardings), 'uncalibrated')}
                ${cell(fmtInt(stop.alightings), 'uncalibrated')}
                ${cell(fmtInt(stop.loadPassing), 'uncalibrated')}
                ${cell(fmtInt(stop.unmet), 'uncalibrated')}
            </tr>`).join('')}</tbody>
        </table></div>
    </div>` : '';

    return `<div class="prov-legend">
            <span>${provenanceBadge('measured')} counted or observed</span>
            <span>${provenanceBadge('assumed')} an operating assumption</span>
            <span>${provenanceBadge('uncalibrated')} the demand model, not yet calibrated</span>
            <span>${provenanceBadge('unpriced')} no cost assumptions typed in this workspace</span>
        </div>
        <div class="report-section"><h3>Network</h3><div class="report-grid">${network.map(figureHtml).join('')}</div></div>
        ${routeTable}
        ${stopTable}
        <div class="report-section"><h3>Assumptions</h3><div class="report-grid">${assumptions.map(figureHtml).join('')}</div></div>
        ${Array.isArray(model.scenarioComparison) && model.scenarioComparison.length ? `<div class="report-section"><h3>Scenario Comparison: Baseline vs Saved Scenarios</h3>${(() => {
        const snapPeriod = model.scenarioBaselinePeriod || null;
        const curPeriod = model.meta && model.meta.period ? String(model.meta.period).split(' ')[0] : '';
        if (!snapPeriod) return '<div class="view-note">No saved Baseline snapshot yet — Baseline columns show — until a scenario is saved from Baseline.</div>';
        if (snapPeriod && curPeriod && String(snapPeriod) !== String(curPeriod)) return `<div class="view-note">Baseline snapshot covers period ${escapeHtml(snapPeriod)} (current: ${escapeHtml(curPeriod)}) — Baseline columns show the saved figures, deltas omitted.</div>`;
        return '';
    })()}${comparisonTableHtml(model.scenarioComparison)}</div>` : ''}
        <div class="report-foot">
            ${meta.generatedAt ? `Generated ${escapeHtml(meta.generatedAt)} · ` : ''}${meta.workspace ? `Workspace ${escapeHtml(meta.workspace)} · ` : ''}${meta.period ? `Period ${escapeHtml(meta.period)}` : ''}
            <br>Every figure above is the same function's output as the Answers tabs and the route panel: routeCapacityReport(),
            displayDeparture(), assessLoad() and getNetworkSummary(). No number is recalculated for this page, and the cost
            column is the same window.getRouteOperatingCost() seam the Answers table reads.
            Unmet is what this route's later departures could not absorb; the network's final rejected counts are in Diagnostics.
            ${model.baseline ? 'The small delta beside a figure is current minus the saved Baseline for the same period; a route whose current/proposed status differs omits it.' : ''}
        </div>`;
}

// The report is rendered from one model object, so a header click or a filter change repaints the
// same model: sorting never re-solves a window and never re-reads a figure.
let _lastReport = null;

function renderReport(model) {
    const host = document.getElementById('reportHost');
    if (!host) return;
    _lastReport = model;
    host.innerHTML = reportHtml(model);
    wireReportControls(host);
}

function wireReportControls(host) {
    host.querySelectorAll('.sort-btn[data-sort]').forEach((btn) => {
        const table = btn.closest('[data-report-table]');
        if (!table) return;
        btn.addEventListener('click', () => {
            reportTableSort(table.getAttribute('data-report-table'), btn.dataset.sort);
            if (_lastReport) renderReport(_lastReport);
        });
    });
    const hide = host.querySelector('#reportHideUnavailable');
    if (hide) {
        hide.addEventListener('change', () => {
            setReportHideUnavailable(hide.checked);
            if (_lastReport) renderReport(_lastReport);
        });
    }
    const limit = host.querySelector('#reportStopLimit');
    if (limit) {
        limit.addEventListener('change', () => {
            setReportStopLimit(limit.value);
            if (_lastReport) renderReport(_lastReport);
        });
    }
}

let _reportSeq = 0;

export async function buildReport({ force = false } = {}) {
    const seq = ++_reportSeq;
    const host = document.getElementById('reportHost');
    const metaEl = document.getElementById('reportMeta');
    if (!host) return;
    setBusyLabel('report', 'Building report');
    try {
        const data = await collectAnswerData({ force });
        if (seq !== _reportSeq) return;
        // The Stats filters are part of "the same numbers": a report printed with the visible
        // network's rows and the whole network's totals would be two networks in one page.
        const keptRoutes = filterStatsRoutes(data.routes).map(route => ({ ...route }));
        const keptRecords = filterStatsRecords(data.records, keptRoutes);
        const stops = data.ready ? aggregateStops(keptRecords) : [];
        const figures = reportFigures(data);
        const baseline = baselineForReport(data, figures, keptRoutes);
        if (keptRoutes.length !== data.routes.length) {
            figures.network.push(figure('Routes in view', keptRoutes.length.toLocaleString(), 'measured', statsFilterNote(data)));
        }
        const now = new Date();
        const _reportModel = {
            meta: {
                generatedAt: now.toLocaleString(),
                workspace: state.activeWorkspaceId ? String(state.activeWorkspaceId).slice(0, 12) : 'local',
                period: `${data.period.label} (${data.period.clock})`
            },
            network: figures.network,
            assumptions: figures.assumptions,
            routeRows: keptRoutes,
            stopRows: stops,
            baseline
        };
        addScenarioComparisonToReport(_reportModel, data.period.label);
        renderReport(_reportModel);
        renderStatsFilters(data);
        if (metaEl) {
            metaEl.innerHTML = `${escapeHtml(data.period.label)} (${escapeHtml(data.period.clock)}) · `
                + `${data.routeCount} route${data.routeCount === 1 ? '' : 's'}, ${data.stopCount.toLocaleString()} stop calls · `
                + `${escapeHtml(statsFilterNote(data))} · `
                + (baseline
                    ? `deltas are against the saved Baseline snapshot (${escapeHtml(new Date(baseline.capturedAt).toLocaleString())}); a route whose current/proposed status differs prints no delta.`
                    : 'prints the same numbers the Routes tab and the route panel show.');
        }
    } catch (e) {
        console.error('Report failed:', e);
        if (seq === _reportSeq) {
            _lastReport = null;
            host.innerHTML = `<div class="hint small">The report could not be built: ${escapeHtml(e?.message || e)}</div>`;
        }
    } finally {
        if (seq === _reportSeq) setBusyLabel('report', null);
    }
}

// ── Stats demand · the ladder's own order and its proposed-row filter ────────────
// The demand sub-view's tables are painted by diagnostics.js, which this file does not own, and they
// are rebuilt wholesale on every recompute. So the order and the filter are applied to the rows that
// module painted, on every repaint: no cell is recomputed, no second copy of a figure is kept, and
// every number on screen stays the one the ladder printed. Both are view state — nothing here is
// saved — and each table's order is its own, as everywhere else in this tab.
const DEMAND_SORT = { ratios: { key: null, dir: -1 }, routes: { key: null, dir: -1 } };
let _demandHideProposed = false;
const _demandLabels = { ratios: [], routes: [] };
const _demandCounts = { ratios: { shown: 0, hidden: 0, total: 0 }, routes: { shown: 0, hidden: 0, total: 0 } };
let _demandWired = false;

/** Read or set one demand table's order: 'routes' (the per-route ladder) or 'ratios' (the ratio
 *  table). The key is a column index. A new column starts descending; a second click reverses it. */
export function demandTableSort(which, key, dir) {
    const state = DEMAND_SORT[which];
    if (!state) return { key: null, dir: -1 };
    if (key === undefined) return { key: state.key, dir: state.dir };
    if (dir === 1 || dir === -1) {
        state.key = key;
        state.dir = dir;
    } else if (key === state.key) {
        state.dir = -state.dir;
    } else {
        state.key = key;
        state.dir = -1;
    }
    return { key: state.key, dir: state.dir };
}

/** Hide the ladder's 'proposed (design)' rows. OFF by default: a proposed route's coverage is
 *  exactly what the diagnostics are read for while a network is being designed, so the ladder shows
 *  it unless the planner asks it not to. The checkbox is still there for the case where the mix gets
 *  noisy; the note beside it says how many rows it removed, and why. diagnostics.js builds these
 *  rows, so this filter is where the ladder honours the choice without editing a module this file
 *  does not own. */
export function demandHideProposed() {
    return _demandHideProposed;
}

export function setDemandHideProposed(flag) {
    _demandHideProposed = flag !== false;
    return _demandHideProposed;
}

function demandPanel() {
    if (typeof document === 'undefined') return null;
    return document.querySelector('#tabPanel-stats .subview-panel[data-subview="demand"]');
}

function demandTableKind(table) {
    return table.classList.contains('diag-route-table') ? 'routes' : 'ratios';
}

function demandOrderNote(kind) {
    const state = DEMAND_SORT[kind];
    if (state.key === null) return 'the model\'s own order';
    const label = _demandLabels[kind][state.key] || ('column ' + (state.key + 1));
    return 'the ' + label + ' column, ' + (state.dir === -1 ? 'descending' : 'ascending');
}

function demandTableNote() {
    const routes = _demandCounts.routes;
    const ratios = _demandCounts.ratios;
    if (!routes.total && !ratios.total) {
        return 'The ladder has not been built yet: its rows appear when Demand diagnostics finishes computing.';
    }
    const parts = [];
    const orders = [];
    if (routes.total) {
        parts.push('per-route ladder: ' + routes.shown + ' of ' + routes.total + ' rows shown'
            + (routes.hidden
                ? ', ' + routes.hidden + ' proposed (design) row' + (routes.hidden === 1 ? '' : 's')
                    + ' hidden by the filter above (category === \'proposed\')'
                : ''));
        orders.push('ladder ' + demandOrderNote('routes'));
    }
    if (ratios.total) {
        parts.push('ratio table: ' + ratios.total + ' rows, none hidden');
        orders.push('ratios ' + demandOrderNote('ratios'));
    }
    if (orders.length) {
        parts.push('order: ' + orders.join(', ') + '; a header click sorts by that column and a second click reverses it');
    }
    if (routes.total) {
        // The ladder's Σ row is computed by diagnostics.js over every route, so a filter here can hide
        // rows from it without changing it. Say so rather than let the reader assume it moved.
        parts.push('the Σ row is the model\'s own and is not summed from the rows on screen, so it still covers every route, hidden ones included');
    }
    return parts.join(' · ') + '.';
}

function paintDemandTableStatus() {
    if (typeof document === 'undefined') return;
    const status = document.getElementById('demandTableStatus');
    if (status) status.textContent = demandTableNote();
}

/** Apply this side's order and filter to the rows diagnostics.js painted. Idempotent, so the
 *  observer below can call it as often as the ladder repaints. */
function applyDemandTableOrder() {
    const panel = demandPanel();
    if (!panel) return;
    panel.querySelectorAll('table.diag-table').forEach((table) => {
        const kind = demandTableKind(table);
        const state = DEMAND_SORT[kind];
        const head = table.tHead && table.tHead.rows[0] ? [...table.tHead.rows[0].cells] : [];
        const body = table.tBodies && table.tBodies[0] ? [...table.tBodies[0].rows] : [];
        _demandLabels[kind] = head.map((th) => (th.textContent || '').trim());
        head.forEach((th, index) => {
            // A column whose cells print no number is not a sortable column: the affordance would be
            // a promise the click cannot keep, so it is not made.
            const sortable = body.some((row) => (row.cells[index] ? cellSortValue(row.cells[index].textContent) !== null : false));
            if (!sortable) {
                th.classList.remove('demand-sortable', 'is-sorted');
                th.removeAttribute('aria-sort');
                return;
            }
            const active = state.key === index;
            th.classList.add('demand-sortable');
            th.classList.toggle('is-sorted', active);
            // aria-sort on the th is the ARIA columnheader pattern the stops table uses, so the order
            // is announced and not only drawn.
            th.setAttribute('aria-sort', active ? (state.dir === -1 ? 'descending' : 'ascending') : 'none');
        });
        if (state.key !== null && state.key < head.length) {
            const items = body.map((row, index) => ({ row, index }));
            const ordered = orderStatsRows(items,
                (item) => (item.row.cells[state.key] ? cellSortValue(item.row.cells[state.key].textContent) : null),
                state.dir, (a, b) => a.index - b.index);
            for (const item of ordered) table.tBodies[0].appendChild(item.row);
        }
        let hidden = 0;
        body.forEach((row) => {
            const type = kind === 'routes' && row.cells[2] ? String(row.cells[2].textContent).trim() : '';
            const hide = _demandHideProposed && type === 'proposed (design)';
            row.classList.toggle('is-filtered', hide);
            if (hide) hidden++;
        });
        _demandCounts[kind] = { shown: body.length - hidden, hidden, total: body.length };
    });
    paintDemandTableStatus();
}

function ensureDemandControls(panel) {
    if (!panel || typeof document === 'undefined' || document.getElementById('demandTableBar')) return;
    const bar = document.createElement('div');
    bar.id = 'demandTableBar';
    bar.className = 'stats-filters';
    bar.innerHTML = '<label class="stats-filter-check"><input type="checkbox" id="demandHideProposed"'
        + (_demandHideProposed ? ' checked' : '')
        + '> <span>Hide <b>PROPOSED</b> rows in the per-route ladder</span></label>'
        + '<span id="demandTableStatus" class="hint small"></span>';
    // Inside the ladder's own card and directly above the two tables, so the control reads as theirs.
    const card = panel.querySelector('#diagnosticsModal') || panel;
    const anchor = card.querySelector('#diagNetwork');
    if (anchor) card.insertBefore(bar, anchor);
    else card.appendChild(bar);
}

function onDemandTableClick(event) {
    const target = event.target;
    const th = target && typeof target.closest === 'function' ? target.closest('th') : null;
    if (!th || !th.classList.contains('demand-sortable')) return;
    const table = th.closest('table.diag-table');
    if (!table) return;
    const index = Array.prototype.indexOf.call(th.parentElement.children, th);
    if (index < 0) return;
    demandTableSort(demandTableKind(table), index);
    applyDemandTableOrder();
}

function wireDemandTables() {
    const panel = demandPanel();
    if (!panel) return;
    ensureDemandControls(panel);
    if (!_demandWired) {
        _demandWired = true;
        panel.addEventListener('click', onDemandTableClick);
        const hide = document.getElementById('demandHideProposed');
        if (hide) {
            hide.addEventListener('change', () => {
                setDemandHideProposed(hide.checked);
                applyDemandTableOrder();
            });
        }
        // childList on the two hosts only: the ladder replaces their contents wholesale, and the rows
        // this side reorders live deeper, so the observer cannot see its own work and cannot loop.
        if (typeof MutationObserver === 'function') {
            ['diagNetwork', 'diagRoutes'].forEach((id) => {
                const host = document.getElementById(id);
                if (host) new MutationObserver(() => applyDemandTableOrder()).observe(host, { childList: true });
            });
        }
    }
    applyDemandTableOrder();
}

// ── Wiring ──────────────────────────────────────────────────────────────────────
// One shell, seven tabs. State kept here is deliberately tiny: which tab/view is showing, each
// table's own order and filter, and a sequence number that stops an out-of-date solve from painting
// over a newer one.
let _activeTab = 'map';
const _subviews = { ...SUBVIEW_DEFAULTS };
let _animationPanel = null;
let _answerSeq = 0;
let _refreshTimer = null;
let _diagnosticsOpened = false;

function currentSubview(tab = _activeTab) {
    return SUBVIEWS[tab] ? _subviews[tab] : '';
}

// Which tabs read the collectors. Calibration only needs them for "Observed loads": opening the
// model calibration inputs must not pay for a whole-network solve nobody asked for.
function tabNeedsData(tab, subview) {
    if (tab === 'routes' || tab === 'stops' || tab === 'stats') return true;
    return (tab === 'calibration' && subview === 'loads') || (tab === 'vehicles' && subview === 'fleet');
}

// Places reads the model directly instead of the answer collectors: its rows are place clusters, not
// route or stop-call rows, and the four modules behind them (places.js, placesLayer.js, demandzones.js,
// demandwiring.js) must stay dynamic so a shell-only page never loads them. It is dispatched from the
// same place as every other tab, so one caller still decides what is on screen.

// ── The Segment sub-view paints from the ACTIVE ROUTE, on demand ────────────────
// #segmentsTable is render.js's table: recalculateModel() is the ONE renderer of both segment lists
// and it already reads state.activeOperatorName/activeRouteName when it paints. What was missing is a
// paint on the paths that change the active route or deliver the figures for it — the view kept
// whatever the last unrelated repaint had left, i.e. the previous route's links. There is no new state
// here to keep in step: the drawer is asked to draw, and it reads the active route while drawing.
export function repaintSegmentLoadView() {
    if (typeof window === 'undefined') return false;
    const paint = window.recalculateModel;
    if (typeof paint !== 'function') return false;
    try {
        paint();
        return true;
    } catch (e) {
        console.error('The segment load view could not be repainted:', e);
        return false;
    }
}

function renderActiveData(data, force) {
    const view = currentSubview();
    if (_activeTab === 'routes') {
        renderRouteTable(data);
        if (view === 'segment') repaintSegmentLoadView();
        return;
    }
    if (_activeTab === 'stops') {
        if (view === 'schedules') renderStopSchedules(data);
        else renderStopAnswers(data);
        return;
    }
    if (_activeTab === 'stats') {
        if (view === 'pivot') { renderStatsFilters(data); buildPivot(force); }
        else if (view === 'report') buildReport({ force });
        else if (view === 'demand') { renderStatsFilters(data); renderObservedVsPredicted(data); }
        else if (view === 'charts') _ensureChartSelectors(data);
        return;
    }
    if (_activeTab === 'calibration' && view === 'loads') renderObservedVsPredicted(data);
    if (_activeTab === 'vehicles' && view === 'fleet') renderVehicleTable(data);
}

function ensureTabData(force = false) {
    if (typeof document === 'undefined') return;
    if (_activeTab === 'places') { ensurePlacesData(); return; }
    if (!tabNeedsData(_activeTab, currentSubview())) return;
    const seq = ++_answerSeq;
    setBusyLabel('tabs', 'Computing figures');
    collectAnswerData({ force })
        .then((data) => {
            if (seq !== _answerSeq) return;
            renderActiveData(data, force);
            renderAnswersPeriodButtons();
            renderAnswersPeriodNote();
        })
        .catch((e) => {
            console.error('The tab view failed to build:', e);
            if (seq !== _answerSeq) return;
            const host = document.getElementById('routeTableHost') || document.getElementById('stopTableHost');
            if (host) host.innerHTML = `<div class="hint small">These figures could not be computed: ${escapeHtml(e?.message || e)}</div>`;
        })
        .finally(() => {
            if (seq === _answerSeq) setBusyLabel('tabs', null);
        });
}

function openDiagnosticsOnce() {
    // The ladder is computed by diagnostics.js, which owns it. It fills its own ids wherever the
    // markup sits, and recompute stays available in the view for later refreshes.
    if (_diagnosticsOpened) return;
    _diagnosticsOpened = true;
    try { window.openDiagnosticsModal?.(); } catch (e) { console.error('Diagnostics could not open:', e); }
}

// ── v19 · the route each Routes sub-view is looking at ──────────────────────────
// The owner's report (2026-02-20): switching between Capacity / Segment / Service / Shifts forced a
// fresh route pick every time. The fix is per-sub-view MEMORY, not a second active route: the shell
// keeps ONE `state.activeRouteName` (the map's selection), and each sub-view may hold its own choice
// in `state.activeRouteBySubview`. A sub-view with no choice FOLLOWS the map, so nothing about the old
// behaviour is lost for a planner who never picks one — and there is still exactly one active route,
// which is what keeps the capacity panel, the editors and the map from disagreeing.
const ROUTE_SUBVIEWS = ['capacity', 'segment', 'service', 'shifts'];

function rememberSubviewRoute(subview, value) {
    if (!ROUTE_SUBVIEWS.includes(subview)) return;
    const current = (state.activeRouteBySubview && typeof state.activeRouteBySubview === 'object'
        && !Array.isArray(state.activeRouteBySubview)) ? { ...state.activeRouteBySubview } : {};
    if (value) current[subview] = value;
    else delete current[subview];
    state.activeRouteBySubview = current;
}

/** The remembered `op||route` for a sub-view, or '' when that view follows the map. */
function subviewRouteChoice(subview) {
    const map = state.activeRouteBySubview;
    const value = (map && typeof map === 'object' && !Array.isArray(map)) ? map[subview] : null;
    if (typeof value !== 'string') return '';
    const parts = value.split('||');
    return (parts.length === 2 && state.operators?.[parts[0]]?.routes?.[parts[1]]) ? value : '';
}

/** Put a sub-view's remembered route in force, if it is not already the active one. */
function applySubviewRoute(subview) {
    const choice = subviewRouteChoice(subview);
    if (!choice) return;
    const [op, rte] = choice.split('||');
    if (state.activeOperatorName === op && state.activeRouteName === rte) return;
    try {
        if (typeof window !== 'undefined' && typeof window.selectRoute === 'function') window.selectRoute(op, rte);
        else { state.activeOperatorName = op; state.activeRouteName = rte; }
    } catch (e) { console.error('Restoring the sub-view route failed:', e); }
}

/** Repaint the selector for whichever sub-view is showing. Safe on any tab and any page. */
let _routeBarSig = '';

export function renderSubviewRouteBar() {
    const select = document.getElementById('routesSubviewRoute');
    if (!select) return;
    const subview = _activeTab === 'routes' ? currentSubview() : _subviews.routes;
    const options = [];
    const operators = (state.operators && typeof state.operators === 'object') ? state.operators : {};
    for (const opKey of Object.keys(operators)) {
        const routes = operators[opKey] && operators[opKey].routes;
        if (!routes || typeof routes !== 'object') continue;
        const names = Object.keys(routes).sort((a, b) => a.localeCompare(b));
        if (!names.length) continue;
        options.push(`<optgroup label="${escapeHtml(opKey)}">`);
        for (const routeKey of names) {
            options.push(`<option value="${escapeHtml(`${opKey}||${routeKey}`)}">${escapeHtml(routeKey)}</option>`);
        }
        options.push('</optgroup>');
    }
    const remembered = subviewRouteChoice(subview);
    const active = (state.activeOperatorName && state.activeRouteName)
        ? `${state.activeOperatorName}||${state.activeRouteName}` : '';
    const wanted = remembered || active;
    // This runs from scheduleRefresh, i.e. on every model edit. Rebuilding the <select> while the
    // planner has its list open would close it under their cursor, so the DOM is only touched when
    // the answer actually changed.
    const sig = [subview, wanted, options.join('')].join('\u0000');
    if (sig === _routeBarSig) return subview;
    _routeBarSig = sig;
    const note = document.getElementById('routesSubviewRouteNote');
    if (!options.length) {
        select.innerHTML = '<option value="">no routes in this workspace</option>';
        select.disabled = true;
        if (note) note.textContent = 'Add a route to choose one.';
        return subview;
    }
    select.disabled = false;
    select.innerHTML = options.join('');
    if (wanted) select.value = wanted;
    if (note) {
        note.textContent = remembered
            ? 'this view remembers its own route, and the map follows it while you are here'
            : 'following the map’s active route — choosing one pins it to this view';
    }
    return subview;
}

function onSubviewRoutePicked(value) {
    const subview = _activeTab === 'routes' ? currentSubview() : _subviews.routes;
    rememberSubviewRoute(subview, value);
    const [op, rte] = String(value || '').split('||');
    if (op && rte) {
        try {
            if (typeof window !== 'undefined' && typeof window.selectRoute === 'function') window.selectRoute(op, rte);
            else { state.activeOperatorName = op; state.activeRouteName = rte; }
        } catch (e) { console.error('Selecting the sub-view route failed:', e); }
    }
    renderSubviewRouteBar();
    syncActiveEditors('routes', subview);
    ensureTabData(false);
}
// ui.js calls this at the end of updateUI(): a model edit that repaints the map must also repaint
// the view the planner is looking at. Debounced, and only for the active tab, so a drag on the map
// does not pay for a report nobody opened.
function scheduleRefresh() {
    if (_refreshTimer) clearTimeout(_refreshTimer);
    _refreshTimer = setTimeout(() => {
        _refreshTimer = null;
        // v19: the selector and the two saved figures are repainted with the view, so a workspace
        // switch or a route rename cannot leave a stale choice or a stale rate on screen.
        renderSubviewRouteBar();
        // A hosted editor that carries the route selection follows the active route as well: an
        // editor still describing the previous route is the same "two selections" bug as a selector
        // that ignores the active one. Idempotent — nothing happens while the route is unchanged.
        syncActiveEditors(_activeTab, currentSubview());
        refreshCostAssumptions();
        // The daily/window rider figure lives in the shell, not in a tab, so it must follow the
        // same edit as the panel. It read 0 at boot (the summary was taken before the demand
        // matrix existed) and stayed there until the planner switched windows.
        try { window.refreshPeriodNote?.(); } catch (e) { console.warn('Period note refresh failed:', e); }
        if (_activeTab === 'map') _animationPanel?.refresh?.();
        else ensureTabData(true);
    }, 150);
}

function activateTab(id, subview = null) {
    // A hidden tab is not a door: a non-owner asking for it lands on the Map, so the
    // role controls cannot be reached by calling the tab directly either.
    if (id === 'roles' && !rolesTabAllowed()) id = 'map';
    if (id === 'history' && !historyTabAllowed()) id = 'map';
    _activeTab = applyTab(document, id);
    if (SUBVIEWS[_activeTab]) {
        const wanted = subview && SUBVIEWS[_activeTab].includes(subview) ? subview : _subviews[_activeTab];
        _subviews[_activeTab] = applySubview(document, _activeTab, wanted);
        // v19: a Routes sub-view that remembers its own route puts it back in force on entry.
        if (_activeTab === 'routes') applySubviewRoute(_subviews[_activeTab]);
    }
    if (_activeTab === 'map') {
        // Pure safety: the map kept its size the whole time (visibility, not display), but Leaflet
        // should be told about a container it has never drawn into if a browser skipped layout.
        try { window.ufaMap?.invalidateSize({ pan: false }); } catch (e) { /* no map on this page */ }
        _animationPanel?.refresh?.();
    }
    if (_activeTab === 'calibration') {
        // The two former calibration modals did per-open work (reload the sliders, start ridership
        // previews from the committed b0). app.js still owns that; this is the hook it listens on.
        try { window.onCalibrationView?.(currentSubview()); } catch (e) { console.error('Calibration view hook failed:', e); }
    }
    if (_activeTab === 'stats' && currentSubview() === 'demand') openDiagnosticsOnce();

    if (_activeTab === 'roles') { try { window.renderRolesUsers?.(); } catch (e) { console.error(e); } }
    if (_activeTab === 'schemes') {
        import('./schemesTab.js')
            .then((m) => { m.mountSchemesTab?.(); })
            .catch((e) => console.error('Schemes view failed:', e));
    }
    if (_activeTab === 'history') renderHistoryUI();
    ensureTabData(false);
    syncActiveEditors(_activeTab, currentSubview());
    return _activeTab;
}

function switchSubview(group, id) {
    if (!SUBVIEWS[group]) return;
    _subviews[group] = applySubview(document, group, id);
    if (_activeTab !== group) { activateTab(group); return; }
    // v19: switching sub-tabs restores that sub-view's own route instead of resetting the pick.
    if (group === 'routes') applySubviewRoute(_subviews[group]);
    if (group === 'calibration') {
        try { window.onCalibrationView?.(_subviews[group]); } catch (e) { console.error('Calibration view hook failed:', e); }
    }
    if (group === 'stats' && _subviews[group] === 'demand') openDiagnosticsOnce();
    ensureTabData(false);
    syncActiveEditors(group, _subviews[group]);
}

function refreshStatsView() {
    const data = _dataSource && _dataSource.value;
    if (data) renderStatsFilters(data);
    if (_activeTab === 'stats') ensureTabData(false);
}

// The same period control is painted into every tab that shows per-window figures, so a planner never
// has to leave the table they are reading to change the window. One handler, several hosts: there is
// still exactly one state.period.
const PERIOD_BUTTON_HOSTS = ['answersPeriodButtons', 'placesPeriodButtons'];
const PERIOD_NOTE_HOSTS = ['answersPeriodNote', 'placesPeriodNote'];

function renderAnswersPeriodButtons() {
    const active = state.period || 'daily';
    const html = periodChoices().map((period) => {
        const on = period.id === active;
        return `<button class="mini-btn${on ? ' active' : ''}" data-period="${escapeHtml(period.id)}" title="${escapeHtml(period.label)}">${escapeHtml(period.emoji || '')} ${escapeHtml(period.label)}</button>`;
    }).join(' ');
    for (const id of PERIOD_BUTTON_HOSTS) {
        const host = document.getElementById(id);
        if (!host) continue;
        host.innerHTML = html;
        host.querySelectorAll('[data-period]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                if (btn.dataset.period === (state.period || 'daily')) return;
                if (typeof window.choosePeriod === 'function') {
                    await window.choosePeriod(btn.dataset.period);
                }
                renderAnswersPeriodButtons();
                ensureTabData(true);
            });
        });
    }
}

function renderAnswersPeriodNote() {
    const info = activePeriodInfo();
    // A period is a solve, not a filter: the Places tab prints the window's own per-place trade, and
    // the coverage columns deliberately do not move with it (they are geometry, not demand).
    const html = `${escapeHtml(info.label)} · ${escapeHtml(info.clock)} — a period is its own solve, not a filter.`;
    for (const id of PERIOD_NOTE_HOSTS) {
        const el = document.getElementById(id);
        if (el) el.innerHTML = html;
    }
}

// ── Generic CSV export for any table ─────────────────────────────────────────
// Injects a small "📊 CSV" button into the corner of every scrollable table container,
// so the export is available wherever a table is shown (routes, stops, vehicles, pivot,
// report, duties runs, …) without each view having to wire its own button.
function tableToCsv(table) {
    if (!table) return '';
    const rows = [];
    table.querySelectorAll('tr').forEach((tr) => {
        const cells = tr.querySelectorAll('th, td');
        if (!cells.length) return;
        const vals = Array.from(cells).map((c) => {
            let t = (c.textContent || '').replace(/\s+/g, ' ').trim();
            if (/[",\n]/.test(t)) t = '"' + t.replace(/"/g, '""') + '"';
            return t;
        });
        rows.push(vals.join(','));
    });
    return rows.join('\n') + '\n';
}

function canExportCsv() {
    // CSV export is gated by per-workspace access: a read-only viewer (including
    // an anonymous/guest session) cannot export; owner, editor and overwatch can.
    if (!state || state.isViewingShared) return false;
    return canEditRole(state.currentUserRole);
}

function downloadCsv(csv, filename) {
    if (!csv || !csv.trim()) return false;
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
}

function tableExportName(table) {
    if (!table) return 'table';
    let raw = table.getAttribute('data-report-table') || table.id || '';
    if (!raw) {
        // Use the first class that is not a generic layout class.
        const generic = /^(answers-table|block-table|report-table|matrix-table|pivot-table|diag-table|dep-table|capacity-table)$/i;
        const cls = Array.from(table.classList || []).find((c) => c && !generic.test(c));
        if (cls) raw = cls;
    }
    if (!raw) {
        const section = table.closest('section, .report-section, .tab-panel, .panel, .modal, .editor');
        const heading = section ? section.querySelector('h1, h2, h3, h4, .section-title') : null;
        if (heading) raw = heading.textContent;
    }
    if (!raw) {
        // Walk up to the nearest preceding heading.
        let el = table.parentElement;
        while (el && el !== document.body && !raw) {
            let prev = el.previousElementSibling;
            while (prev && !raw) {
                if (/^H[1-6]$/.test(prev.tagName)) raw = prev.textContent;
                prev = prev.previousElementSibling;
            }
            el = el.parentElement;
        }
    }
    let name = String(raw || '').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');
    if (!name) name = 'table';
    if (name.length > 48) name = name.slice(0, 48).replace(/_+$/g, '');
    return name || 'table';
}

function injectTableCsvButtons(root) {
    if (typeof document === 'undefined') return;
    if (!canExportCsv()) {
        // Remove any buttons injected earlier if the role no longer allows export.
        document.querySelectorAll('.csv-export-btn').forEach((b) => b.remove());
        return;
    }
    const scope = root || document;
    // Collect candidate containers: scroll wrappers plus the direct parent of every table,
    // so duties/modals/editors get a button too.
    const set = new Set();
    scope.querySelectorAll('.answers-scroll, .pivot-scroll').forEach((c) => set.add(c));
    scope.querySelectorAll('table').forEach((t) => {
        const p = t.parentElement;
        if (p && p !== document.body && !p.closest('table')) set.add(p);
    });
    set.forEach((c) => {
        if (c.querySelector('.csv-export-btn')) return;
        const table = c.querySelector('table');
        if (!table) return;
        if (getComputedStyle(c).position === 'static') c.style.position = 'relative';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'csv-export-btn mini-btn';
        btn.textContent = '📊 CSV';
        btn.style.cssText = 'position:absolute; top:4px; right:6px; z-index:5; font-size:11px; padding:2px 6px; line-height:1;';
        c.appendChild(btn);
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const t = c.querySelector('table');
            const csv = tableToCsv(t);
            if (!downloadCsv(csv, tableExportName(t) + '_' + new Date().toISOString().slice(0, 10) + '.csv')) return;
            const orig = btn.textContent;
            btn.textContent = '✓';
            setTimeout(() => { btn.textContent = orig; }, 1500);
        });
    });
}

let _tableCsvObserver = null;
function initTableCsvExport() {
    if (typeof document === 'undefined') return;
    injectTableCsvButtons(document);
    if (_tableCsvObserver || typeof MutationObserver !== 'function') return;
    let pending = false;
    _tableCsvObserver = new MutationObserver(() => {
        if (pending) return;
        pending = true;
        setTimeout(() => { pending = false; injectTableCsvButtons(document); }, 50);
    });
    _tableCsvObserver.observe(document.body, { childList: true, subtree: true });
}

export function initTabs() {
    if (typeof document === 'undefined') return;

    document.querySelectorAll('.tab-btn').forEach((btn) => {
        btn.addEventListener('click', () => activateTab(btn.dataset.tab));
    });
    // The owner check is in refreshRolesTab(): until a session resolves, the tab is
    // hidden (index.html ships it hidden), so a viewer never sees it flash.
    refreshRolesTab();
    refreshHistoryTab();
    window.refreshHistoryTab = refreshHistoryTab;
    window.renderHistoryUI = renderHistoryUI;
    window.restoreHistory = restoreHistory;
    // Navigation is ONE surface: the tab bar above, and each tab's own sub-view nav below. The sidebar
    // no longer carries a second set of tab buttons, so there is no [data-tab-target] wiring here; a
    // tab's view is chosen by its sub-view button, never by a sidebar shortcut.

    // Sub-views are scoped by group: three tabs carry their own nav, and an unscoped handler would
    // switch a visible panel in one tab while the planner clicks a button in another.
    document.querySelectorAll('[data-subview-group]').forEach((group) => {
        const name = group.dataset.subviewGroup;
        group.querySelectorAll('.subview-btn').forEach((btn) => {
            btn.addEventListener('click', () => switchSubview(name, btn.dataset.subview));
        });
    });

    document.getElementById('scenarioComparisonDownload')?.addEventListener('click', () => {
        if (!canExportCsv()) {
            if (typeof window.showModeToast === 'function') window.showModeToast('CSV export requires a signed-in account.');
            else alert('CSV export requires a signed-in account.');
            return;
        }
        const btn = document.getElementById('scenarioComparisonDownload');
        const rows = _lastReport && Array.isArray(_lastReport.scenarioComparison) ? _lastReport.scenarioComparison : [];
        if (!rows.length) {
            if (typeof window.showModeToast === 'function') window.showModeToast('No comparison data to export yet.');
            else alert('No comparison data to export yet.');
            return;
        }
        const csv = (_lastReport && _lastReport.scenarioComparisonCsv) || scenarioComparisonCsv(rows);
        downloadCsv(csv, `scenario_comparison_${new Date().toISOString().slice(0, 10)}.csv`);
        const orig = btn ? btn.textContent : '';
        if (btn) btn.textContent = '✓ Downloaded';
        setTimeout(() => { if (btn) btn.textContent = orig || '📊 CSV'; }, 2000);
        if (typeof window.showModeToast === 'function') window.showModeToast('Scenario comparison CSV downloaded.');
    });

    document.getElementById('reportPrintBtn')?.addEventListener('click', () => {
        if (typeof window.print === 'function') window.print();
    });

    // Charts are built only when a request button is clicked. No auto-build.


    // Generic CSV export for any table: inject a small button into the corner of every
    // scrollable table container, so the export is available wherever a table is shown.
    window.canExportCsv = canExportCsv;
    window.refreshTableCsvExport = () => injectTableCsvButtons(document);
    initTableCsvExport();

    const measureSel = document.getElementById('pivotMeasure');
    if (measureSel) {
        measureSel.innerHTML = Object.keys(PIVOT_MEASURES)
            .map((key) => `<option value="${key}"${key === _pivot.measure ? ' selected' : ''}>${escapeHtml(PIVOT_MEASURES[key].label)}</option>`)
            .join('');
        measureSel.addEventListener('change', () => {
            _pivot.measure = PIVOT_MEASURES[measureSel.value] ? measureSel.value : 'boardings';
            syncPivotDims();
            buildPivot(false);
        });
    }
    ['pivotRows', 'pivotCols'].forEach((id) => {
        document.getElementById(id)?.addEventListener('change', (e) => {
            if (id === 'pivotRows') _pivot.rows = e.target.value;
            else _pivot.cols = e.target.value;
            buildPivot(false);
        });
    });
    document.getElementById('pivotBuildBtn')?.addEventListener('click', () => buildPivot(true));

    // Stats filters. Both controls write the one filter object and repaint from the cached rows;
    // neither changes a model number, which is why nothing here calls saveState().
    document.getElementById('statsFilterOperator')?.addEventListener('change', (e) => {
        setStatsFilters({ operator: e.target.value });
        refreshStatsView();
    });
    document.getElementById('statsHideProposed')?.addEventListener('change', (e) => {
        setStatsFilters({ hideProposed: e.target.checked });
        refreshStatsView();
    });

    // The demand ladder's order and its proposed-row filter are this side's, applied to the rows
    // diagnostics.js paints (see "Stats demand" above). Wired once; a page without the panel
    // (the harness, the departures page) simply does nothing here.
    wireDemandTables();

    syncPivotDims();
    renderAnswersPeriodButtons();
    renderAnswersPeriodNote();
    const cached = _dataSource && _dataSource.value;
    if (cached) renderStatsFilters(cached);

    // 2.4.4 + v18 + v19: the cost seam, the per-route price (edited in the Routes table) and the
    // FALLBACK pair. Both are workspace data now: `state.routePricing` wins per route, the fallback
    // covers every route without its own figures, and a route with neither stays [not priced]. The
    // inputs write through on every keystroke (debounced save) and are re-read from state on hydrate,
    // so a figure somebody typed survives a reload — which is exactly what "not saved" used to say it
    // would not.
    installCostSeam();
    refreshCostAssumptions();
    for (const id of ['costPerVehicleKm', 'farePerPassenger']) {
        const input = document.getElementById(id);
        input?.addEventListener('input', () => {
            setCostAssumptions({ [id]: input.value });
        });
    }

    // v19: one selector, one remembered choice per Routes sub-view. A page without the control (the
    // harness, the departures page) simply has no listener; nothing else depends on it.
    document.getElementById('routesSubviewRoute')?.addEventListener('change', (e) => {
        onSubviewRoutePicked(e.target.value);
    });

    // The playback card sweeps the ACTIVE PERIOD's window (state.period). Choosing a period re-solves
    // and repaints the map but never goes through updateUI(), so the shell's refresh hook would not
    // run and the card would keep the window of the previous period — the one control that chooses
    // the window would be the one the surface ignored. A click is the same event ui.js reports after
    // a model edit, so it takes the same debounced path (one refresh, no second window state).
    document.getElementById('periodButtons')?.addEventListener('click', () => {
        if (typeof window.refreshTabViews === 'function') window.refreshTabViews();
    });

    // 2.4.6 / 2.4.7: the day animation, and the ONE playback surface. It draws on ONE canvas overlay
    // appended to the map container that already exists; it never creates a second Leaflet instance.
    // The surface starts at the app's current minute (simulationClock's, not a copy) and ADOPTS the
    // bus controls that used to sit in the sidebar — same element, same listeners, one card.
    // A page without the host (the harness) mounts nothing, and a mount failure must not take the
    // shell down with it.
    const animHost = document.getElementById('animationPanelHost');
    if (animHost && window.ufaMap) {
        try {
            _animationPanel = mountAnimationPanel(animHost, {
                map: window.ufaMap,
                minute: simulationMinute(),
                busControls: document.getElementById('simulationPanel')
            });
        } catch (e) { console.warn('[2.4.6] animation panel did not mount:', e); }
    }

    // Paint the shell in its default state. The data tabs stay lazy until opened, so loading the
    // map never pays for a solve nobody asked for.
    applyTab(document, _activeTab);
    for (const tab of Object.keys(SUBVIEWS)) applySubview(document, tab, _subviews[tab]);
    renderSubviewRouteBar();

    // The seam ui.js calls. Kept on window so ui.js needs no import from this module.
    window.refreshTabViews = scheduleRefresh;

    // Console affordances for a one-line check on a real workspace:
    //   getAnswerData().then(d => d.routes[0])
    //   getPlaceRows().then(d => d.rows[0])       — the Places table's own row objects
    //   getRoutePricing('Operator 1', '39')      — null means unpriced, never 0
    window.getAnswerData = () => collectAnswerData({ force: true });
    window.activateTab = activateTab;
    window.buildReport = buildReport;
    window.getStatsFilters = getStatsFilters;
    window.setStatsFilters = setStatsFilters;
    window.getRoutePricing = getRoutePricing;
    window.setRoutePricing = setRoutePricing;
    window.routePricingKey = routePricingKey;
    // 2.4.4: the same read-out, on demand, for the console.
    window.getObservedVsPredicted = () => collectAnswerData({ force: false }).then((d) => observedVsPredicted(d));
    // Places: the rows behind the table, including the reasons an em dash is showing.
    window.getPlaceRows = () => buildPlaceRows();
}


// Wave 13: History — who changed what, and restore an earlier save.
//
// Entries live in state.workspaceHistory, newest first, at most 50. Each entry
// is {seq, timestamp, mode, envelopeSha, envelope}; `envelope` is the full
// single-document storage string, or null when the snapshot was too large to
// keep a full copy (chunked workspaces) — those entries still list, but Restore
// says so instead of pretending.
export function renderHistoryUI() {
    if (typeof document === 'undefined') return;
    const host = document.getElementById('historyHost');
    if (!host) return;
    host.innerHTML = '';
    const entries = [...(state.workspaceHistory || [])]
        .sort((a, b) => ((b.timestamp || 0) - (a.timestamp || 0)) || ((b.seq || 0) - (a.seq || 0)))
        .slice(0, 50);
    if (!entries.length) {
        const note = document.createElement('div');
        note.className = 'view-note';
        note.textContent = 'No history yet. Save the workspace to start recording versions.';
        host.appendChild(note);
        return;
    }
    const legend = document.createElement('div');
    legend.className = 'view-note small';
    legend.textContent = 'Recent actions:';
    host.appendChild(legend);
    const list = document.createElement('div');
    for (const entry of entries) {
        const row = document.createElement('div');
        row.className = 'history-entry';
        row.dataset.seq = entry.seq;
        const when = entry.timestamp ? new Date(entry.timestamp).toLocaleString() : 'unknown time';
        const label = historyEntryLabel(entry);
        const meta = document.createElement('div');
        meta.className = 'history-meta';
        meta.textContent = `${when} - ${label}`;
        const btn = document.createElement('button');
        btn.className = 'action-btn secondary';
        btn.textContent = 'Details';
        btn.title = 'Show details of this action';
        btn.addEventListener('click', () => showHistoryDetails(entry, label, when));
        row.appendChild(meta);
        row.appendChild(btn);
        if (entry.envelope) {
            const restoreBtn = document.createElement('button');
            restoreBtn.className = 'action-btn secondary';
            restoreBtn.textContent = 'Restore';
            restoreBtn.title = 'Restore the workspace to this save';
            restoreBtn.addEventListener('click', async () => {
                if (!confirm(`Restore the workspace to the save at ${when}? Current work will be replaced.`)) return;
                try { await restoreHistory(entry.seq, entry.timestamp); }
                catch (e) { alert(e && e.message ? e.message : String(e)); }
            });
            row.appendChild(restoreBtn);
        }
        list.appendChild(row);
    }
    host.appendChild(list);
}

function historyEntryLabel(entry) {
    const stop = entry.stopName || entry.stopId || 'a stop';
    const route = entry.routeKey || 'a route';
    switch (entry.id) {
        case 'stop_add': return `Added stop ${stop}`;
        case 'stop_add_to_route': return `Added stop ${stop} to route ${route}`;
        case 'stop_remove': return `Deleted stop ${stop}` + (entry.routeKey ? ` (was on route ${route})` : '');
        case 'stop_remove_from_route': return `Removed stop ${stop} from route ${route}`;
        case 'stop_rename': return `Renamed stop ${entry.stopId || 'a stop'} from "${entry.oldName || ''}" to "${entry.newName || ''}"`;
        case 'route_create': return `Created route ${route}` + (entry.operator ? ` (${entry.operator})` : '');
        case 'route_fork': return `Copied route ${entry.fromRoute || 'a route'} to ${route}`;
        case 'route_delete': return `Deleted route ${route}`;
        case 'route_clear_stops': return `Cleared all stops from route ${route}`;
        case 'operator_create': return `Created operator ${entry.operator || 'new operator'}`;
        case 'operator_delete': return `Deleted operator ${entry.operator || 'an operator'}`;
        case 'save': return 'Saved workspace';
        default:
            // Old save entries have no action id, only a time and a save code.
            // Show them as a plain save. Never print the raw entry.
            if (entry.envelopeSha || entry.envelope || entry.mode) return 'Saved workspace';
            return entry.id ? String(entry.id).replace(/_/g, ' ') : 'Saved workspace';
    }
}

function showHistoryDetails(entry, label, when) {
    const dlg = document.createElement('dialog');
    const dlgContent = document.createElement('div');
    dlgContent.className = 'view-note';
    const rows = [['What happened', label], ['Time', when]];
    if (entry.stopId) rows.push(['Stop', entry.stopName && entry.stopName !== entry.stopId ? `${entry.stopName} (${entry.stopId})` : entry.stopId]);
    if (entry.routeKey) rows.push(['Route', entry.routeKey]);
    if (entry.operator) rows.push(['Operator', entry.operator]);
    if (entry.oldName && entry.newName) rows.push(['Name change', `"${entry.oldName}" to "${entry.newName}"`]);
    if (entry.envelope) rows.push(['Restore', 'This save was kept. You can restore it from the list.']);
    else if (entry.envelopeSha || entry.mode) rows.push(['Restore', 'This save was not kept (the workspace was too large for a full copy), so it cannot be restored.']);
    dlgContent.innerHTML = rows.map(([k, v]) => `<p><strong>${escapeHtml(k)}:</strong> ${escapeHtml(v)}</p>`).join('');
    const closeBtn = document.createElement('button');
    closeBtn.className = 'action-btn secondary';
    closeBtn.textContent = 'Close';
    closeBtn.addEventListener('click', () => dlg.close());
    dlgContent.appendChild(closeBtn);
    dlg.appendChild(dlgContent);
    document.body.appendChild(dlg);
    dlg.showModal();
}

// Restore one saved version. decodeWorkspaceData returns the PARSED payload
// object, while replaceWorkspacePayload (scenarios.js persist()) takes a
// payload STRING plus meta — so stringify the decoded payload and pass the
// same meta a scenario write passes. The replaced write goes through the
// backend's merge patch, so the top-level `history` field survives the
// restore. Then reload, exactly like a scenario switch, with a notice.
export async function restoreHistory(seq, timestamp) {
    const list = Array.isArray(state.workspaceHistory) ? state.workspaceHistory : [];
    const entry = (timestamp != null && list.find((e) => e.seq === seq && e.timestamp === timestamp))
        || list.find((e) => e.seq === seq);
    if (!entry) throw new Error('That history entry is no longer in this workspace.');
    if (!state.activeWorkspaceId) throw new Error('No workspace is open.');
    if (!entry.envelope) {
        throw new Error('This snapshot was not kept (the workspace was too large for a full copy), so it cannot be restored.');
    }
    const decoded = await decodeWorkspaceData(entry.envelope);
    const payload = typeof decoded === 'string' ? JSON.parse(decoded) : decoded;
    if (!payload || typeof payload !== 'object') throw new Error('The saved version did not decode to a workspace.');
    const { replaceWorkspacePayload } = await import('./firebase.js');
    const meta = {
        ownerId: state.currentWorkspaceOwnerId,
        editors: state.currentWorkspaceEditors || [],
        access: state.currentWorkspaceAccess,
        name: payload.workspaceName || state.currentWorkspaceName || 'Workspace'
    };
    const written = await replaceWorkspacePayload(state.activeWorkspaceId, JSON.stringify(payload), meta);
    if (!written) throw new Error('A newer save replaced this restore. Reload and try again.');
    try {
        sessionStorage.setItem('ufa.scenario.notice',
            'Workspace restored from the save at ' + new Date(entry.timestamp || Date.now()).toLocaleString() + '.');
    } catch (_) { /* private mode: the restore still happened */ }
    window.location.reload();
}

// ── Charts · seven views built on request over the tab collectors ───────────────
// A chart is a view only: it reads collectAnswerData() and never solves again.
// The data it draws is the same report the capacity table prints (displayDeparture's
// whole numbers), so a bar cannot disagree with the table by one passenger.
//
// WHAT EACH CHART NEEDS. Charts 1-6 describe one leg of one route in one period:
// the stop order comes from the solved departures, and the period filter reads each
// stop's own clock minute. Chart 7 describes one stop over the whole network, by hour.

const _chartInstances = new Map();
let _chartCache = null;

function _echarts() {
    return (typeof window !== 'undefined' && window.echarts) ? window.echarts : null;
}

function _setStatus(text) {
    const el = document.getElementById('chartsStatus');
    if (el) el.textContent = text || '';
}

function _disposeChart(id) {
    const inst = _chartInstances.get(id);
    if (inst) { try { inst.dispose(); } catch (_) {} _chartInstances.delete(id); }
    const host = document.getElementById(id);
    if (host) host.innerHTML = '';
}

// `height` is pixels for a chart that needs its own canvas height (the trip arcs), or nothing
// for the default. The inline height is cleared first, so a tall arcs chart never sizes the next chart.
function _initChart(id, height) {
    const echarts = _echarts();
    if (!echarts) return null;
    const host = document.getElementById(id);
    if (!host) return null;
    host.style.height = height ? `${height}px` : '';
    const inst = echarts.init(host);
    _chartInstances.set(id, inst);
    return inst;
}

function _baseOption() {
    return {
        tooltip: { trigger: 'axis' },
        grid: { left: 50, right: 30, top: 24, bottom: 70, containLabel: true },
        animation: true
    };
}

function _periodList() {
    return Array.isArray(state.periods) && state.periods.length ? state.periods : DEFAULT_PERIODS;
}

// null means the whole-day solve. A period is asked for by id and label only: the solver
// knows its own window, so the chart never re-derives one here.
function _chartPeriod() {
    const el = typeof document !== 'undefined' ? document.getElementById('chartPeriodSelect') : null;
    const id = el ? el.value : 'daily';
    if (!id || id === 'daily') return null;
    const period = _periodList().find((p) => p && p.id === id);
    if (!period) return null;
    return { id, label: period.label };
}

function _periodLabel(period) {
    return period ? period.label : 'Full day';
}

function _routeKeyOf(route) {
    return `${route.opKey}||${route.routeKey}`;
}

function _legChoices(data, key) {
    const report = data.capacityReports.get(key);
    const legs = new Map();
    for (const departure of (report && report.loads && report.loads.departures) || []) {
        const shown = displayDeparture(departure, report.vehicle);
        for (const leg of shown.legs || []) {
            if (!legs.has(leg.legIndex)) legs.set(leg.legIndex, []);
            const list = legs.get(leg.legIndex);
            for (const stop of leg.stops || []) {
                if (!list.includes(stop.stopId)) list.push(stop.stopId);
            }
        }
    }
    return [...legs.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([index, stops]) => ({
            index,
            label: `Leg ${index + 1}: ${stopName(stops[0])} → ${stopName(stops[stops.length - 1])}`
        }));
}

function _populateChartLegs(data) {
    const routeSel = document.getElementById('chartRouteSelect');
    const legSel = document.getElementById('chartLegSelect');
    if (!routeSel || !legSel || !data) return;
    const key = routeSel.value;
    const choices = key ? _legChoices(data, key) : [];
    const current = legSel.value;
    legSel.innerHTML = choices.map((c) => `<option value="${c.index}">${escapeHtml(c.label)}</option>`).join('')
        || '<option value="">No legs</option>';
    if (current !== '' && choices.some((c) => String(c.index) === current)) legSel.value = current;
}

function _ensureChartSelectors(data) {
    const routeSel = document.getElementById('chartRouteSelect');
    if (!routeSel) return;
    // Kept so a route change can repopulate the legs before the first chart is requested.
    _chartCache = data;
    const choices = (data.routes || []).filter((r) => r.available).map((r) => ({
        key: _routeKeyOf(r),
        label: `${r.routeKey} · ${r.operator}`
    }));
    const sig = choices.map((c) => c.key).join('|');
    const current = routeSel.value;
    if (routeSel.dataset.sig !== sig) {
        routeSel.innerHTML = choices.map((c) => `<option value="${escapeHtml(c.key)}">${escapeHtml(c.label)}</option>`).join('')
            || '<option value="">No solved routes</option>';
        routeSel.dataset.sig = sig;
        if (current && choices.some((c) => c.key === current)) routeSel.value = current;
    }
    const periodSel = document.getElementById('chartPeriodSelect');
    if (periodSel && !periodSel.dataset.ready) {
        periodSel.innerHTML = periodChoices()
            .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.label)}</option>`).join('');
        periodSel.dataset.ready = '1';
    }
    _populateChartLegs(data);
}

// One leg, one window: the per-stop sums the bar charts draw. The report is already that
// window's own solve (see _reportForWindow), so no clock filter is applied here.
function _collectLeg(report, legIndex) {
    const vehicle = report ? report.vehicle : null;
    const stops = [];
    const indexOf = new Map();
    const sums = { load: [], unmet: [], board: [], alight: [] };
    let runs = 0;
    let any = false;
    const register = (stopId) => {
        if (!indexOf.has(stopId)) {
            indexOf.set(stopId, stops.length);
            stops.push(stopId);
            sums.load.push(0);
            sums.unmet.push(0);
            sums.board.push(0);
            sums.alight.push(0);
        }
        return indexOf.get(stopId);
    };
    for (const departure of (report && report.loads && report.loads.departures) || []) {
        const shown = displayDeparture(departure, vehicle);
        const leg = (shown.legs || []).find((l) => l.legIndex === legIndex);
        if (!leg) continue;
        let touched = false;
        for (const stop of leg.stops || []) {
            const i = register(stop.stopId);
            const boarded = Number(stop.in) || 0;
            touched = true;
            sums.load[i] += Number(stop.onboard) || 0;
            sums.unmet[i] += Number(stop.unmet) || 0;
            sums.board[i] += boarded;
            sums.alight[i] += Number(stop.out) || 0;
        }
        if (touched) { runs += 1; any = true; }
    }
    return { stops, sums, runs, any };
}

// The arc diagram's pairs ARE the solver's OD cells for this leg: cells[board][alight] = riders that
// window's allocation gave the pair. The window's own solve is asked for (see _reportForWindow),
// so a period's cells are that period's, never a share of the day's.
export function chartOdPairs(report, legIndex, stops) {
    const cells = (report && report.odCells && report.odCells[legIndex]) || {};
    const index = new Map(stops.map((id, i) => [id, i]));
    const pairs = new Map();
    for (const from in cells) {
        const a = index.get(from);
        if (a == null) continue;
        const row = cells[from] || {};
        for (const to in row) {
            const b = index.get(to);
            if (b == null || b <= a) continue;
            const count = Number(row[to]) || 0;
            if (!(count > 0)) continue;
            const key = `${a}|${b}`;
            pairs.set(key, (pairs.get(key) || 0) + count);
        }
    }
    return pairs;
}

// The arcs' bands, built once so the chart, the print and the tests read the same list: one arc
// per OD cell of at least half a rider (a cell under that would draw an arc whose printed count
// rounds to 0). Width is sqrt(riders) clamped to 1–14 px on an ABSOLUTE scale, so a thickness
// means the same riders on every leg and window. Sorted most riders first: data order is draw
// order, the largest arcs go down first and the thin ones land on top, still visible.
export function arcBands(stopIds, pairs) {
    return [...(pairs || new Map()).entries()]
        .map(([key, count]) => {
            const [from, to] = key.split('|').map(Number);
            return { from, to, count: Number(count) || 0, span: to - from };
        })
        .filter((p) => p.to > p.from && p.count >= 0.5)
        .sort((a, b) => b.count - a.count || b.span - a.span || a.from - b.from || a.to - b.to)
        .map((p) => {
            const width = Math.min(14, Math.max(1, Math.sqrt(p.count)));
            return {
                // `value` carries [from, to, span, width] for the custom series' api.value()
                // plumbing (renderItem params.data does not carry these fields); the named
                // fields are what the tooltip reads.
                value: [p.from, p.to, p.span, width],
                from: p.from,
                to: p.to,
                count: p.count,
                span: p.span,
                width,
                fromLabel: stopName(stopIds[p.from]),
                toLabel: stopName(stopIds[p.to])
            };
        });
}

// The arc diagram is a fixed-height picture however many pairs the leg carries: arc height reads
// the span, not the pair count, so a busy leg needs no taller canvas to stay legible.
export const ARC_HEIGHT = 520;

// What one passenger on one pair costs and recovers. The fare is flat per passenger, so a pair's
// cost is the CASK it accumulates travelling its kilometres (CASK × pair distance, decision A);
// recovery is fare ÷ that cost — 100% is break-even, above it the fare more than pays for the
// seat-km the trip consumed, below it the trip is subsidised. Pure: cumKm is the leg's own
// cumulative kilometres (routeProfile's geometry), cask/fare are the pricing seam's figures.
export function priceArcBands(arcs, { cumKm, cask, farePerPassenger } = {}) {
    const rate = Number(cask);
    const fare = Number(farePerPassenger);
    const priced = Number.isFinite(rate) && rate > 0 && Number.isFinite(fare) && fare >= 0;
    return (arcs || []).map((arc) => {
        const fromKm = Number(cumKm && cumKm[arc.from]);
        const toKm = Number(cumKm && cumKm[arc.to]);
        const distKm = Number.isFinite(fromKm) && Number.isFinite(toKm) ? toKm - fromKm : null;
        const pairCost = priced && distKm !== null && distKm > 0 ? rate * distKm : null;
        const recovery = pairCost !== null && pairCost > 0 ? fare / pairCost : null;
        return {
            ...arc,
            // value[4] is the recovery for the custom series (api.value has no named fields);
            // NaN marks an unpriced pair, which the renderer paints grey/blue (see _arcChart).
            value: [arc.from, arc.to, arc.span, arc.width, recovery === null ? NaN : recovery],
            distKm,
            pairCost,
            farePerPassenger: priced ? fare : null,
            recovery
        };
    });
}

const _rgb = (r, g, b) => `rgb(${Math.round(r)},${Math.round(g)},${Math.round(b)})`;
function _lerpRgb(a, b, t) {
    const k = Math.min(1, Math.max(0, Number(t) || 0));
    return _rgb(a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k);
}

// The recovery colour scale, anchored at the ±5% break-even band rather than stretched over
// whatever a leg happens to contain: 95% recovery is orange, 100% amber, 105% lime. Below the
// band the colour runs orange → pure red, scaled by the worst drawn pair; above it lime → green,
// scaled by the best. A leg whose pairs all sit in the band therefore stays amber shades.
const RECOVERY_ORANGE = [253, 126, 20];
const RECOVERY_AMBER = [250, 176, 5];
const RECOVERY_LIME = [148, 216, 45];
const RECOVERY_RED = [255, 0, 0];
const RECOVERY_GREEN = [0, 200, 0];
export function pairRecoveryColor(recovery, worst, best) {
    if (recovery === null || recovery === undefined || recovery === '') return null;
    const r = Number(recovery);
    if (!Number.isFinite(r)) return null;
    if (r < 0.95) {
        const lo = Number(worst);
        const t = Number.isFinite(lo) && lo < 0.95 ? (0.95 - r) / (0.95 - lo) : 0;
        return _lerpRgb(RECOVERY_ORANGE, RECOVERY_RED, t);
    }
    if (r < 1.0) return _lerpRgb(RECOVERY_ORANGE, RECOVERY_AMBER, (r - 0.95) / 0.05);
    if (r <= 1.05) return _lerpRgb(RECOVERY_AMBER, RECOVERY_LIME, (r - 1.0) / 0.05);
    const hi = Number(best);
    const t = Number.isFinite(hi) && hi > 1.05 ? (r - 1.05) / (hi - 1.05) : 0;
    return _lerpRgb(RECOVERY_LIME, RECOVERY_GREEN, t);
}

// One window's own solve and capacity report, loaded on demand so this module keeps its import
// graph. The window is the chart's period choice; state.period is not changed.
let _allocationMod = null;
async function _reportForWindow(opKey, routeKey, windowId) {
    if (!_allocationMod) _allocationMod = await import('./allocation.js');
    const od = _allocationMod.computeRouteODInPeriod(opKey, routeKey, windowId);
    if (!od) return null;
    const rc = await import('./routeCapacity.js');
    return rc.routeCapacityReport(opKey, routeKey, od);
}

// Every route's report for one window, for the network-wide stop chart. When the window is the
// active one the collected reports already describe it; otherwise the same window solve is used,
// with loadsOnly reports (no fleet or shift pass) because only the loads are drawn. Cached per
// workspace shape and window.
const _windowReportCache = new Map();
const WINDOW_REPORT_CACHE_LIMIT = 4;

async function _reportsForWindow(data, windowId) {
    const wanted = windowId || 'daily';
    if (wanted === (state.period || 'daily')) return data.capacityReports;
    const key = `${dataKey()}|window=${wanted}`;
    const hit = _windowReportCache.get(key);
    if (hit) return hit;
    if (!_allocationMod) _allocationMod = await import('./allocation.js');
    const rc = await import('./routeCapacity.js');
    const reports = new Map();
    for (const route of (data.routes || [])) {
        if (!route.available) continue;
        try {
            const od = _allocationMod.computeRouteODInPeriod(route.opKey, route.routeKey, wanted);
            const report = od ? rc.buildRouteCapacity(route.opKey, route.routeKey, od, { loadsOnly: true }) : null;
            if (report && report.available) reports.set(`${route.opKey}||${route.routeKey}`, report);
        } catch (e) { /* this route has no figures in this window */ }
    }
    if (_windowReportCache.size >= WINDOW_REPORT_CACHE_LIMIT) _windowReportCache.clear();
    _windowReportCache.set(key, reports);
    return reports;
}

function _stopLabels(stops) {
    return stops.map((id) => stopName(id));
}

function _barChart(inst, labels, values, name, color, yName) {
    inst.setOption({
        ..._baseOption(),
        tooltip: {
            trigger: 'axis',
            axisPointer: { type: 'shadow' },
            // A passenger count is printed as the integer it names; the bar itself keeps the
            // fractional height, so the axis and the tooltip agree without re-deciding the model.
            formatter: (params) => {
                const p = Array.isArray(params) ? params[0] : params;
                if (!p) return '';
                return `${escapeHtml(p.name || '')}<br>${escapeHtml(p.seriesName || name)}: ${fmtInt(p.value)}`;
            }
        },
        xAxis: {
            type: 'category',
            data: labels,
            axisLabel: { rotate: 45, fontSize: 10, interval: 0, hideOverlap: true }
        },
        yAxis: { type: 'value', name: yName || name, axisLabel: { formatter: (v) => fmtInt(v) } },
        series: [{ name, type: 'bar', data: values, itemStyle: { color } }]
    });
}

function _stackedChart(inst, labels, load, unmet) {
    inst.setOption({
        ..._baseOption(),
        tooltip: {
            trigger: 'axis',
            axisPointer: { type: 'shadow' },
            formatter: (params) => {
                const rows = Array.isArray(params) ? params : (params ? [params] : []);
                if (!rows.length) return '';
                let total = 0;
                const lines = rows.map((p) => {
                    total += Number(p.value) || 0;
                    return `${p.marker || ''}${escapeHtml(p.seriesName || '')}: ${fmtInt(p.value)}`;
                });
                lines.push(`Total: ${fmtInt(total)}`);
                return `${escapeHtml(rows[0].name || '')}<br>${lines.join('<br>')}`;
            }
        },
        legend: { data: ['Passengers on board', 'Unmet demand'] },
        xAxis: {
            type: 'category',
            data: labels,
            axisLabel: { rotate: 45, fontSize: 10, interval: 0, hideOverlap: true }
        },
        yAxis: { type: 'value', name: 'Passengers', axisLabel: { formatter: (v) => fmtInt(v) } },
        series: [
            { name: 'Passengers on board', type: 'bar', stack: 'total', data: load, itemStyle: { color: '#4c6ef5' } },
            { name: 'Unmet demand', type: 'bar', stack: 'total', data: unmet, itemStyle: { color: '#e03131' } }
        ]
    });
}

function _arcChart(inst, stopIds, arcs) {
    if (!arcs || !arcs.length) return false;
    const maxSpan = Math.max(1, stopIds.length - 1);
    // The recovery scales are read against this leg's own priced extremes; a leg with no priced
    // pair at all keeps the plain blue arcs (there is no recovery to colour by).
    const recoveries = arcs.map((a) => a.recovery)
        .filter((r) => r !== null && r !== undefined && Number.isFinite(Number(r)));
    const hasPriced = recoveries.length > 0;
    const worstRecovery = hasPriced ? Math.min(...recoveries) : null;
    const bestRecovery = hasPriced ? Math.max(...recoveries) : null;
    inst.setOption({
        ..._baseOption(),
        animation: false,
        tooltip: {
            trigger: 'item',
            formatter: (p) => {
                const d = p && p.data;
                if (!d || !d.fromLabel) return '';
                const riders = Math.round(d.count);
                const span = d.span;
                let line = `${escapeHtml(d.fromLabel)} → ${escapeHtml(d.toLabel)}<br>${riders.toLocaleString()} rider${riders === 1 ? '' : 's'} · trip length ${span} stop${span === 1 ? '' : 's'}`;
                if (Number.isFinite(Number(d.distKm)) && Number(d.distKm) > 0) {
                    line += `<br>${fmtDec(d.distKm, 2)} km`;
                    if (d.pairCost !== null && d.pairCost !== undefined && Number.isFinite(Number(d.pairCost))) line += ` · cost to carry ₽${fmtInt(d.pairCost)}`;
                    if (d.farePerPassenger !== null && d.farePerPassenger !== undefined && Number.isFinite(Number(d.farePerPassenger))) line += ` · fare ₽${fmtDec(d.farePerPassenger, 2)}`;
                    if (d.recovery !== null && d.recovery !== undefined && Number.isFinite(Number(d.recovery))) line += ` · recovery ${Math.round(Number(d.recovery) * 100)}%`;
                }
                return line;
            }
        },
        grid: { left: 30, right: 30, top: 24, bottom: 64, containLabel: true },
        xAxis: {
            type: 'category',
            data: _stopLabels(stopIds),
            axisLabel: { rotate: 45, fontSize: 10, interval: 0, hideOverlap: true },
            splitLine: { show: false }
        },
        yAxis: {
            type: 'value',
            min: 0,
            max: 1,
            axisLabel: { show: false },
            axisLine: { show: false },
            axisTick: { show: false },
            splitLine: { show: false }
        },
        series: [
            {
                name: 'Riders',
                type: 'custom',
                renderItem: (params, api) => {
                    const p0 = api.coord([api.value(0), 0]);
                    const p1 = api.coord([api.value(1), 0]);
                    const plotH = (params.coordSys && params.coordSys.height) || 0;
                    const span = Number(api.value(2)) || 0;
                    const height = Math.max(12, plotH * Math.min(1, 0.15 + 0.85 * (span / maxSpan)));
                    const cx = (p0[0] + p1[0]) / 2;
                    const cy = p0[1] - height * 2;
                    const recoveryRaw = api.value(4);
                    const recovery = recoveryRaw === null || recoveryRaw === undefined ? NaN : Number(recoveryRaw);
                    const stroke = !hasPriced
                        ? '#4c6ef5'
                        : (Number.isFinite(recovery) ? (pairRecoveryColor(recovery, worstRecovery, bestRecovery) || '#adb5bd') : '#adb5bd');
                    return {
                        type: 'path',
                        shape: { pathData: `M ${p0[0]} ${p0[1]} Q ${cx} ${cy} ${p1[0]} ${p1[1]}` },
                        style: { stroke, lineWidth: Number(api.value(3)) || 1, opacity: 0.55, fill: null }
                    };
                },
                data: arcs
            },
            {
                name: 'Stops',
                type: 'scatter',
                data: stopIds.map((_, i) => [i, 0]),
                symbolSize: 5,
                itemStyle: { color: '#343a40' },
                tooltip: { show: false },
                silent: true,
                z: 5
            }
        ]
    });
    return true;
}

function _stopHourly(reports, stopId) {
    const board = new Array(24).fill(0);
    const alight = new Array(24).fill(0);
    const unmet = new Array(24).fill(0);
    const buses = new Array(24).fill(0);
    for (const report of reports.values()) {
        for (const departure of (report.loads && report.loads.departures) || []) {
            const shown = displayDeparture(departure, report.vehicle);
            for (const leg of shown.legs || []) {
                for (const stop of leg.stops || []) {
                    if (stop.stopId !== stopId) continue;
                    const minute = Number(stop.minute);
                    if (!Number.isFinite(minute)) continue;
                    const h = Math.floor((((minute % 1440) + 1440) % 1440) / 60);
                    board[h] += Number(stop.in) || 0;
                    alight[h] += Number(stop.out) || 0;
                    unmet[h] += Number(stop.unmet) || 0;
                    buses[h] += 1;
                }
            }
        }
    }
    return { board, alight, unmet, buses };
}

function _chartStops(data) {
    const seen = new Map();
    const add = (id, name) => {
        if (!id || seen.has(id)) return;
        seen.set(id, name || stopName(id));
    };
    for (const row of data.stops || []) add(row.stopId, row.name);
    for (const row of data.records || []) add(row.stopId, row.stopName);
    for (const report of data.capacityReports.values()) {
        for (const departure of (report.loads && report.loads.departures) || []) {
            for (const leg of departure.legs || []) {
                for (const stop of leg.stops || []) add(stop.stopId);
            }
        }
    }
    return [...seen.entries()].map(([id, name]) => ({ id, name }));
}

function _ensureStopList(data) {
    const input = document.getElementById('chartStopSearch');
    const list = document.getElementById('chartStopList');
    if (!input || !list) return [];
    const stops = _chartStops(data);
    const sig = stops.map((s) => `${s.id}|${s.name}`).join('~');
    if (list.dataset.sig !== sig) {
        list.innerHTML = stops.map((s) => `<option value="${escapeHtml(s.name)}"></option>`).join('');
        list.dataset.sig = sig;
    }
    return stops;
}

function _findStop(stops, text) {
    const wanted = String(text || '').trim().toLowerCase();
    if (!wanted) return null;
    return stops.find((s) => s.name.toLowerCase() === wanted)
        || stops.find((s) => s.id.toLowerCase() === wanted)
        || stops.find((s) => s.name.toLowerCase().startsWith(wanted))
        || null;
}

function _showOutput(show) {
    const host = document.getElementById('chartOutput');
    if (host) host.style.display = show ? 'block' : 'none';
    const print = document.getElementById('chartPrintBtn');
    if (print) print.style.display = show ? 'inline-block' : 'none';
}

// Print ONLY the chart that is on screen: the image is exported from the live ECharts
// instance and written into a clean window, so the app, the sidebar and the tab bar are
// not part of the page the browser prints.
function printChart() {
    const inst = _chartInstances.get('chartOutput');
    if (!inst) { _setStatus('Ask for a chart first.'); return; }
    let image = '';
    try { image = inst.getDataURL({ type: 'png', pixelRatio: 2, backgroundColor: '#ffffff' }); } catch (e) { image = ''; }
    if (!image) { window.alert('This browser could not export the chart image.'); return; }
    const caption = String(document.getElementById('chartsStatus')?.textContent || 'Chart').trim();
    const win = window.open('', '_blank', 'width=1100,height=800');
    if (!win) { window.alert('The browser blocked the print window. Allow pop-ups for this page and try again.'); return; }
    win.document.open();
    win.document.write('<!doctype html><html><head><meta charset="utf-8"><title>' + escapeHtml(caption) + '</title>'
        + '<style>'
        + 'body{font:12px -apple-system,Segoe UI,sans-serif;margin:16px;color:#212529;}'
        + 'p{margin:0 0 10px;line-height:1.4;}'
        + 'img{max-width:100%;max-height:250mm;width:auto;height:auto;object-fit:contain;border:1px solid #dee2e6;border-radius:6px;}'
        + '@page{margin:12mm;}'
        + '</style></head><body>'
        + '<p>' + escapeHtml(caption) + '</p>'
        + '<img src="' + image + '" alt="Chart">'
        + '</body></html>');
    win.document.close();
    const go = () => { try { win.focus(); win.print(); } catch (e) { /* the window is gone */ } };
    const img = win.document.querySelector('img');
    if (img && !img.complete) img.addEventListener('load', go);
    else setTimeout(go, 150);
}

export async function renderCharts(chartId) {
    const echarts = _echarts();
    if (!echarts) { _setStatus('ECharts is not loaded.'); return; }

    _setStatus('Building the chart from the same collectors as the tables…');
    let data;
    try { data = await collectAnswerData(); } catch (e) { _setStatus('Could not collect data: ' + (e && e.message)); return; }
    if (!data || !data.ready) { _setStatus(data && data.reason ? data.reason : 'No data available.'); return; }

    _chartCache = data;
    _ensureChartSelectors(data);
    const period = _chartPeriod();
    const routeSel = document.getElementById('chartRouteSelect');
    const legSel = document.getElementById('chartLegSelect');
    const key = routeSel ? routeSel.value : '';
    const opKey = key ? key.split('||')[0] : '';
    const routeKey = key ? key.split('||')[1] : '';

    if (chartId !== 'stopHours') {
        if (!key) { _setStatus('This workspace has no solved route to chart.'); return; }
        const legIndex = Number(legSel ? legSel.value : 0);
        if (!Number.isInteger(legIndex) || legSel.value === '') { _setStatus('Pick a leg first.'); return; }
        // The chart's period is its OWN solve: a period's OD cells are that period's allocation.
        _setStatus(`Building the ${_periodLabel(period)} figures…`);
        await new Promise((resolve) => setTimeout(resolve, 0));
        const wanted = period ? period.id : 'daily';
        let report = null;
        try { report = await _reportForWindow(opKey, routeKey, wanted); } catch (e) { report = null; }
        // Only the ACTIVE window may fall back to the collected report: it is the same solve.
        // A period that could not be solved must say so, never quietly draw the current window.
        if ((!report || !report.available) && wanted === (state.period || 'daily')) {
            report = data.capacityReports.get(key);
        }
        if (!report || !report.available) {
            _setStatus(`Route ${routeKey} has no figures in ${_periodLabel(period)}.`);
            _showOutput(false);
            return;
        }
        const collected = _collectLeg(report, legIndex);
        if (!collected.any) { _setStatus(`No calls on leg ${legIndex + 1} of route ${routeKey} in ${_periodLabel(period)}.`); _showOutput(false); return; }
        const labels = _stopLabels(collected.stops);
        const where = `Route ${routeKey} (${opKey}) · Leg ${legIndex + 1} · ${_periodLabel(period)} · ${collected.runs} departure${collected.runs === 1 ? '' : 's'}`;
        // The arc diagram is one arc per OD pair, so its canvas is a fixed height however many
        // pairs the leg carries; every other chart keeps the default height.
        let arcs = null;
        let arcPriced = null;
        let hostHeight = 0;
        if (chartId === 'tripArcs') {
            const pairs = chartOdPairs(report, legIndex, collected.stops);
            arcs = arcBands(collected.stops, pairs);
            if (!pairs.size) {
                _setStatus(`${where} — the solver allocated no board-to-alight pair on this leg.`);
                _showOutput(false);
                return;
            }
            if (!arcs.length) {
                _setStatus(`${where} — no board-to-alight pair reaches one rider in this window.`);
                _showOutput(false);
                return;
            }
            // Price the pairs with the same figures the tables use (per-route saved, else the
            // workspace fallback) but THIS chart's own report — the window solved for the chart
            // may not be the active one. Cumulative km along the leg comes from the route
            // profile's link lengths (the one distance source); a link the profile does not
            // know contributes 0, which only ever understates a pair's distance.
            const route = (state.operators && state.operators[opKey] && state.operators[opKey].routes
                && state.operators[opKey].routes[routeKey]) || null;
            const cumKm = collected.stops.map(() => 0);
            try {
                const byPair = new Map();
                for (const link of buildRouteProfile(route).links) {
                    const km = Number(link.km) || 0;
                    byPair.set(`${link.fromStopId}||${link.toStopId}`, km);
                    byPair.set(`${link.toStopId}||${link.fromStopId}`, km);
                }
                for (let i = 1; i < cumKm.length; i++) {
                    cumKm[i] = cumKm[i - 1] + (byPair.get(`${collected.stops[i - 1]}||${collected.stops[i]}`) || 0);
                }
            } catch (e) { /* cumKm stays 0: distances unpriced, arcs still drawn blue */ }
            try { arcPriced = routeOperatingCost(opKey, routeKey, report); } catch (e) { arcPriced = null; }
            const pricedOk = arcPriced && arcPriced.ok === true;
            arcs = priceArcBands(arcs, {
                cumKm,
                cask: pricedOk ? arcPriced.cask : null,
                farePerPassenger: pricedOk && arcPriced.inputs ? arcPriced.inputs.farePerPassenger : null
            });
            hostHeight = ARC_HEIGHT;
        }
        _showOutput(true);
        _disposeChart('chartOutput');
        const inst = _initChart('chartOutput', hostHeight);
        if (!inst) return;

        if (chartId === 'loadProfile') {
            _barChart(inst, labels, collected.sums.load, 'Passengers on board', '#4c6ef5', 'Passengers');
            _setStatus(`${where} — passengers on board leaving each stop (sum over departures).`);
        } else if (chartId === 'unmetProfile') {
            _barChart(inst, labels, collected.sums.unmet, 'Unmet demand', '#e03131', 'Passengers left behind');
            _setStatus(`${where} — passengers left behind at each stop (sum over departures).`);
        } else if (chartId === 'loadUnmet') {
            _stackedChart(inst, labels, collected.sums.load, collected.sums.unmet);
            _setStatus(`${where} — load with unmet demand stacked on top (red).`);
        } else if (chartId === 'boardings') {
            _barChart(inst, labels, collected.sums.board, 'Boardings', '#20c997', 'Passengers');
            _setStatus(`${where} — boardings at each stop (sum over departures).`);
        } else if (chartId === 'alightings') {
            _barChart(inst, labels, collected.sums.alight, 'Alightings', '#d63031', 'Passengers');
            _setStatus(`${where} — alightings at each stop (sum over departures).`);
        } else if (chartId === 'tripArcs') {
            _arcChart(inst, collected.stops, arcs);
            const riders = arcs.reduce((sum, a) => sum + a.count, 0);
            const busiest = arcs[0];
            const pricedArcs = arcs.filter((a) => a.recovery !== null && a.recovery !== undefined && Number.isFinite(Number(a.recovery)));
            let pricingNote;
            if (pricedArcs.length) {
                const worst = pricedArcs.reduce((m, a) => (Number(a.recovery) < Number(m.recovery) ? a : m), pricedArcs[0]);
                const best = pricedArcs.reduce((m, a) => (Number(a.recovery) > Number(m.recovery) ? a : m), pricedArcs[0]);
                pricingNote = ` Arc colour is each pair's fare recovery — fare ÷ (CASK × trip km): worst ${worst.fromLabel} → ${worst.toLabel} at ${Math.round(Number(worst.recovery) * 100)}%, `
                    + `best ${best.fromLabel} → ${best.toLabel} at ${Math.round(Number(best.recovery) * 100)}% (100% = break-even; orange below the ±5% band runs to red, lime above it to green).`;
            } else if (arcPriced && arcPriced.ok === true) {
                pricingNote = ' Arcs are uncoloured by recovery: this route has no vehicle capacity in the report, so there is no CASK to price a pair with (assign a vehicle in Route service).';
            } else {
                pricingNote = ' Arcs are uncoloured by recovery: this route is not priced (enter a cost per vehicle-km and a fare in the Capacity & demand pricing inputs).';
            }
            _setStatus(`${where} — ${arcs.length} arc${arcs.length === 1 ? '' : 's'}, one per OD pair of at least one rider in the ${_periodLabel(period)} solve `
                + `(board stop → alight stop), ${fmtInt(riders)} riders in all; busiest ${busiest.fromLabel} → ${busiest.toLabel}, ${fmtInt(busiest.count)} riders. `
                + 'Higher arc = longer trip; line thickness grows with the square root of riders.'
                + pricingNote);
        } else {
            _setStatus('Unknown chart.');
        }
        return;
    }

    // 7. One stop, by hour, over the whole solved window.
    const stops = _ensureStopList(data);
    const input = document.getElementById('chartStopSearch');
    const stop = _findStop(stops, input ? input.value : '');
    if (!stop) {
        _setStatus('Type a stop name in the Stop field, then ask for the by-hour chart.');
        _showOutput(false);
        return;
    }
    _setStatus(`Building the ${_periodLabel(period)} figures…`);
    await new Promise((resolve) => setTimeout(resolve, 0));
    let reports;
    try {
        reports = await _reportsForWindow(data, period ? period.id : 'daily');
    } catch (e) {
        _setStatus(`Could not build the ${_periodLabel(period)} figures: ${e?.message || e}`);
        _showOutput(false);
        return;
    }
    if (!reports || !reports.size) {
        _setStatus(`No route has figures in ${_periodLabel(period)}.`);
        _showOutput(false);
        return;
    }
    const hourly = _stopHourly(reports, stop.id);
    const hours = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
    _showOutput(true);
    _disposeChart('chartOutput');
    const inst = _initChart('chartOutput');
    if (!inst) return;
    inst.setOption({
        ..._baseOption(),
        tooltip: {
            trigger: 'axis',
            axisPointer: { type: 'shadow' },
            formatter: (params) => {
                const rows = Array.isArray(params) ? params : (params ? [params] : []);
                if (!rows.length) return '';
                const lines = rows.map((p) => `${p.marker || ''}${escapeHtml(p.seriesName || '')}: ${fmtInt(p.value)}`);
                return `${escapeHtml(rows[0].name || '')}<br>${lines.join('<br>')}`;
            }
        },
        legend: { data: ['Boardings', 'Alightings', 'Unmet', 'Buses through'] },
        xAxis: { type: 'category', data: hours, axisLabel: { fontSize: 10 } },
        yAxis: [
            { type: 'value', name: 'Passengers', axisLabel: { formatter: (v) => fmtInt(v) } },
            { type: 'value', name: 'Buses', splitLine: { show: false } }
        ],
        series: [
            { name: 'Boardings', type: 'bar', data: hourly.board, itemStyle: { color: '#20c997' } },
            { name: 'Alightings', type: 'bar', data: hourly.alight, itemStyle: { color: '#d63031' } },
            { name: 'Unmet', type: 'bar', data: hourly.unmet, itemStyle: { color: '#e03131' } },
            { name: 'Buses through', type: 'line', yAxisIndex: 1, data: hourly.buses, itemStyle: { color: '#868e96' }, symbolSize: 5 }
        ]
    });
    _setStatus(`Stop ${stop.name} (${stop.id}) · ${_periodLabel(period)} solve — boardings, alightings, unmet demand and buses through, by clock hour.`);
}

function requestChart(id) {
    if (typeof window === 'undefined') return;
    renderCharts(id).catch((e) => {
        console.error('Chart render failed:', e);
        _setStatus('The chart could not be built: ' + (e && e.message ? e.message : e));
    });
}

function chartRouteChanged() {
    if (_chartCache) _populateChartLegs(_chartCache);
}

function printCharts() {
    if (typeof window.print === 'function') window.print();
}

if (typeof document !== 'undefined') {
    document.getElementById('chartPrintBtn')?.addEventListener('click', printChart);
}

if (typeof window !== 'undefined') {
    window.renderCharts = renderCharts;
    window.printCharts = printCharts;
    window.printChart = printChart;
    window.requestChart = requestChart;
    window.chartRouteChanged = chartRouteChanged;
    window.addEventListener('resize', () => {
        for (const inst of _chartInstances.values()) { try { inst.resize(); } catch (_) {} }
    });
}
