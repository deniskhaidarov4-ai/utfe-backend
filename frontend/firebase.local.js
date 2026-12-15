// firebase.local.js — dev backend. Served ONLY to non-production hosts.
//
// Same export surface as firebase.cloud.js, so every module that says
// `import ... from './firebase.js'` works identically. Differences:
//   • no Firebase, no auth, no network
//   • one fixed workspace, persisted in localStorage
//   • a permanent red banner so this can never be mistaken for the real app
//
// It deliberately duplicates the cloud module's post-hydration sequence
// instead of importing it: importing firebase.cloud.js would run
// initializeApp() and open a real connection, which is exactly what this
// file exists to avoid. If the cloud hydration sequence changes (v2.3.11.4's
// computeEffectiveGrids await order), mirror the change here.
//
// This file is dev tooling. It is committed so the dev Space (Tier 3) can
// use it too, but it is unreachable from the production host.

import { state, SCHEMA_VERSION } from './state.js';
import { initLayerGroups, updateAllLayerVisibilities } from './map.js';
import { applyHydratedWorkspace, migrateStopDatabase, runBeta0MigrationIfNeeded } from './hydration.js';
import { computeEffectiveGrids } from './baseline.js';
import { buildWorkspacePayload } from './workspacePayload.js';
import {
    encodeWorkspaceData, decodeWorkspaceData, encodeWorkspaceForStorage,
    decodeChunkedWorkspace, isChunkedManifest, chunkedStoredBytes, byteLength, workspaceDocumentPatch,
    trimHistoryEnvelopes
} from './workspaceCodec.js';
import { updateStorageMeter } from './storageMeter.js';
import { readPendingDutyRules, clearPendingDutyRules } from './pendingDutyRules.js';

export { migrateStopDatabase, buildWorkspacePayload };

export const auth = null;
export const db = null;

const WS_ID = 'ws_local';
const KEY_WS = 'dev_workspaces';
const KEY_CONFIG = 'dev_global_config';
const KEY_BACKUP = 'dev_backup';
const DEV_USER = 'dev-local';
const DEV_EMAIL = 'dev@localhost';

// ── tiny localStorage "database" ─────────────────────────────────
function readStore() {
    try { return JSON.parse(localStorage.getItem(KEY_WS) || '{}'); } catch (e) { return {}; }
}
function writeStore(obj) {
    localStorage.setItem(KEY_WS, JSON.stringify(obj));
}

// Snapshot-shaped results, matching what the Firebase SDK returns, so
// call sites in workspace.js need no other changes.
export async function getWorkspaceDoc(id) {
    const docData = readStore()[id];
    return { id, exists: () => !!docData, data: () => docData };
}

export async function setWorkspaceDoc(id, data) {
    const store = readStore();
    store[id] = data;
    writeStore(store);
}

export async function deleteWorkspaceDoc(id) {
    const store = readStore();
    delete store[id];
    writeStore(store);
    removeChunkKeys(id, 0);
}

// Test mode has no app-wide roles document and no user registry; the local user is
// the admin, so the panel's global section still works and writes locally.
const KEY_GLOBAL_ROLES = 'dev_global_roles';

export async function fetchGlobalRoles() {
    try {
        const raw = JSON.parse(localStorage.getItem(KEY_GLOBAL_ROLES) || 'null');
        if (raw && typeof raw === 'object') {
            return {
                access: (raw.access && typeof raw.access === 'object' && !Array.isArray(raw.access)) ? raw.access : {},
                admins: Array.isArray(raw.admins) ? raw.admins : [DEV_EMAIL]
            };
        }
    } catch (e) { /* fall through to the default */ }
    // Test mode's local user is the app owner, so every workspace shows the automatic
    // Overwatch seat as well as the owner seat the fixture grants.
    return { access: { [DEV_EMAIL]: 'app_owner' }, admins: [DEV_EMAIL] };
}

export async function writeGlobalRoles(access, admins) {
    localStorage.setItem(KEY_GLOBAL_ROLES, JSON.stringify({ access: access || {}, admins: admins || [] }));
    return true;
}

