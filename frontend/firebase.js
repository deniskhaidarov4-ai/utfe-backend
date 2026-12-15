// firebase.js — the one file that decides which backend to use (v2.3.11.5).
//
// Both backends are imported normally: no dynamic import, no top-level await.
// That matters. firebase.js → map.js → math.js → places.js → firebase.js is a
// circular import, and a module inside that cycle must never *wait* for
// another module to evaluate, or the whole app deadlocks with no error and no
// console message. Choosing per call keeps the module graph identical to the
// shape it had before this seam existed.
//
// The routing rule lives in backendHost.js, shared with firebase.cloud.js so
// the two can never disagree about where they are running.

import * as cloud from './firebase.cloud.js';
import * as local from './firebase.local.js';
import { isDevHost, wantsCloudOverride, USE_LOCAL_BACKEND } from './backendHost.js';
import { selectedProjectName } from './firebaseProject.js';

export const backendName = USE_LOCAL_BACKEND ? 'local' : 'cloud';
export const firebaseProjectName = USE_LOCAL_BACKEND ? null : selectedProjectName();

const pick = () => (USE_LOCAL_BACKEND ? local : cloud);

console.log(`[backend] ${backendName}` + (USE_LOCAL_BACKEND
    ? ' — TEST MODE, cloud sync disabled'
    : ` — Firebase project: ${firebaseProjectName}`));

// A dev host can force the cloud backend with ?cloud=1. Since v2.3.11.5 that
// resolves to the DEV Firebase project, never production — but say so anyway,
// because on this path changes are real (to the dev database).
if (isDevHost() && wantsCloudOverride()) {
    const el = document.getElementById('devModeBanner');
    if (el) {
        el.style.display = 'block';
        el.style.background = '#14532d';
        el.textContent = `🧪 ?cloud=1 — DEV Firebase project (${firebaseProjectName}). Real auth and Firestore, isolated from production.`;
    }
    console.warn(`[backend] ?cloud=1 on a dev host: using the DEV Firebase project (${firebaseProjectName}).`);
}

export const auth = pick().auth;
export const db = pick().db;

export function fetchGlobalConfig() { return pick().fetchGlobalConfig(); }
export function saveGlobalConfigToDb(mirrors) { return pick().saveGlobalConfigToDb(mirrors); }
export function buildWorkspacePayload() { return pick().buildWorkspacePayload(); }
export function writeWorkspaceRoles(id, access, editors) { return pick().writeWorkspaceRoles(id, access, editors); }
export function fetchGlobalRoles() { return pick().fetchGlobalRoles(); }
export function writeGlobalRoles(access, admins) { return pick().writeGlobalRoles(access, admins); }
export function fetchUserRoster() { return pick().fetchUserRoster(); }
export function registerPresence() { return pick().registerPresence(); }
export function saveState(force = false) { return pick().saveState(force); }
export function queueHistoryAction(actionType, actionData = {}) { return pick().queueHistoryAction(actionType, actionData); }
export function flushSave() { return pick().flushSave(); }
export function setupRealtimeListener() { return pick().setupRealtimeListener(); }
export function initAuth() { return pick().initAuth(); }
export function loadWorkspaceList() { return pick().loadWorkspaceList(); }
export function migrateStopDatabase(dbData) { return pick().migrateStopDatabase(dbData); }
export function getWorkspaceDoc(id) { return pick().getWorkspaceDoc(id); }
export function setWorkspaceDoc(id, data) { return pick().setWorkspaceDoc(id, data); }
export function deleteWorkspaceDoc(id) { return pick().deleteWorkspaceDoc(id); }
export function writeWorkspacePayload(id, payloadStr, meta) { return pick().writeWorkspacePayload(id, payloadStr, meta); }
export function replaceWorkspacePayload(id, payloadStr, meta) { return pick().replaceWorkspacePayload(id, payloadStr, meta); }
export function writeWorkspaceRecord(id, encoded, meta) { return pick().writeWorkspaceRecord(id, encoded, meta); }
