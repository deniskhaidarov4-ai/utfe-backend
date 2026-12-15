// tabEditors.js — the editors that now live INSIDE a tab view (2.4.7 / Wave 4).
//
// Four editors used to be modals opened from the sidebar. They are now mounted in a view:
//
//   Routes · Route service          scheduleEditor.js   (frequency and span per route)
//   Routes · Shifts                 dutyEditor.js       (shift rules and the plan they produce)
//   Demand distribution · Trip timing  pulseEditor.js   (when each category's trips happen)
//   Demand distribution · Days         dayTypeEditor.js (which pattern each category uses)
//
// Why a module instead of four calls in tabs.js: mounting must be IDEMPOTENT and ROUTE-AWARE. The
// Route service and Shifts views describe the ACTIVE route, so a mount has to be replaced when the
// planner selects another route — and must NOT be replaced when they merely switch tabs, because
// that would silently throw away an unsaved draft. That bookkeeping is this file's only job; every
// edit still runs through the editor's own Save (one mutator, one write).
//
// The mount is the SAME editor the modal path builds (editorShell.openEditor with a host), so a
// hosted panel and a modal cannot drift apart in validation or in what Save writes.

import { state } from './state.js';
import { openScheduleEditor } from './scheduleEditor.js';
import { openServiceView } from './departureEditor.js';
import { openDutyEditor } from './dutyEditor.js';
import { openPulseEditor } from './pulseEditor.js';
import { openDayTypeEditor } from './dayTypeEditor.js';
import { openVehicleEditor } from './vehicleEditor.js';

// viewKey -> { host, perRoute, open }. The key is `${tab}:${subview}`, the same pair the shell uses,
// so a view renamed in SUBVIEWS fails loudly here instead of mounting nothing in silence.
// What a hosted editor READS, as a string. The shell remounts an editor whose signature moved, so a
// boundary toggled on the Stops tab (or a service rewritten elsewhere) reaches the Shifts panel
// without a page reload. Typing inside an editor never changes this: the draft is not in state.
function routeShapeSignature(route) {
    if (!route) return '';
    return JSON.stringify({
        service: route.service || null,
        startBoundaries: route.startBoundaries || [],
        endBoundaries: route.endBoundaries || [],
        stops: (route.stopRefs || []).map(ref => ref ? `${ref.id}|${ref.isEndStop ? 1 : 0}` : '')
    });
}

const MOUNTS = {
    'routes:service': {
        host: 'routeServiceHost',
        perRoute: false, // the editor carries its own route selector
        // 2.4.7 / R14: the view carries the service RULES and the departure TABLE. openServiceView
        // mounts both into this one host (each with its own Save); the rules are still
        // scheduleEditor.js, so the frequency editor is not re-implemented here.
        open: (host, ctx) => openServiceView({ host, preselect: ctx.route, onCancel: () => remount('routes:service', ctx), onSaved: () => remount('routes:service', ctx) }),
        signature: () => routeShapeSignature(activeRoute())
    },
    'routes:shifts': {
        host: 'routeShiftsHost',
        perRoute: true, // duties are per route (routeContext reads the active one)
        open: (host) => openDutyEditor({ host, onCancel: () => remount('routes:shifts'), onSaved: () => remount('routes:shifts') }),
        // A boundary or an end-stop mark IS a relief choice: the checklist must see it the moment it
        // is changed, not after a page reload.
        signature: () => routeShapeSignature(activeRoute())
    },
    'demandDistribution:timing': {
        host: 'pulseEditorHost',
        perRoute: false,
        open: (host) => openPulseEditor(host, { onCancel: () => remount('demandDistribution:timing'), onSaved: () => remount('demandDistribution:timing') })
    },
    'demandDistribution:days': {
        host: 'dayTypeEditorHost',
        perRoute: false,
        open: (host) => openDayTypeEditor(host, { onCancel: () => remount('demandDistribution:days'), onSaved: () => remount('demandDistribution:days') })
    },
    'vehicles:models': {
        host: 'vehicleModelsHost',
        perRoute: false,
        open: (host) => openVehicleEditor({ host, onSaved: () => remount('vehicles:models') })
    }
};