export async function registerPresence() { return true; }

export async function fetchUserRoster() {
    return [{ uid: DEV_USER, email: DEV_EMAIL, lastSeen: Date.now() }];
}

// Same role write as the cloud backend, on the local store: the Roles panel saves
// its change at once instead of waiting for a workspace autosave.
export async function writeWorkspaceRoles(id, access, editors) {
    const store = readStore();
    if (!store[id]) return false;
    store[id] = {
        ...store[id],
        access: (access && typeof access === 'object' && !Array.isArray(access)) ? access : {},
        editors: Array.isArray(editors) ? editors : []
    };
    writeStore(store);
    return true;
}

// ── chunk sharding (2.3.13.1) ────────────────────────────────────
// A mirror of the cloud layout, one localStorage key per "document":
//   dev_workspaces[id] = { ownerId, editors, name, manifest | data }
//   dev_chunk_<id>_<seq> = base64 part
// The point is that the app runs the same split/reassembly path in TEST MODE
// that it runs in the cloud, so the path is exercised without credentials.
const CHUNK_PREFIX = 'dev_chunk_';

function chunkKey(id, seq) { return `${CHUNK_PREFIX}${id}_${seq}`; }

export function readChunkParts(id, count) {
    const parts = [];
    for (let seq = 0; seq < count; seq++) {
        const part = localStorage.getItem(chunkKey(id, seq));
        if (part !== null) parts.push({ seq, part });
    }
    return parts;
}

function removeChunkKeys(id, fromSeq) {
    let removed = 0;
    for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith(`${CHUNK_PREFIX}${id}_`)) continue;
        const seq = Number(key.slice(`${CHUNK_PREFIX}${id}_`.length));
        if (Number.isFinite(seq) && seq >= fromSeq) { localStorage.removeItem(key); removed++; }
    }
    return removed;
}

export async function writeWorkspaceRecord(id, encoded, meta) {
    const store = readStore();
    const previousChunks = store[id]?.manifest?.chunkCount || 0;
    // Same patch rule as the cloud backend: keep every field this writer does not
    // know (the roles map included) and delete only the other payload field.
    const patch = workspaceDocumentPatch(encoded, meta);
    const merged = { ...(store[id] || {}), ...patch.fields };
    for (const field of patch.deleteFields) delete merged[field];

    if (encoded.mode !== 'chunks') {
        store[id] = merged;
        writeStore(store);
        if (previousChunks > 0) removeChunkKeys(id, 0);
        return { mode: 'single' };
    }

    const manifestKey = `${CHUNK_PREFIX}${id}_manifest`;
    // Keep the old manifest readable until the new parts are all in place.
    localStorage.removeItem(manifestKey);
    for (const { seq, part } of encoded.parts) localStorage.setItem(chunkKey(id, seq), part);
    store[id] = merged;
    writeStore(store);
    if (previousChunks > encoded.parts.length) removeChunkKeys(id, encoded.parts.length);
    return { mode: 'chunks', chunkCount: encoded.parts.length };
}

export async function writeWorkspacePayload(id, payloadStr, meta) {
    const encoded = await encodeWorkspaceForStorage(payloadStr, SCHEMA_VERSION);
    await writeWorkspaceRecord(id, encoded, meta);
    return encoded;
}

// Scenario switch/rollback must write the TARGET payload, not the state a coalesced save captured
// before the switch. Cancel that capture and store exactly these bytes; the caller reloads.
export async function replaceWorkspacePayload(id, payloadStr, meta) {
    const seq = ++_saveSeq;
    _pendingCommit = null;
    clearTimeout(window.saveTimeout);
    state._isSavingDebounced = true;
    try {
        const encoded = await encodeWorkspaceForStorage(payloadStr, SCHEMA_VERSION);
        if (seq !== _saveSeq) return null;
        await writeWorkspaceRecord(id, encoded, meta);
        clearPendingDutyRules(id);
        updateStorageMeter(encoded.bytes, 'saved (TEST MODE)', {
            mode: encoded.mode === 'chunks' ? 'chunks' : 'single',
            chunks: encoded.parts ? encoded.parts.length : 0
        });
        banner(BANNER_TEXT + '  ·  scenario stored  ·  ' + new Date().toLocaleTimeString());
        return encoded;
    } finally {
        if (seq === _saveSeq) state._isSavingDebounced = false;
    }
}

