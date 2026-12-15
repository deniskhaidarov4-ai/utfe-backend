import { state, SCHEMA_VERSION, POI_CATEGORIES, zeroPoiFields } from './state.js';
import { USE_LOCAL_BACKEND } from './backendHost.js';
import { initLayerGroups, updateAllLayerVisibilities } from './map.js';
import { applyHydratedWorkspace, migrateStopDatabase, runBeta0MigrationIfNeeded } from './hydration.js';
import { computeEffectiveGrids } from './baseline.js';
import {
    encodeWorkspaceData, decodeWorkspaceData, encodeWorkspaceForStorage,
    decodeChunkedWorkspace, isChunkedManifest, chunkedStoredBytes,
    byteLength, FIRESTORE_DOC_LIMIT, SHARD_THRESHOLD_BYTES, workspaceDocumentPatch,
    trimHistoryEnvelopes
} from './workspaceCodec.js';
import { updateStorageMeter } from './storageMeter.js';
import { mergeEditorsIntoAccess } from './rolesUsers.js';
import { resolveRole, canEditRole } from './globalRoles.js';

// The account that may always edit config/roles, matching the published rules.
const GLOBAL_ADMIN_EMAIL = 'deniskhaidarov4@gmail.com';
import { readPendingDutyRules, clearPendingDutyRules } from './pendingDutyRules.js';

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, signInWithEmailAndPassword, signInAnonymously, onAuthStateChanged, signOut, setPersistence, browserLocalPersistence } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore, doc, setDoc, getDoc, getDocs, collection, query, where, updateDoc, onSnapshot, deleteDoc, writeBatch, deleteField } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

// v2.3.11.5: config moved to firebaseProject.js and selected by hostname, so a
// dev host talks to the dev project and only the production host talks to prod.
import { selectedFirebaseConfig, selectedProjectName } from './firebaseProject.js';
const firebaseConfig = selectedFirebaseConfig();
if (!USE_LOCAL_BACKEND) {
    console.log(`[firebase] project selected: ${selectedProjectName()} (${firebaseConfig.projectId})`);
}

// v2.3.11.5 dev seam. When the local backend is selected we must NOT
// initialize Firebase at all — no connection, no writes, nothing. The rule
// comes from backendHost.js so this can never drift from firebase.js's
// choice of backend.
// Expose the choice for diagnostics: it must never be ambiguous which project a
// session is writing to.
window.__firebaseInfo = {
    backend: USE_LOCAL_BACKEND ? 'local' : 'cloud',
    project: USE_LOCAL_BACKEND ? null : selectedProjectName(),
    projectId: USE_LOCAL_BACKEND ? null : firebaseConfig.projectId
};

const app = USE_LOCAL_BACKEND ? null : initializeApp(firebaseConfig);
export const auth = USE_LOCAL_BACKEND ? null : getAuth(app);
export const db = USE_LOCAL_BACKEND ? null : getFirestore(app);

if (!USE_LOCAL_BACKEND) {
    setPersistence(auth, browserLocalPersistence).catch((error) => { console.error(error); });
}

export { migrateStopDatabase };

// v2.3.11.1.4 (C6) — generation guard for async post-hydration work.
// A second snapshot firing while the first is computing invalidates the
// first's pending UI updates.
let _hydrationGeneration = 0;

export async function fetchGlobalConfig() {
    try {
        const docSnap = await getDoc(doc(db, "config", "global"));
        if (docSnap.exists()) {
            const data = docSnap.data();
            if (data.overpassMirrors && Array.isArray(data.overpassMirrors)) {
                state.globalMirrors = data.overpassMirrors;
            }
        }
    } catch (e) {
        console.warn("Could not fetch global mirrors from Firebase:", e);
    }
}

export async function saveGlobalConfigToDb(mirrors) {
    try {
        await setDoc(doc(db, "config", "global"), { overpassMirrors: mirrors });
        return true;
    } catch (e) {
        console.error("Failed to save global config:", e);
        return false;
    }
}

// v2.3.11.5: payload shape moved to workspacePayload.js so the local dev
// backend builds byte-identical payloads. Imported (not just re-exported)
// because saveState() below calls it — `export ... from` would not bind
// a local name here.
import { buildWorkspacePayload } from './workspacePayload.js';
export { buildWorkspacePayload };

// v2.3.13: saves are still serialized synchronously, then compressed and
// written. The sequence guard is the debounce: rapid saves each capture their
// own synchronous snapshot, but only the newest envelope may reach Firestore.
// Otherwise a slow earlier encode could overwrite a newer state.
let _saveSeq = 0;
let _storageWarningShown = false;
// The encoded write waiting on the coalescing timer. flushSave() sends it before the page leaves;
// the rolling local backup was already written synchronously above.
let _pendingCommit = null;

