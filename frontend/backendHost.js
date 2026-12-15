// backendHost.js — "where is this build running?" asked once, answered once.
//
// Both firebase.js (which backend to call) and firebase.cloud.js (whether to
// initialize Firebase at all) must agree, or a dev deployment could open a
// connection to production. Keeping the rule in one file makes disagreement
// impossible.
//
// Safety direction, stated once: the production hostname ALWAYS gets the
// production cloud backend. Nothing — no query parameter, no pattern — can
// make the live site serve local data or a different Firebase project.

export const PRODUCTION_HOSTS = [
    "dhyder-ufa-transit-flow-estimation.static.hf.space"
];

// Loopback addresses. `python -m http.server` can be opened under any
// 127.0.0.0/8 address, `0.0.0.0`, `[::1]`, or a `*.localhost` name. Treat all
// of them as local so a fresh test origin does not silently fall through to
// cloud auth. Production is checked first and always wins.
function isLoopbackLikeHost(hostname) {
    if (hostname === 'localhost' || hostname === '0.0.0.0') return true;
    if (hostname === '::1' || hostname === '[::1]') return true;
    if (hostname.endsWith('.localhost')) return true;
    return /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

// A second Space, e.g. dhyder-ufa-transit-flow-estimation-dev.static.hf.space.
// Anchored and owner/name-specific, so an unrelated Space cannot match.
const DEV_SPACE_PATTERN = /^dhyder-ufa-transit-flow-estimation-[a-z0-9-]+\.static\.hf\.space$/;

export function isProductionHost(hostname = location.hostname) {
    return PRODUCTION_HOSTS.includes(hostname);
}

export function isDevHost(hostname = location.hostname) {
    // Production wins first, unconditionally.
    if (isProductionHost(hostname)) return false;
    if (isLoopbackLikeHost(hostname)) return true;
    if (DEV_SPACE_PATTERN.test(hostname)) return true;
    // Escape hatch for a differently named Space, never for production.
    return new URLSearchParams(location.search).get('dev') === '1';
}

// ?cloud=1 on a dev host deliberately exercises the real cloud path.
// (Job 2 will retarget this at a dev Firebase project; until then it points
// at production, so firebase.js warns loudly when it is used.)
export function wantsCloudOverride() {
    return new URLSearchParams(location.search).get('cloud') === '1';
}

export const USE_LOCAL_BACKEND = isDevHost() && !wantsCloudOverride();