// ── global config (Overpass mirrors) ────────────────────────────
export async function fetchGlobalConfig() {
    try {
        const raw = localStorage.getItem(KEY_CONFIG);
        if (!raw) return;
        const cfg = JSON.parse(raw);
        if (Array.isArray(cfg.overpassMirrors)) state.globalMirrors = cfg.overpassMirrors;
    } catch (e) { console.warn('[dev] global config read failed', e); }
}

export async function saveGlobalConfigToDb(mirrors) {
    localStorage.setItem(KEY_CONFIG, JSON.stringify({ overpassMirrors: mirrors }));
    return true;
}

// ── banner ──────────────────────────────────────────────────────
function banner(text) {
    const el = document.getElementById('devModeBanner');
    if (!el) return;
    el.style.display = 'block';
    if (text) el.innerText = text;
}

const BANNER_TEXT = '🧪 TEST MODE — cloud sync disabled. Nothing here reaches your real workspaces.';

// ── workspace lifecycle ─────────────────────────────────────────
function blankPayload(name) {
    return {
        schemaVersion: SCHEMA_VERSION,
        workspaceName: name,
        operators: {
            "Default Operator": {
                visible: true,
                routes: {
                    "Route 1": {
                        stopRefs: [], visible: true, creator: DEV_EMAIL,
                        category: 'current', color: '#0d6efd', annualRidership: 0
                    }
                }
            }
        },
        stopDatabase: {},
        segmentCache: {},
        segmentOverrides: {},
        inventoryMode: false
    };
}

function waitForGrids(timeoutMs = 20000) {
    return new Promise(resolve => {
        const started = Date.now();
        const tick = () => {
            if (window.populationGrid || Date.now() - started > timeoutMs) return resolve();
            setTimeout(tick, 100);
        };
        tick();
    });
}

let _hydrationGeneration = 0;
let _saveSeq = 0;
// The write that is already encoded and waiting for the coalescing timer. Exposed through
// flushSave() so a checkbox decision cannot be lost to an immediate page reload.
let _pendingCommit = null;

// --- Wave 13: history (local) ---
// Same shape and rules as the cloud backend: one entry per save in the
// workspace record's top-level `history` field, newest first, max 50, full
// envelope kept only for single-document saves up to 150 KB, retained copies
// under one shared byte budget (trimHistoryEnvelopes).
let _historySeq = 0;
let _pendingHistoryAction = null;

/** Queue the action that caused the next save (same contract as cloud). */
export function queueHistoryAction(actionType, actionData = {}) {
    if (!actionType) return;
    _pendingHistoryAction = { id: actionType, ...actionData };
}

function recordHistoryLocal(encoded, workspaceId) {
    try {
        const store = readStore();
        const record = store[workspaceId] || {};
        let currentHistory = Array.isArray(record.history) ? record.history.slice() : [];
        const now = Date.now();
        const action = _pendingHistoryAction;
        _pendingHistoryAction = null;
        if (action && action.id === 'stop_rename' && action.stopId) {
            currentHistory = currentHistory.filter((e) => !(e.id === 'stop_rename' && e.stopId === action.stopId));
        }
        const keepEnvelope = Boolean(encoded && encoded.mode !== 'chunks' && encoded.envelope
            && (encoded.bytes || 0) <= 150000);
        const newEntry = {
            ...(action || { id: 'save' }),
            seq: now * 100 + (_historySeq++ % 100),
            timestamp: now,
            mode: (encoded && encoded.mode) || 'single',
            envelopeSha: (encoded && encoded.sha256) || null,
            envelope: keepEnvelope ? encoded.envelope : null
        };
        currentHistory.unshift(newEntry);
        currentHistory = currentHistory.slice(0, 50);
        trimHistoryEnvelopes(currentHistory);
        store[workspaceId] = { ...record, history: currentHistory };
        writeStore(store);
        if (workspaceId === state.activeWorkspaceId) {
            state.workspaceHistory = currentHistory;
            try { window.refreshHistoryTab?.(); window.renderHistoryUI?.(); }
            catch (e) { console.error('History refresh after save failed:', e); }
        }
        console.log('[history] recorded entry seq', newEntry.seq, 'for workspace', workspaceId);
    } catch (e) {
        console.warn('[history] local record failed:', e);
    }
}
// -----------------------------------