export async function saveState(force = false) {
    if (state.isViewingShared || !state.isFirebaseReady || !state.activeWorkspaceId) return;
    if (!force && !window.canEditWorkspace()) return;
    if (!state.isHydrated) { console.warn("Save blocked: Workspace is not hydrated yet."); return; }
    if (!force && state._cloudStopCount > 0 && Object.keys(state.stopDatabase).length === 0) {
        const proceed = confirm(
            "Safety check: The cloud workspace has stops, but your local workspace is empty.\n\n" +
            "Overwrite the cloud with an empty workspace?\n\n" +
            "(Click Cancel to skip this save. Nothing is deleted.)"
        );
        if (!proceed) return;
    }

    // Hard invariant 3: serialize the captured state synchronously. Only the
    // transform below is async.
    const savedWorkspaceId = state.activeWorkspaceId;
    const payload = buildWorkspacePayload();
    const payloadStr = JSON.stringify(payload);
    const schemaVersion = SCHEMA_VERSION;
    const workspaceName = payload.workspaceName || 'Workspace';
    const seq = ++_saveSeq;

    state._isSavingDebounced = true;
    clearTimeout(window.saveTimeout);

    let encoded;
    try {
        encoded = await encodeWorkspaceForStorage(payloadStr, schemaVersion);
    } catch (e) {
        console.error('Save aborted: workspace encoding failed.', e);
        state._isSavingDebounced = false;
        return;
    }
    if (seq !== _saveSeq) return;

    try {
        // The rolling local backup stays a single envelope: it is local, it is
        // disposable, and one key is easier to restore than N.
        localStorage.setItem('backup_' + savedWorkspaceId, encoded.envelope);
    } catch (e) {
        // The rolling local backup is a convenience; Firestore is the source
        // of truth. Say so rather than failing the save.
        console.warn('Local backup could not be written (quota?):', e);
    }

    const commit = async () => {
        if (seq !== _saveSeq) return;
        try { 
            await writeWorkspaceRecord(savedWorkspaceId, encoded, {
                ownerId: state.currentWorkspaceOwnerId,
                editors: state.currentWorkspaceEditors,
                access: state.currentWorkspaceAccess,
                name: workspaceName
            });
            if (seq === _saveSeq) clearPendingDutyRules(savedWorkspaceId);
            // --- Wave 13: record history ---
            recordHistorySave(encoded, savedWorkspaceId);
            // -----------------------------------
            state._cloudStopCount = Object.keys(state.stopDatabase).length;
            updateStorageMeter(encoded.bytes, 'saved', {
                mode: encoded.mode === 'chunks' ? 'chunks' : 'single',
                chunks: encoded.parts ? encoded.parts.length : 0
            });
            if (encoded.mode === 'chunks') {
                console.log(`[save] workspace stored in ${encoded.parts.length} chunks (${encoded.bytes} B total); single-document limit is ${FIRESTORE_DOC_LIMIT} B.`);
            } else if (encoded.bytes > SHARD_THRESHOLD_BYTES * 0.9) {
                console.warn(`[save] workspace document is ${(encoded.bytes / FIRESTORE_DOC_LIMIT * 100).toFixed(1)}% of the 1 MiB limit (${encoded.bytes} B); it will be sharded at ${SHARD_THRESHOLD_BYTES} B.`);
            }
        } catch (e) {
            console.error(e);
            if (!_storageWarningShown && /maximum|too large|1048576/i.test(String(e && e.message))) {
                _storageWarningShown = true;
                alert('Save failed: this workspace is larger than Firestore allows in one document.\n\n' + e.message + '\n\nNothing was overwritten. Export the workspace to JSON before continuing.');
            }
        }
        finally { setTimeout(() => { state._isSavingDebounced = false; }, 2000); }
    };
    _pendingCommit = commit;
    window.saveTimeout = setTimeout(() => {
        _pendingCommit = null;
        commit();
    }, 1000);
}

/**
 * Send the already-encoded write now instead of waiting for the coalescing timer. Called on
 * pagehide/beforeunload. The rolling local backup is already on disk; a Firestore write cannot be
 * guaranteed to finish during unload, but starting it immediately gives it the best chance and is
 * never worse than leaving it in a timer the browser is about to discard.
 */
export function flushSave() {
    const commit = _pendingCommit;
    if (!commit) return false;
    _pendingCommit = null;
    clearTimeout(window.saveTimeout);
    commit();
    return true;
}
let _historySeq = 0;

/**
 * Wave 13: record one history entry per save in the workspace document's
 * top-level `history` field — OUTSIDE the `access` map, so role writes and
 * merges can never carry snapshots with them, and a role reader never loads
 * up to 50 envelopes. Newest first, at most 50 kept. A full envelope copy is
 * kept only for single-document saves up to 150 KB; larger (chunked) saves
 * still list their time/mode/hash, with `envelope: null`. Retained copies
 * additionally share one byte budget (trimHistoryEnvelopes in
 * workspaceCodec.js): without it, 50 copies of a near-threshold document
 * would grow this same document past the 1 MiB cap and break the save that
 * writes them. Oldest copies lose their envelope first; the entry remains.
 * Each entry: {seq, timestamp, mode, envelopeSha, envelope}
 */
let _pendingHistoryAction = null;

/** Queue the action that caused the next save. The save writes it with the
 *  snapshot fields in one entry, so the log can say both what changed and
 *  restore that save. The last queued action before a save wins. */
export function queueHistoryAction(actionType, actionData = {}) {
    if (!actionType) return;
    _pendingHistoryAction = { id: actionType, ...actionData };
}

/** Kept name for older callers: an action-only call now just queues the
 *  action for the next save to carry. */
export function recordHistory(workspaceId, actionType, actionData = {}) {
    queueHistoryAction(actionType, actionData);
}

export async function recordHistorySave(encoded, workspaceId) {
    try {
        if (!db || !workspaceId) return;
        const workspaceDoc = doc(db, 'workspaces', workspaceId);
        const snap = await getDoc(workspaceDoc);
        if (!snap.exists()) { console.warn('[history] workspace document not found:', workspaceId); return; }
        const docData = snap.data();
        let history = Array.isArray(docData.history) ? docData.history.slice() : [];
        // Adopt legacy entries from access.history once, then delete that key.
        const legacy = docData.access && Array.isArray(docData.access.history) ? docData.access.history : null;
        if (legacy && !history.length) history = legacy.slice();
        const now = Date.now();
        const keepEnvelope = Boolean(encoded && encoded.mode !== 'chunks' && encoded.envelope
            && (encoded.bytes || 0) <= 150000);
        const action = _pendingHistoryAction;
        _pendingHistoryAction = null;
        // Keep only the latest rename per stop; drop older ones.
        if (action && action.id === 'stop_rename' && action.stopId) {
            history = history.filter((e) => !(e.id === 'stop_rename' && e.stopId === action.stopId));
        }
        const entry = {
            ...(action || { id: 'save' }),
            seq: now * 100 + (_historySeq++ % 100),
            timestamp: now,
            mode: (encoded && encoded.mode) || 'single',
            envelopeSha: (encoded && encoded.sha256) || null,
            envelope: keepEnvelope ? encoded.envelope : null
        };
        history.unshift(entry);
        history = history.slice(0, 50);
        trimHistoryEnvelopes(history);
        const fields = { history };
        if (legacy) {
            const access = { ...docData.access };
            delete access.history;
            fields.access = access;
        }
        await setDoc(workspaceDoc, fields, { merge: true });
        if (workspaceId === state.activeWorkspaceId) {
            state.workspaceHistory = history;
            try { window.refreshHistoryTab?.(); window.renderHistoryUI?.(); }
            catch (e) { console.error('History refresh after save failed:', e); }
        }
        console.log('[history] recorded save seq', entry.seq, 'for workspace', workspaceId);
    } catch (e) {
        console.warn('[history] cloud record failed:', e);
    }
}


