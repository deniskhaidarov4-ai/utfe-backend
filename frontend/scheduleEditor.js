// scheduleEditor.js — how often each route runs, described three ways.
//
// Simple circulation ("every 8 minutes, 07:00–23:00"), band headways ("every 6 in the
// peaks, 15 in between") and a full timetable all describe the same thing, and all three
// become ONE departure list (serviceSchedule.js). The editor shows the consequences live —
// departures per day, average wait, worst gap — because those numbers, not the entry method,
// are what a planner judges.
//
// Waiting time is COMPUTED from the resulting departures (D9), so an irregular timetable
// that bunches buses reads as worse than a regular headway with the same number of
// departures. That is the whole reason not to store "half the headway".
//
// Nothing here assumes a vehicle's capacity or a passenger count. A route with a frequency
// and a vehicle is not yet a result: unmet demand arrives in 2.4.3.

import { state } from './state.js';
import { normalizeService, serviceStats, validateService, expectedWaitMinutes, MIN_HEADWAY_MIN, expandDepartures, fleetHeadwayMinutes, basicPlan, basicWallMinutes } from './serviceSchedule.js';
import { routeFleet } from './busKinematics.js';
import { dutyReport } from './duties.js';
import { routeCycleMinutes, serviceDayWindow } from './vehiclePositions.js';
import { routeDwell, describeDwell, setStopDwell, DEFAULT_DWELL_MINUTES, MAX_DWELL_MINUTES, stopsMarkedAsEnd } from './stopDwell.js';
import { SLOT_MINUTES, MINUTES_PER_DAY, timeToMinutes, minutesToTime, clockOfDay, DEFAULT_FLAT_WINDOW } from './demandProfiles.js';
import { findVehicle, resolveService } from './operatingModel.js';
import { segmentRows, applySegmentTime, routesSharingLink } from './routeProfile.js';
import { openEditor, editorHostHint } from './editorShell.js';
import { escapeHtml } from './utils.js';
import { saveWorkspace } from './persistence.js';
import { openBusPreview } from './busPreview.js';
import { FARE_COLLECTION_MODES, FARE_COLLECTION_LABELS, FARE_COLLECTION_HINTS, normalizeFareCollection } from './dwellModel.js';

function clone(value) { return JSON.parse(JSON.stringify(value)); }

function activeDayName() {
    const list = Array.isArray(state.dayTypes) ? state.dayTypes : [];
    const day = list.find(d => d && d.id === state.activeDayTypeId);
    return day && day.name ? day.name : 'this day';
}

function routeEntries() {
    const out = [];
    for (const opKey of Object.keys(state.operators || {})) {
        const routes = state.operators[opKey].routes || {};
        for (const routeKey of Object.keys(routes)) {
            out.push({ opKey, routeKey, route: routes[routeKey], label: `${opKey} · ${routeKey}` });
        }
    }
    return out;
}

// A timetable may run past midnight: "05:00 … 23:45 00:15 00:45" is one day, not a list that goes
// backwards. A time earlier than the one before it is therefore the NEXT day (+1440), which is how
// 00:15 becomes 1455 and still sorts after 23:45.
function parseTimes(text) {
    if (!text) return [];
    let previous = null;
    return String(text)
        .split(/[\s,;]+/)
        .map(t => t.trim())
        .filter(Boolean)
        .map(t => timeToMinutes(t))
        .filter(n => Number.isFinite(n))
        .map(n => {
            let minute = n;
            if (previous != null && minute < previous) minute += MINUTES_PER_DAY;
            previous = minute;
            return minute;
        });
}

function timesToText(list) {
    return (list || []).map(m => clockOfDay(m)).join(' ');
}

// A service day may end after midnight (05:00-01:00 is stored as 05:00 to 25:00). The box shows the
// clock time a passenger reads, and says so when that clock is the next day's.
const spanEndSuffix = (minute) => (Number.isFinite(Number(minute)) && Number(minute) >= MINUTES_PER_DAY ? ' (+1d)' : '');

function blankService() {
    return normalizeService({
        mode: 'basic',
        fleetSize: 1,
        span: [7 * 60, null],
        spanEndOpen: true,
        vehicleId: state.vehicleLibrary?.[0]?.id || null
    });
}

// Basic and Precise are two descriptions of the same day. Switching modes must never throw away
// what the planner typed: a Precise timetable becomes a Basic day with a fleet estimated from its
// departures, and a Basic day becomes the departure list the same fleet and bands already expand to.
function basicFromService(svc, cycleMinutes) {
    const source = normalizeService(svc);
    if (source.mode === 'basic') return source;
    const cycle = Number(cycleMinutes);
    let fleetSize = source.fleetSize;
    if (!fleetSize && cycle > 0) {
        const stats = serviceStats(source, { cycleMinutes: cycle });
        const average = Number(stats.meanHeadway);
        fleetSize = average > 0 ? Math.max(1, Math.round(cycle / average)) : 1;
    }
    return normalizeService({
        mode: 'basic',
        vehicleId: source.vehicleId,
        span: source.span.slice(),
        spanEndOpen: false,
        fleetSize: fleetSize || 1,
        peakBands: (source.headwayBands || []).map(band => ({
            from: band.from, to: band.to, headwayMin: band.headwayMin, legKey: null
        }))
    });
}

function preciseFromService(svc, cycleMinutes, rules = null, route = null) {
    const source = normalizeService(svc);
    if (source.mode === 'timetable') return source;
    const expanded = expandDepartures(source, { cycleMinutes, rules });
    // A Basic day with a blank end stores only a placeholder. Converting it to a timetable must use
    // the day the fleet actually plans, or 16:00 would replace a 16:48 last arrival. The planned runs
    // also say which departure slots survive the last-arrival trim; raw slots past that point would
    // turn a 16:48 day into a 19:09 one.
    let departures = expanded.out;
    let spanEnd = source.span[1];
    if (source.mode === 'basic' && route) {
        // The duty report is the same trimmed, relief-aware day the Basic panel reads back. Raw
        // expansions still contain slots whose run would arrive after the last arrival, so using
        // them here would promise a 19:09 day that the shift planner never works.
        const report = dutyReport(route, source, rules || {});
        if (Array.isArray(report.runs) && report.runs.length) {
            // One departure in Precise is one full route. Basic works end-stop legs, so take the
            // outbound leg of each trip (a declared S boundary to a declared E boundary), not the
            // return leg, whose start would appear as a second departure minutes later.
            const starts = new Set(route.startBoundaries || []);
            const ends = new Set(route.endBoundaries || []);
            const firstStart = new Map();
            for (const run of report.runs) {
                if (!starts.has(run.startStopId) || !ends.has(run.endStopId)) continue;
                const key = run.tripIndex == null ? run.id : run.tripIndex;
                if (!firstStart.has(key) || run.startMinute < firstStart.get(key)) firstStart.set(key, run.startMinute);
            }
            if (firstStart.size) departures = [...firstStart.values()].sort((a, b) => a - b);
            else {
                for (const run of report.runs) {
                    const key = run.tripIndex == null ? run.id : run.tripIndex;
                    if (!firstStart.has(key) || run.startMinute < firstStart.get(key)) firstStart.set(key, run.startMinute);
                }
                departures = [...firstStart.values()].sort((a, b) => a - b);
            }
            // The box is the full route's last arrival, which is the return leg when the route loops.
            const lastEnd = Math.max(...report.runs.map(run => Number(run.endMinute) || 0));
            if (lastEnd > source.span[0]) spanEnd = lastEnd;
        } else {
            const planned = basicPlan(source, { cycleMinutes, rules: rules || {} });
            spanEnd = planned.span[1];
        }
    }
    const candidate = normalizeService({
        mode: 'timetable',
        vehicleId: source.vehicleId,
        span: [source.span[0], spanEnd],
        departures,
        departuresReturn: source.departuresReturn || []
    });
    // A timetable's last arrival is the full route's, including the return leg. Ask the same report
    // that will judge the converted day, rather than leaving the box at the Basic end-stop arrival.
    if (source.mode === 'basic' && route) {
        const check = dutyReport(route, candidate, rules || {});
        const lastEnd = Math.max(0, ...(check.runs || []).map(run => Number(run.endMinute) || 0));
        if (lastEnd > candidate.span[0]) candidate.span = [candidate.span[0], lastEnd];
    }
    return candidate;
}

