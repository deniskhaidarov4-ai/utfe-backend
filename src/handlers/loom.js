'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { tierConfig } = require('../tiers');

const ALLOWED_BASE_GRAPHS = new Set(['octilinear', 'ortholinear', 'orthoradial']);

// Helper: offset a polyline perpendicular to its direction by offsetMeters.
// Positive offset shifts right (when facing along the line), negative shifts left.
function offsetPolyline(coords, offsetMeters) {
  if (!Array.isArray(coords) || coords.length < 2 || !offsetMeters) {
    return Array.isArray(coords) ? coords.map((c) => [Number(c[0]), Number(c[1])]) : [];
  }
  const pts = coords.map((c) => [Number(c[0]), Number(c[1])]);
  const n = pts.length;

  // Segment normals (perpendicular to each segment)
  const segNormals = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = pts[i + 1][0] - pts[i][0];
    const dy = pts[i + 1][1] - pts[i][1];
    const len = Math.sqrt(dx * dx + dy * dy);
    if (len === 0) {
      segNormals.push([0, 0]);
    } else {
      segNormals.push([-dy / len, dx / len]);
    }
  }

  // Average normals at vertices for smooth offset
  const vertexNormals = [];
  for (let i = 0; i < n; i++) {
    let nx, ny;
    if (i === 0) {
      nx = segNormals[0][0];
      ny = segNormals[0][1];
    } else if (i === n - 1) {
      nx = segNormals[segNormals.length - 1][0];
      ny = segNormals[segNormals.length - 1][1];
    } else {
      nx = segNormals[i - 1][0] + segNormals[i][0];
      ny = segNormals[i - 1][1] + segNormals[i][1];
      const nlen = Math.sqrt(nx * nx + ny * ny);
      if (nlen > 0) {
        nx /= nlen;
        ny /= nlen;
      } else {
        nx = 0;
        ny = 0;
      }
    }
    vertexNormals.push([nx, ny]);
  }

  // Apply offset (convert meters to degrees)
  const result = [];
  for (let i = 0; i < n; i++) {
    const [lon, lat] = pts[i];
    const [nx, ny] = vertexNormals[i];
    const latRad = (lat * Math.PI) / 180;
    const metersPerDegLat = 111139;
    const metersPerDegLon = 111139 * Math.cos(latRad);
    const offsetDegLon = metersPerDegLon > 0 ? (offsetMeters * nx) / metersPerDegLon : 0;
    const offsetDegLat = (offsetMeters * ny) / metersPerDegLat;
    result.push([lon + offsetDegLon, lat + offsetDegLat]);
  }
  return result;
}

// Compute a line's "direction signature" for grouping branched lines
// that share a common prefix: hash of the first N coordinates.
function lineDirectionKey(coords, prefixCount = 3) {
  const limited = coords.slice(0, Math.min(prefixCount, coords.length));
  return JSON.stringify(limited);
}

function loomError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.status = extra.status || (code === 'TIMEOUT' ? 504 : 503);
  err.retryable = extra.retryable !== false;
  Object.assign(err, extra);
  return err;
}

class LoomHandler {
  constructor({ binDir = process.env.LOOM_BIN_DIR || '/opt/loom/bin', enabled = true } = {}) {
    this.name = 'loom';
    this.binDir = binDir;
    this.enabled = enabled;
    this.binaries = {
      topo: path.join(binDir, 'topo'),
      loom: path.join(binDir, 'loom'),
      octi: path.join(binDir, 'octi'),
    };
  }

  available() {
    if (!this.enabled) return false;
    return Object.values(this.binaries).every((p) => fs.existsSync(p));
  }

  info() {
    return { name: this.name, available: this.available(), binDir: this.binDir };
  }

  validate(geojson, tier) {
    if (!geojson || typeof geojson !== 'object' || geojson.type !== 'FeatureCollection' || !Array.isArray(geojson.features)) {
      const err = loomError('BAD_REQUEST', 'geojson must be a GeoJSON FeatureCollection', { status: 400, retryable: false });
      throw err;
    }
    const cfg = tierConfig(tier);
    let nodes = 0;
    let segments = 0;
    const nodeIds = new Set();
    for (const f of geojson.features) {
      if (!f || !f.geometry) continue;
      if (f.geometry.type === 'Point') {
        nodes += 1;
        const id = f.properties && (f.properties.id || f.properties.station_id);
        if (id) nodeIds.add(String(id));
      } else if (f.geometry.type === 'LineString') {
        segments += 1;
      }
    }
    if (nodes === 0) {
      throw loomError('BAD_REQUEST', 'GeoJSON has no Point features', { status: 400, retryable: false });
    }
    if (nodes > cfg.maxNodes || segments > cfg.maxSegments) {
      throw loomError('NETWORK_TOO_LARGE', `Network has ${nodes} nodes and ${segments} segments; this tier allows ${cfg.maxNodes}/${cfg.maxSegments}`, { status: 413 });
    }
    return { nodes, segments, nodeIds };
  }