export function setupRealtimeListener() {
    if (state.activeUnsubscribe) state.activeUnsubscribe();
    state.activeUnsubscribe = onSnapshot(doc(db, "workspaces", state.activeWorkspaceId), async (docSnap) => {
        if (state.isSavingLocally) return;
        if (!docSnap.exists()) return;
        try {
            state.isHydrated = false;

            const docData = docSnap.data(); 
            state.currentWorkspaceOwnerId = docData.ownerId;
            // Wave 13: top-level history field (legacy access.history adopted on read).
            state.workspaceHistory = Array.isArray(docData.history) ? docData.history
                : (docData.access && Array.isArray(docData.access.history) ? docData.access.history : []);
            state.currentWorkspaceEditors = docData.editors || [];
            // The Roles panel reads this map. Email grants made before the map existed
            // live only in `editors`; fold them in so the panel shows them and a save
            // cannot drop them.
            state.currentWorkspaceAccess = mergeEditorsIntoAccess(docData.access, docData.editors || []);
            // Resolve one role for this workspace from the document. Owner/editors
            // fields are the legacy source; an optional `access` map (keyed by uid
            // or email) overrides when present.
            // Two tiers, one resolution: the workspace document first (it is the
            // owner's own answer), then the app-wide config/roles default.
            const resolvedRole = resolveRole({
                doc: { ownerId: docData.ownerId, access: docData.access, editors: docData.editors },
                globalRoles: state.globalRoles,
                uid: state.currentUserId,
                email: state.currentUserEmail,
                isGuest: !state.currentUserEmail
            });
            const workspaceRole = resolvedRole.role;
            state.currentUserRole = workspaceRole;
            state.roleSource = resolvedRole.source;
            state.globalRole = resolvedRole.globalRole || null;
            state.currentWorkspaceName = docData.name || null;
            // Update workspace role display in the session bar.
            const workspaceRoleDisplay = document.getElementById('workspaceRoleDisplay');
            if (workspaceRoleDisplay) {
                const roleLabels = { owner: 'Workspace owner', editor: 'Editor', overwatch: 'Overwatch', viewer: 'Viewer' };
                workspaceRoleDisplay.innerText = roleLabels[workspaceRole] || '—';
                workspaceRoleDisplay.style.color = workspaceRole === 'owner' ? 'green' : workspaceRole === 'editor' ? 'blue' : workspaceRole === 'overwatch' ? 'red' : workspaceRole === 'viewer' ? 'gray' : 'initial';
            }
            // Roles & Users is the owner's tool: hide the tab for everyone else, and
            // leave it immediately if it was open when the role changed.
            try { window.refreshRolesTab?.(); } catch (e) { console.error('Roles tab refresh failed:', e); }
            // A role edited straight in Firestore (the console) must reach the open
            // panel, not wait for a reload.
            const accessSignature = JSON.stringify([docData.access || null, docData.editors || []]);
            if (accessSignature !== state._accessSignature) {
                state._accessSignature = accessSignature;
                try { window.renderRolesUsers?.(); } catch (e) { console.error('Roles panel render failed:', e); }
            }
            const canEdit = canEditRole(workspaceRole);
            state.isViewingShared = !canEdit;
            // History visibility depends on the resolved role AND isViewingShared, so
            // refresh it only now. Refreshing earlier reads the stale viewer role
            // and leaves the tab hidden for the workspace owner.
            try { window.refreshHistoryTab?.(); window.renderHistoryUI?.(); } catch (e) { console.error('History refresh failed:', e); }
            document.getElementById('userStatusBar').style.display = canEdit ? 'flex' : 'none';
            const globalRoleDisplay = document.getElementById('globalRoleDisplay');
            if (globalRoleDisplay) {
                const roleLabels = { app_owner: 'App owner', planner: 'Planner', collector: 'Data collector' };
                globalRoleDisplay.innerText = roleLabels[state.globalRole] || '—';
                globalRoleDisplay.style.color = state.globalRole === 'app_owner' ? 'green' : state.globalRole === 'planner' ? 'red' : state.globalRole === 'collector' ? 'blue' : 'initial';
            }
            document.getElementById('inviteBtn').style.display = workspaceRole === 'owner' ? 'inline-block' : 'none';
            const banner = document.getElementById('shareStatusBanner');
            if (banner) {
                banner.style.display = canEdit ? 'none' : 'block';
                if (!canEdit) {
                    banner.className = '';
                    // A guest signs in anonymously, so it never sees a role for its own
                    // account and lands here. Say that, and say what to do about it.
                    banner.innerText = state.currentUserEmail
                        ? '👁️ Read-Only View'
                        : '👁️ Read-Only — you are a guest. Click Log In if the owner gave your account a role.';
                }
            }
            if (typeof window.refreshTableCsvExport === 'function') window.refreshTableCsvExport();
            
            const decodeStarted = performance.now();
            let parsed;
            let storedBytes;
            let pendingRules = null;
            if (isChunkedManifest(docData.manifest)) {
                const partsSnap = await getDocs(collection(db, 'workspaces', state.activeWorkspaceId, 'chunks'));
                const parts = partsSnap.docs.map(d => ({ seq: d.data().seq ?? Number(d.id), part: d.data().part }));
                parsed = await decodeChunkedWorkspace(docData.manifest, parts);
                storedBytes = chunkedStoredBytes(docData.manifest, parts);
                state._chunkCount = docData.manifest.chunkCount;
            } else {
                parsed = await decodeWorkspaceData(docData.data);
                storedBytes = byteLength(docData.data);
                state._chunkCount = 0;
            }
            const decodeMs = performance.now() - decodeStarted;
            // Show what this workspace costs before it is edited again.
            updateStorageMeter(storedBytes, 'loaded', {
                mode: isChunkedManifest(docData.manifest) ? 'chunks' : 'single',
                chunks: docData.manifest ? docData.manifest.chunkCount : 0
            });

            const incomingSchema = parsed.schemaVersion || 1;
            if (incomingSchema > SCHEMA_VERSION) {
                console.warn(`Workspace schema v${incomingSchema} is newer than this app (v${SCHEMA_VERSION}). Loading anyway — some features may not work.`);
            }

            if (!parsed.stopDatabase || Object.keys(parsed.stopDatabase).length === 0) {
                const ignoreFlag = localStorage.getItem('ignore_backup_' + state.activeWorkspaceId);
                if (!ignoreFlag) {
                    const localBackup = localStorage.getItem('backup_' + state.activeWorkspaceId);
                    if (localBackup) {
                        // v2.3.11.5: only offer a restore when the backup actually holds
                        // stops. A zero-stop workspace is legitimate (just created, not
                        // imported yet) and every save writes a backup, so an
                        // unconditional prompt fired on every reload of an empty one.
                        let backupParsed = null;
                        try { backupParsed = await decodeWorkspaceData(localBackup); }
                        catch (e) { backupParsed = null; }
                        const backupStopCount = backupParsed
                            ? Object.keys(backupParsed.stopDatabase || {}).length
                            : 0;
                        if (backupStopCount > 0) {
                            if (confirm("⚠️ The cloud workspace is empty, but a local backup was found. Restore it?\n\n(Click Cancel to ignore this backup permanently for this workspace.)")) {
                                parsed = backupParsed;
                                setTimeout(() => saveState(true), 500);
                            } else {
                                localStorage.setItem('ignore_backup_' + state.activeWorkspaceId, 'true');
                            }
                        }
                    }
                }
            }

            // Apply a relief decision that was recorded synchronously just before a reload.
            pendingRules = readPendingDutyRules(state.activeWorkspaceId);
            if (pendingRules) parsed.dutyRules = pendingRules;
            const result = applyHydratedWorkspace(parsed);
            // The dropdown was built before the document arrived. Show the document's own
            // name for the open workspace and keep its role in step with the snapshot.
            const listEntry = state.allMyWorkspaces.find(w => w.id === state.activeWorkspaceId);
            const docName = (typeof docData.name === 'string' && docData.name) || parsed.workspaceName;
            if (listEntry) {
                listEntry.role = workspaceRole;
                if (docName && listEntry.name !== docName) {
                    listEntry.name = docName;
                    const option = [...(document.getElementById('workspaceSelect')?.options || [])]
                        .find(o => o.value === listEntry.id);
                    if (option) option.innerText = docName;
                }
            }
            // applyHydratedWorkspace set isHydrated = true; grids are still
            // stale until the async compute finishes, so re-block here.
            state.isHydrated = false;

            const myGen = ++_hydrationGeneration;
            (async () => {
                try {
                    try { await computeEffectiveGrids(); } catch (e) { console.warn("Post-hydration computeEffectiveGrids failed:", e); }
                    if (myGen !== _hydrationGeneration) return;

                    if (result.hasCorruptedStops || result.migratedPaths || result.migratedCount > 0) {
                        if (result.hasCorruptedStops) console.warn(`Cleaned corrupted stops from memory. Saving to DB...`);
                        if (result.migratedCount > 0) console.log(`Migrated ${result.migratedCount} stop(s) to 8-category schema. Saving to DB...`);
                        saveState();
                    }

                    initLayerGroups(); 
                    window.updateUI(); 
                    updateAllLayerVisibilities();
                    window.dispatchEvent(new Event('stateUpdated'));
                    window.__hydrationTimings = {
                        decodeMs,
                        totalToUsableMs: performance.now(),
                        stops: Object.keys(state.stopDatabase).length,
                        routes: Object.values(state.operators || {}).reduce((n, op) => n + Object.keys(op.routes || {}).length, 0)
                    };

                    setTimeout(() => {
                        if (state.activeRouteName && state.activeOperatorName) window.updateRoutePaths?.();
                    }, 500);
                    setTimeout(() => {
                        window.backfillPopulationFromJSON?.();
                    }, 150);
                    setTimeout(() => { runBeta0MigrationIfNeeded(); }, 1500);

                    setTimeout(() => {
                        let anyPending = false;
                        for (const id in state.stopDatabase) {
                            const s = state.stopDatabase[id];
                            if (s && !s.isWaypoint && s.exclusivePopulation === undefined) { anyPending = true; break; }
                        }
                        if (anyPending && window.scheduleVoronoiRecompute) {
                            window.scheduleVoronoiRecompute();
                        } else if (window.updateVoronoiPendingUI) {
                            window.updateVoronoiPendingUI();
                        }
                    }, 2000);
                } finally {
                    if (myGen === _hydrationGeneration) {
                        state.isHydrated = true;
                        if (pendingRules) setTimeout(() => saveState(true), 0);
                    }
                }
            })();
        } catch (e) {
            console.error("Hydration failed:", e);
            state.isHydrated = true;
            const banner = document.getElementById('populationErrorBanner');
            if (banner) {
                banner.innerText = "⚠️ Workspace data could not be loaded: " + e.message + " Use Import Backup to restore from local JSON, or contact the workspace owner.";
                banner.style.display = 'block';
            }
        }
    }, (error) => { console.error("Listener error:", error); });
}