/** The host ids the page must carry, for a page check that the views really exist. */
export const EDITOR_HOSTS = Object.fromEntries(Object.entries(MOUNTS).map(([key, def]) => [key, def.host]));

const mounted = new Map(); // viewKey -> { editor, routeKey }

function activeRouteParts() {
    const opKey = state.activeOperatorName;
    const routeKey = state.activeRouteName;
    if (!opKey || !routeKey || !state.operators?.[opKey]?.routes?.[routeKey]) return null;
    return { opKey, routeKey };
}

function routeSignature() {
    const parts = activeRouteParts();
    return parts ? `${parts.opKey}||${parts.routeKey}` : '';
}

function activeRoute() {
    const parts = activeRouteParts();
    return parts ? state.operators[parts.opKey].routes[parts.routeKey] : null;
}

function context() {
    const parts = activeRouteParts();
    return { route: parts, routeKey: parts ? `${parts.opKey}||${parts.routeKey}` : '' };
}

function remount(key, ctx) {
    const def = MOUNTS[key];
    if (!def) return;
    const previous = mounted.get(key);
    if (previous) {
        mounted.delete(key);
        try { previous.editor?.close?.(); } catch (e) { /* already gone */ }
    }
    const host = document.getElementById(def.host);
    if (!host) return;
    const editor = def.open(host, ctx || context());
    // The route a mount was built for, whether or not it is a per-route editor: a selector that reads
    // the active route still has to be told when that route moves.
    if (editor) mounted.set(key, { editor, routeKey: routeSignature(), signature: def.signature ? def.signature() : '' });
}

/**
 * Mount the editor the active tab/view needs, if any. Called by the shell after every tab or
 * sub-view switch. Mounting is idempotent: an editor that is still in the DOM for the same route
 * is left alone, so its draft survives a tab switch. When the active route changes, a per-route
 * editor is replaced — the alternative is a Shifts panel describing a route that is no longer
 * selected, which is the one failure this bookkeeping exists to prevent.
 */
export function syncActiveEditors(tab, subview) {
    if (typeof document === 'undefined') return;
    const key = `${tab}:${subview}`;
    const def = MOUNTS[key];
    if (!def) return;
    const host = document.getElementById(def.host);
    if (!host) return;
    const routeKey = routeSignature();
    const current = mounted.get(key);
    if (current && current.editor?.overlay?.isConnected) {
        // Same route, but the data the editor reads moved under it (a boundary toggled elsewhere,
        // a service rewritten): rebuild it. A tab switch alone changes nothing and keeps the draft.
        const nowSignature = def.signature ? def.signature() : '';
        if (current.signature !== nowSignature) { remount(key, context()); return; }
        if (current.routeKey === routeKey) return;
        if (def.perRoute) { remount(key, context()); return; }
        // A view that carries its OWN route selector (Route service) must not keep a second, older
        // selection: its selector is the app's active route (owner, 2026-02-20), so the app selecting
        // another route repaints the panel on that route. The draft is per route and stays intact, so
        // typed service values survive; nothing is written to the workspace.
        current.routeKey = routeKey;
        try {
            // followActiveRoute is the view's own answer (it knows whether its selector is the active
            // route); refresh is the fallback for a view that only has to repaint.
            if (typeof current.editor.followActiveRoute === 'function') current.editor.followActiveRoute();
            else current.editor.refresh?.();
        } catch (e) {
            console.error('The view did not follow the active route:', e);
        }
        return;
    }
    remount(key, context());
}

/** Close every hosted editor. The shell does not call this; a page test does, to leave no editor
 *  behind between checks. */
export function unmountAllEditors() {
    for (const [key, entry] of mounted) {
        try { entry.editor?.close?.(); } catch (e) { /* already gone */ }
        mounted.delete(key);
    }
}

/** The live editor mounted in one view, if any. The shell uses this to hand a run to the Shifts
 *  panel after a planner clicks a scheduled call in Stops. */
export function mountedEditor(tab, subview) {
    const entry = mounted.get(`${tab}:${subview}`);
    return entry && entry.editor?.overlay?.isConnected ? entry.editor : null;
}

/** Which views currently hold a live editor — used by a page check to prove a mount happened. */
export function mountedEditorKeys() {
    return [...mounted.keys()].filter((key) => mounted.get(key)?.editor?.overlay?.isConnected);
}