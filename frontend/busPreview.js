// busPreview.js — does the timetable actually move buses sensibly?
//
// This is SCHEDULE QA, not a result (AGENTS.md §8d D13). A dot says "a vehicle is here at this
// minute"; it never says how many people are on it. Boardings, loads and unmet demand are
// derived from demand in 2.4.3, and conflating the two is how an animation gets mistaken for a
// finding.
//
// What it exists to catch: a headway shorter than the trip time (so buses pile up), a span
// longer than the operating day, a timetable with a huge gap in the middle, a route whose
// geometry is not actually connected, and — since per-segment times exist — a link typed as
// taking forty minutes by mistake. Those are entry mistakes, and they are cheapest to find the
// moment the schedule is typed.
//
// Travel time comes from routeProfile: a typed per-link time where the planner set one, and
// otherwise length ÷ speed. So a slow junction slows the bus here exactly as it will in the
// model, and the same typed value applies on every other route over that link.

import { state } from './state.js';
import { previewSummary, routeFleet } from './busKinematics.js';
import { buildTrack } from './vehiclePositions.js';
import { busesForRoute } from './simulationBuses.js';
import { describeDwell } from './stopDwell.js';
import { setSimulationMinute } from './simulationClock.js';
import { buildRouteProfile } from './routeProfile.js';
import { serviceStats, normalizeService, expandDepartures } from './serviceSchedule.js';
import { minutesToTime } from './demandProfiles.js';
import { escapeHtml } from './utils.js';

function routeOf(opKey, routeKey) {
    return (state.operators?.[opKey]?.routes || {})[routeKey] || null;
}

// Fit the polyline into a view box, keeping the aspect ratio honest so a north-south route does
// not look the same length as an east-west one.
function projector(path, width, height, pad) {
    const pts = path.points;
    let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    for (const [lat, lon] of pts) {
        minLat = Math.min(minLat, lat); maxLat = Math.max(maxLat, lat);
        minLon = Math.min(minLon, lon); maxLon = Math.max(maxLon, lon);
    }
    const latMid = (minLat + maxLat) / 2;
    const scaleLon = Math.cos(latMid * Math.PI / 180);
    const spanX = Math.max(1e-9, (maxLon - minLon) * scaleLon);
    const spanY = Math.max(1e-9, maxLat - minLat);
    const k = Math.min((width - pad * 2) / spanX, (height - pad * 2) / spanY);
    const offsetX = (width - spanX * k) / 2;
    const offsetY = (height - spanY * k) / 2;
    return function project(lat, lon) {
        return {
            x: offsetX + (lon - minLon) * scaleLon * k,
            y: height - (offsetY + (lat - minLat) * k)
        };
    };
}