const _skipAnonymousOnLoad = (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('ufa_skip_anonymous') === '1');
if (_skipAnonymousOnLoad && typeof sessionStorage !== 'undefined') sessionStorage.removeItem('ufa_skip_anonymous');
let _signedOutByUser = _skipAnonymousOnLoad;
// True once the visitor chooses the guest button. The dialog stays open for an
// anonymous session until then, so the automatic sign-in cannot take the email
// form away while someone is typing in it.
let _guestChosen = false;

export function initAuth() {
    document.getElementById('loginBtn').addEventListener('click', async () => {
        const email = document.getElementById('authEmail').value; const pass = document.getElementById('authPassword').value; const status = document.getElementById('authStatus');
        status.style.color = "#6c757d"; status.innerText = "Logging in...";
        try { await signInWithEmailAndPassword(auth, email, pass); } catch (e) { status.style.color = "#dc3545"; status.innerText = "Error: " + e.message; }
    });
    document.getElementById('logoutBtn').addEventListener('click', async () => {
        sessionStorage.setItem('ufa_skip_anonymous', '1');
        try { await signOut(auth); } catch (e) { console.warn('Sign-out failed:', e); }
        window.location.reload();
    });
    // A guest can switch to an email account without logging out first: the
    // button reopens the login dialog over the anonymous session.
    const sessionLoginBtn = document.getElementById('sessionLoginBtn');
    if (sessionLoginBtn) {
        sessionLoginBtn.addEventListener('click', () => {
            const status = document.getElementById('authStatus');
            if (status) status.innerText = '';
            document.getElementById('authModal')?.classList.add('show');
            document.getElementById('authEmail')?.focus();
        });
    }
    
    const guestBtn = document.getElementById('guestLoginBtn');
    if (guestBtn) {
        guestBtn.addEventListener('click', async () => {
            if (auth.currentUser && auth.currentUser.isAnonymous) {
                _guestChosen = true;
                document.getElementById('authModal')?.classList.remove('show');
                return;
            }
            const status = document.getElementById('authStatus');
            if (status) { status.style.color = "#6c757d"; status.innerText = "Signing in as viewer..."; }
            try {
                await signInAnonymously(auth);
                _guestChosen = true;
                document.getElementById('authModal')?.classList.remove('show');
            } catch (e) { if (status) { status.style.color = "#dc3545"; status.innerText = "Error: " + e.message; } }
        });
    }

    onAuthStateChanged(auth, (user) => {
        if (user) {
            // Only an identified account closes the login dialog on its own. An
            // anonymous session leaves it open until the visitor picks the guest
            // button, so the email form stays usable while the sign-in lands.
            if (!user.isAnonymous || _guestChosen) {
                document.getElementById('authModal')?.classList.remove('show');
            }
            const sessionBar = document.getElementById('sessionBar');
            if (sessionBar) sessionBar.style.display = 'flex';
            const sessionIdentity = document.getElementById('sessionIdentity');
            if (sessionIdentity) sessionIdentity.innerText = '👤 ' + (user.email || 'Guest viewer');
            const workspaceRoleDisplay = document.getElementById('workspaceRoleDisplay');
            if (workspaceRoleDisplay) {
                const roleLabels = { owner: 'Workspace owner', editor: 'Editor', overwatch: 'Overwatch', viewer: 'Viewer' };
                workspaceRoleDisplay.innerText = roleLabels[state.currentUserRole] || '—';
            workspaceRoleDisplay.style.color = state.currentUserRole === 'owner' ? 'green' : state.currentUserRole === 'editor' ? 'blue' : state.currentUserRole === 'overwatch' ? 'red' : state.currentUserRole === 'viewer' ? 'gray' : 'initial';
            }
            const globalRoleDisplay = document.getElementById('globalRoleDisplay');
            if (globalRoleDisplay) {
                const globalRoleLabels = { app_owner: 'App owner', planner: 'Planner', collector: 'Data collector' };
                globalRoleDisplay.innerText = globalRoleLabels[state.globalRole] || '—';
            }
            const sessionLoginBtn = document.getElementById('sessionLoginBtn');
            if (sessionLoginBtn) sessionLoginBtn.style.display = user.isAnonymous ? 'inline-block' : 'none';
            document.getElementById('userStatusBar').style.display = 'flex';
            state.currentUserId = user.uid; state.currentUserEmail = user.email; state.isFirebaseReady = true;
            // No blanket editor role: the workspace role is resolved in
            // setupRealtimeListener, and the app-wide role grants its own seat there.
            // The project owner address keeps the app owner seat even before
            // config/roles has loaded, so the admin can never lock itself out.
            state.roleSource = user.isAnonymous ? 'guest' : null;
            // Role resolved later by loadGlobalRoles/resolveRole; do not override here.
            if (typeof window.refreshTableCsvExport === 'function') window.refreshTableCsvExport();
            // Roles first: the workspace snapshot must see the global tier.
            loadGlobalRoles().finally(() => window.loadWorkspaceList());
        } else if (!_signedOutByUser) {
            // Unlogged viewer: anonymous sign-in, not public workspace reads.
            signInAnonymously(auth).catch((e) => {
                console.warn('Anonymous sign-in failed:', e);
                document.getElementById('authModal')?.classList.add('show');
                document.getElementById('userStatusBar').style.display = 'none';
                const sessionBar = document.getElementById('sessionBar');
                if (sessionBar) sessionBar.style.display = 'none';
                const sessionLoginBtn = document.getElementById('sessionLoginBtn');
                if (sessionLoginBtn) sessionLoginBtn.style.display = 'none';
                state.currentUserId = null;
                state.currentUserEmail = null;
                state.currentUserRole = 'viewer';
                if (typeof window.refreshTableCsvExport === 'function') window.refreshTableCsvExport();
            });
        } else {
            _signedOutByUser = false;
            _guestChosen = false;
            document.getElementById('authModal')?.classList.add('show');
            document.getElementById('userStatusBar').style.display = 'none';
            const sessionBar = document.getElementById('sessionBar');
            if (sessionBar) sessionBar.style.display = 'none';
            const sessionLoginBtn = document.getElementById('sessionLoginBtn');
            if (sessionLoginBtn) sessionLoginBtn.style.display = 'none';
            state.currentUserId = null;
            state.currentUserEmail = null;
            state.currentUserRole = 'viewer';
            if (typeof window.refreshTableCsvExport === 'function') window.refreshTableCsvExport();
        }
    });
}

