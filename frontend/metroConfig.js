// metroConfig.js — backend candidates for the Metro view.
//
// Default candidate order: local-a, local-b, cloud, client-snap.
// The Tailscale Funnel hostnames below are placeholders. Override them at
// runtime before the Metro view is first opened:
//   window.METRO_BACKENDS = [{ id, url, kind }, ...]
// or persist an override in localStorage under "metroBackends":
//   localStorage.setItem("metroBackends", JSON.stringify([...]))
// The cloud URL matches the existing Render service and does not change.

export const CLOUD_URL = 'https://utfe-backend.onrender.com';

export const DEFAULT_BACKENDS = [
  {
    id: 'local-a',
    url: 'https://local-a.tailnet.ts.net',
    kind: 'local',
  },
  {
    id: 'local-b',
    url: 'https://local-b.tailnet.ts.net',
    kind: 'local',
  },
  {
    id: 'cloud',
    url: CLOUD_URL,
    kind: 'cloud',
  },
];

// Layout options sent to the backend with every request. maxAggrDist stops
// topo from merging nearby parallel branches into one corridor. geoPen keeps
// lines close to their geographic course. Override at runtime with
// localStorage.metroLayoutOptions or window.METRO_LAYOUT_OPTIONS.
export const DEFAULT_LAYOUT_OPTIONS = {
  maxAggrDist: 10,
  geoPen: 5,
};

export function getLayoutOptions() {
  let opts = { ...DEFAULT_LAYOUT_OPTIONS };
  try {
    const stored = typeof localStorage !== 'undefined' ? localStorage.getItem('metroLayoutOptions') : null;
    if (stored) {
      const parsed = JSON.parse(stored);
      if (parsed && typeof parsed === 'object') opts = { ...opts, ...parsed };
    }
  } catch (_) {}
  try {
    if (typeof window !== 'undefined' && window.METRO_LAYOUT_OPTIONS && typeof window.METRO_LAYOUT_OPTIONS === 'object') {
      opts = { ...opts, ...window.METRO_LAYOUT_OPTIONS };
    }
  } catch (_) {}
  return opts;
}

export const PROBE_TIMEOUTS_MS = {
  local: 2500,
  cloud: 45000,
};

export const POST_TIMEOUTS_MS = {
  localHealthy: 20000,
  localCold: 5000,
  cloudHealthy: 30000,
  cloudCold: 75000,
};

function validBackends(list) {
  if (!Array.isArray(list)) return null;
  const cleaned = list
    .filter((b) => b && typeof b === 'object' && typeof b.url === 'string' && b.url)
    .map((b, i) => ({
      id: String(b.id || `backend-${i}`),
      url: b.url.replace(/\/+$/, ''),
      kind: b.kind === 'local' ? 'local' : 'cloud',
    }));
  return cleaned.length ? cleaned : null;
}

export function getBackends() {
  try {
    const stored = typeof localStorage !== 'undefined' ? localStorage.getItem('metroBackends') : null;
    if (stored) {
      const parsed = validBackends(JSON.parse(stored));
      if (parsed) return parsed;
    }
  } catch (_) {}
  try {
    if (typeof window !== 'undefined' && window.METRO_BACKENDS) {
      const parsed = validBackends(window.METRO_BACKENDS);
      if (parsed) return parsed;
    }
  } catch (_) {}
  return DEFAULT_BACKENDS.map((b) => ({ ...b }));
}
