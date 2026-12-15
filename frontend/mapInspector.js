// mapInspector.js — grid and demand-zone inspector popups (C4).
//
// Formatting and data lookup live here so mapLayers.js stays rendering-only
// and mapInteraction.js stays event wiring. The inspector resolves a click
// through geo.getPaintedCellIndexAt — the same canvas pixel the overlay
// actually painted — and draws that cell's outline so the reported cell is
// visible, not just described.

import { state, POI_CATEGORIES } from './state.js';
import { map } from './leaflet.js';
import { getPaintedCellIndexAt, getMercatorY, getLatFromMercatorY, cellAreaKm2 } from './geo.js';
import { populationGrid } from './grid.js';
import { baselineGrid, rawPoiGrid, attractionPoiGrid } from './baseline.js';
import { computeDemandZones } from './demandzones.js';
import { getDemandRate, getDemandPlaceOD, isDemandModelEnabled, getDemandWiringSettings } from './demandwiring.js';
import { computePlaces } from './places.js';
import { activePeriodId } from './allocation.js';
import { isDemandLayer, isPopulationLayer, isPlacesLayer, gridLayerLabel } from './layerKeys.js';
import { cellSkew, partnerZoneFlows } from './desireLines.js';
import { applyPartnerFocus, getPartnerFocusZoneId, getPlacesPartition } from './mapLayers.js';
import { placeRole, placePopupHtml, placePartitionFor } from './placesLayer.js';
import { getPlaceName, placeKey } from './places.js';
import { escapeHtml } from './utils.js';

// ── Grid Inspector feedback (v2.3.11.1, A10) ──
function showInspectorHint() {
    if (document.getElementById('_inspectorHint')) return;
    const hint = document.createElement('div');
    hint.id = '_inspectorHint';
    hint.style.cssText = 'position: fixed; top: 80px; left: 50%; transform: translateX(-50%); background: #fff3cd; color: #664d03; padding: 10px 18px; border-radius: 6px; font-size: 13px; font-weight: bold; box-shadow: 0 2px 10px rgba(0,0,0,0.25); z-index: 5000; border-left: 4px solid #ffc107;';
    hint.innerText = '🔍 Select a grid layer first (Grid Layer dropdown in sidebar)';
    document.body.appendChild(hint);
    setTimeout(() => { const el = document.getElementById('_inspectorHint'); if (el) el.remove(); }, 3000);
}

// ─────────────────────────────────────────────────────────────
// Grid Inspector (v2.3.11.1)
//
// C4: the inspector resolves a click through the canvas pixel that was
// painted, then to that pixel's source data row. The canvas is painted in
// projected space with row resampling; using the raw linear row here would
// sometimes return the neighbouring cell near a pixel boundary.
// BUG-4: density formula is raw × residentialShare ÷ cellAreaKm2, matching
// the "residential-adjusted population density" that the calibration
// workflow actually wants to see. Previously the code was raw ÷ resShare
// with a threshold branch — the opposite of the stated intent. The area is
// the grid's TRUE cell area (55 × 95.5 m for the population grid at Ufa's
// latitude), not the ×100 shortcut of a 100 m square cell; the shortcut
// understated every /km² value by ~1.9×.
// ── Inspector cell outline ──────────────────────────────────
// The popup says "painted cell row 386, col 508"; the outline shows WHERE that
// cell is, so a click near a boundary is checkable at a glance instead of
// guessed. The rectangle is the exact projected footprint of the painted
// canvas pixel: same corner math as the L.imageOverlay, so it can never
// disagree with the picture.
let _cellOutline = null;

function showCellOutline(cell, meta, offX, offY) {
    if (!cell || cell.canvasRow === undefined) return;
    const yTop = getMercatorY(meta.north + (offY || 0));
    const yBot = getMercatorY(meta.south + (offY || 0));
    const span = yTop - yBot;
    const latTop = getLatFromMercatorY(yTop - (cell.canvasRow / meta.height) * span);
    const latBot = getLatFromMercatorY(yTop - ((cell.canvasRow + 1) / meta.height) * span);
    const dLon = (meta.east - meta.west) / meta.width;
    const lonL = meta.west + (offX || 0) + cell.col * dLon;
    const lonR = meta.west + (offX || 0) + (cell.col + 1) * dLon;
    hideCellOutline();
    _cellOutline = L.rectangle([[latBot, lonL], [latTop, lonR]], {
        color: '#0d6efd', weight: 2, fill: true, fillColor: '#0d6efd',
        // A light fill makes the reported cell read as a block, so a one-or-two
        // pixel gap between the dashed edge and the painted colour (CSS scaling
        // at ~300-600 screen px per cell) can no longer be mistaken for a
        // misregistration. Measured alignment: ≤0.2 px on both axes.
        fillOpacity: 0.12, interactive: false,
        className: 'inspector-cell-outline', dashArray: '4 3'
    }).addTo(map);
}