export async function loadWorkspaceList() {
    if (!state.currentUserId) return; 
    const select = document.getElementById('workspaceSelect'); 
    if (!select) return; 
    select.innerHTML = "<option value=''>Loading...</option>";
    try {
        const qOwn = query(collection(db, "workspaces"), where("ownerId", "==", state.currentUserId));
        const snapOwn = await getDocs(qOwn);
        let snapEditor = { docs: [] };
        if (state.currentUserEmail) {
            const qEditor = query(collection(db, "workspaces"), where("editors", "array-contains", state.currentUserEmail));
            snapEditor = await getDocs(qEditor);
        }
        
        // The dropdown must not read chunks just to show a name. New saves
        // carry `name` on the document; older workspaces fall back to decoding
        // the single envelope, and a chunked workspace without a name shows
        // "Untitled" rather than pulling every chunk.
        async function workspaceNameOf(docData) {
            if (docData && typeof docData.name === 'string' && docData.name) return docData.name;
            if (docData && isChunkedManifest(docData.manifest)) return "Untitled";
            try {
                const parsed = await decodeWorkspaceData(docData && docData.data);
                return parsed.workspaceName || "Untitled";
            } catch (e) { return "Untitled"; }
        }

        // App owners see every workspace in the app (Overwatch seat).
        // Planners and others see only what they own or are granted.
        const isAppOwner = state.globalRole === 'app_owner' || state.isGlobalAdmin;
        let snapAll = { docs: [] };
        if (isAppOwner) {
            const qAll = query(collection(db, "workspaces"));
            snapAll = await getDocs(qAll);
        }

        // Also load workspaces where the user has a role in the access map
        // (viewer, overwatch, or any explicit grant). Firestore cannot query
        // a map value directly, so scan all workspaces and filter client-side.
        // Rules allow read for any signed-in user (see firestore.rules).
        let snapAccess = { docs: [] };
        if (!isAppOwner) {
            const qScan = query(collection(db, "workspaces"));
            const scanSnap = await getDocs(qScan);
            const emailLower = state.currentUserEmail ? state.currentUserEmail.toLowerCase() : '';
            snapAccess = { docs: scanSnap.docs.filter(d => {
                const data = d.data();
                const access = (data.access && typeof data.access === 'object' && !Array.isArray(data.access)) ? data.access : {};
                // Check by uid and by lowercased email key.
                if (state.currentUserId in access) return true;
                if (emailLower && emailLower in access) return true;
                // Also check mixed-case email keys (legacy data).
                for (const k of Object.keys(access)) {
                    if (k.toLowerCase() === emailLower) return true;
                }
                return false;
            }) };
        }

        state.allMyWorkspaces = [];
        for (const d of snapOwn.docs) {
            state.allMyWorkspaces.push({ id: d.id, name: await workspaceNameOf(d.data()), role: 'owner' });
        }
        for (const d of snapEditor.docs) {
            if (state.allMyWorkspaces.find(w => w.id === d.id)) continue;
            state.allMyWorkspaces.push({ id: d.id, name: (await workspaceNameOf(d.data())) + " (Shared)", role: 'editor' });
        }
        for (const d of snapAccess.docs) {
            if (state.allMyWorkspaces.find(w => w.id === d.id)) continue;
            state.allMyWorkspaces.push({ id: d.id, name: (await workspaceNameOf(d.data())) + " (Shared)", role: 'viewer' });
        }
        for (const d of snapAll.docs) {
            if (state.allMyWorkspaces.find(w => w.id === d.id)) continue;
            state.allMyWorkspaces.push({ id: d.id, name: await workspaceNameOf(d.data()), role: 'overwatch' });
        }

        const urlParams = new URLSearchParams(window.location.search); 
        const workspaceUrlId = urlParams.get('workspace');

        const knownIds = new Set(state.allMyWorkspaces.map(w => w.id));
        const recoveryCandidates = [localStorage.getItem('myWorkspaceId'), workspaceUrlId].filter(Boolean);
        for (const cid of recoveryCandidates) {
            if (knownIds.has(cid)) continue;
            try {
                const snap = await getDoc(doc(db, "workspaces", cid));
                if (!snap.exists()) continue;
                const d = snap.data();
                if (d.ownerId) continue;
                await updateDoc(doc(db, "workspaces", cid), { ownerId: state.currentUserId });
                const wsName = await workspaceNameOf(d);
                state.allMyWorkspaces.push({ id: cid, name: wsName + " (Recovered)", role: 'owner' });
                knownIds.add(cid);
                console.log("Recovered orphaned workspace:", cid);
            } catch (e) { console.warn("Recovery attempt failed for", cid, e); }
        }

        if (state.allMyWorkspaces.length === 0 && !workspaceUrlId && state.currentUserEmail) {
            const newId = 'ws_' + Math.random().toString(36).substr(2, 9) + Date.now().toString(36);
            const defaultOperators = { "Default Operator": { visible: true, routes: { "Route 1": { stopRefs: [], visible: true, creator: state.currentUserEmail || "", category: "current", color: "#0d6efd", annualRidership: 0 } } } };
            const initialData = JSON.stringify({ schemaVersion: SCHEMA_VERSION, workspaceName: "My First Workspace", operators: defaultOperators, stopDatabase: {}, segmentCache: {}, inventoryMode: false });
            await setDoc(doc(db, "workspaces", newId), { ownerId: state.currentUserId, editors: [], name: "My First Workspace", data: await encodeWorkspaceData(initialData, SCHEMA_VERSION) });
            state.allMyWorkspaces.push({ id: newId, name: "My First Workspace", role: 'owner' });
        }

        if (workspaceUrlId && !state.allMyWorkspaces.find(w => w.id === workspaceUrlId)) {
            // A shared link opens a workspace the list does not know yet. Read its name
            // from the document: "Shared Workspace" hid the real title from every invitee
            // whose grant is not in `editors` (a viewer, or a role added a moment ago).
            let sharedName = 'Shared workspace';
            try {
                const sharedSnap = await getDoc(doc(db, "workspaces", workspaceUrlId));
                if (sharedSnap.exists()) sharedName = await workspaceNameOf(sharedSnap.data());
            } catch (e) { console.warn('Could not read the shared workspace name:', e); }
            state.allMyWorkspaces.push({ id: workspaceUrlId, name: sharedName, role: 'viewer' });
        }

        select.innerHTML = "";
        state.allMyWorkspaces.forEach(ws => { const opt = document.createElement('option'); opt.value = ws.id; opt.innerText = ws.name; select.appendChild(opt); });

        if (workspaceUrlId) { state.activeWorkspaceId = workspaceUrlId; state.isViewingShared = false; }
        else if (localStorage.getItem('myWorkspaceId') && state.allMyWorkspaces.find(w => w.id === localStorage.getItem('myWorkspaceId'))) { state.activeWorkspaceId = localStorage.getItem('myWorkspaceId'); state.isViewingShared = false; }
        else if (state.allMyWorkspaces.length > 0) { state.activeWorkspaceId = state.allMyWorkspaces[0].id; state.isViewingShared = false; }

        // Anonymous guest with no shared link and no workspaces: nothing to load.
        // Show a clear read-only state instead of trying to open a missing workspace.
        if (!state.activeWorkspaceId && !state.currentUserEmail) {
            state.isViewingShared = true;
            state.currentUserRole = 'viewer';
            const banner = document.getElementById('shareStatusBanner');
            if (banner) { banner.style.display = 'block'; banner.className = ''; banner.innerText = '👁️ Read-Only Guest — open a shared workspace link to view a plan.'; }
            const status = document.getElementById('userStatusBar');
            if (status) status.style.display = 'none';
            if (typeof window.refreshTableCsvExport === 'function') window.refreshTableCsvExport();
            return;
        }

        if (state.activeWorkspaceId) {
            select.value = state.activeWorkspaceId;
            localStorage.setItem('myWorkspaceId', state.activeWorkspaceId);
            setupRealtimeListener();
        }
    } catch (e) { console.error(e); select.innerHTML = "<option value=''>Error</option>"; }
}

