// globalRoles.js — two tiers of access, resolved in one place.
//
// GLOBAL tier, `config/roles.access`: one of three app-wide roles.
//   app_owner  "App owner"       — may plan anywhere, and is "Overwatch" on every workspace.
//   planner    "Planner"         — may plan anywhere, and is an "Editor" on every workspace.
//   collector  "Data collector"  — no workspace access of its own. A workspace owner may
//                                  add it as an Editor on that one workspace.
//
// WORKSPACE tier, `ownerId` + the `access` map + the legacy `editors` list:
//   owner      "Workspace owner" — created the workspace; the only role that assigns roles.
//   editor     "Editor"          — may change the plan, not the roles.
//   overwatch  "Overwatch"       — the app owner's seat on this workspace.
//
// The workspace tier WINS. When it names nobody, the global tier is applied automatically:
// app_owner -> overwatch, planner -> editor, collector -> nothing. That is why a planner no
// longer needs a manual grant on every workspace.
//
// The answer carries the SOURCE, because the panel and the banner must say which tier gave
// the role: 'workspace' (an explicit grant), 'global' (applied automatically), 'guest' or
// 'default' (a read-only viewer).
export const GLOBAL_ROLES = ['app_owner', 'planner', 'collector'];
export const WORKSPACE_ROLES = ['owner', 'editor', 'overwatch', 'viewer'];

export const GLOBAL_LABEL = {
    app_owner: 'App owner',
    planner: 'Planner',
    collector: 'Data collector'
};
export const WORKSPACE_LABEL = {
    owner: 'Workspace owner',
    editor: 'Editor',
    overwatch: 'Overwatch',
    viewer: 'Viewer'
};

// The role a global role holds on every workspace that does not name it.
export const AUTO_WORKSPACE_ROLE = { app_owner: 'overwatch', planner: 'editor' };

// Old payloads used 'owner'/'editor' in the global map, and 'planner' is the name the
// workspace tier used for an automatic editor. Read them, never write them.
export function normalizeGlobalRole(value) {
    if (GLOBAL_ROLES.includes(value)) return value;
    if (value === 'owner') return 'app_owner';
    if (value === 'editor') return 'collector';
    return null;
}

export function normalizeWorkspaceRole(value) {
    if (WORKSPACE_ROLES.includes(value)) return value;
    if (value === 'planner') return 'editor';
    return null;
}

/** Look a uid key up first, then an email key, ignoring email case. Returns the RAW value. */
export function lookupRole(map, uid, email) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
    if (uid && map[uid] !== undefined) return map[uid];
    if (!email) return null;
    const lower = String(email).toLowerCase();
    for (const key of Object.keys(map)) {
        if (String(key).toLowerCase() === lower) return map[key];
    }
    return null;
}

/** The app-wide role of this account, or null. 'owner' and 'editor' are old spellings. */
export function globalRoleFor(globalRoles, uid, email) {
    return normalizeGlobalRole(lookupRole(globalRoles, uid, email));
}

/** The role this workspace's own document grants, or null when it names nobody. */
export function workspaceRoleFrom(doc, uid, email) {
    if (!doc) return null;
    if (doc.ownerId && uid && doc.ownerId === uid) return 'owner';
    // An explicit 'viewer' is a real workspace answer: this workspace grants nothing,
    // and it must beat the automatic seat the account's global role would give.
    const raw = lookupRole(doc.access, uid, email);
    if (raw === 'viewer') return 'viewer';
    const fromMap = normalizeWorkspaceRole(raw);
    if (fromMap) return fromMap;
    if (email) {
        const lower = String(email).toLowerCase();
        const editors = Array.isArray(doc.editors) ? doc.editors : [];
        if (editors.some((e) => String(e).toLowerCase() === lower)) return 'editor';
    }
    return null;
}

/** The global role's automatic seat on a workspace, or null for a data collector. */
export function autoWorkspaceRole(globalRole) {
    return AUTO_WORKSPACE_ROLE[globalRole] || null;
}

/** The effective workspace role and where it came from. */
export function resolveRole({ doc, globalRoles, uid, email, isGuest } = {}) {
    const globalRole = globalRoleFor(globalRoles, uid, email);
    const fromWorkspace = workspaceRoleFrom(doc, uid, email);
    if (fromWorkspace) return { role: fromWorkspace, source: 'workspace', globalRole };
    const auto = autoWorkspaceRole(globalRole);
    if (auto) return { role: auto, source: 'global', globalRole };
    if (!email) return { role: 'viewer', source: 'guest', globalRole };
    return { role: 'viewer', source: 'default', globalRole };
}

/**
 * The rows the panel shows in "This workspace" for the automatic grants: every global
 * app owner or planner that the workspace does not name, plus the app owner seat itself.
 * Pure, so a check can pin it.
 */
export function automaticWorkspaceRows({ globalRoles, access, ownerId } = {}) {
    const map = (globalRoles && typeof globalRoles === 'object' && !Array.isArray(globalRoles)) ? globalRoles : {};
    const granted = (access && typeof access === 'object' && !Array.isArray(access)) ? access : {};
    const rows = [];
    for (const key of Object.keys(map)) {
        const role = normalizeGlobalRole(map[key]);
        const auto = autoWorkspaceRole(role);
        if (!auto) continue;
        if (ownerId && key === ownerId) continue;
        if (lookupRole(granted, null, key.includes('@') ? key : null) !== null || granted[key] !== undefined) continue;
        rows.push({ key, globalRole: role, role: auto });
    }
    return rows;
}

/** True when this workspace role may change the plan (not the roles). */
export function canEditRole(role) {
    return role === 'owner' || role === 'editor' || role === 'overwatch';
}

/** Only the workspace's own owner assigns workspace roles. */
export function canManageWorkspaceRoles(role, source) {
    return role === 'owner' && source === 'workspace';
}

/** Human label for a role id, in the tier it belongs to. */
export function roleLabel(role) {
    return WORKSPACE_LABEL[role] || GLOBAL_LABEL[role] || String(role || '');
}

/** Human label for the source of a role, used by the panel and the banner. */
export function sourceLabel(source) {
    if (source === 'workspace') return 'this workspace';
    if (source === 'global') return 'your global role, applied to every workspace';
    if (source === 'guest') return 'guest';
    return 'no grant (read-only)';
}