function hideCellOutline() {
    if (_cellOutline) { try { map.removeLayer(_cellOutline); } catch (_) {}
        _cellOutline = null; }
}

// ── The partnership outlives the popup it was asked for ────────────
// A painted map is what the planner came to look at, and a popup covers a corner of it. Closing the
// popup therefore keeps the painting and only drops the cell outline. Clearing is explicit: the ✕ in
// the popup, or picking the same zone again. Changing the grid layer drops it too, because a green
// zone under "Trip origins" would be claiming something that layer never said.

function clearOutlineForClosedPopup() {
    hideCellOutline();
}

map.on('popupclose', clearOutlineForClosedPopup);

// A10: defensive toast if user somehow enters inspect mode with no layer.
// ─────────────────────────────────────────────────────────────
export function openDemandZoneInspector(latlng) {
    const zones = computeDemandZones();
    if (!zones.ready || !baselineGrid) {
        L.popup().setLatLng(latlng).setContent('<b>Demand zones</b><br>Grids or zone layer not ready.').openOn(map);
        return;
    }
    const bMeta = baselineGrid.meta;
    const bOffX = state.baselineGridOffset?.x || 0;
    const bOffY = state.baselineGridOffset?.y || 0;
    const cell = getPaintedCellIndexAt(latlng.lat, latlng.lng, bMeta, { x: bOffX, y: bOffY });
    showCellOutline(cell, bMeta, bOffX, bOffY);
    const zone = cell ? zones.zones.find(z =>
        cell.row >= z.cells.row0 && cell.row <= z.cells.row1 &&
        cell.col >= z.cells.col0 && cell.col <= z.cells.col1) : null;
    if (!zone) {
        L.popup().setLatLng(latlng).setContent('<b>No active demand zone</b><br>No population or POI in this cell.').openOn(map);
        return;
    }
    const density = zone.areaKm2 > 0 ? zone.population / zone.areaKm2 : 0;
    const attrDensity = zone.areaKm2 > 0 ? zone.attractionMass / zone.areaKm2 : 0;
    const zoneIndex = zones.zones.indexOf(zone);
    const wiring = isDemandModelEnabled()
        ? getDemandPlaceOD({ places: computePlaces() })
        : null;
    const productionOneWay = zone.population * getDemandRate();
    const attractionTours = wiring?.zoneAttractionToursAll
        ?? wiring?.zoneAttractionTours;
    const attractionOneWay = wiring?.ready
        ? 2 * (Number(attractionTours?.[zoneIndex]) || 0)
        : 0;
    const trips = productionOneWay + attractionOneWay;
    // Which way this cell leans. Reported because a residential block and an office block
    // are both "demand" on a heatmap, and only this tells them apart.
    const skew = cellSkew(productionOneWay, attractionOneWay);
    // POTENTIAL is what the cell's residents and attractions would generate. MOVED is what the model
    // actually allocates through the network, and it is a different number: attraction with no stop
    // in reach is never carried, so moved < potential almost everywhere. The partner colours and the
    // legend's total are the MOVED figures, so they are printed here from the same function - two
    // numbers computed from different bases were being compared with each other, which is why the
    // legend and this popup could never agree no matter how the flow aggregation was fixed.
    const places = computePlaces();
    // The name of a partner comes from the geometry, not from whichever layer happens to be painted.
    const placesPartition = places.length
        ? placePartitionFor(zones.zones, places, { maxAccessKm: Number(getDemandWiringSettings()?.maxAccessWalkKm) || 1 })
        : null;
    const partition = getPlacesPartition() || placesPartition;
    let movedHtml = '';
    let partnerSummaryHtml = '';
    let movedTours = null;
    let movedResult = null;
    try {
        if (wiring?.ready) {
            const periodId = state.period && state.period !== 'daily' ? state.period : null;
            const moved = partnerZoneFlows(wiring, zoneIndex, periodId);
            movedResult = moved;
            if (moved.ready && moved.flows.size) {
                let outTours = 0, inTours = 0;
                for (const flow of moved.flows.values()) { outTours += flow.out; inTours += flow.in; }
                movedTours = outTours + inTours;
                const unit = moved.kind === 'legs' ? 'trips in this window' : 'tours/day';
                movedHtml = `<b>Moved by the model:</b> ${Math.round(outTours).toLocaleString()} ${unit} out`
                    + ` · ${Math.round(inTours).toLocaleString()} in`
                    + ` · <b>${Math.round(movedTours).toLocaleString()}</b> ${unit} in total<br>`
                    + `<span style="color:#6c757d;font-size:10px;">the same figure the partner legend totals,`
                    + ` because it is the same function; less than the potential above wherever attraction`
                    + ` has no stop in reach.</span><br>`;
                partnerSummaryHtml = buildPartnerSummaryHtml(moved, zones, places, placesPartition);
            }
        }
    } catch (e) {
        // A popup that says nothing is worse than one that says it failed: the previous version left
        // "working out its partners…" on screen forever, which reads as a hang rather than an error.
        console.warn('Moved totals failed:', e);
        movedHtml = '<b style="color:#b02a37;">Partner flows could not be computed for this zone.</b><br>';
        partnerSummaryHtml = '<span style="color:#b02a37;">Partner flows could not be computed for this zone.</span>';
    }
    const area = zone.areaKm2 > 0 ? zone.areaKm2 : 0;
    const originDensity = area > 0 ? productionOneWay / area : 0;
    const destinationDensity = area > 0 ? attractionOneWay / area : 0;
    const tripDensity = area > 0 ? trips / area : 0;
    // Two jobs, two layers. The three spatial demand layers answer "how much demand is here"; the
    // partner layer answers "who is it traded with, and in which direction", which is a tour
    // question and should not be answered by a heatmap's click. Keeping them apart also keeps the
    // spatial layers honest: nothing on them draws lines that are not spatial.
    const partnerMode = state.activeGridLayer === 'demand_partners';
    // The zone's address is `dz_21_33_3_7_0`, which tells nobody anything; the place it belongs to
    // has a name taken from the stops it serves. The address stays beside it for matching an export.
    const zoneHeading = partnerLabel(zoneIndex, zones, places, placesPartition);
    const html = `<div style="font-size:13px; min-width:210px;">
        <b>Demand zone · ${zoneHeading}</b><br>
        <span style="font-size:16px;">${Math.round(zone.population).toLocaleString()} residents</span>
        <div style="font-size:11px; color:#6c757d; margin-top:2px;">
            ${Math.round(density).toLocaleString()} residents/km² · ${zone.sizeM / 1000} km tier<br>
            <b>Origins:</b> ${Math.round(productionOneWay).toLocaleString()} trip ends · ${Math.round(originDensity).toLocaleString()}/km²<br>
            <b>Destinations:</b> ${Math.round(attractionOneWay).toLocaleString()} trip ends · ${Math.round(destinationDensity).toLocaleString()}/km²<br>
            <b>Total:</b> ${Math.round(trips).toLocaleString()} trip ends = <b>${Math.round(trips / 2).toLocaleString()} tours/day</b> · ${Math.round(tripDensity).toLocaleString()}/km²<br>
            ${movedHtml}
            <span style="color:#6c757d;font-size:10px;">A tour = outbound + return, so one attracted tour contributes one arrival and one return departure here.</span><br>
            ${Math.round(zone.poiCount).toLocaleString()} POI · ${zone.attractionMass.toLocaleString(undefined, {maximumFractionDigits: 1})} attraction<br>
            ${zone.areaKm2.toFixed(2)} km² · ${Math.round(attrDensity).toLocaleString()} attraction/km²
        </div>
        <div style="margin-top:6px;padding-top:5px;border-top:1px solid #e9ecef;">
            <b>This cell:</b> ${skew.label}
            ${partnerMode
                ? `<div data-partner-summary style="font-size:10px;color:#495057;margin-top:3px;">${partnerSummaryHtml || 'no partner flows from this zone'}</div>
                   <div style="font-size:9px;color:#6c757d;margin-top:2px;">blue = its residents travel there · red = their residents come here · purple = both</div>
                   <div style="margin-top:4px;"><button class="mini-btn" data-partner="clear" style="padding:1px 6px;">✕ clear the colours</button></div>`
                : `<div style="font-size:9px;color:#6c757d;margin-top:3px;">Pick <b>Tour partners</b> in Grid Layer to see how this zone trades with the rest of the city.</div>`}
        </div>
    </div>`;
    L.popup().setLatLng(latlng).setContent(html).openOn(map);

    // One of the few popups with actions: attach after openOn, when the element exists.
    const popupEl = map.getContainer().querySelector('.leaflet-popup-content');
    if (popupEl && wiring?.ready && partnerMode) {
        // Picking the zone you are already inspecting clears the painting, so the same click both
        // asks the question and takes it back. Anything else focuses this zone.
        const already = getPartnerFocusZoneId() === zone.id;
        applyPartnerFocus(already ? null : zone.id);

        const summary = popupEl.querySelector('[data-partner-summary]');
        const clearBtn = popupEl.querySelector('[data-partner="clear"]');
        if (already) {
            if (summary) summary.textContent = 'colours cleared — click the zone to show them again';
            if (clearBtn) clearBtn.style.display = 'none';
        }

        if (clearBtn) {
            clearBtn.addEventListener('click', (ev) => {
                ev.preventDefault();
                applyPartnerFocus(null);
                if (summary) summary.textContent = 'colours cleared — click the zone to show them again';
                clearBtn.style.display = 'none';
            });
        }
    }
}