// ─────────────────────────────────────────────────────────────────
// Workspace document helpers (v2.3.11.5 dev seam).
//
// workspace.js used to call doc()/getDoc()/setDoc()/deleteDoc() itself,
// importing the SDK straight from gstatic. That let it reach around this
// module, which made a local backend impossible and meant the cloud
// boundary was nominal rather than real. These wrappers restore it.
// ─────────────────────────────────────────────────────────────────
export function getWorkspaceDoc(id) {
    return getDoc(doc(db, "workspaces", id));
}

export function setWorkspaceDoc(id, data) {
    return setDoc(doc(db, "workspaces", id), data);
}

// The Roles panel writes its own change at once. Waiting for the whole workspace to
// autosave made "Add" look saved while nothing had been written, so an invited user
// stayed a viewer. This is a merge write of the two role fields and nothing else.
// ── two-tier access: the app-wide roles document and the user roster ──
export async function fetchGlobalRoles() {
    const snap = await getDoc(doc(db, 'config', 'roles'));
    const data = snap.exists() ? snap.data() : {};
    return {
        access: (data.access && typeof data.access === 'object' && !Array.isArray(data.access)) ? data.access : {},
        admins: Array.isArray(data.admins) ? data.admins : []
    };
}

export async function writeGlobalRoles(access, admins) {
    await setDoc(doc(db, 'config', 'roles'), {
        access: (access && typeof access === 'object' && !Array.isArray(access)) ? access : {},
        admins: Array.isArray(admins) ? admins : []
    }, { merge: true });
}

