// animationPanel.js — 2.4.6's day animation: one scrubber, zero invented buses, no second dot layer.
//
// This is the UI half of 2.4.6: `vehiclePositions.js` says WHERE a vehicle is, and this module arranges
// a scrubber, a clock and a filter. It paints NO vehicle of its own: the coloured circles belong to
// busLayer.js and the Vehicles toggle. There is no
// arithmetic here that could disagree with the timetable, because there is no arithmetic here at
// all: every position comes from `trackPositions(track, minute)`.
//
// WHAT THE PANEL IS ALLOWED TO SAY
//
// The label is "schedule + kinematics — derived positions", and it is on screen at all times, not in
// a tooltip. A moving dot is the most persuasive thing on a map, so it has to say what it is: a run
// on a timetable, moving at the stated speed along the route's own geometry. It carries NO loads and
// NO boardings (that is 2.4.3/2.4.4's question) and NO invented vehicle identity: a run is a run
// until duties and blocks land in 2.5.0, which is why the scrubber's boundary marks are labelled
// "run boundaries, not buses" rather than being drawn as fleet.
//
// ONE CLOCK, ONE PICTURE — AND IT IS THE APP'S CLOCK. Since 2.4.7 this panel keeps no minute of its
// own: `simulationClock.js` owns it (state.simulationMinute, which the sidebar's time field and the
// bus markers already read), and this panel writes that same value from its scrubber and its Play
// button and subscribes with `onSimulationMinute`. So "where are the buses at 08:00" has one answer:
// the dots here and the bus markers on the map are asked the same minute. Playback still integrates
// real elapsed time (never a frame count, so a slow frame does not make the day run slow) and then
// publishes the whole minute, because the engine and the bus layer are minute-precision surfaces.
// Scrubbing pauses playback, and a minute chosen anywhere else (the time field, bus preview) pauses
// it too: one still frame, not two clocks fighting. A minute outside this panel's selected window is
// shown honestly rather than snapped away — the window is what this panel sweeps, not a fence around
// the app's clock.
//
// NO VEHICLE DOTS HERE. The old animation canvas painted a second set of small blue dots over the
// map. That layer is gone: with the Vehicles toggle off the map shows nothing extra, and with it on
// it shows the busLayer circles, whose colour is the load band. The panel only reports how many
// scheduled positions exist; it never creates a marker, a `divIcon` or a per-vehicle DOM node.
//
// HONEST FAILURE. Three different empty pictures are kept apart on purpose:
//   * no routes switched on           -> "No routes are switched on…"
//   * routes with no service          -> "No service is set for X…" (nothing was guessed)
//   * service but no run in the window -> "No departures in 07:00–10:00…"
//   * a window with runs but no vehicle on the road at this minute -> "No vehicle is on the road at
//     08:12." Each of those reads differently because each means something different, and only one
//     of them is "the animation is broken".
//
// MOUNTING (the host contract; the shell owns this line, not this module):
//
//   import { mountAnimationPanel } from './animationPanel.js';
//   const panel = mountAnimationPanel(document.getElementById('animationPanelHost'), {
//       map: window.ufaMap,          // required: the EXISTING Leaflet map, never a second one
//       getRoutes,                   // optional: () => entries (default: visible routes)
//       getWindow                    // optional: () => ({ startMin, lengthMin })
//   });
//
// `getRoutes()` may return `visibleRoutes(state.activeDayTypeId)` from simulationBuses.js (the
// sidebar's own list, service already resolved), bare route objects, or `{ opKey, routeKey, route,
// service }`. `getWindow()` returns the active period's window, or omit it for the active period /
// the whole day. The host div only needs to exist; the shell mounts it in the SIDEBAR beside the
// route editor, so the clock is always visible and never covers the map.
// `busControls` is an optional element (`#simulationPanel` — time field, +5, the Vehicles toggle and
// the summary) that the panel ADOPTS into its controls row, so the merged surface is one card. Since
// the owner's 2026-02-21 layout ruling that card lives in the SIDEBAR; the map keeps only the map.
//
// The panel returns `{ destroy, setMinute, play, pause, isPlaying, minute, refresh, element }`.
// `minute` is the shared clock's value, not a copy, and `setMinute` clamps into the panel's window and
// publishes through `simulationClock.js`, so the map's bus markers follow it.
// `refresh()` re-reads the routes and the window (call it when the sidebar or the period changes);
// `destroy()` removes every listener, the canvas, the note style and any pending animation frame,
// and is safe to call twice.

import { state } from './state.js';
import { simulationMinute, setSimulationMinute, onSimulationMinute } from './simulationClock.js';
import { escapeHtml } from './utils.js';
import { MINUTES_PER_DAY, minutesToTime } from './demandProfiles.js';
import { DEFAULT_PERIODS, periodLength } from './periods.js';
import { resolveService } from './operatingModel.js';
import { buildTrack, describeTrack, trackPositions } from './vehiclePositions.js';
import { DEFAULT_VEHICLE_CAP } from './animationLayer.js';

// The one sentence that must never scroll off this panel.
export const PANEL_ATTRIBUTION = 'schedule + kinematics — derived positions';

// Service-day minutes advanced per real second. A five-hour window plays in ten seconds, which is
// long enough to watch a peak build and short enough to keep watching.
export const DEFAULT_SPEED_MIN_PER_SEC = 30;

// Half the range input's thumb (10 px, set in the CSS below), in CSS pixels. The thumb travels from
// half a thumb in to half a thumb from the end, so a tick drawn edge to edge would sit up to 5 px
// away from where the slider actually is at the ends of the window. The tick canvas spans the whole
// track and both it and the cursor are inset by this much, so a mark and the thumb agree.
const THUMB_INSET = 5;

// The style element is shared by every mounted panel and removed only when the last one goes.
export const PANEL_STYLE_ID = 'ufa-anim-panel-style';

// The only map event this strip still listens for is a resize: it changes the width the run
// boundary marks are laid out in. A pan or a zoom moves the picture, but the panel now paints no
// vehicle dots of its own, so it must not repaint (or move the map) while the planner gestures.
const MAP_EVENTS = ['resize'];

const MARK_COLOURS = {
    departure: '#7cc4ff',
    arrival: '#5c6b80',
    axis: '#2a2f3a'
};

// ─────────────────────────────────────────────────────────────
// Pure parts. Everything below this line up to mountAnimationPanel() can be checked without a
// browser, a map or a canvas — which is why the panel's honesty rules are provable.
// ─────────────────────────────────────────────────────────────

