// metroView.js — SVG renderer for the octilinear Metro view.
// Uses the same visual tokens as the rest of the app: system font stack,
// route colors from the workspace, white stop circles, #212529 text, light
// borders and hover/click info. No external library.

const SVG_NS = 'http://www.w3.org/2000/svg';

function escapeText(v) {
  return v === undefined || v === null ? '' : String(v);
}

function colorOf(c) {
  const s = escapeText(c || '#0d6efd').trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(s)) return s;
  if (/^[0-9a-fA-F]{6}$/.test(s)) return '#' + s;
  return '#0d6efd';
}

function routeLabelsFromGeojson(geojson) {
  const map = new Map();
  for (const f of (geojson && geojson.features) || []) {
    if (!f || !f.geometry || f.geometry.type !== 'LineString') continue;
    for (const line of (f.properties && f.properties.lines) || []) {
      if (!map.has(line.id)) map.set(line.id, { id: line.id, label: line.label || line.id, color: colorOf(line.color) });
    }
  }
  return map;
}

function stopRouteLabels(geojson, stopId) {
  const refs = new Set();
  for (const f of (geojson && geojson.features) || []) {
    if (!f || !f.geometry || f.geometry.type !== 'LineString') continue;
    const p = f.properties || {};
    if (p.from !== stopId && p.to !== stopId) continue;
    for (const l of p.lines || []) refs.add(`${l.label || l.id}`);
  }
  return [...refs];
}