export function openBusPreview({ opKey, routeKey, service }) {
    const route = routeOf(opKey, routeKey);
    if (!route) { alert('That route no longer exists.'); return; }

    const stopIds = (Array.isArray(route.stopRefs) ? route.stopRefs : []).map(r => r && r.id).filter(Boolean);
    if (stopIds.length < 2) {
        alert('This route has fewer than two stops, so there is no path to drive.');
        return;
    }

    const profile = buildRouteProfile(route);
    const svc = normalizeService(service);
    // ONE clock. The track is built first, and its cycle (speed floor and end-stop standing included)
    // is what expands a fleet-derived service and counts the fleet. The old order used the raw
    // buildRouteProfile path for the cycle and the track only for the dots, so an impossible typed
    // link could give the dialog a departure list the markers were not driving.
    const track = buildTrack(route, svc);
    const path = track.path;
    const speed = track.speedKmH;
    const cycleMinutes = track.cycleMinutes;
    const stats = serviceStats(svc, { cycleMinutes });
    // The same track the map markers use, so "one-way trip" here can never be shorter than the run
    // the dots actually drive (it used to omit the schedule's end-stop dwell entirely).
    const dwell = describeDwell(route);
    const summary = previewSummary(path, stats.departures, speed, track.dwellMinutes);
    // NOT svc.departures: that array is only populated in timetable mode. A headway service is
    // expanded into departures by expandDepartures(), and using the raw array meant a headway
    // route drew no buses at all — which looked exactly like "this route has no service".
    const expanded = expandDepartures(svc, { cycleMinutes });
    // ONE departure list. The route's stop list already contains the way back where there is one,
    // so there is no second direction to expand and nothing to mirror (owner, 2026-02-19).
    const departures = expanded.out;

    // Fleet over BOTH directions: a bus that runs out must come back, so the return trips need
    // their own vehicles at the same time. Counting one direction only would roughly halve it.
    // Turnaround comes from the route's own figures (set in the route service editor), not from a
    // number typed here: one home for a data point, or the preview and the saved data disagree.
    // Standing time comes from the route's own END STOPS (stopDwell.js): the points marked 🛑,
    // which are also where the route splits into legs. A circular route has none and adds nothing.
    // (`dwell` itself is computed above, because 'fleet' mode needs the cycle before expanding.)
    function fleetNow() {
        // One lap of the route per run: the stop list already includes the way back.
        return routeFleet(departures, path, speed, track.cycleDwellMinutes);
    }


    const WIDTH = 760, HEIGHT = 420, PAD = 26;
    const project = path.points.length ? projector(path, WIDTH, HEIGHT, PAD) : null;
    const polyline = project
        ? path.points.map(([lat, lon]) => { const p = project(lat, lon); return `${p.x.toFixed(1)},${p.y.toFixed(1)}`; }).join(' ')
        : '';

    const stopDots = project ? stopIds.map((id) => {
        const stop = state.stopDatabase[id];
        if (!stop) return '';
        const p = project(stop.lat, stop.lon);
        return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3" class="bp-stop"><title>${escapeHtml(stop.name || id)}</title></circle>`;
    }).join('') : '';

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay show editor-overlay';
    overlay.id = 'busPreviewModal';
    overlay.innerHTML = `
    <div class="modal-content draggable-modal" style="width:820px;max-width:96vw;max-height:94vh;display:flex;flex-direction:column;">
        <h3 style="margin-bottom:2px;">🚌 Vehicle movement — ${escapeHtml(routeKey)}</h3>
        <div class="hint" style="margin:0 0 8px;">
            Schedule check only. These are real vehicle positions from the timetable; nothing here says how full a bus is.
        </div>

        <div class="bp-stage" style="position:relative;background:#0f1116;border-radius:8px;overflow:hidden;">
            <svg viewBox="0 0 ${WIDTH} ${HEIGHT}" width="100%" height="auto" style="display:block;">
                <polyline points="${polyline}" fill="none" stroke="#3b6ea5" stroke-width="4" stroke-linejoin="round" stroke-linecap="round"/>
                ${stopDots}
                <g id="bpBuses"></g>
            </svg>
            <div id="bpClock" class="bp-clock">--:--</div>
        </div>

        <div class="editor-btn-row" style="margin-top:8px;">
            <button class="mini-btn" id="bpPlay">▶️ Play</button>
            <button class="mini-btn" id="bpDawn">Go to first departure</button>
            <input type="range" id="bpSlider" min="0" max="1439" step="1" value="${Math.round(stats.span[0])}" style="flex:1;">
            <span id="bpTimeLabel" class="hint" style="min-width:52px;">--:--</span>
        </div>

        <div class="stat-strip">
            <div class="stat"><span>Route length</span><strong>${summary.totalKm.toFixed(2)} km</strong></div>
            <div class="stat"><span>One-way trip</span><strong>${summary.tripMinutes == null ? '—' : summary.tripMinutes.toFixed(0) + ' min'}</strong></div>
            <div class="stat"><span>Departures each way</span><strong>${summary.departures}</strong></div>
            <div class="stat"><span>Buses needed</span><strong id="bpFleet">—</strong></div>
            <div class="stat"><span>Bus-hours / day</span><strong id="bpBusHours">—</strong></div>
            <div class="stat"><span>Bus-km / day</span><strong id="bpBusKm">—</strong></div>
        </div>

        <div class="hint small">
            Standing time: <b>${escapeHtml(dwell.label)}</b>${dwell.isDefault && dwell.hasEndStops
                ? ' (the department default — this route has no figure of its own)'
                : ''}. It comes from the route's end stops <b>during</b> a run, set in the route
            service editor; the first and last stops are the ends of the shift and are not counted here.
        </div>

        <div class="hint small">
            ${summary.usesPerLinkTimes
                ? `Travel time uses your per-segment times on <b>${summary.manualLinks} of ${summary.segments}</b> links; the rest are length ÷ speed.`
                : 'No per-segment times are set, so every link uses length ÷ speed.'}
            Speed ${summary.speedKmH} km/h ${profile.speedSourced ? '(set on this route)' : '(global model constant — this route has no speed of its own)'}.
            Assumptions: ${escapeHtml(summary.assumptions.join('; '))}.
            ${summary.straightSegments ? `<b>${summary.straightSegments} of ${summary.segments} segments have no road geometry and are drawn straight.</b>` : ''}
            <div id="bpFleetNote" class="hint small"></div>
        </div>

        <div class="modal-actions" style="margin-top:8px;display:flex;gap:6px;">
            <button class="mini-btn" id="bpOnMap" style="flex:1;">🗺️ Show these on the map</button>
            <button class="confirm-btn" id="bpClose" style="flex:1;">Done</button>
        </div>
    </div>`;

    const slider = overlay.querySelector('#bpSlider');
    const clock = overlay.querySelector('#bpClock');
    const timeLabel = overlay.querySelector('#bpTimeLabel');
    const busesGroup = overlay.querySelector('#bpBuses');
    const playBtn = overlay.querySelector('#bpPlay');
    const mapBtn = overlay.querySelector('#bpOnMap');

    let timer = null;
    let onMap = false;

    function currentBuses(minute) {
        // Same function the map uses, so the dialog and the network picture cannot disagree.
        return busesForRoute(route, svc, minute);
    }

    // "Show on the map" now drives the SIDEBAR CLOCK rather than drawing privately. One clock,
    // every visible route answering it, no group of circles that only this dialog can clear. The
    // sidebar panel does the drawing and the focusing, which is also what fixed the old bug where
    // a second route appeared to do nothing because its circles were drawn off-screen.
    let lastPushed = null;
    function pushToMap(minute) {
        if (!onMap) return;
        // While playing, drive the clock every five simulated minutes rather than every frame:
        // the whole network is redrawn each time, and a 40 ms loop would swamp the map.
        const bucket = Math.floor(minute / 5) * 5;
        if (bucket === lastPushed) return;
        lastPushed = bucket;
        setSimulationMinute(minute);
    }

    function paint(minute) {
        if (onMap) pushToMap(minute);
        timeLabel.textContent = minutesToTime(minute);
        clock.textContent = minutesToTime(minute);
        const buses = currentBuses(minute);
        busesGroup.innerHTML = buses.map(bus => {
            const p = project(bus.lat, bus.lon);
            return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="6" class="bp-bus">
                        <title>Departed ${minutesToTime(bus.departureMinute)}, ${bus.km.toFixed(1)} km along</title>
                    </circle>`;
        }).join('') || '';
        if (!buses.length) {
            busesGroup.innerHTML = `<text x="${WIDTH / 2}" y="${HEIGHT - 12}" text-anchor="middle" class="bp-empty">no vehicle on the road at ${minutesToTime(minute)}</text>`;
        }
        pushToMap(minute);
    }

    function stopPlay() {
        if (timer) { clearInterval(timer); timer = null; }
        playBtn.textContent = '▶️ Play';
    }

    function paintFleet() {
        const fleet = fleetNow();
        const fleetEl = overlay.querySelector('#bpFleet');
        const hoursEl = overlay.querySelector('#bpBusHours');
        const kmEl = overlay.querySelector('#bpBusKm');
        const noteEl = overlay.querySelector('#bpFleetNote');
        if (fleetEl) fleetEl.textContent = fleet.vehicles ? String(fleet.vehicles) : '—';
        if (hoursEl) hoursEl.textContent = fleet.busHours ? fleet.busHours.toFixed(1) + ' h' : '—';
        if (kmEl) kmEl.textContent = fleet.busKm ? Math.round(fleet.busKm).toLocaleString() + ' km' : '—';
        if (noteEl) {
            if (!fleet.vehicles) {
                noteEl.textContent = 'No departures to count.';
            } else {
                const turn = fleet.standingMinutes;
                const turnNote = turn > 0
                    ? `, plus ${turn} min standing at end stops`
                    : ', with no standing time at end stops';
                const runBreakdown = `${fleet.runs} runs of the route`;
                noteEl.innerHTML =
                    `<b>${fleet.vehicles} buses</b> is the minimum that can run this timetable: ${runBreakdown} ` +
                    `of ${fleet.tripMinutes.toFixed(0)} min each${turnNote}. ` +
                    (fleet.cycleMinutes != null ? `A full cycle is ${fleet.cycleMinutes.toFixed(0)} min: the lap plus the standing time. ` : '') +
                    `That is the smallest fleet where no run ever starts before the bus that would serve it is free. ` +
                    `A real fleet needs more for spares and maintenance, which this does not model.` +
                    (expanded.assumedReturn ? ' Incoming times are assumed to mirror outgoing, so the return runs are counted as if they were real.' : '');
            }
        }
    }

    slider.addEventListener('input', () => { stopPlay(); paint(Number(slider.value)); });


    playBtn.addEventListener('click', () => {
        if (timer) { stopPlay(); return; }
        playBtn.textContent = '⏸ Pause';
        let minute = Number(slider.value);
        timer = setInterval(() => {
            minute += 1;
            if (minute > 1439) { minute = 0; }
            slider.value = String(minute);
            paint(minute);
        }, 40);
    });

    mapBtn.addEventListener('click', () => {
        onMap = !onMap;
        mapBtn.textContent = onMap ? '🗺️ Following this time on the map' : '🗺️ Show these on the map';
        if (onMap) {
            if (window.setSimulationBusesEnabled) window.setSimulationBusesEnabled(true);
            lastPushed = null;
            pushToMap(Number(slider.value));
        }
    });

    overlay.querySelector('#bpDawn').addEventListener('click', () => {
        const first = departures.length ? departures[0] : 0;
        slider.value = String(Math.max(0, first - 1));
        paint(Number(slider.value));
    });

    const close = () => {
        stopPlay();
        // The circles belong to the sidebar clock, not to this dialog, so closing this must NOT
        // sweep the map: the planner may have switched vehicles on deliberately.
        overlay.remove();
    };
    overlay.querySelector('#bpClose').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

    document.body.appendChild(overlay);
    paint(Number(slider.value));
    paintFleet();
}
