// workspaceCodec.js — storage envelope for a workspace payload.
//
// Why this exists (2.3.13): a workspace is one Firestore document, capped at
// 1 MiB. The 1,400-stop export is 3.08 MiB as JSON, so it cannot be stored
// directly. Measured on the real polyline geometry of that export, gzip is
// 8.1x smaller: 3,229,143 B -> 398,273 B -> 531,032 B as base64, which is
// 50.6% of the 1 MiB limit. That is enough headroom, and unlike sharding it
// needs no new Firestore path, no rules change, and keeps every save atomic
// in one document.
//
// Envelope (stored in the existing `data` string field):
//
//   {"schemaVersion":5,"encoding":"gzip+base64",
//    "sha256":"…","payload":"H4sI…"}
//
// Anything without `encoding` is a legacy plain-JSON payload and decodes to
// itself, so no existing workspace loses the ability to load. `sha256` is the
// digest of the exact JSON string before compression; decode recomputes it and
// refuses a mismatch, which is the round-trip gate made operational rather
// than a test-only claim.
//
// Browser support: CompressionStream('gzip') / DecompressionStream('gzip').
// If a browser lacks them, encode falls back to encoding:'identity' (still
// loadable, but large workspaces will hit the Firestore limit) and decode
// still handles gzip envelopes only if the API exists.

export const WORKSPACE_ENCODING = 'gzip+base64';
export const IDENTITY_ENCODING = 'identity';

// 2.3.13.1: a workspace can also be split across `workspaces/{id}/chunks/{seq}`.
// The manifest lives on the workspace document and is the only thing that says
// how many parts there are, so a reader never has to guess.
export const CHUNKED_ENCODING = 'gzip+base64+chunks';

// Base64 characters per chunk. 600,000 chars is a ~450 KB binary part; the
// manifest adds ~200 B. Kept well under 1 MiB so Firestore's own overhead and
// the surrounding fields cannot tip a chunk over the cap.
export const DEFAULT_CHUNK_CHARS = 600000;

// Same number in KB, for the meter's tooltip. Kept derived so the two cannot drift.
export const FIRESTORE_CHUNK_KB = Math.round(DEFAULT_CHUNK_CHARS / 1024);

// Shard above this. 700 KB is ~67% of the document cap: below it a single
// document is simpler, atomic and one read. Measured capacity for a single
// document is ~2,550 stops, so this trips at ~1,750 stops.
export const SHARD_THRESHOLD_BYTES = 700000;

// Firestore's hard per-document cap. Keep a margin: the document also carries
// ownerId/editors, and Firestore counts field names and its own overhead.
export const FIRESTORE_DOC_LIMIT = 1048576;
export const FIRESTORE_SAFE_BYTES = 900000;

const hasCompression = typeof CompressionStream !== 'undefined';
const hasDecompression = typeof DecompressionStream !== 'undefined';

export function utf8Bytes(str) {
    return new TextEncoder().encode(str);
}

export function byteLength(str) {
    return utf8Bytes(str).length;
}

function toBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}