  prepareInput(geojson) {
    // LOOM needs stable station_id on points and from/to + lines on edges.
    // The frontend adapter already sets these; direct API callers may not.
    const features = geojson.features.map((f) => {
      if (!f || !f.geometry) return f;
      if (f.geometry.type === 'Point') {
        const p = { ...(f.properties || {}) };
        const id = String(p.id || p.station_id || '');
        if (!id) throw loomError('BAD_REQUEST', 'Every Point needs properties.id or station_id', { status: 400, retryable: false });
        p.id = id;
        p.station_id = String(p.station_id || id);
        if (p.station_label === undefined || p.station_label === null) p.station_label = '';
        return { ...f, properties: p };
      }
      if (f.geometry.type === 'LineString') {
        const p = { ...(f.properties || {}) };
        if (!p.from || !p.to) {
          throw loomError('BAD_REQUEST', 'Every LineString needs properties.from and properties.to', { status: 400, retryable: false });
        }
        if (!Array.isArray(p.lines) || p.lines.length === 0) {
          p.lines = [{ id: 'default', label: '', color: '0d6efd' }];
        }
        p.lines = p.lines.map((l, i) => ({
          id: String(l.id ?? `line-${i}`),
          label: String(l.label ?? l.id ?? ''),
          color: String(l.color ?? '0d6efd').replace(/^#/, ''),
        }));
        const coords = (f.geometry.coordinates || []).map((c) => [Number(c[0]), Number(c[1])]);
        return { ...f, geometry: { ...f.geometry, coordinates: coords }, properties: p };
      }
      return f;
    });
    return { ...geojson, type: 'FeatureCollection', features };
  }

  octiArgs(tier, options = {}) {
    const cfg = tierConfig(tier);
    const args = [...cfg.octiArgs];
    if (options && typeof options.gridSize === 'string' && /^(\d+(\.\d+)?%?)$/.test(options.gridSize.trim())) {
      args.push('-g', options.gridSize.trim());
    }
    if (options && typeof options.baseGraph === 'string' && ALLOWED_BASE_GRAPHS.has(options.baseGraph)) {
      args.push('-b', options.baseGraph);
    }
    if (options && Number.isFinite(Number(options.maxGridDist)) && Number(options.maxGridDist) >= 1 && Number(options.maxGridDist) <= 10) {
      args.push('--max-grid-dist', String(Math.floor(Number(options.maxGridDist))));
    }
<<<<<<< HEAD
    // --geo-pen: keep lines close to their geographic course instead of
    // letting octi snap nearby parallel branches together.
    // Parse numeric strings; treat 0 as valid; reject out-of-range and invalid.
    if (options && options.geoPen !== undefined && options.geoPen !== null && options.geoPen !== '') {
      let g = Number(options.geoPen);
      if (typeof options.geoPen === 'string') {
        const n = Number(options.geoPen);
        if (Number.isFinite(n)) g = n;
      }
      if (Number.isFinite(g) && g >= 0 && g <= 100) {
        args.push('--geo-pen', String(g));
      }
    }
    return args;
  }

  topoArgs(options = {}) {
    const args = [];
    // -d / --max-aggr-dist: distance (m) below which parallel segments are
    // merged into one corridor. Lower it to keep nearby branches separate.
    // Parse numeric strings; treat 0 as valid; reject out-of-range and invalid.
    if (options && options.maxAggrDist !== undefined && options.maxAggrDist !== null && options.maxAggrDist !== '') {
      let d = Number(options.maxAggrDist);
      if (typeof options.maxAggrDist === 'string') {
        const n = Number(options.maxAggrDist);
        if (Number.isFinite(n)) d = n;
      }
      if (Number.isFinite(d) && d >= 0 && d <= 1000) {
        args.push('-d', String(d));
      }
=======
    if (options && Number.isFinite(Number(options.geoPen)) && options.geoPen >= 0 && options.geoPen <= 100) {
      args.push('--geo-pen', String(Math.round(Number(options.geoPen))));
>>>>>>> ed7a1f28aa34dfea6b81ec74106c811d80e65dae
    }
    return args;
  }

  async run(geojson, ctx) {
    if (!this.available()) {
      throw loomError('LOOM_UNAVAILABLE', 'LOOM binaries are not installed on this node');
    }
    const tier = ctx.tier;
    this.validate(geojson, tier);
    const input = this.prepareInput(geojson);
    const inputBuf = Buffer.from(JSON.stringify(input));
    const cfg = tierConfig(tier);
<<<<<<< HEAD
    // Read effective options: geojson.properties.options first, then top-level request options.
    const propsOpts = input.properties && input.properties.options ? input.properties.options : {};
    const topOpts = input.options || {};
    const options = { ...propsOpts, ...topOpts };
    const stages = [
      { name: 'topo', args: this.topoArgs(options) },
=======
    const options = input.properties && input.properties.options ? input.properties.options : {};
    // Build topo args: pass --max-aggr-dist when options.maxAggrDist is set (including explicit 0).
    const topoArgs = [];
    if (options && Number.isFinite(Number(options.maxAggrDist)) && options.maxAggrDist >= 0 && options.maxAggrDist <= 1000) {
      topoArgs.push('--max-aggr-dist', String(Math.floor(Number(options.maxAggrDist))));
    }
    const stages = [
      { name: 'topo', args: topoArgs },
>>>>>>> ed7a1f28aa34dfea6b81ec74106c811d80e65dae
      { name: 'loom', args: ['-m', 'comb-no-ilp', '--ilp-solver', 'glpk'] },
      { name: 'octi', args: this.octiArgs(tier, options) },
    ];

    const start = Date.now();
    let data = inputBuf;
    for (const stage of stages) {
      const remaining = Math.max(1000, cfg.timeoutMs - (Date.now() - start));
      if (ctx.signal && ctx.signal.aborted) throw loomError('TIMEOUT', 'Layout job aborted');
      data = await this.runStage(stage.name, stage.args, data, remaining, ctx);
    }

    let output;
    try {
      output = JSON.parse(data.toString('utf8'));
    } catch (e) {
      throw loomError('LOOM_BAD_OUTPUT', 'LOOM did not return valid JSON');
    }
    if (!output || output.type !== 'FeatureCollection' || !Array.isArray(output.features)) {
      throw loomError('LOOM_BAD_OUTPUT', 'LOOM output is not a GeoJSON FeatureCollection');
    }
    const stageNames = stages.map((s) => s.name);
    const result = this.reattach(input, output, tier, stageNames);
    return this.applyLateralOffset(result, options || {});
  }

  runStage(stage, args, inputBuf, timeoutMs, ctx) {
    return new Promise((resolve, reject) => {
      const bin = this.binaries[stage];
      let child;
      try {
        child = spawn(bin, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
            HOME: os.tmpdir(),
            LC_ALL: 'C',
            ...(process.env.LD_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH } : {}),
          },
          cwd: os.tmpdir(),
        });
      } catch (e) {
        reject(loomError('LOOM_SPAWN_FAILED', 'Cannot start LOOM stage ' + stage + ': ' + e.message));
        return;
      }
      if (ctx.setChild) ctx.setChild(child);

      let stdout = [];
      let stderr = '';
      let settled = false;
      let killedForTimeout = false;

      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve(result);
      };
      const onAbort = () => {
        try { child.kill('SIGKILL'); } catch (_) {}
        finish(loomError('TIMEOUT', 'LOOM stage ' + stage + ' aborted', { status: 504 }));
      };
      if (ctx.signal) {
        if (ctx.signal.aborted) { onAbort(); return; }
        ctx.signal.addEventListener('abort', onAbort, { once: true });
      }
      const timer = setTimeout(() => {
        killedForTimeout = true;
        try { child.kill('SIGKILL'); } catch (_) {}
        finish(loomError('TIMEOUT', 'LOOM stage ' + stage + ' timed out'));
      }, timeoutMs);

      child.stdout.on('data', (chunk) => stdout.push(chunk));
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
        if (stderr.length > 8192) stderr = stderr.slice(-8192);
      });
      child.on('error', (e) => {
        finish(loomError('LOOM_SPAWN_FAILED', 'LOOM stage ' + stage + ' failed to start: ' + e.message));
      });
      child.on('close', (code, signal) => {
        if (killedForTimeout) return;
        if (code === 0 && !signal) {
          finish(null, Buffer.concat(stdout));
        } else {
          const tail = stderr.trim().split('\n').slice(-6).join('\n');
          finish(loomError('LOOM_STAGE_FAILED', 'LOOM stage ' + stage + ' exited with ' + signal + ': ' + tail, {
            stage,
            exitCode: code,
            signal: signal || null,
            stderr: stderr.slice(-2048),
          }));
        }
      });