// ── Places layer inspector ─────────────────────────────
//
// The marker popups describe a place. This answers the question the TILES ask: "which place does
// this cell count towards, and which cell is it?" — which is the whole content of approach (2) in
// one popup: the cell is no longer its own destination, it belongs to a place.
/**
 * The partner list under the colours, built from the same result the "Moved by the model" line uses.
 * It is computed BEFORE the popup opens, on purpose: the earlier version filled it in after openOn
 * and left "working out its partners…" on screen when that second pass did not run - a hang with no
 * error in it. Two computations of the same thing also drifted apart; this one cannot.
 */
function buildPartnerSummaryHtml(moved, zones, places, partition) {
    if (!moved?.ready || !moved.flows.size) return 'no partner flows from this zone';
    const unit = moved.kind === 'legs' ? 'trips in this window' : 'tours/day';
    let out = 0, inbound = 0, best = 0, bestIndex = -1;
    for (const [index, flow] of moved.flows) {
        const total = flow.out + flow.in;
        out += flow.out;
        inbound += flow.in;
        if (total > best) { best = total; bestIndex = index; }
    }
    const ranked = [...moved.flows.entries()]
        .sort((a, b) => (b[1].out + b[1].in) - (a[1].out + a[1].in))
        .slice(0, 5)
        .map(([index, flow]) => {
            const total = flow.out + flow.in;
            const pct = moved.total > 0 ? (100 * total) / moved.total : 0;
            return `<div style="display:flex;justify-content:space-between;gap:8px;">
                <span>${partnerLabel(index, zones, places, partition)}</span>
                <span><b>${Math.round(total).toLocaleString()}</b>
                <span style="color:#6c757d;"> ${pct.toFixed(1)}%</span></span></div>`;
        }).join('');
    const bestLabel = bestIndex >= 0 ? partnerLabel(bestIndex, zones, places, partition) : '';
    return `${moved.flows.size} partner zone${moved.flows.size === 1 ? '' : 's'}`
        + ` · ${Math.round(out).toLocaleString()} ${unit} out, ${Math.round(inbound).toLocaleString()} in`
        + ` · busiest ${bestLabel} at ${Math.round(best).toLocaleString()}`
        + `<div style="margin-top:4px;color:#6c757d;">busiest partners</div>${ranked}`;
}