function fromBase64(str) {
    const binary = atob(str);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

async function gzip(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gunzip(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function sha256Hex(str) {
    if (!globalThis.crypto?.subtle) return null;
    const digest = await crypto.subtle.digest('SHA-256', utf8Bytes(str));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

// Cheap shape test used by callers that only want to know whether a stored
// string is an envelope. Never throws.
export function isWorkspaceEnvelope(raw) {
    if (typeof raw !== 'string' || raw.charCodeAt(0) !== 123 /* { */) return false;
    try {
        const parsed = JSON.parse(raw);
        return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            && typeof parsed.encoding === 'string';
    } catch (e) {
        return false;
    }
}

/**
 * Encode an already-serialized payload into the stored envelope string.
 * Callers must JSON.stringify synchronously at save time (hard invariant 3);
 * this function only transforms that captured string.
 */
/**
 * Encode once, and decide how it will be stored.
 *
 * Returns one of two shapes, both carrying the same sha256 of the same payload:
 *
 *   { mode: 'single',  envelope, bytes }
 *   { mode: 'chunks',  envelope, manifest, parts, bytes }
 *
 * `envelope` is always the complete single-document string, so the localStorage
 * backup, the harness and the legacy read path keep working unchanged. `parts`
 * is that same base64 body sliced on 4-character boundaries, which is why
 * reassembly is a plain concatenation and no per-part framing is needed.
 *
 * Chunking only kicks in when the single envelope would not fit comfortably in
 * a Firestore document (SHARD_THRESHOLD_BYTES). Below that there is nothing to
 * gain: one document is atomic, one read, no new path.
 */
export async function encodeWorkspaceForStorage(payloadStr, schemaVersion, opts = {}) {
    const threshold = opts.shardThreshold ?? SHARD_THRESHOLD_BYTES;
    const chunkChars = Math.max(4, (opts.chunkChars ?? DEFAULT_CHUNK_CHARS) - (opts.chunkChars ?? DEFAULT_CHUNK_CHARS) % 4);
    const sha256 = await sha256Hex(payloadStr);
    const rawBytes = byteLength(payloadStr);

    if (!hasCompression) {
        console.warn('[workspaceCodec] CompressionStream unavailable — storing the payload uncompressed. Large workspaces may exceed the Firestore document limit.');
        const envelope = JSON.stringify({
            schemaVersion,
            encoding: IDENTITY_ENCODING,
            sha256,
            rawBytes,
            payload: payloadStr
        });
        return { mode: 'single', envelope, bytes: byteLength(envelope), sha256, rawBytes, compression: false };
    }

    const b64 = toBase64(await gzip(utf8Bytes(payloadStr)));
    const envelope = JSON.stringify({
        schemaVersion,
        encoding: WORKSPACE_ENCODING,
        sha256,
        rawBytes,
        payload: b64
    });
    const bytes = byteLength(envelope);
    if (bytes <= threshold) {
        return { mode: 'single', envelope, bytes, sha256, rawBytes, compression: true };
    }

    const parts = [];
    for (let i = 0, seq = 0; i < b64.length; i += chunkChars, seq++) {
        parts.push({ seq, part: b64.slice(i, i + chunkChars) });
    }
    const manifest = {
        schemaVersion,
        encoding: CHUNKED_ENCODING,
        sha256,
        rawBytes,
        totalChars: b64.length,
        chunkCount: parts.length,
        chunkChars
    };
    return {
        mode: 'chunks',
        envelope,
        manifest,
        parts,
        bytes: chunkedStoredBytes(manifest, parts),
        sha256,
        rawBytes,
        compression: true
    };
}

/**
 * What a save writes onto the workspace DOCUMENT.
 *
 * The payload (`data` or `manifest`) belongs to this save, but the rest of the
 * document — ownerId, editors, name and the roles `access` map — belongs to the
 * workspace, not to the caller. A scenario save knows only three of those fields
 * (scenarios.js workspaceMeta), and a whole-document setDoc there deleted the
 * roles map. So every backend sends this patch with MERGE semantics and removes
 * only the payload field the other shape leaves behind. A field no writer knows
 * is therefore kept instead of silently deleted.
 */
export function workspaceDocumentPatch(encoded, meta = {}) {
    const fields = { ...(meta && typeof meta === 'object' ? meta : {}) };
    if (encoded && encoded.mode === 'chunks') {
        fields.manifest = encoded.manifest;
        return { fields, deleteFields: ['data'], merge: true };
    }
    fields.data = encoded ? encoded.envelope : null;
    return { fields, deleteFields: ['manifest'], merge: true };
}

/** Bytes actually stored: the manifest document plus every chunk part. */
export function chunkedStoredBytes(manifest, parts) {
    return byteLength(JSON.stringify(manifest))
        + parts.reduce((n, p) => n + byteLength(p.part || ''), 0);
}

/** True if a Firestore workspace document holds a chunk manifest. */
export function isChunkedManifest(obj) {
    return !!obj && typeof obj === 'object' && obj.encoding === CHUNKED_ENCODING;
}

/**
 * Decode a chunked workspace: manifest + parts (any order, `seq` decides).
 *
 * Fails loudly on a missing part, a duplicate/extra sequence number, or a
 * sha256 mismatch, because silently hydrating a half-reassembled workspace is
 * how the next autosave overwrites the real one.
 */
export async function decodeChunkedWorkspace(manifest, parts) {
    if (!isChunkedManifest(manifest)) {
        throw new Error('Stored workspace is not a chunk manifest.');
    }
    const expected = Number(manifest.chunkCount);
    if (!Number.isInteger(expected) || expected < 1) {
        throw new Error('Chunk manifest has no usable chunkCount.');
    }
    const list = (parts || []).map(p => ({ seq: Number(p.seq), part: String(p.part ?? '') }));
    if (list.length !== expected) {
        throw new Error(`Workspace is missing chunks: manifest says ${expected}, found ${list.length}. Nothing was loaded.`);
    }
    list.sort((a, b) => a.seq - b.seq);
    for (let i = 0; i < list.length; i++) {
        if (list[i].seq !== i) throw new Error(`Workspace chunks are not contiguous: expected ${i}, got ${list[i].seq}. Nothing was loaded.`);
    }
    if (!hasDecompression) throw new Error('This browser cannot decompress a gzip workspace (DecompressionStream unavailable).');
    const payloadStr = new TextDecoder().decode(await gunzip(fromBase64(list.map(p => p.part).join(''))));
    if (manifest.sha256) {
        const actual = await sha256Hex(payloadStr);
        if (actual && actual !== manifest.sha256) {
            throw new Error('Workspace payload failed its integrity check (sha256 mismatch). Nothing was loaded.');
        }
    }
    const inner = JSON.parse(payloadStr);
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
        throw new Error('Workspace payload is not a JSON object.');
    }
    return inner;
}

/** Single-document envelope string (legacy callers, the local backup, tests). */
export async function encodeWorkspaceData(payloadStr, schemaVersion) {
    const result = await encodeWorkspaceForStorage(payloadStr, schemaVersion, { shardThreshold: Infinity });
    return result.envelope;
}

/**
 * Decode a stored `data` string into a parsed payload object.
 *
 * - envelope with encoding gzip+base64  -> verify hash, gunzip, parse
 * - envelope with encoding identity      -> verify hash, parse
 * - anything else (legacy plain JSON)    -> JSON.parse as before
 *
 * Throws on an envelope this build cannot read. That is deliberate: silently
 * treating an unreadable envelope as an empty workspace is how data gets
 * overwritten by the next autosave.
 */
export async function decodeWorkspaceData(raw) {
    if (typeof raw !== 'string') {
        if (raw && typeof raw === 'object') return raw;
        throw new Error('Workspace data is missing or not a string.');
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        throw new Error('Workspace data is not valid JSON: ' + e.message);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Workspace data is not a JSON object.');
    }
    const encoding = parsed.encoding;
    if (encoding === undefined) return parsed; // legacy plain payload

    let payloadStr;
    if (encoding === WORKSPACE_ENCODING) {
        if (!hasDecompression) throw new Error('This browser cannot decompress a gzip workspace (DecompressionStream unavailable).');
        if (typeof parsed.payload !== 'string') throw new Error('Workspace envelope has no payload.');
        payloadStr = new TextDecoder().decode(await gunzip(fromBase64(parsed.payload)));
    } else if (encoding === IDENTITY_ENCODING) {
        if (typeof parsed.payload !== 'string') throw new Error('Workspace envelope has no payload.');
        payloadStr = parsed.payload;
    } else {
        throw new Error(`Unknown workspace encoding "${encoding}" — this workspace was saved by a newer app version.`);
    }

    if (parsed.sha256) {
        const actual = await sha256Hex(payloadStr);
        if (actual && actual !== parsed.sha256) {
            throw new Error('Workspace payload failed its integrity check (sha256 mismatch). Nothing was loaded.');
        }
    }

    const inner = JSON.parse(payloadStr);
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
        throw new Error('Workspace payload is not a JSON object.');
    }
    return inner;
}

/**
 * Turn a byte count into what the sidebar shows.
 *
 * Two storage shapes, two meanings, and the meter must not confuse them
 * (2.3.13.2):
 *
 * - `mode: 'single'` (default): the whole workspace is ONE Firestore document,
 *   so the 1 MiB cap is a real wall. Below 700 KB it is not even close; past
 *   900 KB it is one bad edit away from failing.
 * - `mode: 'chunks'`: the cap applies PER DOCUMENT, not per workspace, so a
 *   large total is normal and nothing can "overflow". The bar then shows how
 *   full a typical chunk is, and the only warning left is load cost (every
 *   load reads 1 + N documents).
 *
 * Anything that reports "over the limit" while a save is actually succeeding
 * is worse than no meter at all, which is why this distinction lives here and
 * not in the paint code.
 *
 * Pure — no DOM. `storageMeter.js` renders the result.
 */
export function describeStorageUsage(bytes, opts = {}) {
    const safeBytes = Math.max(0, Math.round(bytes || 0));
    const mode = opts.mode === 'chunks' ? 'chunks' : 'single';
    const chunks = Math.max(0, Math.round(opts.chunks || 0));

    if (mode === 'chunks') {
        // Bar = how full a typical part is, not how close the total is to a cap
        // that no longer applies.
        const perChunk = chunks > 0 ? safeBytes / chunks : safeBytes;
        const percent = perChunk / FIRESTORE_DOC_LIMIT * 100;
        const level = chunks > 100 ? 'warn' : 'ok';
        const mb = safeBytes / 1048576;
        const label = `${mb < 10 ? mb.toFixed(1) : mb.toFixed(0)} MB · ${chunks} chunk${chunks === 1 ? '' : 's'}`;
        let detail = `${safeBytes.toLocaleString()} B across ${chunks + 1} documents (1 manifest + ${chunks} chunks of ~${FIRESTORE_CHUNK_KB} KB). `
            + `The 1 MiB cap applies per document, so there is no workspace size limit at this scale; each load reads ${chunks + 1}.`;
        if (level === 'warn') {
            detail += ` Past 100 chunks a load reads over a hundred documents — trim segmentCache before adding much more.`;
        }
        return {
            bytes: safeBytes, mode, chunks, percent, level, label, detail,
            remaining: chunks > 0 ? perChunk * chunks : 0
        };
    }

    const percent = safeBytes / FIRESTORE_DOC_LIMIT * 100;
    let level = 'ok';
    if (safeBytes >= FIRESTORE_DOC_LIMIT) level = 'over';
    else if (safeBytes > FIRESTORE_SAFE_BYTES) level = 'warn';

    const kb = safeBytes / 1024;
    const label = `${kb < 100 ? kb.toFixed(1) : kb.toFixed(0)} KB · ${percent.toFixed(0)}% of 1 MiB`;

    const remaining = FIRESTORE_DOC_LIMIT - safeBytes;
    let detail;
    if (level === 'over') {
        detail = `${safeBytes.toLocaleString()} B — ${(-remaining).toLocaleString()} B over the 1 MiB Firestore document limit. This workspace cannot be stored as one document; it will be split into chunks on the next save (over ${SHARD_THRESHOLD_BYTES.toLocaleString()} B).`;
    } else if (level === 'warn') {
        detail = `${safeBytes.toLocaleString()} B — ${remaining.toLocaleString()} B left before the 1 MiB Firestore document limit. At ${SHARD_THRESHOLD_BYTES.toLocaleString()} B the workspace is split into chunks instead, so this is a warning about the single-document path, not a hard stop.`;
    } else {
        detail = `${safeBytes.toLocaleString()} B of the 1 MiB Firestore document limit; ${remaining.toLocaleString()} B (${(100 - percent).toFixed(0)}%) left. Above ${SHARD_THRESHOLD_BYTES.toLocaleString()} B it is stored as chunks, so this is headroom on the one-document path, not a ceiling.`;
    }
    return { bytes: safeBytes, mode, chunks: 0, percent, level, label, detail, remaining };
}

// Diagnostics: what a stored envelope costs before it reaches Firestore.
export function describeWorkspaceEnvelope(envelopeStr) {
    const bytes = byteLength(envelopeStr);
    return {
        bytes,
        limit: FIRESTORE_DOC_LIMIT,
        fraction: bytes / FIRESTORE_DOC_LIMIT,
        safe: bytes <= FIRESTORE_SAFE_BYTES
    };
}

// Wave 13 history: entries live on the workspace document itself, beside the
// saved payload. A single retained envelope is capped at 150 KB when written,
// but 50 of them cannot live inside the same <=1 MiB document as the payload
// they snapshot — that total, not the entry count, is what can break a save.
// So the retained copies share a budget: oldest first loses its copy (the
// entry stays, restore just becomes unavailable for it, exactly like a
// chunked save's entry). The budget plus the 700 KB shard threshold stays
// under FIRESTORE_SAFE_BYTES with room for owner/editors/history metadata.
// Pure: entries are newest-first plain objects; envelopes are base64 strings,
// so string length is the stored byte cost.
export const HISTORY_ENVELOPE_BUDGET_CHARS = 200000;

export function trimHistoryEnvelopes(history) {
    if (!Array.isArray(history)) return history;
    let total = 0;
    for (const e of history) total += (e && typeof e.envelope === 'string') ? e.envelope.length : 0;
    for (let i = history.length - 1; i >= 0 && total > HISTORY_ENVELOPE_BUDGET_CHARS; i--) {
        const e = history[i];
        if (e && typeof e.envelope === 'string') {
            total -= e.envelope.length;
            e.envelope = null;
        }
    }
    return history;
}