// A signed-in user records itself here. The browser cannot list Firebase Auth
// accounts (that needs the Admin SDK); a registry the app writes gives the panel
// the accounts that actually use the app, with their uid.
export async function registerPresence() {
    if (!state.currentUserId || !state.currentUserEmail) return false;
    try {
        await setDoc(doc(db, 'users', state.currentUserId), {
            email: state.currentUserEmail,
            lastSeen: Date.now()
        }, { merge: true });
        return true;
    } catch (e) {
        console.warn('User registry write failed (publish the /users rules):', e.message);
        return false;
    }
}

export async function fetchUserRoster() {
    try {
        const snap = await getDocs(collection(db, 'users'));
        return snap.docs
            .map(d => ({ uid: d.id, email: d.data().email || '', lastSeen: d.data().lastSeen || 0 }))
            .sort((a, b) => b.lastSeen - a.lastSeen);
    } catch (e) {
        console.warn('User registry read failed (publish the /users rules):', e.message);
        return null;
    }
}

/** Load config/roles and the admin flag before the workspace list is built. */
async function loadGlobalRoles() {
    try {
        const { access, admins } = await fetchGlobalRoles();
        state.globalRoles = access;
        state.globalRolesAdmins = admins;
        const email = state.currentUserEmail ? state.currentUserEmail.toLowerCase() : '';
        state.isGlobalAdmin = !!email && (email === GLOBAL_ADMIN_EMAIL
            || admins.some(a => String(a).toLowerCase() === email));
    } catch (e) {
        console.warn('Could not load global roles:', e.message);
        state.globalRoles = {};
        state.globalRolesAdmins = [];
        state.isGlobalAdmin = false;
    }
    if (state.currentUserEmail) {
        // When a workspace is open, its tier takes priority (resolved in setupRealtimeListener).
        // Only apply global role when no workspace is open.
        const hasWorkspace = !!(state.activeWorkspaceId);
        if (!hasWorkspace) {
            const resolved = resolveRole({ globalRoles: state.globalRoles, uid: state.currentUserId, email: state.currentUserEmail });
            state.currentUserRole = resolved.role;
            state.roleSource = resolved.source;
            state.globalRole = resolved.globalRole || null;
        }
        registerPresence();
    }
    try { window.refreshRolesTab?.(); } catch (e) { console.warn(e); }
    try { window.refreshHistoryTab?.(); } catch (e) { console.warn(e); }
}