function finite(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

// A window the engine can actually sweep: start inside the day, length positive, end inside the day.
//
// A period that wraps past midnight (the default night window is 19:00 → 07:00) cannot be a linear
// scrubber, and pretending otherwise would silently drop the second half. It is CLIPPED at midnight
// and flagged, so the panel can print the clip instead of animating a window that is not the one the
// planner selected.
export function normalizeWindow(raw) {
    const startRaw = finite(raw && raw.startMin, 0);
    const startMin = Math.max(0, Math.min(MINUTES_PER_DAY - 1, Math.round(startRaw)));
    const requested = finite(raw && raw.lengthMin, MINUTES_PER_DAY);
    const lengthWanted = requested > 0 ? requested : MINUTES_PER_DAY;
    const available = MINUTES_PER_DAY - startMin;
    const lengthMin = Math.max(1, Math.min(available, lengthWanted));
    return {
        startMin,
        lengthMin,
        endMin: startMin + lengthMin,
        // True when the requested window ran past midnight and had to be shortened.
        clipped: lengthWanted > available,
        requestedLengthMin: lengthWanted
    };
}

export function windowLabel(window) {
    const win = normalizeWindow(window);
    return `${minutesToTime(win.startMin)}–${minutesToTime(win.endMin)}`;
}

// The active period's window, or the whole day. This is the same `state.period` / `state.periods`
// pair allocation.js reports in, so the animation and the allocation are describing one slice of
// the clock. 'daily' (the default) means the whole day.
export function defaultWindow(source = state) {
    const id = source && source.period ? String(source.period) : 'daily';
    if (id !== 'daily') {
        const list = Array.isArray(source && source.periods) && source.periods.length
            ? source.periods
            : DEFAULT_PERIODS;
        const period = list.find(p => p && String(p.id) === id);
        if (period) {
            const lengthMin = periodLength(period.from, period.to);
            if (lengthMin > 0) return normalizeWindow({ startMin: finite(period.from, 0), lengthMin });
        }
    }
    return normalizeWindow({ startMin: 0, lengthMin: MINUTES_PER_DAY });
}

// The routes the panel animates when the host does not say. Same rule the sidebar uses: an operator
// that is switched off contributes nothing, a route that is switched off contributes nothing, and a
// selected operator narrows the picture to itself. No service is resolved here — normalizeEntries()
// does that, once, through operatingModel.resolveService().
export function defaultRoutes(source = state) {
    const operators = source && source.operators && typeof source.operators === 'object' ? source.operators : {};
    const activeOp = source && source.activeOperatorName ? String(source.activeOperatorName) : null;
    const out = [];
    for (const opKey of Object.keys(operators)) {
        const operator = operators[opKey];
        if (!operator || operator.visible === false) continue;
        if (activeOp && opKey !== activeOp) continue;
        const routes = operator.routes && typeof operator.routes === 'object' ? operator.routes : {};
        for (const routeKey of Object.keys(routes)) {
            const route = routes[routeKey];
            if (!route || route.visible === false) continue;
            out.push({ opKey, routeKey, route });
        }
    }
    return out;
}

// Clamp a minute into the window. A NaN minute is the window start, never NaN: a NaN would reach
// trackPositions() (which returns [] for it) and the panel would look empty for no stated reason.
export function clampMinute(minute, window) {
    const win = normalizeWindow(window);
    const m = Number(minute);
    if (!Number.isFinite(m)) return win.startMin;
    return Math.max(win.startMin, Math.min(win.endMin, m));
}

// Advance by a number of service-day minutes, reporting whether the window ran out. The caller
// decides what "ended" means (the panel stops and says so; a test can assert the boundary).
export function advanceMinute(minute, deltaMin, window) {
    const win = normalizeWindow(window);
    const from = clampMinute(minute, win);
    const delta = Number(deltaMin);
    if (!Number.isFinite(delta) || delta <= 0) return { minute: from, ended: from >= win.endMin };
    const next = from + delta;
    if (next >= win.endMin) return { minute: win.endMin, ended: true };
    return { minute: next, ended: false };
}

function serviceOf(entry, dayTypeId) {
    // Three shapes arrive here: nothing (resolve from the route), a bare service spec (as the
    // editors store it), or the { spec, source } wrapper simulationBuses.visibleRoutes() returns.
    const supplied = entry && entry.service ? entry.service : null;
    if (supplied && typeof supplied === 'object') {
        if ('spec' in supplied) {
            return { spec: supplied.spec && typeof supplied.spec === 'object' ? supplied.spec : null, source: supplied.source || 'entry' };
        }
        if ('mode' in supplied || 'span' in supplied || 'departures' in supplied || 'headwayBands' in supplied) {
            return { spec: supplied, source: 'entry' };
        }
    }
    const resolved = resolveService(entry && entry.route, dayTypeId);
    return { spec: resolved.spec || null, source: resolved.source || 'none' };
}

// One shape for "a route the panel can animate", whichever list the host handed over.
//
// `key` is stable across refreshes, so the filter selection and the per-panel track cache survive a
// sidebar edit that only re-created the objects. `label` is what the planner reads and what a
// position is tagged with for the layer's own filter.
export function normalizeEntries(list, dayTypeId = state.activeDayTypeId) {
    const raw = Array.isArray(list) ? list : [];
    const out = [];
    const seen = new Set();
    const labels = new Set();
    raw.forEach((item, index) => {
        if (!item) return;
        const route = item.route && typeof item.route === 'object' ? item.route : item;
        if (!route || typeof route !== 'object') return;
        const opKey = item.opKey != null ? String(item.opKey) : null;
        const routeKey = item.routeKey != null ? String(item.routeKey) : (route.name ? String(route.name) : `route ${index + 1}`);
        const key = item.key ? String(item.key) : `${opKey || ''}::${routeKey}`;
        if (seen.has(key)) return;
        seen.add(key);
        const base = item.label
            ? String(item.label)
            : (opKey ? `${opKey} · ${routeKey}` : (route.name ? String(route.name) : routeKey));
        // Two operators may name a route the same thing; the filter must not collapse them into one
        // option that animates only whichever was found first.
        let label = base;
        let suffix = 2;
        while (labels.has(label)) label = `${base} (${suffix++})`;
        labels.add(label);
        const service = serviceOf(item, dayTypeId);
        out.push({
            key,
            label,
            opKey,
            routeKey,
            route,
            serviceSpec: service.spec,
            serviceSource: service.source,
            corridor: item.corridor != null ? String(item.corridor) : (route.corridor != null ? String(route.corridor) : null)
        });
    });
    return out;
}

// The route/corridor filter, as a pure selection.
//
//   'all' (or absent)     every entry
//   'corridor:<name>'     every route whose corridor is <name>
//   anything else         the entry whose key, label or routeKey matches
//
// Filtering at the ENTRY level is what keeps a filtered-out route cheap: no track is built and no
// position is asked for, so a 171-route network costs the same as the route being inspected.
export function selectEntries(entries, selection) {
    const list = Array.isArray(entries) ? entries : [];
    const wanted = selection == null ? '' : String(selection);
    if (!wanted || wanted === 'all') return list.slice();
    if (wanted.startsWith('corridor:')) {
        const name = wanted.slice('corridor:'.length);
        return list.filter(entry => entry && entry.corridor === name);
    }
    return list.filter(entry => entry && (entry.key === wanted || entry.label === wanted || entry.routeKey === wanted));
}

// Every minute at which a run starts or ends inside the window. These are the scrubber's marks.
//
// They are RUN boundaries, not vehicle appearances: a run is one traversal of the stop list, and
// which physical bus works it is 2.5.0's question. `outside` counts the boundaries the window does
// not cover, so a clipped picture says so rather than looking like a short day.
export function runBoundaries(items, window) {
    const win = normalizeWindow(window);
    const marks = [];
    let runs = 0;
    let outside = 0;
    for (const item of Array.isArray(items) ? items : []) {
        const track = item && item.track ? item.track : item;
        if (!track || !Array.isArray(track.runs)) continue;
        const label = item && item.entry ? item.entry.label : null;
        runs += track.runs.length;
        for (const run of track.runs) {
            for (const kind of ['departure', 'arrival']) {
                const minute = Number(kind === 'departure' ? run.departureMinute : run.arrivalMinute);
                if (!Number.isFinite(minute)) continue;
                if (minute < win.startMin || minute > win.endMin) { outside++; continue; }
                marks.push({ kind, minute, runIndex: run.runIndex, label });
            }
        }
    }
    marks.sort((a, b) => a.minute - b.minute);
    return { marks, runs, outside, window: win };
}

// Where a minute sits on the scrubber's travel, 0..1. Clamped, because a mark exactly at the end of
// the window must land on the last pixel, not one past it.
export function markFraction(minute, window) {
    const win = normalizeWindow(window);
    const f = (Number(minute) - win.startMin) / win.lengthMin;
    return Number.isFinite(f) ? Math.max(0, Math.min(1, f)) : 0;
}

// Paint the run boundaries. Kept separate from the panel so a check can assert that the marks are
// where the runs say (and that a zero-run window paints no mark rather than a bare axis).
// `width`/`height` are in the units already applied to the context.
export function drawRunMarks(ctx, boundary, window, width, height, options = {}) {
    const win = normalizeWindow(window);
    const w = Math.max(0, Number(width) || 0);
    const h = Math.max(0, Number(height) || 0);
    const inset = Number.isFinite(Number(options.inset)) ? Number(options.inset) : THUMB_INSET;
    const span = Math.max(0, w - inset * 2);
    if (!ctx || typeof ctx.fillRect !== 'function' || !w || !h) return 0;

    if (typeof ctx.clearRect === 'function') ctx.clearRect(0, 0, w, h);

    // The axis, so an empty scrubber reads as "a scale with nothing on it" rather than a broken bar.
    if ('fillStyle' in ctx) ctx.fillStyle = MARK_COLOURS.axis;
    ctx.fillRect(inset, h - 1, span, 1);

    const marks = boundary && Array.isArray(boundary.marks) ? boundary.marks : [];
    let painted = 0;
    for (const mark of marks) {
        const x = Math.round(inset + markFraction(mark.minute, win) * span);
        const rising = mark.kind === 'departure';
        const tickHeight = rising ? Math.max(2, Math.round(h * 0.75)) : Math.max(2, Math.round(h * 0.4));
        if ('fillStyle' in ctx) ctx.fillStyle = rising ? MARK_COLOURS.departure : MARK_COLOURS.arrival;
        ctx.fillRect(x, h - tickHeight, 1, tickHeight);
        painted++;
    }
    return painted;
}

function labelList(labels) {
    const list = [...new Set((labels || []).filter(Boolean))];
    if (!list.length) return 'these routes';
    const shown = list.slice(0, 3).map(escapeHtml).join(', ');
    return list.length > 3 ? `${shown} and ${list.length - 3} more` : shown;
}

// The panel's words, as a pure function of what it knows. Four different empty pictures, four
// different sentences — plus the "showing" case, which reports how many of how many actually reached
// the screen after the engine's thinning and cap.
//
//   view = { entries, tracks: [{ label, runs, serviceSource, speedKmH, speedSourced, error }],
//            positions (count), stats, minute, window }
export function describePanel(view) {
    const entries = Array.isArray(view && view.entries) ? view.entries : [];
    const tracks = Array.isArray(view && view.tracks) ? view.tracks : [];
    const win = normalizeWindow(view && view.window);
    // The clock is the app's, so it is read as it is — not clamped into the window. Clamping here
    // would make the readout claim a minute the bus markers are not showing; the window is the
    // scrubber's span, so an outside minute is reported instead (see `outsideWindow` below).
    const rawMinute = view ? Number(view.minute) : NaN;
    const minute = Number.isFinite(rawMinute) ? rawMinute : win.startMin;
    const clock = minutesToTime(Math.floor(minute));
    const outsideWindow = minute < win.startMin || minute > win.endMin;
    const windowText = `${minutesToTime(win.startMin)}–${minutesToTime(win.endMin)}`;
    const runs = tracks.reduce((sum, track) => sum + (Number(track.runs) || 0), 0);
    const noService = tracks.filter(track => track.serviceSource === 'none').map(track => track.label);
    const failed = tracks.filter(track => track.error);
    const stats = view && view.stats ? view.stats : null;
    const positioned = Number(view && view.positions) || 0;

    const clipNote = win.clipped
        ? ' The selected window wraps past midnight and is clipped at 24:00: the service day is one clock, so the rest of the window is not animated.'
        : '';

    if (!entries.length) {
        return {
            kind: 'no-routes',
            drawable: false,
            message: 'No routes are switched on, so there is nothing to animate. Switch a route on in the sidebar.',
            runNote: '',
            statsNote: ''
        };
    }

    if (runs === 0) {
        const failedNote = failed.length
            ? ` ${failed.length === 1 ? 'One route' : `${failed.length} routes`} could not be built: ${labelList(failed.map(t => t.error))}.`
            : '';
        if (noService.length === tracks.length) {
            return {
                kind: 'no-service',
                drawable: false,
                message: `No service is set for ${labelList(noService)}, so there are no departures to animate.${failedNote}${clipNote}`,
                runNote: '',
                statsNote: ''
            };
        }
        const who = noService.length ? ` No service is set for ${labelList(noService)}.` : '';
        return {
            kind: 'no-departures',
            drawable: false,
            message: `No departures in ${windowText} for these routes.${who}${failedNote}${clipNote}`,
            runNote: '',
            statsNote: ''
        };
    }

    // One line on purpose: the panel shares a narrow column with the map. The full sentence (the
    // marks are run boundaries, not buses; duties arrive with 2.5.0) is the element's tooltip.
    const runNote = `${runs} run${runs === 1 ? '' : 's'} in ${windowText} · marks are run boundaries`;

    // The minute was chosen somewhere else (the merged time field, bus preview) and lies outside the
    // span this scrubber can express. Say so instead of drawing "no vehicle" — there may well be one,
    // and the map's bus markers are showing it at this same minute.
    if (outsideWindow) {
        return {
            kind: 'outside-window',
            drawable: true,
            message: `The clock is at <b>${clock}</b>, outside the window this animation sweeps (${windowText}). The scrubber is parked at the window edge; Play starts again at ${minutesToTime(win.startMin)}. The coloured map circles follow the same clock.${clipNote}`,
            runNote,
            statsNote: 'The scrubber sweeps only its window; the clock and the coloured map circles are not limited by it.'
        };
    }

    if (!positioned) {
        return {
            kind: 'no-vehicles',
            drawable: true,
            message: `No vehicle is on the road at ${clock}. ${runs} run${runs === 1 ? '' : 's'} serve ${windowText}.${clipNote}`,
            runNote,
            statsNote: ''
        };
    }

    const routesText = `${tracks.length} route${tracks.length === 1 ? '' : 's'}`;
    const parts = [`<b>${positioned}</b> scheduled vehicle position${positioned === 1 ? '' : 's'} at <b>${clock}</b> on ${routesText}. The map's coloured circles show them only while <b>Vehicles</b> is on.`];
    if (stats && stats.capped) parts.push(`${stats.capped} over the panel's information cap of ${stats.cap}.`);
    if (noService.length) parts.push(`No service is set for ${labelList(noService)}.`);
    // The filter is this strip's, not the map's: the bus circles come from the sidebar's route
    // switches and are not narrowed here. Say it rather than let two filters quietly disagree.
    const filterNote = view && view.filter && view.filter !== 'all'
        ? ` The route filter narrows this strip's count and marks only; the coloured circles on the map follow the sidebar's route switches.`
        : '';

    return {
        kind: 'showing',
        drawable: true,
        message: parts.join(' '),
        runNote,
        statsNote: 'The panel draws no vehicle of its own: the coloured circles are on the map, from the same clock, and a circle is a scheduled run, not a load.' + filterNote
    };
}

// ─────────────────────────────────────────────────────────────
// The panel itself.
// ─────────────────────────────────────────────────────────────

const PANEL_CSS = `
.ufa-anim-panel{display:flex;flex-direction:column;gap:4px;padding:6px 8px;background:rgba(17,20,26,.94);color:#d8dde6;border:1px solid #2a2f3a;border-radius:8px;font:12px/1.45 -apple-system,"Segoe UI",sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.35);box-sizing:border-box;}
.ufa-anim-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;}
.ufa-anim-title{font-weight:600;color:#f1f4f8;}
.ufa-anim-tag{font-size:11px;color:#8bd0ff;cursor:help;}
.ufa-anim-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.ufa-anim-btn{appearance:none;border:1px solid #35404f;background:#212936;color:#e6ecf5;border-radius:6px;padding:4px 10px;font:12px/1.3 inherit;cursor:pointer;}
.ufa-anim-btn:hover:not(:disabled){background:#2b3546;}
.ufa-anim-btn:disabled{opacity:.45;cursor:default;}
.ufa-anim-clock{font-variant-numeric:tabular-nums;font-weight:600;font-size:14px;color:#fff;}
.ufa-anim-window{font-size:10px;color:#8b95a5;white-space:nowrap;}
.ufa-anim-filter{display:flex;flex:1 1 90px;min-width:80px;}
.ufa-anim-filter .ufa-anim-select{width:100%;min-width:0;}
.ufa-anim-select{flex:1 1 80px;min-width:70px;background:#212936;color:#e6ecf5;border:1px solid #35404f;border-radius:6px;padding:3px 6px;font:12px/1.3 inherit;}
/* The sidebar's bus controls, adopted into this card by 2.4.7. They get their own line under the
   playback row so the time field, +5, the Vehicles toggle and the summary keep their own space. */
.ufa-anim-panel .sim-clock{display:flex;align-items:center;flex-wrap:nowrap;gap:4px;flex:1 1 100%;margin-top:0;padding-top:0;border-top:0;min-width:0;}
.ufa-anim-panel .sim-clock-label{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0;}
.ufa-anim-panel .sim-clock input[type="time"]{width:96px;background:#212936;color:#e6ecf5;border:1px solid #35404f;border-radius:6px;padding:3px 5px;font:12px/1.3 inherit;}
.ufa-anim-panel .sim-clock input[type="time"],.ufa-anim-panel .sim-clock .sim-step,.ufa-anim-panel .sim-clock .sim-toggle{flex:0 0 auto;}
.ufa-anim-panel .sim-clock .sim-step,.ufa-anim-panel .sim-clock .sim-toggle{padding:4px 6px;font-size:11px;line-height:1.3;white-space:nowrap;}
.ufa-anim-panel .sim-clock .sim-summary{flex:1 1 60px;min-width:0;margin:0;padding:0;border:0;border-radius:0;background:transparent;color:#9aa6b8;font-size:11px;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.ufa-anim-track{position:relative;height:26px;margin-top:2px;}
.ufa-anim-runs{position:absolute;left:0;right:0;top:0;height:14px;width:100%;pointer-events:none;}
.ufa-anim-cursor{position:absolute;top:0;width:2px;height:14px;background:#ffd166;pointer-events:none;transform:translateX(-1px);}
.ufa-anim-scrub{position:absolute;left:0;right:0;bottom:0;width:100%;height:12px;margin:0;background:transparent;appearance:none;-webkit-appearance:none;}
.ufa-anim-scrub::-webkit-slider-runnable-track{height:3px;background:#3a4150;border-radius:2px;}
.ufa-anim-scrub::-webkit-slider-thumb{-webkit-appearance:none;width:10px;height:10px;margin-top:-4px;border-radius:50%;background:#0d6efd;border:1px solid #fff;}
.ufa-anim-scrub::-moz-range-track{height:3px;background:#3a4150;border-radius:2px;}
.ufa-anim-scrub::-moz-range-thumb{width:10px;height:10px;border-radius:50%;background:#0d6efd;border:1px solid #fff;}
.ufa-anim-scrub:disabled{opacity:.45;}
.ufa-anim-note{font-size:11px;color:#9aa6b8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.ufa-anim-readout{font-size:11px;color:#cfd6e2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.ufa-anim-readout b{color:#fff;}
.ufa-anim-empty{padding:6px 8px;border-radius:6px;background:#3a2b14;border:1px solid #7a5a1e;color:#f0d9a6;font-size:11px;}
.ufa-anim-empty[hidden]{display:none;}
`;

function tag(doc, name, className) {
    const node = doc.createElement(name);
    if (className && node.className !== undefined) node.className = className;
    return node;
}

function ensureStyle(doc) {
    const existing = typeof doc.getElementById === 'function' ? doc.getElementById(PANEL_STYLE_ID) : null;
    if (existing) return existing;
    const node = doc.createElement('style');
    node.id = PANEL_STYLE_ID;
    // Marked, so a sheet we did NOT create is never removed by us.
    node.setAttribute('data-ufa-anim-style', '1');
    node.textContent = PANEL_CSS;
    const parent = doc.head || doc.body || null;
    if (parent && typeof parent.appendChild === 'function') parent.appendChild(node);
    return node;
}

function removeNode(node) {
    if (!node) return;
    if (typeof node.remove === 'function') { node.remove(); return; }
    if (node.parentNode && typeof node.parentNode.removeChild === 'function') node.parentNode.removeChild(node);
}

// The style sheet belongs to the LAST mounted panel, not to the first one that created it: a shell
// may mount, unmount and mount again, and a panel that outlives its neighbour must keep its styling.
function removeStyleIfLast(doc, node) {
    if (!node) return;
    if (typeof node.getAttribute === 'function' && node.getAttribute('data-ufa-anim-style') !== '1') return;
    const remaining = doc && typeof doc.querySelectorAll === 'function'
        ? doc.querySelectorAll('.ufa-anim-panel').length
        : 1;
    if (!remaining) removeNode(node);
}

export function mountAnimationPanel(host, options = {}) {
    if (!host || typeof host.appendChild !== 'function') {
        throw new Error('mountAnimationPanel(host, options): host must be a DOM element to mount the panel into.');
    }
    const doc = host.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc || typeof doc.createElement !== 'function') {
        throw new Error('mountAnimationPanel: no document is available to build the panel.');
    }

    const dayTypeId = () => (options.dayTypeId != null ? String(options.dayTypeId) : state.activeDayTypeId);
    const speed = (() => {
        const raw = Number(options.speed);
        return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SPEED_MIN_PER_SEC;
    })();
    const cap = Number.isFinite(Number(options.cap)) ? Math.max(0, Math.floor(Number(options.cap))) : DEFAULT_VEHICLE_CAP;
    const now = typeof options.now === 'function' ? options.now : () => (
        typeof performance !== 'undefined' && performance && typeof performance.now === 'function'
            ? performance.now()
            : Date.now()
    );
    const raf = typeof options.raf === 'function'
        ? options.raf
        : (typeof globalThis !== 'undefined' && typeof globalThis.requestAnimationFrame === 'function'
            ? globalThis.requestAnimationFrame.bind(globalThis)
            : (cb) => setTimeout(() => cb(now()), 66));
    const caf = typeof options.caf === 'function'
        ? options.caf
        : (typeof globalThis !== 'undefined' && typeof globalThis.cancelAnimationFrame === 'function'
            ? globalThis.cancelAnimationFrame.bind(globalThis)
            : (id) => clearTimeout(id));

    // ── Panel chrome ────────────────────────────────────────────
    const style = ensureStyle(doc);
    const root = tag(doc, 'div', 'ufa-anim-panel');
    root.setAttribute('role', 'group');
    root.setAttribute('aria-label', 'Vehicle animation: schedule and kinematics');

    const head = tag(doc, 'div', 'ufa-anim-head');
    const title = tag(doc, 'span', 'ufa-anim-title');
    title.textContent = 'Vehicle animation';
    const attribution = tag(doc, 'span', 'ufa-anim-tag');
    attribution.textContent = PANEL_ATTRIBUTION;
    attribution.title = 'A dot is a scheduled run moving at the stated speed along the route geometry. '
        + 'No loads, no boardings, no invented vehicles: boardings arrive with the demand model (2.4.3/2.4.4).';
    head.appendChild(title);
    head.appendChild(attribution);

    const controls = tag(doc, 'div', 'ufa-anim-row');
    const playButton = tag(doc, 'button', 'ufa-anim-btn');
    playButton.type = 'button';
    playButton.textContent = '▶ Play';
    playButton.title = `Play the day forward (${speed} service minutes per second).`;
    playButton.setAttribute('aria-pressed', 'false');
    const clock = tag(doc, 'span', 'ufa-anim-clock');
    clock.textContent = '--:--';
    clock.setAttribute('aria-live', 'off');
    const windowText = tag(doc, 'span', 'ufa-anim-window');
    const filter = tag(doc, 'select', 'ufa-anim-select');
    filter.setAttribute('aria-label', 'Route or corridor to animate');
    const filterLabel = tag(doc, 'label', 'ufa-anim-window ufa-anim-filter');
    filterLabel.title = 'Narrow this strip to one route or corridor';
    filterLabel.appendChild(filter);
    controls.appendChild(playButton);
    controls.appendChild(clock);
    controls.appendChild(windowText);
    controls.appendChild(filterLabel);
    // 2.4.7 — the old sidebar block is ADOPTED, not copied: the element keeps its id, its listeners
    // and its place in simulationPanel.js's world, and there is only one of it on the page.
    if (options.busControls && options.busControls !== root
        && typeof options.busControls === 'object'
        && typeof controls.appendChild === 'function') {
        controls.appendChild(options.busControls);
    }

    const track = tag(doc, 'div', 'ufa-anim-track');
    const runsCanvas = tag(doc, 'canvas', 'ufa-anim-runs');
    runsCanvas.setAttribute('aria-hidden', 'true');
    const cursor = tag(doc, 'div', 'ufa-anim-cursor');
    const scrub = tag(doc, 'input', 'ufa-anim-scrub');
    scrub.type = 'range';
    scrub.step = '1';
    scrub.setAttribute('aria-label', 'Minute of the service day');
    track.appendChild(runsCanvas);
    track.appendChild(cursor);
    track.appendChild(scrub);

    const runNote = tag(doc, 'div', 'ufa-anim-note');
    const readout = tag(doc, 'div', 'ufa-anim-readout');
    const empty = tag(doc, 'div', 'ufa-anim-empty');
    empty.hidden = true;

    root.appendChild(head);
    root.appendChild(controls);
    root.appendChild(track);
    root.appendChild(runNote);
    root.appendChild(readout);
    root.appendChild(empty);
    host.appendChild(root);

    // ── State ───────────────────────────────────────────────────
    let destroyed = false;
    let playing = false;
    // Playback integrates a fractional cursor but PUBLISHES whole minutes: the shared clock and the
    // bus layer are minute-precision, so one published integer is one answer for both outputs.
    let playhead = 0;
    let publishing = false;              // true while THIS panel writes the shared clock
    let unsubscribeClock = null;
    let entries = [];
    let selected = [];
    let selection = 'all';
    let currentWindow = normalizeWindow(null);
    let trackCache = new Map();          // `${entry.key}|${windowKey}` -> { entry, track, summary, error }
    let currentMap = null;
    let overlayWidth = 0;
    let runsDirty = true;
    let runsHeightCss = 0;
    let runsWidthCss = 0;
    let drawScheduled = false;
    let drawRafId = null;
    let playRafId = null;
    let lastTick = null;
    let lastStats = null;
    let lastView = null;
    let lastBoundary = { marks: [], runs: 0, outside: 0 };
    let resizeObserver = null;
    let mapHandlersAttached = false;
    let windowResizeBound = false;

    const windowKey = () => `${currentWindow.startMin}:${currentWindow.lengthMin}`;

    function devicePixelRatio() {
        const raw = Number(options.dpr);
        if (Number.isFinite(raw) && raw > 0) return raw;
        return typeof globalThis !== 'undefined' && Number(globalThis.devicePixelRatio) > 0
            ? Number(globalThis.devicePixelRatio)
            : 1;
    }

    function resolveMap() {
        if (currentMap) return currentMap;
        if (options.map) currentMap = options.map;
        else if (typeof options.getMap === 'function') {
            try { currentMap = options.getMap() || null; } catch (e) { currentMap = null; }
        }
        return currentMap;
    }

    function mapSize() {
        const map = resolveMap();
        let width = 0;
        let height = 0;
        if (map && typeof map.getSize === 'function') {
            const size = map.getSize();
            if (size) { width = Number(size.x) || 0; height = Number(size.y) || 0; }
        }
        const container = map && typeof map.getContainer === 'function' ? map.getContainer() : null;
        if ((!width || !height) && container) {
            width = width || Number(container.clientWidth) || 0;
            height = height || Number(container.clientHeight) || 0;
        }
        if (!width || !height) {
            const box = container && typeof container.getBoundingClientRect === 'function'
                ? container.getBoundingClientRect()
                : null;
            if (box) { width = width || Number(box.width) || 0; height = height || Number(box.height) || 0; }
        }
        return { width: Math.max(0, Math.round(width)), height: Math.max(0, Math.round(height)) };
    }

    function attachMapHandlers() {
        if (mapHandlersAttached) return;
        const map = resolveMap();
        if (!map || typeof map.on !== 'function') return;
        for (const event of MAP_EVENTS) map.on(event, onMapMove);
        mapHandlersAttached = true;
    }

    function detachMapHandlers() {
        if (!mapHandlersAttached) return;
        const map = resolveMap();
        if (map && typeof map.off === 'function') {
            for (const event of MAP_EVENTS) map.off(event, onMapMove);
        }
        mapHandlersAttached = false;
    }

    // Moving the playback card out of the map panel is a layout change Leaflet cannot see: its cached
    // size can still be the old, shorter box. Reconcile it on mount and after a resize; a no-op when
    // the sizes already agree, and a no-op on a map without Leaflet's API.
    function syncMapSize() {
        const map = resolveMap();
        if (!map || typeof map.getSize !== 'function' || typeof map.invalidateSize !== 'function'
            || typeof map.getContainer !== 'function') return;
        const container = map.getContainer();
        if (!container) return;
        const width = Number(container.clientWidth);
        const height = Number(container.clientHeight);
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
        const size = map.getSize();
        if (!size || Math.abs(Number(size.x) - width) > 0.5 || Math.abs(Number(size.y) - height) > 0.5) {
            map.invalidateSize({ pan: false });
            runsDirty = true;
        }
    }

    // A pan or a zoom moves the picture but not the scrubber: only a resize can change the width the
    // boundary marks are laid out in. Redrawing is coalesced into a frame, so a drag that fires `move`
    // dozens of times still paints once per frame.
    function onMapMove(event) {
        if (event && event.type === 'resize') runsDirty = true;
        requestDraw();
    }

    function requestDraw() {
        if (destroyed || drawScheduled) return;
        drawScheduled = true;
        drawRafId = raf(() => {
            drawRafId = null;
            drawScheduled = false;
            render();
        });
    }

    // ── Routes / window ─────────────────────────────────────────
    function readRoutes() {
        if (typeof options.getRoutes === 'function') {
            try {
                const list = options.getRoutes();
                if (Array.isArray(list)) return list;
            } catch (e) {
                console.warn('[animationPanel] getRoutes() failed, falling back to the visible routes', e);
            }
        }
        return defaultRoutes(state);
    }

    function readWindow() {
        if (typeof options.getWindow === 'function') {
            try {
                const raw = options.getWindow();
                if (raw && typeof raw === 'object') return normalizeWindow(raw);
            } catch (e) {
                console.warn('[animationPanel] getWindow() failed, falling back to the active period', e);
            }
        }
        return defaultWindow(state);
    }

    function applyWindow(next) {
        const changed = `${next.startMin}:${next.lengthMin}` !== windowKey();
        currentWindow = next;
        if (changed) {
            trackCache = new Map();
            runsDirty = true;
            // The window moved under the clock (the planner picked another period). Leaving the
            // clock outside would park the scrubber at an edge and make Play a second jump; a window
            // choice is a deliberate act, so the clock moves to the new window's start. A clock that
            // merely changed on its own is never snapped — see onClockChange().
            const current = simulationMinute();
            if (current < currentWindow.startMin || current > currentWindow.endMin) {
                writeClock(currentWindow.startMin);
                playhead = currentWindow.startMin;
            }
        }
        if (scrub) {
            scrub.min = String(currentWindow.startMin);
            scrub.max = String(currentWindow.endMin);
            scrub.value = String(Math.round(clampMinute(simulationMinute(), currentWindow)));
        }
        if (windowText) {
            windowText.textContent = `${minutesToTime(currentWindow.startMin)}–${minutesToTime(currentWindow.endMin)}`;
            windowText.title = currentWindow.clipped
                ? 'The selected window wraps past midnight and is clipped at 24:00: the service day is one clock.'
                : 'The window this animation sweeps.';
        }
    }

    // ── The shared clock ────────────────────────────────────────
    // The minute is simulationClock's. This panel writes it (scrub, Play) and reads it; it never keeps
    // a copy that could disagree with the bus markers. `publishing` tells the subscription below that
    // the notification it is about to receive is this panel's own write, so it neither pauses playback
    // nor books a second draw — the writer paints.
    function writeClock(value) {
        const raw = Number(value);
        if (!Number.isFinite(raw)) return simulationMinute();
        const target = Math.max(0, Math.min(MINUTES_PER_DAY - 1, Math.round(raw)));
        publishing = true;
        try {
            const published = Number(setSimulationMinute(target));
            return Number.isFinite(published) ? published : target;
        } finally {
            publishing = false;
        }
    }

    // Somebody else chose the minute (the merged time field, bus preview, a second panel). Follow it,
    // and treat it as a still-frame gesture: a minute chosen by hand must win over playback.
    function onClockChange() {
        if (destroyed) return;
        if (publishing) return;
        if (playing) pause();
        playhead = simulationMinute();
        requestDraw();
    }

    function rebuildFilter() {
        if (!filter) return;
        filter.innerHTML = '';
        const all = tag(doc, 'option', null);
        all.value = 'all';
        all.textContent = `All routes (${entries.length})`;
        filter.appendChild(all);
        const corridors = new Map();
        for (const entry of entries) {
            if (!entry.corridor) continue;
            corridors.set(entry.corridor, (corridors.get(entry.corridor) || 0) + 1);
        }
        for (const [name, count] of corridors) {
            const option = tag(doc, 'option', null);
            option.value = `corridor:${name}`;
            option.textContent = `Corridor · ${name} (${count})`;
            filter.appendChild(option);
        }
        for (const entry of entries) {
            const option = tag(doc, 'option', null);
            option.value = entry.key;
            option.textContent = entry.label;
            filter.appendChild(option);
        }
        const values = [...filter.children].map(child => child.value);
        if (!values.includes(selection)) selection = 'all';
        filter.value = selection;
    }

    function activeTracks() {
        const key = windowKey();
        const out = [];
        for (const entry of selected) {
            const cacheKey = `${entry.key}|${key}`;
            let item = trackCache.get(cacheKey);
            if (!item) {
                try {
                    const track = buildTrack(entry.route, entry.serviceSpec, {
                        fromMin: currentWindow.startMin,
                        toMin: currentWindow.endMin
                    });
                    item = { entry, track, summary: describeTrack(track), error: null };
                } catch (e) {
                    item = { entry, track: null, summary: null, error: e && e.message ? e.message : String(e) };
                }
                trackCache.set(cacheKey, item);
            }
            out.push(item);
        }
        return out;
    }

    // ── Drawing ─────────────────────────────────────────────────
    function paintRunMarks(boundary) {
        if (!runsCanvas) return;
        const cssWidth = Math.max(0, Math.round(runsCanvas.clientWidth || overlayWidth || 600));
        const cssHeight = Math.max(0, Math.round(runsCanvas.clientHeight || 14));
        runsWidthCss = cssWidth || 600;
        runsHeightCss = cssHeight || 14;
        const dpr = devicePixelRatio();
        const px = Math.max(1, Math.round(runsWidthCss * dpr));
        const py = Math.max(1, Math.round(runsHeightCss * dpr));
        if (runsCanvas.width !== px || runsCanvas.height !== py) {
            runsCanvas.width = px;
            runsCanvas.height = py;
        }
        const ctx = typeof runsCanvas.getContext === 'function' ? runsCanvas.getContext('2d') : null;
        if (!ctx) return;
        if (typeof ctx.setTransform === 'function') ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawRunMarks(ctx, boundary, currentWindow, runsWidthCss, runsHeightCss, { inset: THUMB_INSET });
    }

    function paintFrame(view, readoutInfo) {
        const drawable = readoutInfo.drawable;
        if (playButton) {
            playButton.disabled = !drawable;
            playButton.textContent = playing ? '⏸ Pause' : '▶ Play';
            playButton.setAttribute('aria-pressed', playing ? 'true' : 'false');
        }
        if (scrub) scrub.disabled = !drawable;
        const shown = simulationMinute();
        if (clock) clock.textContent = minutesToTime(Math.floor(shown));
        // A range input cannot express a minute outside its window: park the thumb at the edge and
        // let the readout say where the clock actually is.
        if (scrub) scrub.value = String(Math.round(clampMinute(shown, currentWindow)));
        if (cursor) {
            const span = Math.max(0, runsWidthCss - THUMB_INSET * 2);
            cursor.style.left = `${THUMB_INSET + markFraction(shown, currentWindow) * span}px`;
        }
        if (runNote) {
            runNote.textContent = readoutInfo.runNote;
            runNote.title = `${readoutInfo.runNote}. Each mark on the scrubber is a RUN boundary (departure and arrival), not a bus; which vehicle works which run is 2.5.0 (duties).`;
        }
        if (readout) {
            // The live line is the count; the explanation (bands, stops, the filter's scope) is the
            // tooltip, so the card stays a control strip instead of a paragraph.
            readout.innerHTML = readoutInfo.message;
            readout.title = readoutInfo.statsNote ? `${readout.textContent} ${readoutInfo.statsNote}`.trim() : readout.textContent;
        }
        if (empty) {
            empty.hidden = drawable;
            empty.textContent = drawable ? '' : readoutInfo.message;
        }
        lastView = view;
    }

    function render() {
        if (destroyed) return;
        const map = resolveMap();
        const size = mapSize();
        overlayWidth = size.width;

        const items = activeTracks();
        const tracks = items.map(item => ({
            label: item.entry.label,
            routeKey: item.entry.routeKey,
            corridor: item.entry.corridor,
            runs: item.track && Array.isArray(item.track.runs) ? item.track.runs.length : 0,
            serviceSource: item.track ? item.track.serviceSource : 'none',
            speedKmH: item.summary ? item.summary.speedKmH : null,
            speedSourced: item.summary ? item.summary.speedSourced : 'none',
            error: item.error
        }));

        // Positions come only from the engine. The run objects are fresh per call, so the label is
        // attached in place rather than copying one object per vehicle per frame.
        const positions = [];
        const minuteNow = simulationMinute();
        for (const item of items) {
            if (!item.track) continue;
            const list = trackPositions(item.track, minuteNow);
            for (const position of list) {
                position.label = item.entry.label;
                position.routeKey = item.entry.routeKey;
                if (item.entry.corridor) position.corridor = item.entry.corridor;
                positions.push(position);
            }
        }

        // This strip draws NO vehicle of its own. The coloured circles belong to busLayer and follow
        // the Vehicles toggle; the panel only reports how many scheduled positions the engine found,
        // so a planner cannot mistake a dot on this strip for a second vehicle layer.
        lastStats = positions.length ? {
            candidates: positions.length,
            filtered: 0,
            unprojectable: 0,
            thinned: 0,
            capped: 0,
            drawn: 0,
            cap,
            stopsDrawn: 0
        } : null;

        // The marks are derived from the same tracks, so they are recomputed only when the tracks,
        // the window or the map size can have changed — not once per animation frame.
        if (runsDirty) {
            lastBoundary = runBoundaries(items, currentWindow);
            paintRunMarks(lastBoundary);
            runsDirty = false;
        }

        const view = {
            entries: selected,
            tracks,
            positions: positions.length,
            stats: lastStats,
            minute: minuteNow,
            window: currentWindow,
            boundary: lastBoundary,
            filter: selection
        };
        paintFrame(view, describePanel(view));
    }

    // ── Playback ────────────────────────────────────────────────
    function hasRuns() {
        if (!lastView || !Array.isArray(lastView.tracks)) return false;
        return lastView.tracks.some(track => (Number(track.runs) || 0) > 0);
    }

    function scheduleTick() {
        playRafId = raf(tick);
    }

    function tick(timestamp) {
        playRafId = null;
        if (!playing || destroyed) return;
        const stamp = Number(timestamp);
        const at = Number.isFinite(stamp) ? stamp : now();
        if (lastTick == null) {
            // First frame: establish the baseline and do not move the clock (a mount must not jump
            // the shared minute, which the bus markers are showing too).
            lastTick = at;
            scheduleTick();
            return;
        }
        // Real elapsed time, not a fixed step: a slow frame must not make the day run slow. The
        // cursor stays fractional; only the whole minute is published, so both outputs agree.
        const deltaMin = Math.max(0, (at - lastTick) / 1000) * speed;
        lastTick = at;
        const next = advanceMinute(playhead, deltaMin, currentWindow);
        playhead = next.minute;
        const published = Math.round(playhead);
        if (published !== simulationMinute()) writeClock(published);
        if (next.ended) {
            // The window ends where it ends. Looping would hide the fact that the service day has a
            // last departure, and the planner would believe a run is still out.
            playing = false;
            lastTick = null;
        }
        // Paint synchronously, once per frame, exactly as before the merge: the clock notification
        // from our own write is ignored by onClockChange (publishing), so no second frame is booked.
        render();
        if (!next.ended) scheduleTick();
    }

    function play() {
        if (destroyed || playing) return handle;
        if (!hasRuns()) {
            // Nothing to animate, and pretending otherwise would be a moving empty map.
            render();
            return handle;
        }
        // Play always starts from the window's beginning — from its end, or from a clock that a
        // different surface left outside the window, a run would otherwise end on its first frame.
        const current = simulationMinute();
        if (current < currentWindow.startMin || current >= currentWindow.endMin - 1e-9) {
            writeClock(currentWindow.startMin);
        }
        playhead = simulationMinute();
        playing = true;
        lastTick = null;
        if (playButton) {
            playButton.textContent = '⏸ Pause';
            playButton.setAttribute('aria-pressed', 'true');
        }
        scheduleTick();
        return handle;
    }

    function pause() {
        if (destroyed) return handle;
        if (!playing) return handle;
        playing = false;
        lastTick = null;
        if (playRafId != null) {
            caf(playRafId);
            playRafId = null;
        }
        if (playButton) {
            playButton.textContent = '▶ Play';
            playButton.setAttribute('aria-pressed', 'false');
        }
        return handle;
    }

    function setMinute(value) {
        if (destroyed) return handle;
        const next = clampMinute(value, currentWindow);
        playhead = next;
        // The scrubber is a WRITE to the app's clock, not a private copy: this is what makes the bus
        // markers move with the scrubber. setSimulationMinute notifies even when the minute is
        // unchanged, which is why a repaint is still requested here.
        writeClock(next);
        requestDraw();
        return handle;
    }

    // Re-read the routes and the window. Called by the shell when the sidebar or the period changes;
    // the per-panel track cache is dropped because the signature the engine caches on may have moved.
    function refresh() {
        if (destroyed) return handle;
        entries = normalizeEntries(readRoutes(), dayTypeId());
        rebuildFilter();
        selected = selectEntries(entries, selection);
        trackCache = new Map();
        runsDirty = true;
        applyWindow(readWindow());
        syncMapSize();
        requestDraw();
        return handle;
    }

    // ── Events ──────────────────────────────────────────────────
    const onPlayClick = () => {
        if (playing) pause(); else play();
    };
    const onScrubInput = () => {
        const value = Number(scrub.value);
        if (!Number.isFinite(value)) return;
        // Scrubbing is a still-frame gesture: a planner who grabs the slider is inspecting a minute,
        // not asking for the animation to keep running underneath their hand.
        pause();
        setMinute(value);
    };
    const onFilterChange = () => {
        selection = filter.value || 'all';
        selected = selectEntries(entries, selection);
        runsDirty = true;
        requestDraw();
    };

    playButton.addEventListener('click', onPlayClick);
    scrub.addEventListener('input', onScrubInput);
    filter.addEventListener('change', onFilterChange);

    const onWindowResize = () => {
        syncMapSize();
        runsDirty = true;
        requestDraw();
    };
    if (typeof ResizeObserver === 'function') {
        resizeObserver = new ResizeObserver(() => {
            // The card's height is the map's lost height: tell Leaflet before the next paint.
            syncMapSize();
            runsDirty = true;
            requestDraw();
        });
        resizeObserver.observe(root);
    } else if (typeof globalThis !== 'undefined' && typeof globalThis.addEventListener === 'function') {
        // The panel's own width changes with the sidebar/tab layout, not only with the map.
        globalThis.addEventListener('resize', onWindowResize);
        windowResizeBound = true;
    }

    // ── Handle ──────────────────────────────────────────────────
    function destroy() {
        if (destroyed) return;
        destroyed = true;
        playing = false;
        if (typeof unsubscribeClock === 'function') {
            unsubscribeClock();
            unsubscribeClock = null;
        }
        if (playRafId != null) { caf(playRafId); playRafId = null; }
        if (drawRafId != null) { caf(drawRafId); drawRafId = null; }
        if (resizeObserver && typeof resizeObserver.disconnect === 'function') resizeObserver.disconnect();
        resizeObserver = null;
        if (windowResizeBound && typeof globalThis !== 'undefined' && typeof globalThis.removeEventListener === 'function') {
            globalThis.removeEventListener('resize', onWindowResize);
            windowResizeBound = false;
        }

        playButton.removeEventListener('click', onPlayClick);
        scrub.removeEventListener('input', onScrubInput);
        filter.removeEventListener('change', onFilterChange);
        detachMapHandlers();

        removeNode(root);
        removeStyleIfLast(doc, style);

        entries = [];
        selected = [];
        trackCache = new Map();
        currentMap = null;
        lastView = null;
        lastStats = null;
    }

    const handle = {
        element: root,
        get canvas() { return null; },
        get minute() { return simulationMinute(); },
        get window() { return { ...currentWindow }; },
        get playing() { return playing; },
        get routes() { return selected.map(entry => entry.label); },
        get stats() { return lastStats; },
        setMinute,
        play,
        pause,
        isPlaying: () => playing,
        refresh,
        destroy
    };

    // First paint: routes, window, minute, marks, canvas.
    entries = normalizeEntries(readRoutes(), dayTypeId());
    rebuildFilter();
    selected = selectEntries(entries, selection);
    applyWindow(readWindow());
    // Seed the app's clock from the minute the shell handed over (the current one), or from the
    // window start when the panel mounts with no opinion — the contract's "start at the window start".
    // From here on, the shared clock is the minute; the panel does not keep a second one.
    const requested = Number(options.minute);
    writeClock(Number.isFinite(requested) ? clampMinute(requested, currentWindow) : currentWindow.startMin);
    playhead = simulationMinute();
    unsubscribeClock = onSimulationMinute(onClockChange);
    attachMapHandlers();
    // Moving the card into the sidebar changes the map's own box (the map text column is narrower).
    // Reconcile BEFORE the first paint, then the resize handler keeps it honest.
    syncMapSize();
    render();

    return handle;
}
