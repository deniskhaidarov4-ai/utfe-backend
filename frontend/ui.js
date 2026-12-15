import { state } from './state.js';
import { initLayerGroups, drawAllRoutes } from './map.js';
import { recalculateModel, computeRouteOD, solveBeta0 } from './math.js';

window.addEventListener('stateUpdated', () => { updateUI(); syncSlidersToDOM(); });

export function toggleSection(sectionId) {
    const el = document.getElementById(sectionId);
    if (!el) return;
    const icon = document.getElementById(sectionId.replace('Section', 'Icon'));
    if (el.classList.contains('collapsed')) { el.classList.remove('collapsed'); if(icon) icon.innerText = "▼"; }
    else { el.classList.add('collapsed'); if(icon) icon.innerText = "▶"; }
}
window.toggleSection = toggleSection;

export function updateUI() {
    initLayerGroups(); 
    populateGlobalCalibration();
    
    const headerEl = document.getElementById('activeRouteHeader'); 
    const noRouteMsg = document.getElementById('noRouteMessage'); 
    const routeInsights = document.getElementById('routeInsights');
    if (headerEl) {
        if (state.activeRouteName) { headerEl.innerText = `📊 Active Route: ${state.activeRouteName}`; if(noRouteMsg) noRouteMsg.style.display = "none"; if(routeInsights) routeInsights.style.display = "flex"; }
        else { headerEl.innerText = `📊 Active Route: None`; if(noRouteMsg) noRouteMsg.style.display = "block"; if(routeInsights) routeInsights.style.display = "none"; }
    }

    const clearBtn = document.getElementById('clearBtn');
    if (clearBtn) {
        const activeRoute = (state.activeRouteName && state.activeOperatorName)
            ? state.operators[state.activeOperatorName]?.routes?.[state.activeRouteName]
            : null;
        clearBtn.style.display = (activeRoute && activeRoute.category === "proposed") ? "block" : "none";
    }
    
    const lockBtn = document.getElementById('globalLockBtn');
    if(lockBtn) {
        if (state.isWorkspaceLocked) { lockBtn.classList.add('locked'); lockBtn.innerText = "🔒 Locked"; }
        else { lockBtn.classList.remove('locked'); lockBtn.innerText = "🔓 Lock All"; }
    }
    
    if (window.updateRetryButton) window.updateRetryButton();
    
    const select = document.getElementById('routeSelect');
    if (select) {
        select.innerHTML = "";
        for (let op in state.operators) { 
            const group = document.createElement('optgroup'); group.label = op; 
            for (let rte in state.operators[op].routes) { 
                const opt = document.createElement('option'); opt.value = `${op}||${rte}`; opt.innerText = rte; 
                if (op === state.activeOperatorName && rte === state.activeRouteName) opt.selected = true; 
                group.appendChild(opt); 
            } 
            select.appendChild(group); 
        }
    }
    
    const tree = document.getElementById('visibilityTree');
    if (tree) {
        tree.innerHTML = "";
        const opCount = Object.keys(state.operators).length;
        for (let op in state.operators) {
            const opDiv = document.createElement('div'); opDiv.className = 'operator-group';
            const opHeader = document.createElement('div'); opHeader.className = 'operator-header';
            const opCheckbox = document.createElement('input'); opCheckbox.type = 'checkbox'; opCheckbox.checked = state.operators[op].visible; opCheckbox.onchange = (e) => window.toggleOperatorVisibility(op, e.target.checked);
            const opLabel = document.createElement('label'); opLabel.innerText = op;
            opHeader.appendChild(opCheckbox); opHeader.appendChild(opLabel);
            if (opCount > 1) {
                const opDeleteBtn = document.createElement('span');
                opDeleteBtn.className = 'route-action-btn';
                opDeleteBtn.innerText = '🗑️';
                opDeleteBtn.title = 'Delete Operator';
                opDeleteBtn.onclick = (e) => { e.stopPropagation(); window.deleteOperator(op); };
                opHeader.appendChild(opDeleteBtn);
            }
            opDiv.appendChild(opHeader);
            for (let rte in state.operators[op].routes) {
                const route = state.operators[op].routes[rte];
                const rteDiv = document.createElement('div');
                rteDiv.className = `route-item ${op === state.activeOperatorName && rte === state.activeRouteName ? 'active-route' : ''}`;
                const rteCheckbox = document.createElement('input');
                rteCheckbox.type = 'checkbox'; rteCheckbox.checked = route.visible;
                rteCheckbox.onchange = (e) => { e.stopPropagation(); window.toggleRouteVisibility(op, rte, e.target.checked); };
                const colorDot = document.createElement('span');
                colorDot.className = 'color-dot'; colorDot.style.backgroundColor = route.color || '#0d6efd';
                colorDot.onclick = (e) => { e.stopPropagation(); window.openRouteSettings(op, rte); };
                const rteLabel = document.createElement('label');
                rteLabel.innerHTML = `${rte} <span class="badge ${route.category}">${route.category}</span>`;
                rteLabel.querySelector('.badge').addEventListener('click', (e) => { e.stopPropagation(); window.toggleRouteCategory(op, rte); });
                const actionsDiv = document.createElement('div');
                actionsDiv.className = 'route-actions';
                const forkIcon = document.createElement('span');
                forkIcon.className = 'route-action-btn'; forkIcon.innerText = '🔀'; forkIcon.title = 'Fork as Proposed';
                forkIcon.onclick = (e) => { e.stopPropagation(); window.forkRoute(op, rte); };
                actionsDiv.appendChild(forkIcon);
                if (route.category === 'proposed') {
                    const delIcon = document.createElement('span');
                    delIcon.className = 'route-action-btn'; delIcon.innerText = '🗑️'; delIcon.title = 'Delete Proposed Route';
                    delIcon.onclick = (e) => { e.stopPropagation(); window.deleteRoute(op, rte); };
                    actionsDiv.appendChild(delIcon);
                }
                const settingsIcon = document.createElement('span');
                settingsIcon.className = 'settings-icon'; settingsIcon.innerText = '⚙️';
                settingsIcon.onclick = (e) => { e.stopPropagation(); window.openRouteSettings(op, rte); };
                rteDiv.onclick = (e) => {
                    if (e.target === rteCheckbox) return;
                    if (e.target === colorDot) return;
                    if (e.target.tagName === 'SPAN') return;
                    if (actionsDiv.contains(e.target)) return;
                    window.selectRoute(op, rte);
                };
                rteDiv.appendChild(rteCheckbox);
                rteDiv.appendChild(colorDot);
                rteDiv.appendChild(rteLabel);
                rteDiv.appendChild(actionsDiv);
                rteDiv.appendChild(settingsIcon);
                opDiv.appendChild(rteDiv);
            }
            tree.appendChild(opDiv);
        }
    }

    const wsIdText = document.getElementById('wsIdText');
    if (wsIdText) wsIdText.innerText = state.activeWorkspaceId || '—';

    drawAllRoutes(); recalculateModel();

    // 2.4.7: a model edit that repaints the map must also repaint the view the planner is looking
    // at. tabs.js owns that decision (active tab only, debounced), so this file needs no import
    // from it and the map-only path stays exactly as it was.
    if (typeof window.refreshTabViews === 'function') {
        try { window.refreshTabViews(); } catch (e) { console.warn('Tab refresh failed:', e); }
    }
}
window.updateUI = updateUI;