export async function writeWorkspaceRoles(id, access, editors) {
    await setDoc(doc(db, "workspaces", id), {
        access: (access && typeof access === 'object' && !Array.isArray(access)) ? access : {},
        editors: Array.isArray(editors) ? editors : []
    }, { merge: true });
}

// ─────────────────────────────────────────────────────────────────
// 2.3.13.1 — one document, or a manifest plus chunks.
//
// A workspace document used to hold the whole payload. Past ~2,550 stops that
// document cannot be written (1 MiB cap), so a large workspace is now split:
//
//   workspaces/{id}                 { ownerId, editors, name, manifest }
//   workspaces/{id}/chunks/{seq}    { seq, part }
//
// The manifest carries sha256, chunkCount and the sizes; it is the only thing
// a reader trusts. Chunks are written with the manifest in ONE atomic batch, so
// a reader never sees a new manifest with old chunks. Past the batch op limit
// (500) chunks go first and the manifest last, which has the same property: the
// old manifest keeps pointing at a complete old set until the new one lands.
//
// Chunk ids are dense integers. When a workspace shrinks past a chunk boundary,
// the now-unused tail is deleted after the commit (best effort: it is garbage,
// not data).
// ─────────────────────────────────────────────────────────────────
const CHUNK_BATCH_LIMIT = 400;

async function deleteChunksFrom(id, firstSeq) {
    if (!Number.isInteger(firstSeq) || firstSeq < 0) return 0;
    const snap = await getDocs(collection(db, 'workspaces', id, 'chunks'));
    let deleted = 0;
    for (const d of snap.docs) {
        const seq = Number(d.data()?.seq ?? d.id);
        if (Number.isFinite(seq) && seq >= firstSeq) { await deleteDoc(d.ref); deleted++; }
    }
    return deleted;
}

/**
 * Persist an encoded workspace. `encoded` comes from
 * encodeWorkspaceForStorage() so the same bytes, hash and split are used by
 * every backend and by the harness.
 */
// A save MERGES the document: the fields a writer does not know (the roles
// `access` map, a field a later build adds) are kept, and only the payload field
// the other shape leaves behind is deleted. A whole-document write here deleted
// the roles map on every scenario save, because scenarios.js passes only
// ownerId/editors/name.
function documentWriteFields(patch) {
    const data = { ...patch.fields };
    for (const field of patch.deleteFields) data[field] = deleteField();
    return data;
}

export async function writeWorkspaceRecord(id, encoded, meta) {
    const docRef = doc(db, 'workspaces', id);
    const previousChunks = state._chunkCount || 0;
    const fields = documentWriteFields(workspaceDocumentPatch(encoded, meta));

    if (encoded.mode !== 'chunks') {
        await setDoc(docRef, fields, { merge: true });
        state._chunkCount = 0;
        if (previousChunks > 0) {
            try { await deleteChunksFrom(id, 0); }
            catch (e) { console.warn('[save] stale chunk cleanup failed (harmless):', e); }
        }
        return { mode: 'single' };
    }

    if (encoded.parts.length + 1 > CHUNK_BATCH_LIMIT) {
        for (const { seq, part } of encoded.parts) {
            await setDoc(doc(db, 'workspaces', id, 'chunks', String(seq)), { seq, part });
        }
        await setDoc(docRef, fields, { merge: true });
    } else {
        const batch = writeBatch(db);
        for (const { seq, part } of encoded.parts) {
            batch.set(doc(db, 'workspaces', id, 'chunks', String(seq)), { seq, part });
        }
        batch.set(docRef, fields, { merge: true });
        await batch.commit();
    }

    state._chunkCount = encoded.parts.length;
    if (previousChunks > encoded.parts.length) {
        try { await deleteChunksFrom(id, encoded.parts.length); }
        catch (e) { console.warn('[save] stale chunk cleanup failed (harmless):', e); }
    }
    return { mode: 'chunks', chunkCount: encoded.parts.length };
}

/** Serialize + store in one call. Used by fork and workspace creation. */
export async function writeWorkspacePayload(id, payloadStr, meta) {
    const encoded = await encodeWorkspaceForStorage(payloadStr, SCHEMA_VERSION);
    await writeWorkspaceRecord(id, encoded, meta);
    return encoded;
}

/**
 * Replace a workspace with a payload that did NOT come from its current state — scenario switch and
 * rollback. A normal save coalesces and captures state asynchronously; by the time it runs, state
 * already describes the NEW scenario, so letting it win would write the target payload over itself
 * with the old model. This cancels any pending capture and writes exactly the bytes it was given.
 * The caller reloads; a failure throws rather than pretending the switch happened.
 */
export async function replaceWorkspacePayload(id, payloadStr, meta) {
    const seq = ++_saveSeq;
    _pendingCommit = null;
    clearTimeout(window.saveTimeout);
    state._isSavingDebounced = true;
    let encoded;
    try {
        encoded = await encodeWorkspaceForStorage(payloadStr, SCHEMA_VERSION);
        if (seq !== _saveSeq) return null;
        await writeWorkspaceRecord(id, encoded, meta);
        clearPendingDutyRules(id);
        updateStorageMeter(encoded.bytes, 'saved', {
            mode: encoded.mode === 'chunks' ? 'chunks' : 'single',
            chunks: encoded.parts ? encoded.parts.length : 0
        });
        return encoded;
    } finally {
        if (seq === _saveSeq) state._isSavingDebounced = false;
    }
}

export async function deleteWorkspaceDoc(id) {
    // Firestore does not cascade. Drop the chunks first: a half-deleted
    // workspace that still has a readable manifest is worse than none.
    try { await deleteChunksFrom(id, 0); }
    catch (e) { console.warn('Chunk cleanup before delete failed:', e); }
    return deleteDoc(doc(db, "workspaces", id));
}