async function hydrateFromStore() {
    const snap = await getWorkspaceDoc(WS_ID);
    if (!snap.exists()) return;

    const myGen = ++_hydrationGeneration;
    state.isHydrated = false;

    let parsed;
    let decodeMs = 0;
    let pendingRules = null;
    try {
        const decodeStarted = performance.now();
        const docData = snap.data();
        state.workspaceHistory = Array.isArray(docData.history) ? docData.history : [];
        try { window.refreshHistoryTab?.(); window.renderHistoryUI?.(); } catch (e) { console.error('History refresh failed:', e); }
        let storedBytes;
        if (isChunkedManifest(docData.manifest)) {
            const parts = readChunkParts(WS_ID, docData.manifest.chunkCount);
            parsed = await decodeChunkedWorkspace(docData.manifest, parts);
            storedBytes = chunkedStoredBytes(docData.manifest, parts);
        } else {
            parsed = await decodeWorkspaceData(docData.data);
            storedBytes = byteLength(docData.data);
        }
        decodeMs = performance.now() - decodeStarted;
        updateStorageMeter(storedBytes, 'loaded (TEST MODE)', {
            mode: isChunkedManifest(docData.manifest) ? 'chunks' : 'single',
            chunks: docData.manifest ? docData.manifest.chunkCount : 0
        });
    } catch (e) {
        console.error('[dev] workspace payload could not be decoded', e);
        state.isHydrated = true;
        banner(BANNER_TEXT + '  ·  workspace could not be decoded: ' + e.message);
        return;
    }

    const incomingSchema = parsed.schemaVersion || 1;
    if (incomingSchema > SCHEMA_VERSION) {
        console.warn(`[dev] workspace schema v${incomingSchema} is newer than this app (v${SCHEMA_VERSION}).`);
    }

    try {
        // A relief tick recorded synchronously survives the reload even when the ordinary save
        // had not finished encoding. The schema normaliser filters stop ids again below.
        pendingRules = readPendingDutyRules(WS_ID);
        if (pendingRules) parsed.dutyRules = pendingRules;
        applyHydratedWorkspace(parsed);
        state.isHydrated = false;

        await waitForGrids();
        if (myGen !== _hydrationGeneration) return;

        try { await computeEffectiveGrids(); }
        catch (e) { console.warn('[dev] computeEffectiveGrids failed', e); }
        if (myGen !== _hydrationGeneration) return;

        initLayerGroups();
        window.updateUI?.();
        updateAllLayerVisibilities();
        window.dispatchEvent(new Event('stateUpdated'));

        setTimeout(() => {
            if (state.activeRouteName && state.activeOperatorName) window.updateRoutePaths?.();
        }, 500);
        setTimeout(() => { window.backfillPopulationFromJSON?.(); }, 150);
        setTimeout(() => { runBeta0MigrationIfNeeded(); }, 1500);

        console.log(`[dev] hydrated "${parsed.workspaceName || 'workspace'}" — ${Object.keys(parsed.stopDatabase || {}).length} stops`);
        window.__hydrationTimings = {
            decodeMs,
            totalToUsableMs: performance.now(),
            stops: Object.keys(state.stopDatabase).length,
            routes: Object.values(state.operators || {}).reduce((n, op) => n + Object.keys(op.routes || {}).length, 0),
            backend: 'local'
        };
    } finally {
        if (myGen === _hydrationGeneration) {
            state.isHydrated = true;
            // Write the overlay into the real record as soon as the page is usable.
            if (pendingRules) setTimeout(() => saveState(true), 0);
        }
    }
}