export function syncSlidersToDOM() {
    if(document.getElementById('colorModeSelect')) document.getElementById('colorModeSelect').value = state.globalColorMode;
    if(document.getElementById('catchmentToggle')) document.getElementById('catchmentToggle').checked = state.showCatchment;
    if(document.getElementById('inventoryToggle')) document.getElementById('inventoryToggle').checked = state.inventoryMode;
    
    if (document.getElementById('gridLayerSelect')) document.getElementById('gridLayerSelect').value = state.activeGridLayer || 'none';
    
    ['b0', 'b1', 'b2'].forEach(id => {
        const el = document.getElementById('modal_' + id);
        if (el) el.value = state.sliders[id];
    });

    if (document.getElementById('tp_minKm')) document.getElementById('tp_minKm').value = state.tripPenalty.minKm;
    if (document.getElementById('tp_fullKm')) document.getElementById('tp_fullKm').value = state.tripPenalty.fullKm;
    if (document.getElementById('allocation_sensitivity')) document.getElementById('allocation_sensitivity').value = state.allocationSensitivity;

    if (document.getElementById('model_speed')) document.getElementById('model_speed').value = state.modelConstants.speedKmH;
    if (document.getElementById('model_wait')) document.getElementById('model_wait').value = state.modelConstants.waitTimeMin;
    if (document.getElementById('model_scale')) document.getElementById('model_scale').value = state.modelConstants.gravityScale;
    if (document.getElementById('model_walkAccessKm')) {
        const walk = Number(state.modelConstants?.walkAccessKm);
        document.getElementById('model_walkAccessKm').value = Number.isFinite(walk) && walk > 0 ? walk : '';
        const hint = document.getElementById('walkAccessHint');
        if (hint) {
            const inForce = typeof window.getMaxAccessWalkKm === 'function' ? window.getMaxAccessWalkKm() : null;
            hint.innerHTML = Number.isFinite(Number(inForce))
                ? `${Number.isFinite(walk) && walk > 0 ? 'Set to' : 'Following the full-demand distance,'} <b>${Number(inForce).toFixed(2)} km</b>. Every stop reaches this far, and a cell with no stop within it is unserved.`
                : '';
        }
    }
    if (document.getElementById('model_observedTripKm')) document.getElementById('model_observedTripKm').value = state.modelConstants?.observedTripKm ?? '';
    if (typeof window.refreshObservedTripStatus === 'function') window.refreshObservedTripStatus();
    
    // v6: eight per-category ghost/attraction divisors.
    const ghostScaleKeys = ['office', 'retail', 'factory', 'health', 'edu', 'park', 'culture', 'transport'];
    ghostScaleKeys.forEach((key) => {
        const el = document.getElementById('gs_' + key);
        if (!el) return;
        const v = (state.ghostPopScale && typeof state.ghostPopScale === 'object')
            ? state.ghostPopScale[key]
            : state.ghostPopScale;
        if (v !== undefined && v !== null) el.value = v;
    });

    const weightIds = ['w_office', 'w_retail', 'w_factory', 'w_health', 'w_edu', 'w_park', 'w_culture', 'w_transport'];
    const weightKeys = ['office', 'retail', 'factory', 'health', 'edu', 'park', 'culture', 'transport'];
    weightIds.forEach((id, i) => {
        const el = document.getElementById(id);
        const v = state.weights?.[weightKeys[i]];
        if (el && v !== undefined && v !== null) el.value = v;
    });
}
window.syncSlidersToDOM = syncSlidersToDOM;

