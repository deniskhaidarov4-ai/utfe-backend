import { state, stopPoiCount, getAttractionMass } from './state.js';
import { computeRouteOD, getProposedMaximalDemand } from './allocation.js';
import { routeCapacityReport } from './routeCapacity.js';
import { displayDeparture } from './capacityLoads.js';
import { formatLevel } from './demandLevels.js';
import { legLabel, escapeHtml } from './utils.js';

export function recalculateModel() {
    try {
        // Wave 4: TWO views of the same segments, rendered from ONE computation.
        //   #segmentsTable     — Routes › Segment load: read-only, with the riders each link carries.
        //   #segmentsEditTable — the sidebar: the editing list (expand ▶ for the per-link pencil),
        //                        deliberately WITHOUT load figures, because an edit is about the link,
        //                        not about how busy it is. Both write through the same mutators.
        const tableBody = document.querySelector("#segmentsTable tbody");
        const editTableBody = document.querySelector("#segmentsEditTable tbody");
        const manageContainer = document.getElementById("manageStopsContainer");
        const manageList = document.getElementById("manageStopsList");
        if (!manageList) return;

        const routeKey = `${state.activeOperatorName}||${state.activeRouteName}`;
        if (state._legFilterRouteKey !== routeKey) {
            state.segmentsLegFilter = 'all';
            state.matrixLegFilter = 0;
            state._legFilterRouteKey = routeKey;
            state._manageStopsSig = null;
            state._legToggleSig = null;
            state._expandedSegments.clear();
        }

        if (!state.activeRouteName) {
            if (tableBody) tableBody.innerHTML = "";
            if (editTableBody) editTableBody.innerHTML = "";
            if (manageContainer) manageContainer.style.display = "none";
            const ridershipEl = document.getElementById("totalRidership"); if (ridershipEl) ridershipEl.innerText = "0";
            const labelEl = document.getElementById("totalRidershipLabel"); if (labelEl) labelEl.innerText = "Total Daily Boardings";
            const distEl = document.getElementById("totalDistance"); if (distEl) distEl.innerText = "0.0 km";
            const splitEl = document.getElementById("boardingsSplit"); if (splitEl) splitEl.textContent = "";
            const segToggleEl = document.getElementById("segmentsLegToggle"); if (segToggleEl) segToggleEl.innerHTML = "";
            state._manageStopsSig = null;
            state._legToggleSig = null;
            renderCapacity(null);
            return;
        }

        const activeRoute = state.operators[state.activeOperatorName]?.routes?.[state.activeRouteName] || null;
        const routeStopRefs = activeRoute?.stopRefs || [];
        const canEdit = window.canEditActiveRoute();
        const routeCategory = activeRoute?.category || 'current';
        // Two independent boundary sets (schema 23), filtered to stops the route still visits.
        // The first and last stops are ordinary candidates: a new route marks them, and the planner
        // may untick either. A stop can be both a starting and an ending boundary.
        const routeStartIds = (Array.isArray(activeRoute?.startBoundaries) ? activeRoute.startBoundaries : [])
            .filter(id => routeStopRefs.some(ref => ref.id === id));
        const routeEndIds = (Array.isArray(activeRoute?.endBoundaries) ? activeRoute.endBoundaries : [])
            .filter(id => routeStopRefs.some(ref => ref.id === id));

        const manageStopsSig = routeStopRefs.map(r => `${r.id}:${r.isEndStop ? 1 : 0}:${routeStartIds.includes(r.id) ? 1 : 0}:${routeEndIds.includes(r.id) ? 1 : 0}:${state.stopDatabase[r.id]?.name || ''}:${state.stopDatabase[r.id]?.isWaypoint ? 1 : 0}:${state.stopDatabase[r.id]?.population || 0}:${stopPoiCount(state.stopDatabase[r.id])}`).join('|') + `_${canEdit}_${routeStartIds.length}_${routeEndIds.length}`;

        if (routeStopRefs.length === 0) {
            if (manageContainer) manageContainer.style.display = "none";
            state._manageStopsSig = null;
        } else {
            if (manageContainer) manageContainer.style.display = "block";
            
            if (state._manageStopsSig !== manageStopsSig) {
                const rows = [];
                routeStopRefs.forEach((ref, i) => {
                    const s = state.stopDatabase[ref.id]; 
                    if (!s) return;
                    const actions = canEdit
                        ? `<div class="stop-actions">
                            <button class="reorder-btn move-up-btn" title="Move Up" ${i === 0 ? 'disabled' : ''}>⬆️</button>
                            <button class="reorder-btn move-down-btn" title="Move Down" ${i === routeStopRefs.length - 1 ? 'disabled' : ''}>⬇️</button>
                            <button class="reorder-btn toggle-type-btn" title="Toggle Waypoint">🔄</button>
                            <a class="delete-link remove-stop-link">remove</a>
                           </div>`
                        : "";
                    let endStopBadge = "";
                    if (ref.isEndStop) endStopBadge = `<span class="end-stop-icon" style="cursor:pointer; margin-left:5px; color:#dc3545;" title="End">🛑</span>`;
                    else if (canEdit) endStopBadge = `<span class="end-stop-icon inactive" style="color:#ced4da; cursor:pointer; margin-left:5px;" title="Make End">⚪</span>`;
                    // Two marks, two meanings: S = a run may start here, E = a run may end here.
                    // Both are ordinary toggles at EVERY stop, first and last included.
                    const mark = (kind, active, count) => {
                        const label = kind === 'start' ? 'S' : 'E';
                        const what = kind === 'start' ? 'Starting boundary — runs may begin service here' : 'Ending boundary — runs may end service here';
                        return `<span class="boundary-toggle ${kind}${active ? ' active' : ''}" data-boundary-kind="${kind}" data-boundary-id="${escapeHtml(ref.id)}"
                            style="cursor:${canEdit ? 'pointer' : 'default'}; margin-left:4px; padding:0 5px; border-radius:4px; font-size:11px; font-weight:bold;
                            color:${active ? '#fff' : '#6c757d'}; background:${active ? (kind === 'start' ? '#0d6efd' : '#6f42c1') : '#e9ecef'};"
                            title="${what} (${count} of 5 used)">${label}</span>`;
                    };
                    const boundaryBadge = (canEdit || routeStartIds.includes(ref.id) || routeEndIds.includes(ref.id))
                        ? mark('start', routeStartIds.includes(ref.id), routeStartIds.length) + mark('end', routeEndIds.includes(ref.id), routeEndIds.length)
                        : '';
                    
                    const jumpActions = canEdit 
                        ? `<div class="quick-jump-actions" style="display:flex; flex-direction:column; gap:2px;">
                             <button class="quick-jump-btn jump-top" title="Move to Top">⬆️ Top</button>
                             <button class="quick-jump-btn jump-bottom" title="Move to Bottom">⬇️ Bot</button>
                           </div>` : "";

                    const raw = stopPoiCount(s);
                    const attr = getAttractionMass(s);

                    rows.push(`
                        <div class="stop-list-item" data-id="${ref.id}">
                            <div class="drag-handle" ${canEdit ? '' : 'style="display:none;"'}>⋮⋮</div>
                            <div class="pos-number" title="Edit Position">${i + 1}</div>
                            <div class="stop-info">
                                <span>
                                    <span class="stop-name" ${canEdit ? `title="Rename" style="cursor:pointer;"` : ""}>${escapeHtml(s.name || 'Stop')} ${s.isWaypoint ? '(Waypoint)' : ''}</span>
                                    ${endStopBadge}
                                    ${boundaryBadge}
                                </span>
                                ${!s.isWaypoint ? `<small style="color:#6c757d; font-size:11px;">(Pop: ${s.population || 0} | POI: ${raw} / ${attr.toLocaleString(undefined, {maximumFractionDigits: 1})})</small>` : ''}
                            </div>
                            ${jumpActions}
                            ${actions}
                        </div>
                    `);
                });
                manageList.innerHTML = rows.join("");
                let boundaryNote = document.getElementById('blockBoundaryNote');
                if (!boundaryNote && manageList.parentNode) {
                    boundaryNote = document.createElement('div');
                    boundaryNote.id = 'blockBoundaryNote';
                    boundaryNote.className = 'hint small';
                    boundaryNote.style.margin = '4px 0';
                    manageList.parentNode.insertBefore(boundaryNote, manageList);
                }
                if (boundaryNote) {
                    boundaryNote.innerHTML = '<b>S</b> starting boundaries: <b>' + routeStartIds.length + ' of 5</b>' +
                        ' · <b>E</b> ending boundaries: <b>' + routeEndIds.length + ' of 5</b>' +
                        ' — where a run may begin or end service. A stop may carry both. This is not the end-stop or relief mark.';
                }
                
                if (canEdit && window.Sortable) {
                    if (window.manageStopsSortable) window.manageStopsSortable.destroy();
                    window.manageStopsSortable = new Sortable(manageList, {
                        handle: '.drag-handle',
                        animation: 150,
                        ghostClass: 'sortable-ghost',
                        onEnd: function(evt) {
                            window.moveStopToPosition(evt.oldIndex, evt.newIndex);
                        }
                    });
                }

                routeStopRefs.forEach((ref, i) => {
                    const el = manageList.children[i];
                    if (!el) return;
                    if (canEdit) {
                        el.querySelector('.move-up-btn')?.addEventListener('click', () => window.moveStopInRoute(i, -1));
                        el.querySelector('.move-down-btn')?.addEventListener('click', () => window.moveStopInRoute(i, 1));
                        el.querySelector('.jump-top')?.addEventListener('click', () => window.moveStopToPosition(i, 0));
                        el.querySelector('.jump-bottom')?.addEventListener('click', () => window.moveStopToPosition(i, routeStopRefs.length - 1));
                        el.querySelector('.toggle-type-btn')?.addEventListener('click', () => window.toggleStopType(ref.id));
                        el.querySelector('.remove-stop-link')?.addEventListener('click', () => window.removeStopFromRoute(ref.id));
                        el.querySelector('.end-stop-icon')?.addEventListener('click', (e) => { e.stopPropagation(); window.toggleEndStop(i); });
                        el.querySelectorAll('.boundary-toggle').forEach((el2) => {
                            el2.addEventListener('click', (e) => { e.stopPropagation(); window.toggleBoundary(i, el2.dataset.boundaryKind); });
                        });
                        el.querySelector('.stop-name')?.addEventListener('click', () => window.renameStop(ref.id));
                        el.querySelector('.pos-number')?.addEventListener('click', () => window.promptStopPosition(i));
                    }
                });
                state._manageStopsSig = manageStopsSig;
            }
        }

        const od = computeRouteOD(state.activeOperatorName, state.activeRouteName);
        if (!od || od.segments.length === 0) {
            if (tableBody) tableBody.innerHTML = "";
            const ridershipEl = document.getElementById("totalRidership"); if (ridershipEl) ridershipEl.innerText = "0";
            const distEl = document.getElementById("totalDistance"); if (distEl) distEl.innerText = "0.0 km";
            const splitEl = document.getElementById("boardingsSplit"); if (splitEl) splitEl.textContent = "";
            const segToggleEl = document.getElementById("segmentsLegToggle"); if (segToggleEl) segToggleEl.innerHTML = "";
            state._legToggleSig = null;
            renderCapacity(null);
            return;
        }

        // Same solve, same window as the capacity panel below. Cached, so asking here does not
        // build the departures a second time.
        let capacityReport = null;
        try {
            capacityReport = routeCapacityReport(state.activeOperatorName, state.activeRouteName, od);
        } catch (e) {
            capacityReport = null;
        }

        const ridershipEl = document.getElementById("totalRidership");
        const labelEl = document.getElementById("totalRidershipLabel");
        if (routeCategory === 'proposed') {
            if (labelEl) labelEl.innerText = "Maximal daily demand";
            if (ridershipEl) {
                const maximal = getProposedMaximalDemand(state.activeOperatorName, state.activeRouteName);
                ridershipEl.innerText = maximal.toLocaleString();
            }
        } else {
            if (labelEl) labelEl.innerText = "Total Daily Boardings";
            if (ridershipEl) ridershipEl.innerText = `${od.totalBoardings.toLocaleString()}`;
        }

        const legs = od.legs || [];
        const multiLeg = legs.length > 1;

        let activeFilter = state.segmentsLegFilter ?? 'all';
        if (activeFilter !== 'all' && (typeof activeFilter !== 'number' || activeFilter >= legs.length)) {
            activeFilter = 'all';
            state.segmentsLegFilter = 'all';
        }

        const segToggleEl = document.getElementById("segmentsLegToggle");
        if (segToggleEl) {
            if (!multiLeg) { 
                if (state._legToggleSig !== 'single') {
                    segToggleEl.innerHTML = ""; 
                    state._legToggleSig = 'single';
                }
            } else {
                const legToggleSig = `${legs.length}_${activeFilter}`;
                if (state._legToggleSig !== legToggleSig) {
                    const parts = [`<button data-leg="all" class="${activeFilter === 'all' ? 'active' : ''}">All</button>`];
                    for (const leg of legs) parts.push(`<button data-leg="${leg.index}" class="${activeFilter === leg.index ? 'active' : ''}">${legLabel(leg)}</button>`);
                    segToggleEl.innerHTML = parts.join("");
                    segToggleEl.querySelectorAll('button').forEach(btn => {
                        btn.addEventListener('click', () => {
                            const v = btn.dataset.leg;
                            state.segmentsLegFilter = v === 'all' ? 'all' : parseInt(v);
                            recalculateModel();
                        });
                    });
                    state._legToggleSig = legToggleSig;
                }
            }
        }

        let totalDistance = 0;
        const rows = [];
        const editRows = [];
        const renderSegRow = (seg, allocated, segIdx) => {
            const s1 = state.stopDatabase[seg.startId];
            const s2 = state.stopDatabase[seg.endId];
            if (!s1 || !s2) return;
            // 2.4.3.1: the column is what the buses CARRY across this link in the window, not the
            // demand assigned to it. `allocated` stays available in the tooltip for comparison.
            const carried = capacityReport && capacityReport.available
                && capacityReport.service && capacityReport.service.departuresInWindow > 0
                ? capacityReport.segments.riders[segIdx]
                : null;
            const load = carried == null ? null : Math.round(carried);
            let color = "#6c757d";
            if (load != null) {
                color = "#198754";
                if (load > 250) color = "#fd7e14";
                if (load > 700) color = "#dc3545";
            }
            const loadTooltip = load == null
                ? 'No service in this window, so no riders can be carried'
                : `${load.toLocaleString()} riders carried by this route's buses in ${capacityReport.window ? capacityReport.window.label.toLowerCase() : 'the window'} `
                  + `(${Math.round(allocated).toLocaleString()} assigned to the route before capacity)`;

            const hasWarn = seg.subSegments && seg.subSegments.some(sub => state.segmentOverrides[sub.key]?.needsReview);
            const isExpanded = state._expandedSegments.has(segIdx);
            const chevron = seg.subSegments && seg.subSegments.length > 0 ? `<span class="seg-chevron ${isExpanded ? 'open' : ''}" data-idx="${segIdx}">▶</span>` : '';
            
            const names = `${escapeHtml(s1.name || 'Stop')} ➡️ ${escapeHtml(s2.name || 'Stop')}`;
            rows.push(`<tr><td>${chevron} ${hasWarn ? '⚠️' : ''}</td><td>${names}</td><td>${seg.dist.toFixed(2)}</td><td style="font-weight:bold; color:${color};" title="${escapeHtml(loadTooltip)}">${load == null ? '—' : load.toLocaleString()}</td></tr>`);
            // The sidebar copy: the same chevron and warning, NO riders column.
            editRows.push(`<tr><td>${chevron} ${hasWarn ? '⚠️' : ''}</td><td>${names}</td><td>${seg.dist.toFixed(2)}</td></tr>`);

            if (isExpanded && seg.subSegments) {
                seg.subSegments.forEach(sub => {
                    const ss1 = state.stopDatabase[sub.fromId];
                    const ss2 = state.stopDatabase[sub.toId];
                    const ovr = state.segmentOverrides[sub.key];
                    const warnIcon = ovr?.needsReview ? ` <button class="sub-seg-warn-btn" data-key="${sub.key}">⚠️</button>` : '';
                    const isOverridden = ovr ? ' (Manual)' : '';
                    const subInner = `<div class="sub-seg-content">
                                <span>↳ ${escapeHtml(ss1?.name || '?')} ➡️ ${escapeHtml(ss2?.name || '?')} (${sub.dist.toFixed(2)} km)${isOverridden}${warnIcon}</span>
                                <button class="sub-seg-edit-btn" data-key="${sub.key}" data-from="${sub.fromId}" data-to="${sub.toId}" title="Edit this link path by hand (manual segment override)">✏️</button>
                            </div>`;
                    rows.push(`<tr class="sub-seg-row"><td colspan="4">${subInner}</td></tr>`);
                    editRows.push(`<tr class="sub-seg-row"><td colspan="3">${subInner}</td></tr>`);
                });
            }
        };

        if (activeFilter === 'all') {
            if (multiLeg) {
                for (const leg of legs) {
                    rows.push(`<tr><td colspan="4" class="segments-leg-header">${legLabel(leg)}</td></tr>`);
                    editRows.push(`<tr><td colspan="3" class="segments-leg-header">${legLabel(leg)}</td></tr>`);
                    for (const i of leg.segmentIndices) {
                        const seg = od.segments[i];
                        if (seg.isTerminalWaypoint) continue;
                        totalDistance += seg.dist;
                        renderSegRow(seg, od.segmentLoads[i] || 0, i);
                    }
                }
            } else {
                for (let i = 0; i < od.segments.length; i++) {
                    const seg = od.segments[i];
                    if (seg.isTerminalWaypoint) continue;
                    totalDistance += seg.dist;
                    renderSegRow(seg, od.segmentLoads[i] || 0, i);
                }
            }
        } else {
            const leg = legs[activeFilter];
            if (leg) {
                for (const i of leg.segmentIndices) {
                    const seg = od.segments[i];
                    if (seg.isTerminalWaypoint) continue;
                    renderSegRow(seg, od.segmentLoads[i] || 0, i);
                }
            }
            totalDistance = 0;
            for (let i = 0; i < od.segments.length; i++) {
                const seg = od.segments[i];
                if (seg.isTerminalWaypoint) continue;
                totalDistance += seg.dist;
            }
        }

        if (tableBody) tableBody.innerHTML = rows.join("");
        if (editTableBody) editTableBody.innerHTML = editRows.join("");
        
        // The SAME wiring for both tables: the tab table and the sidebar edit list must behave
        // identically, because they are the same rows rendered twice. A control added to one and not
        // the other is exactly the drift this loop prevents.
        for (const tbody of [tableBody, editTableBody]) {
            if (!tbody) continue;
            tbody.querySelectorAll('.seg-chevron').forEach(el => {
                el.addEventListener('click', () => {
                    const idx = parseInt(el.dataset.idx);
                    if (state._expandedSegments.has(idx)) state._expandedSegments.delete(idx);
                    else state._expandedSegments.add(idx);
                    recalculateModel();
                });
            });

            // One mutator, two entry points: the pencil calls the SAME startSegmentDraw() the tab uses
            // (which is also the only writer of a manual segment override).
            tbody.querySelectorAll('.sub-seg-edit-btn').forEach(el => {
                el.addEventListener('click', () => {
                    if (!window.canEditActiveRoute()) return;
                    window.startSegmentDraw(el.dataset.key);
                });
            });

            tbody.querySelectorAll('.sub-seg-warn-btn').forEach(el => {
                el.addEventListener('click', () => {
                    if (!window.canEditActiveRoute()) return;
                    window.openReviewModal(el.dataset.key);
                });
            });
        }

        const distEl = document.getElementById("totalDistance"); if (distEl) distEl.innerText = `${totalDistance.toFixed(1)} km`;

        // 2.4.3: capacity, per-departure loads and unmet demand, in THIS panel — the numbers live
        // where the route already reports itself, and the 2.4.7 Route tab will call the same builder.
        renderCapacity(od);

        const splitEl = document.getElementById("boardingsSplit");
        if (splitEl) {
            if (!multiLeg || routeCategory === 'proposed') splitEl.textContent = "";
            else if (activeFilter === 'all') splitEl.textContent = legs.map(l => `${legLabel(l)}: ${l.boardings.toLocaleString()}`).join(" · ");
            else { const leg = legs[activeFilter]; splitEl.textContent = leg ? `${legLabel(leg)}: ${leg.boardings.toLocaleString()}` : ""; }
        }
    } catch(e) {
        console.error("Render Error:", e);
    }
}
// ── Capacity, per departure, and who did not get on (2.4.3) ──────────────────────────
//
// One builder (routeCapacity.buildRouteCapacity) turns the allocation this panel already computed
// into head counts per departure per stop, the department's level for each, and the unmet demand.
// Nothing is calculated here beyond formatting: the panel and the 2.4.7 Route tab will read the
// same report, so screen-to-screen agreement is structural rather than maintained.
//
// Two presentation rules the brief makes non-negotiable:
//   - unmet is what this route's later departures could not absorb; network-wide rejection after
//     same-place-pair reassignment is a Diagnostics result;
//   - every magnitude carries its provenance, and "uncalibrated" is permanent through 2.4/2.5.
const _capacitySelection = new Map();