/** Render a canonical/LOOM GeoJSON FeatureCollection into the Metro container. Returns { svg, projection, cleanup } or null when there is no data. */
export function renderMetro(container, geojson, options = {}) {
  if (!container) return null;
  container.innerHTML = '';
  const features = (geojson && geojson.features) || [];
  const points = features.filter((f) => f && f.geometry && f.geometry.type === 'Point');
  const edges = features.filter((f) => f && f.geometry && f.geometry.type === 'LineString');
  if (points.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'metro-empty';
    empty.textContent = 'No stops in visible routes. Add stops or show routes to draw the Metro view.';
    container.appendChild(empty);
    return null;
  }

  const width = Math.max(320, container.clientWidth || options.width || 960);
  const height = Math.max(240, container.clientHeight || options.height || 640);
  const padding = 80;

  let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
  const extend = (lon, lat) => {
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  };
  for (const p of points) extend(p.geometry.coordinates[0], p.geometry.coordinates[1]);
  for (const e of edges) for (const c of e.geometry.coordinates || []) extend(c[0], c[1]);

  const meanLat = (minLat + maxLat) / 2;
  const kx = Math.max(1e-6, Math.cos(meanLat * Math.PI / 180));
  const spanX = Math.max(1e-9, (maxLon - minLon) * kx);
  const spanY = Math.max(1e-9, (maxLat - minLat));
  const scale = Math.min((width - 2 * padding) / spanX, (height - 2 * padding) / spanY);
  const cx = ((minLon + maxLon) / 2) * kx;
  const cy = (minLat + maxLat) / 2;
  const project = (lon, lat) => ({
    x: width / 2 + (lon * kx - cx) * scale,
    y: height / 2 - (lat - cy) * scale,
  });

  const root = document.createElement('div');
  root.className = 'metro-svg-wrap';
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Octilinear Metro network map');
  svg.classList.add('metro-svg');
  root.appendChild(svg);

  const tooltip = options.tooltip || document.createElement('div');
  tooltip.className = 'metro-tooltip';
  tooltip.hidden = true;
  root.appendChild(tooltip);

  let pinned = false;
  const showTip = (html, evt) => {
    tooltip.innerHTML = html;
    tooltip.hidden = false;
    const rect = container.getBoundingClientRect();
    const x = evt ? evt.clientX - rect.left : 16;
    const y = evt ? evt.clientY - rect.top : 16;
    const tw = tooltip.offsetWidth || 200;
    const th = tooltip.offsetHeight || 60;
    tooltip.style.left = Math.max(8, Math.min(rect.width - tw - 8, x + 12)) + 'px';
    tooltip.style.top = Math.max(8, Math.min(rect.height - th - 8, y + 12)) + 'px';
  };
  const hideTip = () => {
    if (!tooltip.dataset.pinned) tooltip.hidden = true;
  };

  // Route layer
  const edgeLayer = document.createElementNS(SVG_NS, 'g');
  edgeLayer.setAttribute('class', 'metro-edges');
  svg.appendChild(edgeLayer);

  const routeColor = new Map();
  for (const line of routeLabelsFromGeojson(geojson).values()) routeColor.set(line.id, line.color);

  for (const edge of edges) {
    const p = edge.properties || {};
    const lines = Array.isArray(p.lines) && p.lines.length ? p.lines : [{ id: 'default', label: '', color: '#0d6efd' }];
    const coords = (edge.geometry.coordinates || []).map((c) => project(c[0], c[1]));
    if (coords.length < 2) continue;
    const n = lines.length;
    const lineSpacing = Number.isFinite(Number(options.lineSpacing)) ? Number(options.lineSpacing) : 100;
    for (let i = 0; i < n; i++) {
      const line = lines[i];
      const offset = (i - (n - 1) / 2) * lineSpacing;
      // Offset each vertex perpendicular to the segment direction.
      const offsetCoords = coords.map((pt, idx) => {
        const a = coords[Math.max(0, idx - 1)];
        const b = coords[Math.min(coords.length - 1, idx + 1)];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len = Math.hypot(dx, dy) || 1;
        return { x: pt.x + (-dy / len) * offset, y: pt.y + (dx / len) * offset };
      });
      const poly = document.createElementNS(SVG_NS, 'polyline');
      poly.setAttribute('points', offsetCoords.map((pt) => `${pt.x.toFixed(2)},${pt.y.toFixed(2)}`).join(' '));
      poly.setAttribute('fill', 'none');
      poly.setAttribute('stroke', colorOf(line.color));
      poly.setAttribute('stroke-width', String(options.activeRouteId && line.id === options.activeRouteId ? 7 : 4));
      poly.setAttribute('stroke-linecap', 'round');
      poly.setAttribute('stroke-linejoin', 'round');
      poly.setAttribute('stroke-opacity', '0.92');
      poly.classList.add('metro-edge');
      poly.dataset.routeId = line.id || '';
      poly.dataset.from = p.from || '';
      poly.dataset.to = p.to || '';
      const fromName = stopLabel(points, p.from);
      const toName = stopLabel(points, p.to);
      const routeText = line.label || line.id || 'Route';
      const html = `<div class="metro-tip-title"><span class="metro-tip-swatch" style="background:${colorOf(line.color)}"></span>${escapeText(routeText)}</div><div class="metro-tip-line">${escapeText(fromName)} → ${escapeText(toName)}</div>`;
      poly.addEventListener('mouseenter', (evt) => {
        tooltip.dataset.pinned = '';
        showTip(html, evt);
      });
      poly.addEventListener('mousemove', (evt) => { if (tooltip.dataset.pinned !== '1') showTip(html, evt); });
      poly.addEventListener('mouseleave', hideTip);
      poly.addEventListener('click', (evt) => {
        evt.stopPropagation();
        pinned = true;
        tooltip.dataset.pinned = '1';
        showTip(html, evt);
        if (typeof options.onRouteClick === 'function') options.onRouteClick(line.id);
      });
      edgeLayer.appendChild(poly);
    }
  }

  // Station + label layer
  const stationLayer = document.createElementNS(SVG_NS, 'g');
  stationLayer.setAttribute('class', 'metro-stations');
  svg.appendChild(stationLayer);
  const labelLayer = document.createElementNS(SVG_NS, 'g');
  labelLayer.setAttribute('class', 'metro-labels');
  svg.appendChild(labelLayer);

  const sortedPoints = [...points].sort((a, b) => {
    const pa = a.properties || {};
    const pb = b.properties || {};
    return String(pa.station_label || '').localeCompare(String(pb.station_label || ''));
  });

  for (const pt of sortedPoints) {
    const p = pt.properties || {};
    const id = String(p.station_id || p.id || '');
    const coord = project(pt.geometry.coordinates[0], pt.geometry.coordinates[1]);
    const waypoint = !!p.waypoint;
    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('cx', coord.x.toFixed(2));
    circle.setAttribute('cy', coord.y.toFixed(2));
    circle.setAttribute('r', waypoint ? '2.6' : '5.2');
    circle.setAttribute('fill', waypoint ? '#495057' : '#ffffff');
    circle.setAttribute('stroke', waypoint ? '#495057' : '#212529');
    circle.setAttribute('stroke-width', waypoint ? '1' : '2.2');
    circle.classList.add('metro-stop');
    if (p.bidirectional) circle.classList.add('is-bidirectional');
    circle.dataset.stopId = id;
    const name = p.station_label || p.label || (waypoint ? '' : id);
    const routeTexts = stopRouteLabels(geojson, id);
    const members = Array.isArray(p.members) ? p.members : [];
    const html = `<div class="metro-tip-title">${escapeText(waypoint ? 'Waypoint' : name || 'Stop')}</div>` +
      (routeTexts.length ? `<div class="metro-tip-line">Routes: ${escapeText(routeTexts.join(', '))}</div>` : '') +
      (members.length > 1 ? `<div class="metro-tip-line">Merged stops: ${members.length}</div>` : '') +
      (p.bidirectional ? '<div class="metro-tip-line">Bidirectional</div>' : '');
    circle.addEventListener('mouseenter', (evt) => { if (!pinned) { tooltip.dataset.pinned = ''; showTip(html, evt); } });
    circle.addEventListener('mousemove', (evt) => { if (tooltip.dataset.pinned !== '1') showTip(html, evt); });
    circle.addEventListener('mouseleave', hideTip);
    circle.addEventListener('click', (evt) => {
      evt.stopPropagation();
      pinned = true;
      tooltip.dataset.pinned = '1';
      showTip(html, evt);
      if (typeof options.onStopClick === 'function') options.onStopClick({ id, properties: p });
    });
    stationLayer.appendChild(circle);

    if (!waypoint && name) {
      const text = document.createElementNS(SVG_NS, 'text');
      text.setAttribute('x', (coord.x + 9).toFixed(2));
      text.setAttribute('y', (coord.y + 4).toFixed(2));
      text.setAttribute('class', 'metro-label');
      text.textContent = name;
      labelLayer.appendChild(text);
    }
  }

  svg.addEventListener('click', () => {
    pinned = false;
    delete tooltip.dataset.pinned;
    tooltip.hidden = true;
    if (typeof options.onBackgroundClick === 'function') options.onBackgroundClick();
  });

  container.appendChild(root);
  return { root, svg, tooltip, width, height };
}

function stopLabel(points, id) {
  const pt = points.find((f) => String((f.properties || {}).station_id || (f.properties || {}).id || '') === String(id || ''));
  if (!pt) return id || '';
  const p = pt.properties || {};
  return p.station_label || p.label || id || '';
}