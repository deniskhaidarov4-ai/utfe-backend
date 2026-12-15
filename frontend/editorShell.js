// editorShell.js — the small amount of modal plumbing the 2.4 editors share.
//
// Every 2.4 editor is the same shape: a modal, an editable COPY of some slice of state, a
// live validation banner, and Cancel/Save. Centralising that here means the five editors
// cannot drift apart in how they handle "you have unsaved changes" or "this is invalid, so
// Save is off" — the two behaviours most likely to be got wrong five separate times.
//
// The copy-then-commit discipline matters: every editor mutates a draft, and only Save
// writes into `state`. An editing bug therefore cannot leave the workspace half-changed,
// and Cancel is genuinely free.
//
// No framework, no build step (project constraint). DOM built with template strings and
// escapeHtml for anything user-supplied.

import { escapeHtml } from './utils.js';

let openCount = 0;

// An editor that owns one draft. `render` receives the draft and a re-render callback and
// returns HTML for the body; `onSave` receives the draft and returns an error string or
// null. Save stays disabled while `validate` reports problems.
//
// v4 (2.4.7): the same editor can be MOUNTED IN A VIEW. `host` is an element (or an element id):
// the editor then renders inside that element instead of an overlay, and its buttons become
// Revert / Save rather than Cancel / Save — an inline editor has no overlay to dismiss, so
// "Cancel" would be a lie. Everything else (draft copy, live banner, caret preservation, the
// disabled Save) is ONE code path: the tab cannot drift from the modal because there is nothing
// to drift with. The editors that accept a host pass it straight through.
const INLINE_IDS = new Set();

/** An element id or a node → the node, or null. Shared by every editor that accepts a view host. */
export function resolveEditorHost(host) {
    if (!host) return null;
    if (typeof host === 'string') return document.getElementById(host);
    return host.nodeType === 1 ? host : null;
}

// A hosted editor whose precondition is missing (no routes, no active route) writes the reason
// into the view instead of alerting: an alert in a tab would block the page for a condition the
// panel can simply state.
export function editorHostHint(host, message) {
    const el = resolveEditorHost(host);
    if (!el) return false;
    el.innerHTML = `<div class="hint small" style="padding:8px 0;">${escapeHtml(message)}</div>`;
    return true;
}

