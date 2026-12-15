// metroInit.js — mounts the Metro view toggle and keeps it in sync with state.
//
// The existing Geographic map is never restructured. The Metro view is an
// overlay panel inside the Map tab; switching views only toggles CSS classes.

import { state } from './state.js';
import { getMetroRouter } from './metroBackend.js';
import { renderMetro } from './metroView.js';

const VIEW_KEY = 'metroMapView';
let currentView = 'geo';
let refreshSeq = 0;
let lastRender = null;
let refreshTimer = null;

function panel() { return document.getElementById('tabPanel-map'); }
function canvas() { return document.getElementById('metroCanvas'); }
function statusEl() { return document.getElementById('metroStatus'); }

function workspaceSnapshot() {
  return {
    stopDatabase: state.stopDatabase || {},
    operators: state.operators || {},
    segmentCache: state.segmentCache || {},
    segmentOverrides: state.segmentOverrides || {},
    stationGroups: Array.isArray(state.stationGroups) ? state.stationGroups : (state.stationGroups || []),
    unmergedStops: Array.isArray(state.unmergedStops) ? state.unmergedStops : [],
  };
}

function setStatus(text) {
  const el = statusEl();
  if (el) el.textContent = text;
}

function updateStatusFromRouter(s) {
  if (!s) return;
  const active = s.activeBackend || '';
  const st = s.activeState || '';
  if (active && active !== 'client-snap') {
    setStatus(`Layout: checking ${active}${st ? ` (${st})` : ''}…`);
  }
}

function updateRouteButtons(view) {
  document.querySelectorAll('.map-view-btn').forEach((btn) => {
    const active = btn.dataset.mapView === view;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
}

export function setMetroView(view) {
  currentView = view === 'metro' ? 'metro' : 'geo';
  const p = panel();
  if (p) p.classList.toggle('metro-active', currentView === 'metro');
  const mv = document.getElementById('metroView');
  if (mv) mv.setAttribute('aria-hidden', currentView === 'metro' ? 'false' : 'true');
  updateRouteButtons(currentView);
  try { localStorage.setItem(VIEW_KEY, currentView); } catch (_) {}
  if (currentView === 'geo') {
    try { window.ufaMap?.invalidateSize({ pan: false }); } catch (_) {}
  } else {
    refreshMetro();
  }
}

export function getMetroView() { return currentView; }

export async function refreshMetro(force = false) {
  if (currentView !== 'metro') return null;
  const seq = ++refreshSeq;
  const ws = workspaceSnapshot();
  if (!ws.stopDatabase || Object.keys(ws.stopDatabase).length === 0) {
    const c = canvas();
    if (c) c.innerHTML = '<div class="metro-empty">No stops yet. Add stops on the Geographic map, then return here.</div>';
    setStatus('Metro · no stops');
    return null;
  }
  setStatus('Metro · resolving layout…');
  try {
    const router = getMetroRouter();
    const result = await router.getMetroLayout(ws, {
      force,
      onStatus: (s) => { if (seq === refreshSeq) updateStatusFromRouter(s); },
    });
    if (seq !== refreshSeq || currentView !== 'metro') return result;
    lastRender = { ws, result };
    const c = canvas();
    if (c) {
      renderMetro(c, result.geojson, {
        workspace: ws,
      });
    }
    const tier = result.tier || (result.geojson.properties && result.geojson.properties.tier) || '?';
    const source = result.backend || 'unknown';
    const parts = [`Metro`, source, tier];
    if (result.cached) parts.push('cached');
    if (result.fallback) parts.push('client fallback');
    const snapEngine = result.geojson.properties && result.geojson.properties.engine;
    if (snapEngine === 'loom') parts.push('LOOM');
    setStatus(parts.join(' · '));
    return result;
  } catch (e) {
    if (seq === refreshSeq) setStatus('Metro · layout failed');
    console.error('[metro] layout failed', e);
    return null;
  }
}

function scheduleRefresh() {
  if (currentView !== 'metro') return;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => { refreshMetro(); }, 180);
}

function initToggle() {
  document.querySelectorAll('.map-view-btn').forEach((btn) => {
    btn.addEventListener('click', () => setMetroView(btn.dataset.mapView));
  });
  const refreshBtn = document.getElementById('metroRefreshBtn');
  if (refreshBtn) refreshBtn.addEventListener('click', () => refreshMetro(true));

  // Refresh when the Map tab becomes active again.
  const mapTab = document.getElementById('tabBtn-map');
  if (mapTab) mapTab.addEventListener('click', () => { if (currentView === 'metro') scheduleRefresh(); });

  // Re-render on resize using the last layout (no network request).
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    if (currentView !== 'metro') return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (lastRender && canvas()) {
        renderMetro(canvas(), lastRender.result.geojson, { workspace: lastRender.ws });
      }
    }, 150);
  });

  let saved = 'geo';
  try { saved = localStorage.getItem(VIEW_KEY) || 'geo'; } catch (_) {}
  if (saved === 'metro') setMetroView('metro');
  else updateRouteButtons('geo');
}

function wrapDrawAllRoutes() {
  if (typeof window.drawAllRoutes === 'function' && !window.drawAllRoutes.__metroWrapped) {
    const original = window.drawAllRoutes;
    const wrapped = function (...args) {
      const result = original.apply(this, args);
      scheduleRefresh();
      return result;
    };
    wrapped.__metroWrapped = true;
    window.drawAllRoutes = wrapped;
    return true;
  }
  return false;
}

export function initMetro() {
  if (!document.getElementById('metroView')) return;
  initToggle();
  // app.js assigns window.drawAllRoutes near the end of its module body; poll
  // briefly so the wrapper always lands after that assignment.
  let attempts = 0;
  const tryWrap = () => {
    if (wrapDrawAllRoutes() || attempts++ > 20) return;
    setTimeout(tryWrap, 25);
  };
  tryWrap();
  window.metroSetView = setMetroView;
  window.metroRefresh = refreshMetro;
  window.metroGetView = getMetroView;
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initMetro, { once: true });
} else {
  initMetro();
}