      // EPIPE is normal when the child exits early; the close handler reports it.
      child.stdin.on('error', (e) => {
        if (e && e.code === 'EPIPE') return;
      });
      try {
        child.stdin.end(inputBuf);
      } catch (e) {
        if (!e || e.code !== 'EPIPE') {
          try { child.kill('SIGKILL'); } catch (_) {}
          finish(loomError('LOOM_IO_FAILED', 'Cannot write to LOOM stage ' + stage + ': + e.message'));
        }
      }
    });
  }

  applyLateralOffset(output, options = {}) {
    const spacing = Number.isFinite(Number(options.lineSpacing)) ? Number(options.lineSpacing) : 100;
    if (spacing <= 0) return output;

    const lines = (output.features || []).filter((f) => f && f.geometry && f.geometry.type === 'LineString');

    // Group lines by direction key (shared prefix of first N coordinates).
    // This handles branched lines that share a common prefix, not just
    // identical full geometry.
    const groups = new Map();
    for (const line of lines) {
      const coords = line.geometry.coordinates;
      const directionKey = lineDirectionKey(coords);
      if (!groups.has(directionKey)) groups.set(directionKey, []);
      groups.get(directionKey).push(line);
    }

    for (const group of groups.values()) {
      if (group.length <= 1) continue;

      // Sort by first line id for consistent offset direction
      group.sort((a, b) => {
        const aId = (a.properties && a.properties.lines && a.properties.lines[0] && a.properties.lines[0].id) || '';
        const bId = (b.properties && b.properties.lines && b.properties.lines[0] && b.properties.lines[0].id) || '';
        return String(aId).localeCompare(String(bId));
      });

      // Find common prefix length across all lines in the group
      let commonPrefixLen = 0;
      const minLen = Math.min(...group.map((l) => l.geometry.coordinates.length));
      for (let i = 0; i < minLen; i++) {
        const ref = JSON.stringify(group[0].geometry.coordinates[i]);
        if (group.every((l) => JSON.stringify(l.geometry.coordinates[i]) === ref)) {
          commonPrefixLen = i + 1;
        } else {
          break;
        }
      }

      const n = group.length;
      for (let i = 0; i < n; i++) {
        const offset = (i - (n - 1) / 2) * spacing;
        const coords = group[i].geometry.coordinates;
        const result = coords.map((c) => [Number(c[0]), Number(c[1])]);

        if (commonPrefixLen >= 2) {
          // Offset only the common prefix portion
          const prefixCoords = coords.slice(0, commonPrefixLen);
          const offsetPrefix = offsetPolyline(prefixCoords, offset);
          for (let j = 0; j < commonPrefixLen; j++) {
            result[j] = offsetPrefix[j];
          }
        } else {
          // No shared prefix beyond first point - offset whole line
          const offsetCoords = offsetPolyline(coords, offset);
          for (let j = 0; j < coords.length; j++) {
            result[j] = offsetCoords[j];
          }
        }

        group[i].geometry = {
          ...group[i].geometry,
          coordinates: result,
        };
      }
    }

    return output;
  }

  reattach(input, output, tier, stages) {
    const metaById = new Map();
    for (const f of input.features) {
      if (f && f.geometry && f.geometry.type === 'Point') {
        const p = f.properties || {};
        const key = String(p.station_id || p.id || '');
        if (key) metaById.set(key, p);
      }
    }
    // Map LOOM's unstable internal pointer ids to canonical station ids.
    const pointerToCanonical = new Map();
    const features = [];
    for (const f of output.features) {
      if (!f || !f.geometry) continue;
      if (f.geometry.type === 'Point') {
        const p = f.properties || {};
        const canonical = String(p.station_id || '');
        if (p.id !== undefined) pointerToCanonical.set(String(p.id), canonical);
        const original = metaById.get(canonical) || {};
        const merged = {
          ...original,
          ...p,
          // Application identity and labels come from the canonical input.
          id: canonical || String(original.id || p.id || ''),
          station_id: canonical || String(original.station_id || original.id || ''),
          station_label: original.station_label !== undefined ? original.station_label : (p.station_label || ''),
          restored: true,
        };
        // Keep custom metadata that survived, restore anything LOOM dropped.
        for (const k of Object.keys(p)) {
          if (!(k in original)) merged[k] = p[k];
        }
        features.push({ ...f, properties: merged });
      } else if (f.geometry.type === 'LineString') {
        const p = f.properties || {};
        features.push({
          ...f,
          properties: {
            ...p,
            from: pointerToCanonical.get(String(p.from)) || p.from,
            to: pointerToCanonical.get(String(p.to)) || p.to,
            lines: Array.isArray(p.lines) ? p.lines : [],
          },
        });
      } else {
        features.push(f);
      }
    }
    const outProps = {
      ...(input.properties || {}),
      ...(output.properties || {}),
      engine: 'loom',
      stage: Array.isArray(stages) && stages.length ? stages : ['topo', 'loom', 'octi'],
    };
    return { type: 'FeatureCollection', properties: outProps, features };
  }
}

module.exports = { LoomHandler, offsetPolyline, applyLateralOffset: (output, options) => new LoomHandler({ enabled: false }).applyLateralOffset(output, options) };