export function openEditor({
    id,
    title,
    subtitle = '',
    width = '760px',
    draft,
    render,
    validate,
    onSave,
    saveLabel = 'Save',
    onClose = null,
    // The view-mode hooks. `onCancel` re-mounts from state (the view's owner passes it);
    // `onSaved` does the same after a commit. Neither exists on the modal path.
    onCancel = null,
    onSaved = null,
    host = null
}) {
    const mountHost = resolveEditorHost(host);
    const inline = Boolean(mountHost);
    // The label may be a function: a panel whose Save does something different after a mode change
    // (the Shifts panel writes a timetable once its duties are edited) must say so on the button.
    const saveText = () => (typeof saveLabel === 'function' ? saveLabel() : saveLabel);
    const existing = document.getElementById(id);
    if (existing) existing.remove();

    const root = document.createElement('div');
    root.id = id;
    if (inline) {
        root.className = 'inline-editor';
        root.innerHTML = `
            <div class="inline-editor-head">
                <h3 style="margin:0 0 2px;">${title}</h3>
                ${subtitle ? `<div class="hint" style="margin:0;">${subtitle}</div>` : ''}
            </div>
            <div class="editor-body"></div>
            <div class="editor-banner" style="display:none;"></div>
            <div class="modal-actions" style="margin-top:10px;">
                <button class="cancel-btn editor-cancel" style="flex:1;" title="Discard these changes and reload this view from the workspace">Revert</button>
                <button class="confirm-btn editor-save" style="flex:2;">${saveText()}</button>
            </div>`;
    } else {
        root.className = 'modal-overlay show editor-overlay';
        root.innerHTML = `
            <div class="modal-content draggable-modal editor-content" style="width:${width};max-width:96vw;max-height:92vh;display:flex;flex-direction:column;">
                <h3 class="drag-handle" style="margin-bottom:2px;">${title}</h3>
                ${subtitle ? `<div class="hint" style="margin:0 0 6px;">${subtitle}</div>` : ''}
                <div class="editor-body" style="flex:1;overflow-y:auto;padding-right:4px;"></div>
                <div class="editor-banner" style="display:none;"></div>
                <div class="modal-actions" style="margin-top:10px;">
                    <button class="cancel-btn editor-cancel" style="flex:1;">Cancel</button>
                    <button class="confirm-btn editor-save" style="flex:2;">${saveText()}</button>
                </div>
            </div>`;
    }
    const overlay = root;

    const body = overlay.querySelector('.editor-body');
    const banner = overlay.querySelector('.editor-banner');
    const saveBtn = overlay.querySelector('.editor-save');
    const cancelBtn = overlay.querySelector('.editor-cancel');

    let dirty = false;

    // A refresh replaces body.innerHTML, which destroys the input the planner is typing in
    // and throws the cursor away after one keystroke (reported on the Vehicles modal, owner
    // 2026-02-19: "don't let us put more than a single digit at a time"). Capture the caret,
    // re-render, put it back. Central on purpose: every editor that refreshes live would
    // otherwise need its own copy of this, and one of them would get it wrong.
    function captureFocus() {
        const el = document.activeElement;
        if (!el || !body.contains(el)) return null;
        const snap = {
            field: el.dataset ? (el.dataset.field ?? null) : null,
            index: el.dataset ? (el.dataset.index ?? null) : null,
            id: el.id || null
        };
        try {
            snap.start = el.selectionStart;
            snap.end = el.selectionEnd;
            snap.direction = el.selectionDirection;
        } catch (e) {
            // <input type="number"> throws on the selection API in some browsers.
        }
        return snap;
    }

    function restoreFocus(snap) {
        if (!snap) return;
        let el = null;
        if (snap.field != null && snap.index != null) {
            el = body.querySelector(`[data-field="${snap.field}"][data-index="${snap.index}"]`);
        } else if (snap.id) {
            el = body.querySelector(`#${snap.id}`);
        }
        if (!el) return;
        try { el.focus({ preventScroll: true }); } catch (e) { try { el.focus(); } catch (e2) { return; } }
        if (Number.isFinite(snap.start) && Number.isFinite(snap.end)) {
            try {
                el.setSelectionRange(snap.start, snap.end, snap.direction || 'none');
                return;
            } catch (e) {
                // A number field carries no selection range — fall through.
            }
        }
        // Re-assigning the value puts the caret at the END, so the next digit appends
        // instead of landing in front of the one just typed. This is the Vehicles fix.
        try { el.value = el.value; } catch (e) { /* nothing else to do */ }
    }

    // `refresh({ soft: true })` updates the banner and the Save button WITHOUT re-rendering the body.
    // An editor whose live read-outs are re-rendered in their own nodes uses this while a planner
    // types (R13): the input keeps its DOM node, so the caret, the selection and the IME all survive
    // a keystroke. Capture-and-restore below is the fallback for editors that cannot do that, not a
    // substitute for it — restoring focus still loses a number field's caret position.
    function refresh(options = {}) {
        const soft = Boolean(options && options.soft);
        const focusSnap = soft ? null : captureFocus();
        if (!soft) body.innerHTML = render(draft, refresh);
        const problems = (validate ? validate(draft) : []) || [];
        if (problems.length) {
            banner.style.display = 'block';
            banner.className = 'editor-banner bad';
            banner.innerHTML = problems.map(p => `⚠️ ${escapeHtml(p)}`).join('<br>');
            saveBtn.disabled = true;
            saveBtn.style.opacity = '0.5';
            saveBtn.textContent = saveText();
        } else {
            banner.style.display = 'none';
            // Reset the class as well as hiding: leaving `bad` on a hidden element means the
            // next thing that shows it inherits an error colour it did not earn.
            banner.className = 'editor-banner';
            banner.innerHTML = '';
            saveBtn.disabled = false;
            saveBtn.style.opacity = '1';
            saveBtn.textContent = saveText();
        }
        if (!soft) restoreFocus(focusSnap);
        // Save is also the "there is a problem" affordance when something is wrong but the
        // editor wants to explain rather than block; not used by 2.4.1 editors, kept simple.
    }

    function close() {
        overlay.remove();
        if (inline) { INLINE_IDS.delete(id); } else { openCount = Math.max(0, openCount - 1); }
        document.removeEventListener('keydown', onKey);
        if (onClose) onClose();
    }

    function onKey(e) {
        if (e.key === 'Escape' && overlay.contains(document.activeElement)) close();
    }

    cancelBtn.addEventListener('click', () => {
        if (inline) {
            // No overlay to dismiss, so "Revert" reloads the view from the workspace: the draft
            // is discarded rather than confirmed, and the owner of the host decides how.
            close();
            if (onCancel) onCancel();
            return;
        }
        if (dirty && !confirm('Discard your changes to this editor?')) return;
        close();
    });

    saveBtn.addEventListener('click', () => {
        const problems = (validate ? validate(draft) : []) || [];
        if (problems.length) { refresh(); return; }
        const error = onSave ? onSave(draft) : null;
        if (error) {
            banner.style.display = 'block';
            banner.className = 'editor-banner bad';
            banner.textContent = `⚠️ ${error}`;
            return;
        }
        dirty = false;
        close();
        // An inline editor stays in its view: the host re-mounts it against the saved state, so
        // the panel never shows a stale draft after a save.
        if (inline && onSaved) onSaved();
    });

    // Any input inside the body marks the draft dirty and re-renders so banners stay live.
    body.addEventListener('input', () => { dirty = true; });
    body.addEventListener('change', () => { dirty = true; });

    if (inline) {
        mountHost.innerHTML = '';
        mountHost.appendChild(root);
        INLINE_IDS.add(id);
    } else {
        document.addEventListener('keydown', onKey);
        document.body.appendChild(overlay);
        openCount++;
    }
    refresh();
    // `body` and `overlay` are returned so an editor can attach DELEGATED listeners once:
    // refresh() replaces body.innerHTML, so per-element handlers would silently vanish.
    return { close, refresh, body, overlay, get dirty() { return dirty; } };
}