export async function loadWorkspaceList() {
    const select = document.getElementById('workspaceSelect');
    const store = readStore();

    if (!store[WS_ID]) {
        let data = null;
        try {
            const resp = await fetch('dev-fixture.json', { cache: 'no-store' });
            if (resp.ok) data = await resp.text();
        } catch (e) { /* no fixture — fall back to blank */ }
        store[WS_ID] = {
            ownerId: DEV_USER,
            editors: [],
            data: data || JSON.stringify(blankPayload('Local Dev Workspace'))
        };
        writeStore(store);
        console.log(`[dev] seeded workspace from ${data ? 'dev-fixture.json' : 'blank template'}`);
    }

    let name = 'Local Dev Workspace';
    if (typeof store[WS_ID].name === 'string' && store[WS_ID].name) {
        name = store[WS_ID].name;
    } else if (!isChunkedManifest(store[WS_ID].manifest)) {
        try { name = (await decodeWorkspaceData(store[WS_ID].data)).workspaceName || name; } catch (e) {}
    }

    state.allMyWorkspaces = [{ id: WS_ID, name, role: 'owner' }];
    state.activeWorkspaceId = WS_ID;
    state.currentWorkspaceOwnerId = DEV_USER;
    state.currentWorkspaceEditors = [];
    state.currentWorkspaceAccess = { [DEV_USER]: 'owner' };
    state.workspaceHistory = Array.isArray(store[WS_ID].history) ? store[WS_ID].history : [];
    state.isViewingShared = false;
    state.isFirebaseReady = true;
    localStorage.setItem('myWorkspaceId', WS_ID);

    if (select) {
        select.innerHTML = '';
        const opt = document.createElement('option');
        opt.value = WS_ID;
        opt.innerText = name;
        select.appendChild(opt);
        select.value = WS_ID;
    }

    await hydrateFromStore();
}

export function setupRealtimeListener() {
    // No cloud, no snapshots. Hydration is driven explicitly by
    // loadWorkspaceList() above.
}

export async function saveState(force = false) {
    if (state.isViewingShared || !state.isFirebaseReady || !state.activeWorkspaceId) return;
    if (!force && !window.canEditWorkspace?.()) return;
    if (!state.isHydrated) { console.warn('[dev] Save blocked: workspace is not hydrated yet.'); return; }

    // Same synchronous-serialization invariant as the cloud backend.
    const payload = buildWorkspacePayload();
    const payloadStr = JSON.stringify(payload);
    const schemaVersion = SCHEMA_VERSION;
    const seq = ++_saveSeq;

    state._isSavingDebounced = true;
    clearTimeout(window.saveTimeout);

    let encoded;
    try {
        encoded = await encodeWorkspaceForStorage(payloadStr, schemaVersion);
    } catch (e) {
        console.error('[dev] save aborted: encoding failed', e);
        state._isSavingDebounced = false;
        return;
    }
    if (seq !== _saveSeq) return;
    const envelope = encoded.envelope;

    try {
        localStorage.setItem(KEY_BACKUP, envelope);
    } catch (e) {
        console.warn('[dev] backup could not be written (quota?)', e);
    }

    const commit = async () => {
        if (seq !== _saveSeq) return;
        try {
            // Keep the stored name in step with a rename.
            const store = readStore();
            const existing = store[WS_ID];
            await writeWorkspaceRecord(WS_ID, encoded, {
                ownerId: DEV_USER,
                editors: [],
                name: payload.workspaceName || 'Local Dev Workspace'
            });
            // --- Wave 13: record history (local) ---
            recordHistoryLocal(encoded, WS_ID);
            // -----------------------------------
            if (seq === _saveSeq) clearPendingDutyRules(WS_ID);
            state._cloudStopCount = Object.keys(state.stopDatabase).length;
            const savedBytes = encoded.bytes;
            updateStorageMeter(savedBytes, 'saved (TEST MODE)', {
                mode: encoded.mode === 'chunks' ? 'chunks' : 'single',
                chunks: encoded.parts ? encoded.parts.length : 0
            });
            banner(BANNER_TEXT + '  ·  saved ' + new Date().toLocaleTimeString() + '  ·  ' + (savedBytes / 1024).toFixed(0) + ' KiB');
            setTimeout(() => banner(BANNER_TEXT), 1200);
            if (!existing) console.warn('[dev] saved into a workspace that had vanished; recreated it');
        } catch (e) {
            console.error('[dev] save failed', e);
            if (/quota/i.test(e.name + ' ' + e.message)) {
                banner('⚠️ TEST MODE save failed: localStorage quota exceeded. Export the workspace to JSON to avoid losing it.');
            }
        } finally {
            setTimeout(() => { state._isSavingDebounced = false; }, 2000);
        }
    };
    _pendingCommit = commit;
    window.saveTimeout = setTimeout(() => {
        _pendingCommit = null;
        commit();
    }, 1000);
}