// `preselect` is a {opKey, routeKey} route or nothing; the options form (used by the Routes tab's
// Route service view) is {host, onCancel, onSaved, preselect}.
export function openScheduleEditor(preselect = null, options = {}) {
    let host = options.host || null;
    let onCancel = options.onCancel || null;
    let onSaved = options.onSaved || null;
    let initialSaveScope = options.saveScope === 'all' ? 'all' : 'day';
    if (preselect && typeof preselect === 'object' && !preselect.opKey) {
        ({ host = null, onCancel = null, onSaved = null } = preselect);
        if (preselect.saveScope === 'all') initialSaveScope = 'all';
        preselect = preselect.preselect || null;
    }
    const routes = routeEntries();
    if (!routes.length) {
        if (!editorHostHint(host, 'There are no routes yet. Draw a route on the map first, then give it a service.')) {
            alert('There are no routes yet. Draw a route first, then give it a service.');
        }
        return null;
    }
    const initial = preselect
        ? (routes.find(r => r.opKey === preselect.opKey && r.routeKey === preselect.routeKey) || routes[0])
        : (routes.find(r => r.opKey === state.activeOperatorName && r.routeKey === state.activeRouteName) || routes[0]);

    // day = write only the active day's spec; all = write the base every day falls back to.
    const draft = { routes, selectedKey: `${initial.opKey}||${initial.routeKey}`, routeState: {}, saveScope: initialSaveScope };
    for (const entry of routes) {
        const key = `${entry.opKey}||${entry.routeKey}`;
        const resolved = resolveService(entry.route, state.activeDayTypeId);
        const seed = clone(resolved.spec || blankService());
        // The editor speaks Basic and Precise only. An older headway/fleet route opens as the Basic
        // day that describes the same fleet and bands; its precise timetable still opens as Precise.
        draft.routeState[key] = {
            // v12, per route: the fare system decides how many seconds a passenger costs at the door.
            // Inert for now — it is the answer this slice needs before dwell can reach a journey time.
            fareCollection: normalizeFareCollection(entry.route.fareCollection),
            // departuresReturn is DEPRECATED and no longer read or written: a route's stop list
            // already contains the way back, so a second departure list invented one.
            service: seed.mode === 'timetable' ? seed : basicFromService(seed, cycleFor(entry.route)),
            // Only a route the planner actually changed is written, so opening this pane cannot pin
            // every route's schedule into the chosen day type.
            dirty: false,
            // "Remove this day's schedule": delete this day's own spec so the day uses the base again.
            // Only a day that has its own spec can be removed.
            removeOverride: false
        };
    }

    const ui = openEditor({
        id: 'scheduleEditorModal',
        title: '🕐 Route service',
        subtitle: 'Frequency and span for each route. Basic and Precise describe the same day; Basic plans it from the buses you give it.',
        width: '940px',
        host,
        onCancel,
        onSaved,
        draft,
        render: renderSchedule,
        validate: (d) => {
            const problems = [];
            const scope = d.saveScope === 'all' ? 'all' : 'day';
            // Every changed route is written, so every changed route is checked: a valid route on
            // screen must not hide an invalid one behind it.
            const dirty = d.routes.filter(entry => {
                const entryState = d.routeState[`${entry.opKey}||${entry.routeKey}`];
                return entryState && entryState.dirty;
            });
            for (const entry of dirty) {
                const current = d.routeState[`${entry.opKey}||${entry.routeKey}`];
                // Removing this day's schedule writes no service at all: there is nothing to check.
                if (scope === 'day' && current.removeOverride) continue;
                // A route with no service that day needs no vehicle: it does not run.
                const noService = current.service.noService === true;
                const prefix = dirty.length > 1 ? `${entry.routeKey}: ` : '';
                const result = validateService(current.service, { cycleMinutes: cycleFor(entry.route) });
                for (const err of result.errors) problems.push(prefix + err);
                if (!noService && current.service.vehicleId && !findVehicle(state.vehicleLibrary, current.service.vehicleId)) {
                    problems.push(prefix + 'The selected vehicle no longer exists. Add it in the vehicles editor.');
                }
                if (!noService && (!state.vehicleLibrary || !state.vehicleLibrary.length)) {
                    problems.push(prefix + 'There are no vehicles yet. Add one in the vehicles editor before saving a service.');
                }
            }
            return problems;
        },
        onSave: (d) => {
            const dayId = state.activeDayTypeId || 'default';
            const scope = d.saveScope === 'all' ? 'all' : 'day';
            for (const entry of d.routes) {
                const key = `${entry.opKey}||${entry.routeKey}`;
                const draftEntry = d.routeState[key];
                if (!draftEntry || !draftEntry.dirty) continue;
                const route = entry.route;
                const existing = route.service && typeof route.service === 'object' && 'base' in route.service
                    ? route.service
                    : null;
                const bare = !existing && route.service && typeof route.service === 'object' ? route.service : null;
                if (scope === 'day' && draftEntry.removeOverride) {
                    // The day gives its schedule back and falls back to the base. An empty wrapper is
                    // dropped so the route reads as one schedule again.
                    const byDayType = { ...(existing ? existing.byDayType : {}) };
                    delete byDayType[dayId];
                    route.service = Object.keys(byDayType).length || (existing ? existing.base : bare)
                        ? { base: (existing ? existing.base : bare) || null, byDayType }
                        : null;
                    route.fareCollection = normalizeFareCollection(draftEntry.fareCollection);
                    continue;
                }
                const spec = normalizeService(draftEntry.service);
                // Deliberately NOT touched: departuresReturn is deprecated. Writing an empty list
                // here would quietly erase what an older workspace still holds.
                delete spec.assumedReturn;
                if (scope === 'all') {
                    // The base is what every day without its own schedule uses, so it never carries
                    // "this day has no service".
                    delete spec.noService;
                    route.service = existing
                        ? { ...existing, base: spec }
                        : { base: spec, byDayType: {} };
                } else {
                    const base = existing ? existing.base : bare;
                    const byDayType = { ...(existing ? existing.byDayType : {}) };
                    byDayType[dayId] = spec;
                    route.service = { base: base || null, byDayType };
                }
                // The target-level selector is gone: a policy level is not a service input and the
                // engine never read it. Any value an older workspace carries is left untouched.
                // v12: fare collection belongs to the ROUTE (different routes, different practice).
                route.fareCollection = normalizeFareCollection(draftEntry.fareCollection);
                // Standing time is written straight onto the route by the field handler, because it
                // belongs to an END STOP rather than to this dialog's draft (like segment times).
            }
            saveWorkspace();
            return null;
        }
    });

    ui.body.addEventListener('click', (event) => {
        const target = event.target.closest('[data-act]');
        if (!target) return;
        const act = target.dataset.act;
        const current = draft.routeState[draft.selectedKey];

        // Any edit to the schedule itself cancels a pending "remove this day's schedule".
        if (['set-mode', 'clear-end', 'add-peak-band', 'remove-peak-band', 'clear-peak-bands'].includes(act)) {
            current.removeOverride = false;
        }

        if (act === 'select-route') {
            draft.selectedKey = target.dataset.key;
            // The app's ONE active route follows the picker, so the map and the other views do too.
            selectActiveRoute(target.dataset.key);
            ui.refresh();
        } else if (act === 'set-mode') {
            const entry = draft.routes.find(r => `${r.opKey}||${r.routeKey}` === draft.selectedKey);
            if (!entry) return;
            current.dirty = true;
            delete current.service.noService;
            // Switching is a translation, not a reset: the fleet/bands and the timetable are two
            // views of the same day, so each side is rebuilt from the other before the panel moves.
            current.service = target.dataset.mode === 'basic'
                ? basicFromService(current.service, cycleFor(entry.route))
                : preciseFromService(current.service, cycleFor(entry.route), state.dutyRules || {}, entry.route);
            ui.refresh();
        } else if (act === 'clear-end') {
            current.service.spanEndOpen = true;
            current.service.span = [current.service.span[0], null];
            delete current.service.noService;
            current.dirty = true;
            ui.refresh();
        } else if (act === 'add-peak-band') {
            delete current.service.noService;
            const bands = Array.isArray(current.service.peakBands) ? current.service.peakBands.slice() : [];
            // Where the last period ended, so periods sit side by side instead of stacking. A day that
            // is already full starts the new one at 08:00 rather than creating an empty period
            // (from === to), which normalization would drop without telling anyone.
            const lastEnd = bands.reduce((max, band) => Math.max(max, Number(band.to) || 0), 0);
            const start = bands.length && lastEnd > 0 && lastEnd < MINUTES_PER_DAY ? lastEnd : 8 * 60;
            const end = Math.min(MINUTES_PER_DAY, start + 120);
            bands.push({
                from: Math.round(start),
                to: Math.round(end > start ? end : start + 60),
                headwayMin: 10,
                legKey: null
            });
            current.service.peakBands = bands;
            current.dirty = true;
            ui.refresh();
        } else if (act === 'remove-peak-band') {
            delete current.service.noService;
            const bands = Array.isArray(current.service.peakBands) ? current.service.peakBands.slice() : [];
            const index = Number(target.dataset.index);
            if (Number.isInteger(index) && index >= 0 && index < bands.length) {
                bands.splice(index, 1);
                current.service.peakBands = bands;
                current.dirty = true;
            }
            ui.refresh();
        } else if (act === 'clear-peak-bands') {
            current.service.peakBands = [];
            delete current.service.noService;
            current.dirty = true;
            ui.refresh();
        } else if (act === 'remove-day-override') {
            // Arm or cancel the removal. It is applied on Save, like every other change here.
            current.removeOverride = !current.removeOverride;
            current.dirty = true;
            ui.refresh();
        } else if (act === 'preview') {
            const entry = draft.routes.find(r => `${r.opKey}||${r.routeKey}` === draft.selectedKey);
            openBusPreview({ opKey: entry.opKey, routeKey: entry.routeKey, service: clone(current.service) });
        } else if (act === 'clear-dwell') {
            const entry = draft.routes.find(r => `${r.opKey}||${r.routeKey}` === draft.selectedKey);
            if (entry) entry.route.stopDwell = {};
            ui.refresh();
        } else if (act === 'reset-segment') {
            const entry = draft.routes.find(r => `${r.opKey}||${r.routeKey}` === draft.selectedKey);
            applySegmentTime(entry.route, target.dataset.from, target.dataset.to, null);
            ui.refresh();
        }
    });

    // PASTING TIMES ADDS THEM (owner, 2026-12-11). The precise box holds the whole list, so a paste
    // used to REPLACE the day's timetable with whatever was on the clipboard. A paste now joins the
    // departures already there. The box is still the list: clear it and save to take times out, and
    // the departures table is where a run is deleted one by one.
    ui.body.addEventListener('paste', (event) => {
        const box = event.target;
        if (!box || box.dataset.field !== 'timetable') return;
        const pasted = parseTimes(event.clipboardData ? event.clipboardData.getData('text') : '');
        const current = draft.routeState[draft.selectedKey];
        if (!pasted.length || !current) return;
        const svc = current.service;
        const records = (Array.isArray(svc.departures) ? svc.departures : []).map((minute, index) => ({
            minute: Number(minute),
            start: (Array.isArray(svc.departureStarts) && svc.departureStarts[index]) || null,
            end: (Array.isArray(svc.departureEnds) && svc.departureEnds[index]) || null
        })).filter(record => Number.isFinite(record.minute));
        const added = pasted.filter(minute => !records.some(record => record.minute === minute));
        if (!added.length) return;
        event.preventDefault();
        for (const minute of added) records.push({ minute, start: null, end: null });
        records.sort((a, b) => a.minute - b.minute);
        svc.departures = records.map(record => record.minute);
        svc.departureStarts = records.map(record => record.start);
        svc.departureEnds = records.map(record => record.end);
        box.value = timesToText(svc.departures);
        current.dirty = true;
        current.removeOverride = false;
        delete svc.noService;
        ui.refresh();
    });

    ui.body.addEventListener('change', (event) => {
        const field = event.target.dataset.field;
        if (!field) return;
        const current = draft.routeState[draft.selectedKey];
        const svc = current.service;

        if (field === 'save-scope') {
            draft.saveScope = event.target.value === 'all' ? 'all' : 'day';
            ui.refresh();
            return;
        }
        if (field === 'no-service') {
            if (event.target.checked) svc.noService = true;
            else delete svc.noService;
            current.removeOverride = false;
            current.dirty = true;
            ui.refresh();
            return;
        }
        // A change to the service itself is what makes this route worth writing. Fare collection and
        // stop dwelling are route fields written in place, not a reason to pin a day override.
        const serviceField = ['vehicle', 'span-from', 'span-to', 'span-next-day', 'headway', 'fleet-size', 'band', 'peak-band', 'timetable'].includes(field);
        if (serviceField) {
            current.dirty = true;
            // Typing a schedule is a schedule for this day, not a request to delete it.
            current.removeOverride = false;
            // Typing a schedule while "no service" is ticked gives the day service again, instead of
            // saving times the flag would silently throw away.
            delete svc.noService;
        }

        if (field === 'vehicle') {
            svc.vehicleId = event.target.value || null;
        } else if (field === 'fare-collection') {
            current.fareCollection = normalizeFareCollection(event.target.value);
        } else if (field === 'span-from') {
            const minutes = timeToMinutes(event.target.value);
            if (!Number.isFinite(minutes)) return;
            svc.span = [minutes, svc.spanEndOpen ? null : svc.span[1]];
        } else if (field === 'span-to') {
            const raw = String(event.target.value == null ? '' : event.target.value).trim();
            if (!raw) {
                svc.spanEndOpen = true;
                svc.span = [svc.span[0], null];
            } else {
                const clock = timeToMinutes(raw);
                if (!Number.isFinite(clock)) return;
                const start = Number(svc.span[0]);
                // An end EARLIER than the start is the next morning: 05:00 to 01:00 is 05:00 to 25:00,
                // one service day that runs past midnight. Only an END EQUAL TO THE START is invalid,
                // and it is stored as typed so the validation error can name it instead of the box
                // silently snapping to some other day.
                svc.spanEndOpen = false;
                svc.span = [start, clock < start ? clock + MINUTES_PER_DAY : clock];
            }
        } else if (field === 'span-next-day') {
            // The end is tomorrow's clock. Checking it makes the day cross midnight even when the two
            // clock times are the same (05:00 to 05:00 next day is a full 24-hour service); unchecking
            // it keeps the end on today, which validation refuses only when it equals the start.
            const endClock = Number(svc.span[1]);
            if (Number.isFinite(endClock)) {
                const clock = ((Math.round(endClock) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
                svc.spanEndOpen = false;
                svc.span = [svc.span[0], event.target.checked ? clock + MINUTES_PER_DAY : clock];
            }
        } else if (field === 'headway') {
            svc.headwayMin = Math.max(MIN_HEADWAY_MIN, Number(event.target.value) || MIN_HEADWAY_MIN);
        } else if (field === 'fleet-size') {
            // The fleet is stored as entered. The headway is NOT stored: it is derived from the cycle
            // every time it is needed, so a travel-time edit cannot leave a stale frequency behind.
            const buses = Number(event.target.value);
            svc.fleetSize = Number.isFinite(buses) && buses >= 1 ? Math.floor(buses) : null;
        } else if (field === 'band') {
            const band = svc.headwayBands[Number(event.target.dataset.index)];
            if (!band) return;
            const prop = event.target.dataset.prop;
            if (prop === 'headwayMin') band.headwayMin = Math.max(MIN_HEADWAY_MIN, Number(event.target.value) || MIN_HEADWAY_MIN);
            else {
                const minutes = timeToMinutes(event.target.value);
                if (Number.isFinite(minutes)) band[prop] = minutes;
            }
        } else if (field === 'peak-band') {
            const band = svc.peakBands[Number(event.target.dataset.index)];
            if (!band) return;
            const prop = event.target.dataset.prop;
            if (prop === 'headwayMin') band.headwayMin = Math.max(MIN_HEADWAY_MIN, Number(event.target.value) || MIN_HEADWAY_MIN);
            else if (prop === 'legKey') band.legKey = event.target.value || null;
            else {
                const minutes = timeToMinutes(event.target.value);
                if (Number.isFinite(minutes)) band[prop] = minutes;
            }
        } else if (field === 'stop-dwell') {
            // Stored on the ROUTE, against the end stop that causes the pause. Blank means "use the
            // department default", which is NOT the same as an entered 0.
            const raw = String(event.target.value == null ? '' : event.target.value).trim();
            const entry = draft.routes.find(r => `${r.opKey}||${r.routeKey}` === draft.selectedKey);
            if (!entry) return;
            entry.route.stopDwell = setStopDwell(entry.route, event.target.dataset.stop, raw === '' ? null : raw);
        } else if (field === 'timetable') {
            svc.departures = parseTimes(event.target.value);
            // This is the bulk path: it describes full-route runs, so every per-run From/To span is
            // cleared here. The hint under the box says so; the departure table is where spans are set.
            svc.departureStarts = [];
            svc.departureEnds = [];
        } else if (field === 'segment-time') {
            // Written straight into state.segmentTimes, which is shared by every route over this
            // link — that is the cross-route propagation the owner asked for. It is not part of
            // this dialog's draft, because it is not per-route data.
            const entry = draft.routes.find(r => `${r.opKey}||${r.routeKey}` === draft.selectedKey);
            applySegmentTime(entry.route, event.target.dataset.from, event.target.dataset.to, event.target.value);
            ui.refresh();
        }
        ui.refresh();
    });

    // THE APP'S ACTIVE ROUTE MOVED — show that route, not the one this pane was opened on (owner,
    // 2026-02-20: the picker here and the active route are one thing). Called by tabEditors.js when it
    // sees the active route change under a mounted view; the per-route drafts stay, so typed values
    // survive the switch.
    ui.followActiveRoute = () => {
        const key = activeRouteKey(draft);
        if (!key || key === draft.selectedKey) return false;
        draft.selectedKey = key;
        ui.refresh();
        return true;
    };

    return ui;
}

// "SERVICE FROM … TO …" — the read-out under the span boxes.
//
// The two boxes are the service itself, not a departure window (owner, 2026-02-24): span[0] is the
// first departure at a starting boundary and span[1] is the last arrival at an ending boundary.
// buildRuns() therefore drops generated departure slots whose final arrival would pass span[1].
// Meals can still move a run, so dutyReport() removes any generated tail that is late afterwards;
// a full timetable is judged as written and its span stays a label. The clock is the shift plan's,
// so the sentence and the duty table cannot disagree.
//
// The second end stop appears here too, with the clock the planner already controls through the link
// times and the standing time in this same view — so "the departure from the far end" is visible
// instead of having to be derived by hand.
function serviceDayLine(route, svc, cycleMinutes, shiftReport = null, tripMinutes = null) {
    const day = serviceDayWindow(route, svc);
    const nameOf = (stopId) => (state.stopDatabase && state.stopDatabase[stopId] && state.stopDatabase[stopId].name) || stopId || '?';
    const clock = (minute) => {
        const value = Math.round(Number(minute));
        if (!Number.isFinite(value)) return '—';
        // A run that ends at or past midnight is a real time to a passenger: 24:00 is the model's
        // arithmetic, not a clock. Say "00:00 next day" instead of a number no timetable prints.
        return value >= MINUTES_PER_DAY ? `${minutesToTime(value - MINUTES_PER_DAY)} next day` : minutesToTime(value);
    };
    if (!day) {
        const hasDepartures = expandDepartures(svc, { cycleMinutes }).out.length > 0;
        const why = hasDepartures
            ? 'this route has no drivable path yet, so when its last run ends cannot be computed'
            : 'this service expands to no departures, so there is no last run to follow';
        return `<div class="hint small" id="serviceDayReadout">Service end — <b>—</b> ${escapeHtml(why)}.</div>`;
    }
    // A route that returns to its first stop is a LOOP, and "leaves Stop 1 … reaches Stop 1" is a
    // sentence a planner has to decode. Say it as the round trip it is; a one-way run keeps the two
    // names and the direction of travel.
    const loop = day.firstStopId === day.endStopId;
    // The service clock the owner reads is the SHIFT PLAN's clock: the first departure at a start
    // boundary and the last arrival at an end boundary, after the planner has moved runs for meals.
    // The raw departure window would hide a plan that ends later than the window says it should.
    const plannedRuns = shiftReport && Array.isArray(shiftReport.runs) && shiftReport.runs.length
        ? shiftReport.runs
        : null;
    const firstDeparture = plannedRuns ? Math.min(...plannedRuns.map(run => Number(run.startMinute) || 0)) : day.firstDeparture;
    // The last arrival is the latest END among the planned runs. Its departure may be from an
    // internal end stop, not the first stop: a later short run can start there and still be the
    // service's last arrival. Pairing the max start with the max end invents a round trip that
    // leaves at 19:28 and is back at 21:13, so name the run that actually ends last.
    const lastRun = plannedRuns
        ? plannedRuns.reduce((last, run) => (Number(run.endMinute) > Number(last.endMinute) ? run : last), plannedRuns[0])
        : null;
    const lastDeparture = lastRun ? Number(lastRun.startMinute) : day.lastDeparture;
    const lastArrival = lastRun ? Number(lastRun.endMinute) : day.lastArrival;
    const lastStartsAtFirst = !lastRun || String(lastRun.startStopId) === String(day.firstStopId);
    const runCount = plannedRuns ? plannedRuns.length : day.runCount;
    // The far-end clocks are the PLANNED runs' own calls. A raw full-route clock stops at the
    // last full-route departure, so on route 39 it printed a 21:40 call while the last run started
    // at that very stop at 21:46. Read every planned run's call there and keep the latest departure;
    // the arrival that precedes it is the stand a passenger sees. Fall back to the raw clock only
    // when the report has no stop-by-stop times.
    const farEnds = day.endStops
        .filter(stop => stop.stopId !== day.endStopId)
        .map(stop => {
            let best = null;
            if (plannedRuns) {
                for (const run of plannedRuns) {
                    for (const call of run.stopTimes || []) {
                        if (String(call.stopId) !== String(stop.stopId)) continue;
                        const depart = Number(call.departMinute);
                        const arrive = Number(call.arriveMinute);
                        if (!Number.isFinite(depart) || !Number.isFinite(arrive)) continue;
                        if (!best || depart > best.depart || (depart === best.depart && arrive > best.arrive)) {
                            best = { arrive, depart };
                        }
                    }
                }
            }
            const arrive = best ? best.arrive : stop.arriveMin;
            const depart = best ? best.depart : stop.departMin;
            const stand = Math.max(0, depart - arrive);
            return `at ${escapeHtml(nameOf(stop.stopId))} it arrives ${clock(arrive)} and leaves ${clock(depart)}${stand ? ` after ${Math.round(stand)} min standing` : ''}`;
        })
        .join('; ');
    const lastRunLine = lastStartsAtFirst
        ? (loop
            ? `the last bus leaves ${escapeHtml(nameOf(day.firstStopId))} at ${clock(lastDeparture)} and is back there at ${clock(lastArrival)}`
            : `the last bus leaves ${escapeHtml(nameOf(day.firstStopId))} at ${clock(lastDeparture)} and reaches ${escapeHtml(nameOf(day.endStopId))} at ${clock(lastArrival)}`)
        : `the last run starts at ${escapeHtml(nameOf(lastRun.startStopId))} at ${clock(lastDeparture)} and `
            + `${loop ? 'is back at' : 'reaches'} ${escapeHtml(nameOf(day.endStopId))} at ${clock(lastArrival)}`;
    // A Basic day with no end box is not compared with the stored placeholder: the promise is the
    // shift-rules limit, and the fleet/frequency decide where inside it the last run actually ends.
    const openEnd = svc.mode === 'basic' && svc.spanEndOpen === true;
    const openLimit = openEnd
        ? Number(svc.span[0]) + basicWallMinutes((shiftReport && shiftReport.rules) || {})
        : null;
    const pastWindow = plannedRuns && svc.mode !== 'timetable' && !openEnd && lastArrival > Number(svc.span[1]);
    const windowLine = openEnd
        ? `The end box is blank, so the shift rules allow until ${clock(openLimit)}; the fleet and interval place the last arrival at ${clock(lastArrival)}.`
        : 'The two boxes above are the service itself: the first departure at a start boundary and the last arrival at an end boundary.';
    return `<div class="hint small" id="serviceDayReadout" style="margin:-2px 0 8px;">
        Service runs <b>${clock(firstDeparture)} → ${clock(lastArrival)}</b>: ${lastRunLine}
        (${Math.round(Number.isFinite(tripMinutes) ? tripMinutes : day.travelMinutes)} min ${loop ? 'round trip' : 'run'}, ${runCount} run${runCount === 1 ? '' : 's'}).
        ${farEnds ? `The latest call at the other end stop: ${farEnds}. ` : ''}${windowLine}
        ${pastWindow ? `<b>The plan's last arrival is ${Math.round(lastArrival - Number(svc.span[1]))} min after the box</b>: the timetable says what it does; change the box or the plan to make them agree.` : ''}
    </div>`;
}

// The route's own end stops, with the time the vehicle stands at each. No end stops means no
// standing time — a circular route has none, and the panel says so instead of showing empty fields.
function dwellTable(entry, dwell) {
    const nameOf = (stopId) => (state.stopDatabase && state.stopDatabase[stopId] && state.stopDatabase[stopId].name) || stopId;

    if (!dwell.hasEndStops) {
        return `
            <div class="editor-col-title" style="margin-top:10px;">Time standing at end stops</div>
            <div class="hint small">
                This route has <b>no end stops marked</b> — as a circular route would not — so there is
                nowhere the run pauses and no time is added here. Mark a stop with 🛑 in the route stop
                list if the bus really does wait there. Driver breaks and lunch breaks on such a route
                are part of <b>shift planning</b>, not of the cycle a frequency needs.
            </div>`;
    }

    const rows = dwell.rows.map(row => `
        <tr class="${row.entered ? 'row-manual' : ''}">
            <td>${escapeHtml(nameOf(row.stopId))}</td>
            <td class="hint small">applied ${row.appliedCount === 1 ? 'once' : row.appliedCount + ' times'} per run</td>
            <td>
                <input type="number" min="0" max="${MAX_DWELL_MINUTES}" step="1" style="width:74px;"
                       value="${row.entered ? row.minutes : ''}"
                       placeholder="${DEFAULT_DWELL_MINUTES}"
                       data-field="stop-dwell" data-stop="${escapeHtml(row.stopId)}"
                       title="How long the vehicle stands here">
            </td>
        </tr>`).join('');

    return `
        <div class="editor-col-title" style="margin-top:10px;">Time standing at end stops</div>
        <div class="hint small">
            One row per end stop — the stops marked 🛑 in the route stop list, which are also where the
            route splits into legs. Every one of them is counted <b>once per run</b>, including the one
            the run starts from: the bus stands there before it leaves again, and a frequency has to pay
            for that. Time there lengthens the cycle, so it raises the fleet a frequency needs; how the
            time is spent does not matter.
            Blank means the department default of ${DEFAULT_DWELL_MINUTES} min.
            This route adds <b>${dwell.totalMinutes} min</b> per cycle over ${dwell.pauseCount} pause${dwell.pauseCount === 1 ? '' : 's'}.
        </div>
        <table class="block-table">
            <thead><tr><th>End stop</th><th>Applies</th><th>Standing (min)</th></tr></thead>
            <tbody>${rows}</tbody>
        </table>
        <div class="editor-btn-row">
            <button class="mini-btn" data-act="clear-dwell" title="Back to the ${DEFAULT_DWELL_MINUTES} minute default">reset all</button>
        </div>`;
}

// One lap, as the track engine measures it — the same cycle the capacity report and the allocation
// drive, and therefore the same departures. This used to be `profile.path.totalMinutes +
// describeDwell().totalMinutes`, which disagrees with the track (route 3: 103 min against 97.3), so
// 'fleet' mode's derived headway here described a different bus from the one the assignment moved.
// One function, one number (R14). Returns null when the route has no usable track, so the editor can
// say "needs a cycle time" instead of inventing one.
function cycleFor(route) {
    if (!route) return null;
    const minutes = Number(routeCycleMinutes(route));
    return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

// THE ROUTE PICKER AND THE ACTIVE ROUTE ARE ONE THING (owner, 2026-02-20) — the same rule the
// departure table below follows: reading takes the active route, writing goes through
// window.selectRoute, so this pane cannot describe a route the rest of the app is not on.
function activeRouteKey(draft) {
    const opKey = state.activeOperatorName;
    const routeKey = state.activeRouteName;
    if (!opKey || !routeKey) return '';
    return draft.routes.some(r => r.opKey === opKey && r.routeKey === routeKey) ? `${opKey}||${routeKey}` : '';
}

function selectActiveRoute(key) {
    const parts = String(key || '').split('||');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return false;
    try {
        if (typeof window !== 'undefined' && typeof window.selectRoute === 'function') {
            window.selectRoute(parts[0], parts[1]);
            return true;
        }
    } catch (e) {
        console.error('Selecting the service route failed:', e);
    }
    return false;
}

function renderSchedule(draft) {
    const entry = draft.routes.find(r => `${r.opKey}||${r.routeKey}` === draft.selectedKey);
    const current = draft.routeState[draft.selectedKey];
    // Read through normalizeService so a blank end or a missing fleet is shown as it will be saved;
    // the draft itself stays untouched until the planner changes a field.
    const svc = normalizeService(current.service);
    const view = svc;
    const dayName = activeDayName();
    const noService = current.service.noService === true;
    // This day has a schedule of its own, so it can also give it back to the base.
    const ownDay = resolveService(entry.route, state.activeDayTypeId).source === 'dayType';
    const removing = current.removeOverride === true;
    // The two span boxes show what the planner typed, not the normalized fallback: a day typed as
    // 05:00-05:00 must stay on screen for the validation error to make sense. Everything else reads
    // the normalized `svc`.
    const rawSpan = Array.isArray(current.service.span) ? current.service.span : null;
    const spanStart = rawSpan && Number.isFinite(Number(rawSpan[0])) ? Number(rawSpan[0]) : view.span[0];
    const spanEndRaw = rawSpan && rawSpan[1] != null && Number.isFinite(Number(rawSpan[1]))
        ? Number(rawSpan[1])
        : (current.service.spanEndOpen ? null : view.span[1]);
    const vehicles = state.vehicleLibrary || [];

    // Travel time per link, from routeProfile so the editor and the preview cannot disagree.
    const { profile, rows: segmentRowsData } = segmentRows(entry.route);
    // Cycle = one lap plus the standing time at the ends, which is exactly what the fleet arithmetic
    // below uses. Computed BEFORE the departures, because 'fleet' mode derives its headway from it:
    // there the fleet is the input and the frequency is the answer.
    const cycleMinutes = cycleFor(entry.route);
    const dwell = describeDwell(entry.route);
    // The outbound leg, from the same profile the cycle uses: the shift planner passes it too, so a
    // wave's last bus finishes the leg it starts in both readings instead of losing the trip.
    const firstEndIndex = (Array.isArray(entry.route.stopRefs) ? entry.route.stopRefs : [])
        .findIndex((ref, index) => index > 0 && ref && ref.isEndStop);
    const firstLegMinutes = firstEndIndex > 0
        ? (Array.isArray(profile.links) ? profile.links : [])
            .slice(0, firstEndIndex)
            .reduce((sum, link) => sum + (Number(link.minutes) || 0), 0)
        : null;
    const stats = serviceStats(svc, { cycleMinutes, rules: state.dutyRules || {}, firstLegMinutes });
    const basic = svc.mode === 'basic'
        ? basicPlan(svc, { cycleMinutes, rules: state.dutyRules || {}, firstLegMinutes })
        : null;
    const expanded = expandDepartures(svc, { cycleMinutes, rules: state.dutyRules || {}, firstLegMinutes });
    const fleet = routeFleet(expanded.out, profile.path, profile.speedKmH, dwell.totalMinutes);
    // "Runs" is the SHIFT PLANNER's count, not the number of entries in the departure list. A
    // generated route turns one departure into one run per end-stop-to-end-stop leg, and the shift
    // planner is the only place that decides how those legs become a driver's and a bus's day. A
    // failed plan is shown as the raw departure count with the reason in the note rather than as a
    // made-up number: the service editor is not the place that invents a plan.
    let shiftRuns = null;
    let shiftError = null;
    let shiftReport = null;
    try {
        shiftReport = dutyReport(entry.route, svc, state.dutyRules || {}, {
            // The service pane PLANS the day it is describing, so it reads the repaired plan (a day
            // cut in the middle when the shift clock cannot cover it), not the unrepaired one.
            shiftCuts: true,
            dayTypeId: state.activeDayTypeId,
            routeKey: `${entry.opKey}||${entry.routeKey}`
        });
        if (shiftReport && Array.isArray(shiftReport.runs)) shiftRuns = shiftReport.runs.length;
    } catch (error) {
        shiftError = (error && error.message) || String(error);
    }
    const runCount = shiftRuns == null ? stats.departures : shiftRuns;
    // The fleet a precise day really needs: the buses the shift plan fills. A blank Vehicles box on a
    // precise day means this number, and the chaining decides it.
    const plannedFleet = shiftReport && Number(shiftReport.vehicles) >= 1
        ? Math.floor(Number(shiftReport.vehicles))
        : null;
    // WORST GAP is the LARGEST HEADWAY OF THE DAY: the widest interval between two departures the PLAN
    // makes on ONE LEG, over every leg the plan runs (a leg is the stop pair a run connects) — not a gap in the service spec's own
    // list, not the wait from the span start to the first departure (neither is a headway), and not the
    // first stop alone, which understated the day (Route 39: 64 min at the terminus, 89 min at the far
    // end stop, owner, 2026-12-07). Garage runs are not departures, so they never fill a hole.
    // The shift report carries the whole picture now (worst gap, its stop, the plan's own interval
    // and the gaps over 1.5 x it), so the pane reads ONE figure instead of deriving a second one.
    const headway = shiftReport && shiftReport.headway ? shiftReport.headway : null;
    const worstGap = (() => {
        if (headway && headway.worst) {
            const best = { ...headway.worst };
            const stop = state.stopDatabase && state.stopDatabase[best.stopId];
            best.stopName = (stop && stop.name) || best.stopId;
            return best;
        }
        const byStop = new Map();
        for (const run of (shiftReport && Array.isArray(shiftReport.runs) ? shiftReport.runs : [])) {
            if (!run || run.garage === true) continue;
            const at = Math.round(Number(run.startMinute));
            if (!Number.isFinite(at)) continue;
            const stopId = String(run.startStopId);
            if (!byStop.has(stopId)) byStop.set(stopId, []);
            byStop.get(stopId).push(at);
        }
        let best = null;
        for (const [stopId, minutes] of byStop) {
            minutes.sort((a, b) => a - b);
            for (let i = 1; i < minutes.length; i++) {
                const gap = minutes[i] - minutes[i - 1];
                if (!best || gap > best.minutes) best = { minutes: gap, from: minutes[i - 1], to: minutes[i], stopId };
            }
        }
        if (best) {
            const stop = state.stopDatabase && state.stopDatabase[best.stopId];
            best.stopName = (stop && stop.name) || best.stopId;
            return best;
        }
        return stats.maxGap == null ? null : { minutes: stats.maxGap, from: stats.maxGapFrom, to: stats.maxGapTo };
    })();
    // The stat's own sentence: the widest gap and where it is, the rhythm the plan actually runs at,
    // and the worst holes by name. All of it comes from the report, so the pane and the duty plan can
    // never disagree about which stop lost its departures.
    const holeTitle = (() => {
        const parts = ['The largest headway of the day: the widest interval between two departures the plan makes at one stop'
            + (worstGap && worstGap.stopName ? ' — here at ' + worstGap.stopName : '') + ' (garage runs excluded)'];
        if (headway && headway.intervalMin != null) {
            parts.push('the plan runs at about ' + Math.round(headway.intervalMin) + ' min');
        }
        const holes = headway && Array.isArray(headway.holes) ? headway.holes.slice(0, 4) : [];
        if (holes.length) {
            parts.push(holes.length + ' of ' + headway.holeCount + ' hole' + (headway.holeCount === 1 ? '' : 's')
                + ' over 1.5× that interval: '
                + holes.map(hole => {
                    // A HOLE IS ON A LEG, so it is named by both ends (owner, 2026-12-08). A stop
                    // name alone hid that a short branch's departure was being counted as service.
                    const nameOf = (id) => {
                        const stop = id && state.stopDatabase && state.stopDatabase[id];
                        return (stop && stop.name) || id || '?';
                    };
                    const leg = hole.fromStopId && hole.toStopId
                        ? nameOf(hole.fromStopId) + ' → ' + nameOf(hole.toStopId)
                        : nameOf(hole.stopId);
                    return hole.minutes + ' min on ' + leg + ' (' + clockOfDay(hole.fromMinute)
                        + '–' + clockOfDay(hole.toMinute) + ')';
                }).join('; '));
        }
        return escapeHtml(parts.join(' · '));
    })();
    // A staggered day is not served by the whole fleet at once, so "every X min" must come from the
    // plan's own waves instead of cycle / fleet (route 74: 5.8 min shown against a real 11.6).
    const staggeredHeadway = basic && basic.waves > 1 && basic.lowestHeadway != null ? basic.lowestHeadway : null;
    const derivedHeadway = staggeredHeadway != null ? staggeredHeadway : fleetHeadwayMinutes(svc.fleetSize, cycleMinutes);
    // Warnings from the service plan AND from the shift plan: the interval may fit the fleet while
    // the day's shifts still cannot use exactly that many buses. Both are shown in the same place.
    const basicWarnings = [...new Set([
        ...(basic ? basic.warnings : []),
        ...(shiftReport && Array.isArray(shiftReport.basicWarnings) ? shiftReport.basicWarnings : [])
    ])];
    // The field stays blank by design, but the owner must see the end the rules actually plan. The
    // plan reaches the latest band and then the first E-boundary call at/after it, so the shift
    // report's own serviceSpan is the honest placeholder when one is available.
    const derivedEnd = basic && Array.isArray(basic.span)
        ? Math.max(basic.span[1], Number(shiftReport && shiftReport.serviceSpan && shiftReport.serviceSpan[1]) || 0)
        : (view.spanEndOpen ? null : view.span[1]);
    const legChoices = [];
    const seenLegs = new Set();
    for (const row of segmentRowsData) {
        const key = `${row.fromStopId}||${row.toStopId}`;
        if (seenLegs.has(key)) continue;
        seenLegs.add(key);
        legChoices.push({ key, label: `${row.fromName} → ${row.toName}` });
    }
    // Rows come from the DRAFT array, never from the normalized copy the numbers use. The change
    // handler writes `peakBands[index]`, so the index on screen must be the index in the array that is
    // written: drawing the normalized (sorted, invalid-dropped) copy is what made a second period
    // edit the wrong band and ✕ delete the wrong row.
    const draftPeakBands = Array.isArray(current.service.peakBands) ? current.service.peakBands : [];
    const peakBandRows = draftPeakBands.map((band, i) => `
        <tr>
            <td><input type="time" step="900" value="${clockOfDay(band.from)}" data-field="peak-band" data-index="${i}" data-prop="from">${spanEndSuffix(band.from)}</td>
            <td><input type="time" step="900" value="${clockOfDay(band.to)}" data-field="peak-band" data-index="${i}" data-prop="to">${spanEndSuffix(band.to)}</td>
            <td>
                <select data-field="peak-band" data-index="${i}" data-prop="legKey">
                    <option value="" ${!band.legKey ? 'selected' : ''}>Whole route</option>
                    ${legChoices.map(choice => `<option value="${escapeHtml(choice.key)}" ${band.legKey === choice.key ? 'selected' : ''}>${escapeHtml(choice.label)}</option>`).join('')}
                    ${band.legKey && !legChoices.some(choice => choice.key === band.legKey) ? `<option value="${escapeHtml(band.legKey)}" selected>${escapeHtml(band.legKey)}</option>` : ''}
                </select>
            </td>
            <td><input type="number" min="${MIN_HEADWAY_MIN}" step="1" value="${band.headwayMin}" data-field="peak-band" data-index="${i}" data-prop="headwayMin"> min</td>
            <td><button class="mini-btn danger" data-act="remove-peak-band" data-index="${i}">✕</button></td>
        </tr>`).join('');
    const peakBandsReported = shiftReport && Array.isArray(shiftReport.basicPeakBands)
        ? shiftReport.basicPeakBands
        : [];
    const stopNameById = new Map();
    for (const ref of (Array.isArray(entry.route.stopRefs) ? entry.route.stopRefs : [])) {
        if (ref && ref.id) stopNameById.set(String(ref.id), ref.name || ref.id);
    }
    const peakReadout = peakBandsReported.length
        ? peakBandsReported.map(band => {
            const focus = legChoices.find(choice => choice.key === band.legKey);
            const from = minutesToTime(band.from);
            const to = minutesToTime(band.to);
            if (!band.legKey) {
                return `${from}–${to}: the whole route asks for every ${band.headwayMin} min; the fixed fleet keeps its base interval, and the planner warns when it cannot meet that.`;
            }
            if (!band.startStopId) {
                return `${from}–${to}: ${focus ? focus.label : band.legKey} — no legal short-turn yet; add a starting boundary before the segment and an ending boundary after it.`;
            }
            const startName = stopNameById.get(String(band.startStopId)) || band.startStopId;
            const endName = stopNameById.get(String(band.endStopId)) || band.endStopId;
            const count = Number(band.extras) || 0;
            return `${from}–${to}: ${focus ? focus.label : band.legKey} gets ${count} peak-only short-turn run${count === 1 ? '' : 's'} from ${startName} to ${endName} at every ${band.headwayMin} min; the rest of the route keeps the base interval.`;
        }).join('<br>')
        : '';
    const travelMinutes = profile.path.totalMinutes;
    const stopRefs = Array.isArray(entry.route.stopRefs) ? entry.route.stopRefs : [];
    const isLoop = stopRefs.length > 1 && String(stopRefs[0].id) === String(stopRefs[stopRefs.length - 1].id);
    const tripLabel = isLoop ? 'Round trip' : 'One-way trip';
    const linkCount = profile.links.length;
    const sharing = profile.links.map(l => routesSharingLink(l.fromStopId, l.toStopId, draft.selectedKey));
    const sharedLinks = sharing.filter(list => list.length).length;

    const routeList = draft.routes.map(r => {
        const key = `${r.opKey}||${r.routeKey}`;
        const described = draft.routeState[key] && draft.routeState[key].service ? ' •' : '';
        return `<button class="pattern-row ${key === draft.selectedKey ? 'active' : ''}" data-act="select-route" data-key="${escapeHtml(key)}">
            <span class="pattern-name">${escapeHtml(r.routeKey)}${described}</span>
            <span class="pattern-badge dim">${escapeHtml(r.opKey)}</span>
        </button>`;
    }).join('');

    const vehicleOptions = vehicles.length
        ? vehicles.map(v => `<option value="${escapeHtml(v.id)}" ${v.id === svc.vehicleId ? 'selected' : ''}>${escapeHtml(v.name)} — ${v.seated}+${v.capacity - v.seated} seats</option>`).join('')
        : `<option value="">— no vehicles yet —</option>`;

    const wait = stats.expectedWaitOut;
    const departurePreview = (svc.mode === 'timetable' ? svc.departures : [])
        .slice(0, 12).map(m => minutesToTime(m)).join(', ');

    const segmentTableRows = segmentRowsData.map(row => `
        <tr class="${row.isManual ? 'row-manual' : ''}">
            <td>${escapeHtml(row.fromName)} → ${escapeHtml(row.toName)}${row.straight ? ' <span class="dim">(straight)</span>' : ''}</td>
            <td>${row.km.toFixed(2)} km</td>
            <td class="dim">${row.derivedMinutes} min</td>
            <td>
                <input type="number" min="1" max="240" step="1" style="width:76px;"
                       value="${row.manualMinutes == null ? '' : row.manualMinutes}"
                       placeholder="${row.derivedMinutes}"
                       data-field="segment-time" data-from="${escapeHtml(row.fromStopId)}" data-to="${escapeHtml(row.toStopId)}"
                       title="Leave empty to derive from length ÷ speed">
            </td>
            <td>${row.isManual ? '<button class="mini-btn danger" data-act="reset-segment" data-from="' + escapeHtml(row.fromStopId) + '" data-to="' + escapeHtml(row.toStopId) + '" title="Back to length ÷ speed">↔</button>' : ''}</td>
            <td class="hint small">${sharing[row.index].length ? 'also on ' + escapeHtml(sharing[row.index].join(', ')) : ''}</td>
        </tr>`).join('');

    return `
    <div class="editor-cols">
        <aside class="editor-col-left">
            <div class="editor-col-title">Routes</div>
            <div class="pattern-list">${routeList}</div>
        </aside>

        <section class="editor-col-right">
            <div class="editor-col-title">${escapeHtml(entry.routeKey)} — <span class="dim">${escapeHtml(entry.opKey)}</span></div>

            <div class="editor-btn-row" style="margin-bottom:4px;background:#f6f7f9;padding:6px 8px;border-radius:6px;">
                <label class="field-label">Save for</label>
                <select data-field="save-scope">
                    <option value="day" ${draft.saveScope !== 'all' ? 'selected' : ''}>This day only — ${escapeHtml(dayName)}</option>
                    <option value="all" ${draft.saveScope === 'all' ? 'selected' : ''}>All days — base schedule</option>
                </select>
                ${draft.saveScope === 'all' ? '' : `<label class="hint small" style="margin-left:8px;"><input type="checkbox" data-field="no-service" ${noService ? 'checked' : ''}> No service on ${escapeHtml(dayName)}</label>`}
                ${ownDay && draft.saveScope !== 'all' ? `<button type="button" class="mini-btn " data-act="remove-day-override" title="Delete this day's own schedule; the day uses the base schedule again">${removing ? '↺ Keep this day\'s schedule' : '🗑 Remove this day\'s schedule'}</button>` : ''}
            </div>
            <div class="hint small">
                ${draft.saveScope === 'all'
                    ? 'The base schedule is used by every day type that has no schedule of its own.'
                        + (ownDay ? ` <b>${escapeHtml(dayName)} has its own schedule, so it keeps it.</b> Remove it there to make the base apply.` : '')
                    : `This schedule is saved only for <b>${escapeHtml(dayName)}</b>. Other day types keep their own schedule or the base.`}
            </div>
            ${removing ? `<div class="hint small" style="border-left:3px solid #8a6d3b;padding:6px 8px;margin:6px 0;color:#8a6d3b;"><b>${escapeHtml(dayName)} will use the base schedule.</b> Save to delete this day's own schedule. The values below are not saved for this day.</div>` : ''}
            ${noService ? `<div class="hint small" style="border-left:3px solid #842029;padding:6px 8px;margin:6px 0;color:#842029;"><b>No service on ${escapeHtml(dayName)}.</b> The route is not planned that day. Untick the box to give it a schedule.</div>` : ''}

            <div class="tab-strip">
                 <button class="dir-tab ${svc.mode === 'basic' ? 'active' : ''}" data-act="set-mode" data-mode="basic">🕒 Basic</button>
                 <button class="dir-tab ${svc.mode === 'timetable' ? 'active' : ''}" data-act="set-mode" data-mode="timetable">📋 Precise</button>
                 ${svc.mode === 'basic' ? '<span class="hint small" style="margin-left:8px;">planner may auto-compress to legal shifts</span>' : ''}
            </div>

            <div class="editor-btn-row" style="margin-top:8px;">
                <label class="field-label">Vehicle</label>
                <select data-field="vehicle" style="flex:2;">${vehicleOptions}</select>
            </div>

            <div class="editor-btn-row">
                <label class="field-label">Fare collection</label>
                <select data-field="fare-collection" style="flex:2;">
                    ${FARE_COLLECTION_MODES.map(m => `<option value="${m}" ${current.fareCollection === m ? 'selected' : ''}>${FARE_COLLECTION_LABELS[m]}</option>`).join('')}
                </select>
            </div>
            <div class="hint small" style="margin:-4px 0 6px;">${FARE_COLLECTION_HINTS[current.fareCollection]}</div>

            ${svc.mode === 'basic' ? `
                <div class="editor-btn-row">
                    <label class="field-label">Start of first shift</label>
                    <input type="time" step="900" value="${minutesToTime(spanStart)}" data-field="span-from">
                    <label class="field-label">End of the last shift</label>
                    <input type="time" step="900" value="${spanEndRaw == null ? '' : clockOfDay(spanEndRaw)}" data-field="span-to" placeholder="${view.spanEndOpen && derivedEnd != null ? `${clockOfDay(derivedEnd)} from shift rules` : 'from shift rules'}"><span class="hint small">${spanEndRaw == null ? '' : spanEndSuffix(spanEndRaw)}</span>
                    ${view.spanEndOpen ? '' : `<label class="hint small" title="The end is tomorrow's clock: 05:00 to 05:00 next day is a full 24-hour service"><input type="checkbox" data-field="span-next-day" ${spanEndRaw != null && spanEndRaw >= MINUTES_PER_DAY ? 'checked' : ''}> next day</label>`}
                    ${view.spanEndOpen ? '' : '<button class="mini-btn" data-act="clear-end" title="Let the shift rules set the end of the day">↺ derive</button>'}
                </div>
                <div class="hint small">
                    The first bus enters its first run at a starting boundary here; it is a shift start, not the
                    first end-stop departure. Leave <b>End of the last shift</b> blank and the day is derived: the shift rules,
                    the latest time band, and the first E-boundary call after it. Fill it in only when the depot fixes the last shift.
                    ${view.spanEndOpen && derivedEnd != null ? `<br><b>The rules currently plan until ${minutesToTime(derivedEnd)}</b> — at least the end of the latest time band and its next E-boundary call. A shorter shift rule is reported as a warning, never silently used as the requested end.` : ''}
                </div>
                <div class="editor-btn-row">
                    <label class="field-label">Vehicles</label>
                    <input type="number" min="1" step="1" value="${view.fleetSize == null ? 1 : view.fleetSize}" data-field="fleet-size" style="width:80px;">
                    <span>${derivedHeadway == null ? '— needs the cycle time' : `&rArr; every ${derivedHeadway.toFixed(1)} min`}</span>
                </div>
                <div class="hint small">
                    This is the number of buses on the route all day, and every other plan works around it.
                    A bus takes <b>${cycleMinutes == null ? '—' : Math.round(cycleMinutes) + ' min'}</b> per cycle including the
                    standing time at the ends, so the base interval is <b>${basic == null || basic.baseHeadway == null ? '—' : basic.baseHeadway.toFixed(1) + ' min'}</b>.
                    Basic never adds a bus to fix a shift: if a peak asks for more than this fleet, it says how many.
                </div>
                ${basicWarnings.length ? `<div class="hint small" style="color:#842029;border-left:3px solid #842029;padding-left:8px;">${basicWarnings.map(escapeHtml).join('<br>')}</div>` : ''}

                <div class="editor-col-title" style="margin-top:10px;">Peak-heavy intervals</div>
                <div class="hint small">
                    Leave a segment on <b>Whole route</b>, or pick the segment you want to serve <b>best</b>.
                    It is the focus of the peak, not the worst-served part. Basic keeps the base interval
                    over the whole route and adds peak-only short-turn runs at that segment: buses gather at
                    the enclosing end stops and run the focus in the peak direction, while the rest of the route
                    and the other direction are allowed to be less frequent. That is what a peak period is for. The
                    base interval still applies outside every period.
                </div>
                ${draftPeakBands.length ? `
                <table class="block-table">
                    <thead><tr><th>From</th><th>To</th><th>Focus segment</th><th>Every</th><th></th></tr></thead>
                    <tbody>${peakBandRows}</tbody>
                </table>` : '<div class="hint small">No peak-heavy periods: the base interval applies all day.</div>'}
                ${peakReadout ? `<div class="hint small" style="border-left:3px solid #0d6efd;padding-left:8px;">${peakReadout}</div>` : ''}
                <div class="editor-btn-row">
                    <button class="mini-btn" data-act="add-peak-band">＋ Add period</button>
                    ${draftPeakBands.length ? '<button class="mini-btn danger" data-act="clear-peak-bands">Clear periods</button>' : ''}
                </div>
            ` : `
                <div class="editor-btn-row">
                    <label class="field-label">First departure</label>
                    <input type="time" step="900" value="${minutesToTime(view.span[0])}" data-field="span-from">
                    <label class="field-label">Last arrival</label>
                    <input type="time" step="900" value="${spanEndRaw == null ? '' : clockOfDay(spanEndRaw)}" data-field="span-to"><span class="hint small">${spanEndRaw == null ? '' : spanEndSuffix(spanEndRaw)}</span>
                    <label class="hint small" title="The end is tomorrow's clock: 05:00 to 05:00 next day is a full 24-hour service"><input type="checkbox" data-field="span-next-day" ${spanEndRaw != null && spanEndRaw >= MINUTES_PER_DAY ? 'checked' : ''}> next day</label>
                </div>
                <div class="editor-col-title" style="margin-top:10px;">Departure times from the first stop</div>
                <textarea data-field="timetable" rows="3" style="width:100%;font-family:monospace;"
                          placeholder="07:00 07:15 07:30 07:45">${escapeHtml(timesToText(view.departures))}</textarea>
                <div class="hint small" style="margin-top:10px;">
                    Times are departures from the route's <b>first stop</b>. One departure is one full
                    traversal of the stop list, which already includes the way back where the route has one —
                    so there is nothing to enter for the other direction. A loop worked in both directions is
                    <b>two routes</b>. Editing this list clears every per-run From/To span: use the departures
                    table for runs that start or end mid-route. <b>Pasting times adds them</b> to the list;
                    clear the box to start again.
                </div>
                ${departurePreview ? `<div class="hint small">First departures: ${escapeHtml(departurePreview)} …</div>` : ''}
                <div class="editor-btn-row">
                    <label class="field-label">Vehicles</label>
                    <input type="number" min="1" step="1" style="width:80px;" data-field="fleet-size"
                           value="${view.fleetSize == null ? '' : view.fleetSize}"
                           placeholder="${plannedFleet == null ? '' : plannedFleet}">
                    <span class="hint small">${view.fleetSize == null
                        ? (plannedFleet == null
                            ? 'derived from the departures once the day can be planned'
                            : `derived from these departures: ${plannedFleet} bus${plannedFleet === 1 ? '' : 'es'}`)
                        : `these departures are assigned to ${view.fleetSize} bus${view.fleetSize === 1 ? '' : 'es'}`}</span>
                </div>
                <div class="hint small">
                    Leave <b>Vehicles</b> blank and the fleet comes from the departures: the plan works out how
                    many buses they need. Set a number and the engine gives these typed departures to exactly
                    that many buses, and spreads the day across all of them. A departure no bus can reach in
                    time is named under the plan; it is never put on a bus that is already out.
                </div>
            `}
            ${serviceDayLine(entry.route, view, cycleMinutes, shiftReport, travelMinutes)}

            ${dwellTable(entry, dwell)}
            </div>

            <details class="fold-block">
                <summary>Time per segment <span class="dim">${travelMinutes == null ? '' : '· ' + travelMinutes.toFixed(0) + ' min end to end'}</span></summary>
                <div class="hint small">
                    Every link starts at length ÷ speed. Type a time where the road is slow or fast; leave it blank to keep the default.
                    A time typed here belongs to the link, so <b>every other route over the same two stops uses it too</b>.
                    ${profile.manual.manual ? `<b>${profile.manual.manual} of ${linkCount}</b> links have times you set.` : ''}
                    ${sharedLinks ? `<span class="dim">${sharedLinks} link(s) are also used by other routes.</span>` : ''}
                </div>
                <table class="block-table">
                    <thead><tr><th>Segment</th><th>Length</th><th>From speed</th><th>Your time (min)</th><th></th><th>Shared with</th></tr></thead>
                    <tbody>${segmentTableRows || '<tr><td colspan="6" class="hint">This route has no segments yet.</td></tr>'}</tbody>
                </table>
            </details>

            <div class="stat-strip">
                ${svc.mode === 'basic' ? `<div class="stat" title="The planner's vehicle count is the fleet; Basic works every other decision around it"><span>Vehicles</span><strong>${shiftReport ? shiftReport.vehicles : '—'} / ${view.fleetSize || 1}</strong></div>` : ''}
                ${svc.mode === 'basic' ? `<div class="stat" title="${staggeredHeadway != null ? 'The interval the staggered day actually runs at: the fleet is split across ' + basic.waves + ' waves, so only the widest wave is on the road at once' : 'The shortest interval this fleet can sustain on this cycle'}"><span>Fastest interval</span><strong>${basic && basic.lowestHeadway != null ? basic.lowestHeadway.toFixed(1) + ' min' : '—'}</strong></div>` : ''}
                <div class="stat" title="The shift planner's run count: one end-stop-to-end-stop leg is one run"><span>Runs</span><strong>${runCount}</strong></div>
                <div class="stat" title="${isLoop ? 'The route returns to its first stop, so this is the full round trip: out, stand, back, stand.' : 'One end-to-end trip.'}"><span>${tripLabel}</span><strong>${travelMinutes == null ? '—' : travelMinutes.toFixed(0) + ' min'}</strong></div>
                <div class="stat"><span>Average wait</span><strong>${wait == null ? '—' : wait.toFixed(1) + ' min'}</strong></div>
                 <div class="stat" title="${holeTitle}"><span>Worst gap</span><strong>${worstGap == null ? '—' : worstGap.minutes + ' min' + (worstGap.from != null ? ' (' + clockOfDay(worstGap.from) + '–' + clockOfDay(worstGap.to) + ')' : '')}${headway && headway.holeCount ? ' · ' + headway.holeCount + ' hole' + (headway.holeCount === 1 ? '' : 's') : ''}</strong></div>
                <div class="stat"><span>Span</span><strong>${stats.spanHours.toFixed(1)} h</strong></div>
                <div class="stat"><span>Full cycle</span><strong>${fleet.cycleMinutes == null ? '—' : fleet.cycleMinutes.toFixed(0) + ' min'}</strong></div>
            </div>
            <div class="hint small">
                <b>Runs</b> comes from the shift planner: a generated departure becomes one run per end-stop-to-end-stop leg,
                so this is the same count the Duties &amp; shifts view works with, not a second guess from the departure list.
                ${shiftError ? '<span style="color:#842029;">The shift plan could not be built, so this is the raw departure count (' + escapeHtml(shiftError) + ').</span>' : ''}
                A full cycle is ${fleet.cycleMinutes == null ? '—' : fleet.cycleMinutes.toFixed(0) + ' min'} (out, turn around, back, turn around),
                the lap plus <b>${fleet.standingMinutes} min</b> of standing at end stops.
                ${svc.mode === 'basic'
                    ? 'The vehicle count above is the planner\'s input, not a number this panel invents: one block is one vehicle, and Fleet shows the same blocks and duties.'
                    : 'One block is one vehicle; that block partition belongs to shift planning and Fleet, where the runs are assigned to buses and drivers.'}
            </div>
            <div class="hint small">
                Average wait is computed from the departures themselves: for perfectly regular service it is half the
                headway, and it gets worse when buses bunch. ${stats.assumedReturn ? 'Incoming times are assumed to mirror outgoing.' : ''}
            </div>

            <div class="editor-btn-row" style="margin-top:10px;">
                <button class="mini-btn" data-act="preview">🚌 Preview vehicle movement</button>
            </div>
            <div class="hint small">
                The preview shows where vehicles physically are, from this schedule. It does not estimate passengers:
                boardings and unmet demand are derived from demand, not from the timetable.
            </div>
        </section>
    </div>`;
}