// Time inputs: a planner types 08:30, not 510. Kept next to the slot grid so the two
// conversions live together.
export function timeInput(value, attrs = '') {
    const minutes = Number(value);
    const text = Number.isFinite(minutes)
        ? `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(Math.round(minutes % 60)).padStart(2, '0')}`
        : '';
    return `<input type="time" step="900" value="${text}" ${attrs}>`;
}

// A one-line strip of the day showing where the share sits, so a planner can see a peak
// without reading eight numbers. Widths are percentages of 24h.
export function dayStrip(slots, { fromSlot = 0, toSlot = 96 } = {}) {
    const max = slots.reduce((m, v) => Math.max(m, v), 0);
    const cells = [];
    for (let s = fromSlot; s < toSlot; s++) {
        const v = slots[s] || 0;
        const height = max > 0 ? Math.round((v / max) * 100) : 0;
        const hour = Math.floor((s * 15) / 60);
        cells.push(`<div class="day-strip-cell" data-slot="${s}" title="${String(Math.floor(hour)).padStart(2, '0')}:${String((s * 15) % 60).padStart(2, '0')}" style="height:${height}%"></div>`);
    }
    return `<div class="day-strip">${cells.join('')}</div>`;
}

export function errorList(errors) {
    const list = Array.isArray(errors) ? errors.filter(Boolean) : [];
    return list.map(e => `⚠️ ${escapeHtml(e)}`).join('<br>');
}