function clockLabel(minutes) {
    const total = ((Math.round(Number(minutes) || 0) % 1440) + 1440) % 1440;
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function countText(value) {
    return Number.isFinite(value) ? Math.round(value).toLocaleString() : '—';
}

// A count too small to round to one person is shown as absent, not as "0": the table displays whole
// heads, and a stop that reads "0 out" beside "— out" on the next line looks like two different
// facts. The float stays in the report; only the display collapses.
function countOrDash(value) {
    return Number.isFinite(value) && Math.round(value) > 0 ? Math.round(value).toLocaleString() : '—';
}

function displayCount(value) {
    return Number.isFinite(value) ? Math.round(value) : 0;
}

// The vehicle record assessLoad() needs, reduced from the report (capacity never below the seats,
// so `capacity: total` reproduces the same standing room the report was built with).
function vehicleForDisplay(report) {
    if (!report || !report.vehicle) return null;
    return { seated: report.vehicle.seated, capacity: report.vehicle.total };
}

function offBoardText(report) {
    if (!report.capacityKnown) return 'unknown';
    return countText(report.loads.totals.unmet);
}

function capacityBlockHtml(report, selectedMinute) {
    const head = `<div class="capacity-head">
            <span class="capacity-title">Capacity &amp; unmet demand</span>
            <span class="pattern-badge warn" title="The demand model is not calibrated (calibration is Phase 3/4). Every figure here is uncalibrated.">uncalibrated</span>
        </div>`;

    if (!report.available) {
        const fix = report.fix ? ` ${escapeHtml(report.fix)}` : '';
        return `<div class="capacity-block">${head}
            <div class="hint small" style="margin-top:4px;">${escapeHtml(report.reason || 'Capacity is not available for this route.')}${fix}</div>
        </div>`;
    }

    const loads = report.loads;
    const totals = loads.totals;
    const riders = totals.boardings;
    const unmet = totals.unmet;
    const share = Number.isFinite(unmet) && riders > 0 ? (unmet / riders) * 100 : null;

    const capacityLine = report.capacityKnown
        ? `<b>${loads.runs}</b> departure${loads.runs === 1 ? '' : 's'} × <b>${report.capacityPerRun}</b> places = <b>${countText(report.capacityWindow)}</b> places`
        : 'Capacity unknown — assign a vehicle in 🕐 Route service. Head counts below are still the model’s own.';
    const vehicleBadge = report.provenance.capacity
        ? `<span class="pattern-badge dim" title="${escapeHtml(report.provenance.capacity.detail)}">${escapeHtml(report.provenance.capacity.badge)}</span>`
        : '';

    const spillLine = totals.spilled > 0.5
        ? `<div class="hint small">${countText(totals.spilled)} rider${Math.round(totals.spilled) === 1 ? '' : 's'} in this window wait for the first departure after it, so they are not charged to any bus shown here.</div>`
        : '';

    // The busiest departure is the default view: it is the one a planner is asking about.
    const chosen = loads.departures.find(d => d.minute === selectedMinute)
        || loads.departures.reduce((best, d) => (!best || d.unmet > best.unmet || (d.unmet === best.unmet && d.peakLoad > best.peakLoad) ? d : best), null);

    const options = loads.departures.map(d => {
        // The chooser and the table must show the same whole numbers, so both come from
        // displayDeparture() — the row-coherent rendering of the same float report.
        const shown = displayDeparture(d, vehicleForDisplay(report));
        const level = shown.level == null ? '' : ` · level ${formatLevel(shown.level, d.passUp)}`;
        return `<option value="${d.minute}" ${chosen && d.minute === chosen.minute ? 'selected' : ''}>${clockLabel(d.minute)} — ${countText(shown.peakLoad)} on board${level}</option>`;
    }).join('');

    // Whole numbers that reconcile: In − Out is the change in On board, on every row. The report's
    // floats are untouched; this is the printed form only (see displayDeparture).
    const shownDeparture = chosen ? displayDeparture(chosen, vehicleForDisplay(report)) : null;
    let rows = '';
    if (shownDeparture) {
        const multiLeg = shownDeparture.legs.length > 1;
        const nm = (id) => state.stopDatabase?.[id]?.name || id || '?';
        for (const leg of shownDeparture.legs) {
            if (multiLeg) {
                const first = leg.stops.length ? leg.stops[0].stopId : null;
                const last = leg.stops.length ? leg.stops[leg.stops.length - 1].stopId : null;
                rows += `<tr><td colspan="7" class="capacity-leg">${escapeHtml(nm(first))} → ${escapeHtml(nm(last))}</td></tr>`;
            }
            for (const stop of leg.stops) {
                // EVERY stop of the run, including the ones where nothing happened. An earlier version
                // hid rows whose counts all rounded to zero, and the owner's answer to that was exact:
                // *"The table loses a penultimate stop of each leg and the end-stop as well."* A run is
                // defined by the stops it calls at; hiding the last of them (usually the terminus, where
                // everyone has already got off) makes the leg look truncated and invites the reader to
                // think the data is missing. Since every row now carries a clock, a zero row still says
                // something true — the bus is at this stop at this time with nobody on board.
                const name = state.stopDatabase?.[stop.stopId]?.name || stop.stopId;
                const levelText = stop.level == null ? '—' : formatLevel(stop.level, stop.passUp);
                const levelClass = stop.passUp ? 'cap-level cap-level-top' : 'cap-level';
                rows += `<tr><td>${escapeHtml(name)}</td>
                    <td class="cap-time">${stop.minute == null ? '—' : clockLabel(stop.minute)}</td>
                    <td>${countOrDash(stop.in)}</td>
                    <td>${countOrDash(stop.out)}</td>
                    <td>${countText(stop.onboard)}</td>
                    <td class="${levelClass}">${levelText}</td>
                    <td style="color:${displayCount(stop.unmet) > 0 ? '#dc3545' : '#6c757d'};">${countOrDash(stop.unmet)}</td></tr>`;
            }
        }
    }
    if (!rows) rows = `<tr><td colspan="7" class="hint">No boardings on the departures in this window.</td></tr>`;

    const fleetLine = report.fleet && report.fleet.vehicles > 0
        ? `<b>${report.fleet.vehicles}</b> bus${report.fleet.vehicles === 1 ? '' : 'es'} needed (cycle ${countText(report.fleet.cycleMinutes)} min) · ${Number(report.fleet.busHours).toFixed(1)} bus-hours/day
           <span class="pattern-badge dim" title="${escapeHtml(report.fleet.note)}">minimum fleet</span>`
        : 'No vehicles needed to work this service, or no cycle to work it out.';

    return `<div class="capacity-block">
        ${head}
        <div class="hint small" style="margin:4px 0 6px;">
            <b>${escapeHtml(report.window.label)}</b> ${report.window.clock} · ${capacityLine} ${vehicleBadge}
        </div>
        <div class="metrics-grid">
            <div class="metric-card">
                <div class="metric-label">Riders in window</div>
                <div class="metric-value">${countText(riders)}</div>
                <div class="hint small">${countText(totals.boarded)} got on this route</div>
            </div>
            <div class="metric-card">
                <div class="metric-label">Left by this route</div>
                <div class="metric-value" style="color:${Number.isFinite(unmet) && unmet > 0 ? '#dc3545' : '#198754'};">${offBoardText(report)}</div>
                <div class="hint small">${share == null ? 'capacity unknown' : `${share.toFixed(1)}% of riders here`}</div>
            </div>
        </div>
        <div class="hint small" style="color:#664d03;background:#fff3cd;border:1px solid #ffecb5;border-radius:5px;padding:4px 6px;">
            <b>Later departures included.</b> A rider refused here waits for a later departure of this
            route. Moving the remainder to another route on the same origin place → destination place pair,
            and the final rejected count, are network-level results shown in Diagnostics.
        </div>
        ${spillLine}
        <div class="capacity-pick">
            <label for="capacityDeparture" class="metric-label" style="margin:0;">Departure</label>
            <select id="capacityDeparture">${options}</select>
        </div>
        <table class="capacity-table">
            <thead><tr><th>Stop</th>
                <th title="When the bus is at this stop: the departure minute plus the route's own running time to here">Time</th>
                <th title="People who got on at this stop on this departure">In</th>
                <th title="People who got off at this stop on this departure">Out</th>
                <th title="People on board when the bus leaves this stop">On board</th>
                <th>Level</th>
                <th title="People who wanted this bus and did not fit">Left behind</th></tr></thead>
            <tbody>${rows}</tbody>
        </table>
        <div class="hint small" style="margin-top:2px;">
            <b>In</b> boarded here · <b>Out</b> alighted here · <b>On board</b> leaving this stop — one departure, at each stop.
            Whole heads, rounded so the row adds up: <b>In − Out = the change in On board</b>.
        </div>
        <div class="hint small" style="margin-top:2px;">
            <b>Time</b> is when the bus is at that stop: the departure minute plus the route's own per-link running
            times. Because the bus stands at an end stop before it turns round, that pause is added to the stops
            after it — the bus is <i>at</i> the end stop from its arrival and leaves after the wait. No dwell at
            ordinary stops.
        </div>
        <div class="hint small" style="margin-top:4px;">
            ${chosen && chosen.passUp
                ? `The department writes <b>5+</b> for a bus that arrives full and leaves people at the stop; this departure carries unmet demand.`
                : 'Level is the department’s 1–5 scale projected from the head count; “5+” means people were left at the stop.'}
        </div>
        <div class="hint small" style="margin-top:4px;">${fleetLine}</div>
        <div class="hint small" style="margin-top:2px;">${escapeHtml(report.provenance.arrival)} ${escapeHtml(report.provenance.reassignment)}</div>
    </div>`;
}

// 2.4.4a: the department's own counts are entered in Calibration › Observed loads, not beside the
// capacity table. The editor is still a modal and writes nothing the model reads yet.

// The window's LABEL is derived inside routeCapacity (from state.period); this module passes only
// the route and the solved od. Keeping a second derivation here is how the panel came to print
// "Whole day" over a peak window — the panel call forgot the argument, and a local helper (which
// also read periodWindows() off the window global) was wired only to the console entry point.
function renderCapacity(od) {
    const host = document.getElementById('routeCapacity');
    if (!host) return;
    if (!od || !state.activeRouteName || !state.activeOperatorName) {
        host.style.display = 'none';
        host.innerHTML = '';
        return;
    }
    let report;
    try {
        report = routeCapacityReport(state.activeOperatorName, state.activeRouteName, od);
    } catch (e) {
        console.warn('Capacity report failed:', e);
        host.style.display = 'none';
        return;
    }
    host.style.display = 'block';
    const key = `${state.activeOperatorName}||${state.activeRouteName}|${report.window ? report.window.startMin : ''}|${report.window ? report.window.lengthMin : ''}`;
    host.innerHTML = capacityBlockHtml(report, _capacitySelection.get(key));
    const select = host.querySelector('#capacityDeparture');
    if (select) {
        select.addEventListener('change', () => {
            _capacitySelection.set(key, Number(select.value));
            renderCapacity(od);
        });
    }
}

// Console access to the same report the panel shows, for a one-line check on a real workspace:
//   getRouteCapacity('Башавтотранс', '39').loads.totals
if (typeof window !== 'undefined') {
    window.getRouteCapacity = (opKey, routeKey) =>
        buildRouteCapacity(opKey, routeKey, computeRouteOD(opKey, routeKey));
}