/**
 * What to call a partner zone on screen. `dz_22_33_3_0` is the model's internal address and says
 * nothing to a planner, while the place it belongs to has a name taken from the stops it serves.
 * The id stays in brackets so a reader can still match it against an export.
 */
function partnerLabel(zoneIndex, zones, places, partition) {
    const zone = zones.zones[zoneIndex];
    const id = zone?.id ?? `zone ${zoneIndex}`;
    const placeIndex = partition?.assignment ? partition.assignment[zoneIndex] : -1;
    const place = placeIndex >= 0 ? places[placeIndex] : null;
    const name = place ? getPlaceName(place) : '';
    if (!name || name === id) return escapeHtml(String(id));
    return `${escapeHtml(name)} <span style="color:#adb5bd;">(${escapeHtml(String(id))})</span>`;
}

function openPlacesInspector(latlng) {
    const zones = computeDemandZones();
    const partition = getPlacesPartition();
    if (!baselineGrid || !zones.ready || !partition) {
        L.popup().setLatLng(latlng).setContent('<b>Places</b><br>The partition is still being built.').openOn(map);
        return;
    }
    const bMeta = baselineGrid.meta;
    const offX = state.baselineGridOffset?.x || 0;
    const offY = state.baselineGridOffset?.y || 0;
    const cell = getPaintedCellIndexAt(latlng.lat, latlng.lng, bMeta, { x: offX, y: offY });
    if (!cell) return;
    showCellOutline(cell, bMeta, offX, offY);
    const zoneIndex = zones.zones.findIndex(z =>
        cell.row >= z.cells.row0 && cell.row <= z.cells.row1 &&
        cell.col >= z.cells.col0 && cell.col <= z.cells.col1);
    if (zoneIndex < 0) {
        L.popup().setLatLng(latlng).setContent('<b>No active demand zone</b><br>No population or POI in this cell.').openOn(map);
        return;
    }
    const placeIndex = partition.assignment[zoneIndex];
    if (placeIndex < 0) {
        L.popup().setLatLng(latlng).setContent('<b>No place serves this cell</b><br>The partition could not assign it to a stop cluster.').openOn(map);
        return;
    }
    const row = partition.rows[placeIndex];
    const place = row.place;
    const nearestKm = partition.totals?.nearestKm ? partition.totals.nearestKm[zoneIndex] : null;
    const reach = Number(partition.totals?.maxAccessKm) > 0 ? partition.totals.maxAccessKm : 1.0;
    // A Voronoi tile promises a place; the model only serves a cell within walking distance of one.
    // Saying so here is the difference between "this is the nearest stop" and "this is served".
    const reachNote = (Number.isFinite(nearestKm) && nearestKm > reach)
        ? `<div style="font-size:11px;margin-top:4px;color:#b02a37;"><b>Not served.</b> The nearest stop is
           ${nearestKm.toFixed(1)} km away and the model only lets residents walk ${reach.toFixed(1)} km, so this
           cell's demand is carried by nobody here.</div>`
        : '';
    // The tile's own role, not a second classification: the popup used to recompute the role from
    // raw residents and attraction, which on real data makes every place "both, comparable" - so a
    // red tile could open a purple popup. `row.role` is what the fill was painted from.
    const role = row.role || placeRole({ population: row.population, attraction: row.attraction });
    const stopNames = (place.memberStopIds || [])
        .map(id => state.stopDatabase[id]?.name)
        .filter(Boolean);
    L.popup().setLatLng(latlng).setContent(placePopupHtml({
        name: getPlaceName(place),
        key: placeKey(place),
        stopCount: (place.memberStopIds || []).length,
        stopNames,
        population: row.population,
        attraction: row.attraction,
        role,
        row,
        out: row.out ?? null,
        inbound: row.inbound ?? null,
        reachNote,
        totals: partition.totals
    })).openOn(map);
}

