// gridoffset.js — v2.3.11.1.4: async computeEffectiveGrids.
import { state, POI_CATEGORIES } from './state.js';
import { drawAllRoutes } from './map.js';
import { bumpStopVersion, recalculateModel } from './math.js';
import { cancelVoronoiAndWait, runVoronoiRecompute, updateVoronoiPendingUI } from './voronoi.js';
import { getRawJSONPopulation } from './grid.js';
import { getBaselineData, computeEffectiveGrids } from './baseline.js';
import { setBusyLabel } from './busy.js';

function updateGridOffsetUI() {
    const isOwner = state.currentUserId && state.currentUserId === state.currentWorkspaceOwnerId;
    const btn = document.getElementById('openGridOffsetBtn');
    if (btn) btn.style.display = isOwner ? 'block' : 'none';

    const target = state._alignTarget || 'pop';
    document.getElementById('gridOffsetTarget').value = target;
    
    const activePreview = target === 'pop' ? state._previewGridOffset : state._previewBaselineOffset;
    const activeOffset = target === 'pop' ? state.populationGridOffset : state.baselineGridOffset;

    const current = activePreview || activeOffset || {x: 0, y: 0};
    document.getElementById('grid_offset_x').value = current.x;
    document.getElementById('grid_offset_y').value = current.y;
}

window.openGridOffsetModal = function() {
    if (state.currentUserId !== state.currentWorkspaceOwnerId) return;
    state._alignTarget = 'pop';
    state._previewGridOffset = { ...state.populationGridOffset };
    state._previewBaselineOffset = { ...state.baselineGridOffset };
    
    state.activeGridLayer = 'pop';
    if (document.getElementById('gridLayerSelect')) document.getElementById('gridLayerSelect').value = 'pop';
    
    updateGridOffsetUI(); drawAllRoutes();
    document.getElementById('gridOffsetModal').classList.add('show');
};

window.nudgeGrid = function(x, y) {
    if (state._alignTarget === 'pop') {
        if (!state._previewGridOffset) state._previewGridOffset = { ...state.populationGridOffset };
        state._previewGridOffset.x += x; state._previewGridOffset.y += y;
    } else {
        if (!state._previewBaselineOffset) state._previewBaselineOffset = { ...state.baselineGridOffset };
        state._previewBaselineOffset.x += x; state._previewBaselineOffset.y += y;
    }
    updateGridOffsetUI(); drawAllRoutes();
};

window.resetGridOffset = function() {
    if (state._alignTarget === 'pop') {
        state._previewGridOffset = { x: 0, y: 0 };
    } else {
        state._previewBaselineOffset = { x: 0, y: 0 };
    }
    updateGridOffsetUI(); drawAllRoutes();
};

window.applyGridOffset = async function() {
    let popChanged = false;
    let baselineChanged = false;

    if (state._previewGridOffset) {
        if (state._previewGridOffset.x !== state.populationGridOffset.x || state._previewGridOffset.y !== state.populationGridOffset.y) {
            popChanged = true;
            state.populationGridOffset = { ...state._previewGridOffset };
            for (const id in state.stopDatabase) {
                const s = state.stopDatabase[id];
                if (!s || s.isWaypoint) continue;
                delete s.exclusivePopulation;
                bumpStopVersion(id);
            }
        }
    }

    if (state._previewBaselineOffset) {
        if (state._previewBaselineOffset.x !== state.baselineGridOffset.x || state._previewBaselineOffset.y !== state.baselineGridOffset.y) {
            baselineChanged = true;
            state.baselineGridOffset = { ...state._previewBaselineOffset };
        }
    }

    state._previewGridOffset = null;
    state._previewBaselineOffset = null;

    if (popChanged || baselineChanged) {
        await computeEffectiveGrids();
        
        if (popChanged) {
            updateVoronoiPendingUI();
            await cancelVoronoiAndWait();
            await runVoronoiRecompute();
        }

        let updated = 0;
        for (let id in state.stopDatabase) {
            const s = state.stopDatabase[id];
            if (!s || s.isWaypoint || isNaN(s.lat) || isNaN(s.lon)) continue;
            const bl = getBaselineData(s.lat, s.lon);
            if (bl) {
                s.populationSource = "json"; s.populationSourceReason = null;
                s.rawPopulation = bl.rawPopulation;
                s.population = bl.effectivePopulation;
                for (const cat of POI_CATEGORIES) {
                    s['pois_' + cat] = bl['pois_' + cat];
                    s['pois_attraction_' + cat] = bl['pois_attraction_' + cat];
                }
                s.residentialRatio = bl.residentialRatio;
                s.poisSource = 'baseline';
                bumpStopVersion(id);
                updated++;
            }
        }
        if (updated > 0) { recalculateModel(); }
    }

    drawAllRoutes(); window.saveState?.();
    document.getElementById('gridOffsetModal').classList.remove('show');
};

window.cancelGridOffset = function() {
    state._previewGridOffset = null;
    state._previewBaselineOffset = null;
    updateGridOffsetUI(); drawAllRoutes();
    document.getElementById('gridOffsetModal').classList.remove('show');
};

document.getElementById('openGridOffsetBtn')?.addEventListener('click', window.openGridOffsetModal);
document.getElementById('applyGridOffsetBtn')?.addEventListener('click', window.applyGridOffset);
document.getElementById('cancelGridOffsetBtn')?.addEventListener('click', window.cancelGridOffset);
document.getElementById('resetGridOffsetBtn')?.addEventListener('click', window.resetGridOffset);

document.getElementById('gridOffsetTarget')?.addEventListener('change', (e) => {
    state._alignTarget = e.target.value;
    state.activeGridLayer = state._alignTarget === 'pop' ? 'pop' : 'poi_total';
    if (document.getElementById('gridLayerSelect')) document.getElementById('gridLayerSelect').value = state.activeGridLayer;
    updateGridOffsetUI();
    drawAllRoutes();
});

document.getElementById('grid_offset_x')?.addEventListener('change', (e) => {
    const val = parseFloat(e.target.value) || 0;
    if (state._alignTarget === 'pop') {
        if (!state._previewGridOffset) state._previewGridOffset = { ...state.populationGridOffset };
        state._previewGridOffset.x = val;
    } else {
        if (!state._previewBaselineOffset) state._previewBaselineOffset = { ...state.baselineGridOffset };
        state._previewBaselineOffset.x = val;
    }
    drawAllRoutes();
});
document.getElementById('grid_offset_y')?.addEventListener('change', (e) => {
    const val = parseFloat(e.target.value) || 0;
    if (state._alignTarget === 'pop') {
        if (!state._previewGridOffset) state._previewGridOffset = { ...state.populationGridOffset };
        state._previewGridOffset.y = val;
    } else {
        if (!state._previewBaselineOffset) state._previewBaselineOffset = { ...state.baselineGridOffset };
        state._previewBaselineOffset.y = val;
    }
    drawAllRoutes();
});
window.addEventListener('stateUpdated', updateGridOffsetUI);