/**
 * Write the already-encoded save now instead of waiting for the 1-second coalescing timer.
 * Called on pagehide/beforeunload. The local write below is synchronous inside its async
 * wrapper, so the workspace record reaches localStorage before the page goes away.
 */
export function flushSave() {
    const commit = _pendingCommit;
    if (!commit) return false;
    _pendingCommit = null;
    clearTimeout(window.saveTimeout);
    commit();
    return true;
}

export function initAuth() {
    banner(BANNER_TEXT);
    console.log('%c[DEV] local backend active — no Firebase, no writes to production.',
        'background:#7a2630;color:#fff;padding:2px 6px;border-radius:3px');

    state.currentUserId = DEV_USER;
    state.currentUserEmail = DEV_EMAIL;
    state.currentUserRole = 'owner';
    state.roleSource = 'workspace';
    state.globalRole = 'app_owner';
    state.globalRoles = { [DEV_EMAIL]: 'app_owner' };
    state.globalRolesAdmins = [DEV_EMAIL];
    state.isGlobalAdmin = true;
    state.isFirebaseReady = true;

    document.getElementById('authModal')?.classList.remove('show');
    document.getElementById('userStatusBar')?.style && (document.getElementById('userStatusBar').style.display = 'flex');
    const sessionBar = document.getElementById('sessionBar');
    if (sessionBar) sessionBar.style.display = 'flex';
    const sessionIdentity = document.getElementById('sessionIdentity');
    if (sessionIdentity) sessionIdentity.innerText = '👤 ' + DEV_EMAIL;
    document.getElementById('inviteBtn')?.style && (document.getElementById('inviteBtn').style.display = 'inline-block');
    try { window.refreshRolesTab?.(); } catch (e) { console.error('Roles tab refresh failed:', e); }
    try { window.refreshHistoryTab?.(); } catch (e) { console.error('History tab refresh failed:', e); }

    loadWorkspaceList();
}

// Dev conveniences, for the console during local testing.
window.__devReset = async function () {
    localStorage.removeItem(KEY_WS);
    localStorage.removeItem(KEY_BACKUP);
    localStorage.removeItem('myWorkspaceId');
    removeChunkKeys(WS_ID, 0);
    console.log('[dev] workspace store cleared (including chunks) — reloading');
    location.reload();
};

// Returns the PAYLOAD (what dev-fixture.json wants), not the stored envelope:
// the payload is shape-independent, so this works whether the workspace is one
// document or a manifest plus chunks. Before 2.3.13.1 it returned the raw
// `data` field, which a chunked workspace does not have — it produced "null".
window.__devExport = function () {
    const payload = JSON.stringify(buildWorkspacePayload());
    console.log('[dev] current payload (paste into dev-fixture.json):');
    return payload;
};

window.__devStatus = function () {
    console.table({
        backend: 'local',
        workspace: state.activeWorkspaceId,
        hydrated: state.isHydrated,
        stops: Object.keys(state.stopDatabase || {}).length,
        backups: localStorage.getItem(KEY_BACKUP) ? 'present' : 'none'
    });
};