export function openGridInspector(latlng) {
    if (state.activeGridLayer === 'none') {
        showInspectorHint();
        return;
    }
    if (isPlacesLayer(state.activeGridLayer)) {
        openPlacesInspector(latlng);
        return;
    }
    if (isDemandLayer(state.activeGridLayer)) {
        openDemandZoneInspector(latlng);
        return;
    }

    let grid, meta, offX, offY, isPop;
    if (isPopulationLayer(state.activeGridLayer)) {
        if (!populationGrid) return;
        grid = populationGrid; meta = grid.meta;
        offX = state.populationGridOffset?.x || 0; offY = state.populationGridOffset?.y || 0;
        isPop = true;
    } else {
        if (!baselineGrid) return;
        grid = baselineGrid; meta = grid.meta;
        offX = state.baselineGridOffset?.x || 0; offY = state.baselineGridOffset?.y || 0;
        isPop = false;
    }

    const cell = getPaintedCellIndexAt(latlng.lat, latlng.lng, meta, { x: offX, y: offY });
    if (!cell) return;
    showCellOutline(cell, meta, offX, offY);

    let html = `<div style="font-size:13px; min-width:150px;">`;
    const layerName = gridLayerLabel(state.activeGridLayer);

    if (isPop) {
        const rawVal = Number(grid.data[cell.idx] || 0);

        // Look up residential share from the baseline grid at the same click point.
        // BUG-4: density = raw × resShare × 100 (people per km² of residential footprint).
        let resShare = null;
        if (baselineGrid) {
            const bMeta = baselineGrid.meta;
            const bOffX = state.baselineGridOffset?.x || 0;
            const bOffY = state.baselineGridOffset?.y || 0;
            const bCell = getPaintedCellIndexAt(latlng.lat, latlng.lng, bMeta, { x: bOffX, y: bOffY });
            if (bCell) {
                const bActualRow = bMeta.height - 1 - bCell.row;
                resShare = Number(baselineGrid.data[(bActualRow * bMeta.width + bCell.col) * 9 + 8] || 0);
            }
        }

        // Population density uses the TRUE cell area, not an assumed
        // 100 m × 100 m. The population grid's cells are 55 × 95.5 m at Ufa's
        // latitude (uniform degree steps), so the old hardcoded ×100 factor
        // understated every /km² value by ~1.9×. People counts were never
        // affected — they are people per cell regardless of shape.
        const popCellKm2 = cellAreaKm2(grid.meta);
        const density = resShare !== null
            ? Math.round(rawVal * resShare / popCellKm2)
            : Math.round(rawVal / popCellKm2);
        const label = resShare !== null ? 'Residential-adjusted population density' : 'Population density (baseline unavailable)';
        html += `<b>${layerName}</b><br><span style="font-size:16px;">${density.toLocaleString()} /km²</span>`;
        html += `<div style="font-size:10px; color:#6c757d; margin-top:2px;">${label}${resShare !== null ? ` (raw ${rawVal.toLocaleString()} × ${(resShare * 100).toFixed(0)}% res)` : ''}</div>`;
    } else {
        if (state.activeGridLayer === 'poi_residential') {
            const actualRow = meta.height - 1 - cell.row;
            const flatIdx = (actualRow * meta.width + cell.col) * 9 + 8;
            let rawVal = Number(grid.data[flatIdx] || 0);
            html += `<b>${layerName}</b><br><span style="font-size:16px;">${(rawVal * 100).toFixed(1)}%</span>`;
        } else if (state.activeGridLayer === 'poi_total_raw') {
            let sum = 0;
            for(let k=0; k<8; k++) sum += rawPoiGrid[cell.idx * 8 + k] || 0;
            html += `<b>${layerName}</b><br><span style="font-size:16px;">${Math.round(sum).toLocaleString()}</span>`;
        } else if (state.activeGridLayer === 'poi_total') {
            let sum = 0;
            for(let k=0; k<8; k++) sum += attractionPoiGrid[cell.idx * 8 + k] || 0;
            html += `<b>${layerName}</b><br><span style="font-size:16px;">${sum.toLocaleString(undefined, {maximumFractionDigits: 1})}</span>`;
        } else {
            const cat = state.activeGridLayer.replace('poi_', '');
            const catIdx = POI_CATEGORIES.indexOf(cat);
            const val = attractionPoiGrid[cell.idx * 8 + (catIdx >= 0 ? catIdx : 0)] || 0;
            html += `<b>${layerName}</b><br><span style="font-size:16px;">${val.toLocaleString(undefined, {maximumFractionDigits: 1})}</span>`;
        }
    }
    html += `<div style="font-size:9px;color:#6c757d;margin-top:3px;">painted cell row ${cell.row}, col ${cell.col}</div>`;
    html += `</div>`;

    L.popup()
        .setLatLng(latlng)
        .setContent(html)
        .openOn(map);
}