export function populateGlobalCalibration() {
    const container = document.getElementById('globalCalibrationList'); if (!container) return;
    container.innerHTML = "";
    let hasRoutes = false;

    for (let op in state.operators) {
        for (let rte in state.operators[op].routes) {
            const route = state.operators[op].routes[rte];
            if (route.category !== "current") continue;
            hasRoutes = true;

            const row = document.createElement('div');
            row.className = 'calib-row';
            const nameEl = document.createElement('div');
            nameEl.className = 'calib-row-name';
            nameEl.innerText = rte;
            const inputEl = document.createElement('input');
            inputEl.type = 'number'; inputEl.className = 'calib-row-input';
            inputEl.placeholder = 'Annual ridership';
            inputEl.value = route.annualRidership > 0 ? route.annualRidership : '';
            inputEl.dataset.op = op; inputEl.dataset.rte = rte;
            const metaEl = document.createElement('div');
            metaEl.className = 'calib-row-meta';
            metaEl.innerHTML = '<span class="derived"></span>';
            row.appendChild(nameEl); row.appendChild(inputEl); row.appendChild(metaEl);
            container.appendChild(row);

            let calibTimer = null;
            inputEl.addEventListener('input', () => {
                const v = parseFloat(inputEl.value);
                route.annualRidership = isNaN(v) || v < 0 ? 0 : v;
                updateCalibRowMeta(op, rte, metaEl);
                if (calibTimer) clearTimeout(calibTimer);
                calibTimer = setTimeout(updateCalibSummary, 300);
            });
            updateCalibRowMeta(op, rte, metaEl);
        }
    }
    if (!hasRoutes) container.innerHTML = `<div class="hint">No "Current" routes to calibrate.</div>`;
    updateCalibSummary();
}
window.populateGlobalCalibration = populateGlobalCalibration;

function updateCalibRowMeta(op, rte, metaEl) {
    const route = state.operators[op]?.routes?.[rte];
    if (!route || !metaEl) return;
    const annual = parseFloat(route.annualRidership) || 0;
    const daily = annual / 365;
    const derivedEl = metaEl.querySelector('.derived');
    if (derivedEl) derivedEl.innerText = annual > 0 ? `≈ ${Math.round(daily).toLocaleString()} / weekday` : '—';
}

export function updateCalibSummary(solvedOverride) {
    const summaryEl = document.getElementById('calibSummary');
    if (!summaryEl) return;
    const result = solvedOverride !== undefined ? solvedOverride : solveBeta0();
    if (result === null || (result && result.solved === null)) {
        summaryEl.style.display = 'none';
        return;
    }
    const solved = result.solved;
    const count = result.count;
    const pairCount = result.servedPairs ?? 0;
    const currentB0 = state.sliders?.b0 ?? 1.5;
    const clamped = Math.max(0.1, Math.min(10, solved));
    const warning = clamped !== solved ? ' ⚠️ (Clamped to slider range. The true fit is outside 0.1 - 10.0)' : '';
    summaryEl.style.display = 'block';
    summaryEl.innerHTML = `Network β0: current <b>${currentB0.toFixed(2)}</b> → solved <b>${solved.toFixed(2)}</b>${warning}<br><small style="color:#6c757d;">Fitted to ${count} observed route${count === 1 ? '' : 's'} across ${pairCount} served place pair${pairCount === 1 ? '' : 's'}.</small>`;
}