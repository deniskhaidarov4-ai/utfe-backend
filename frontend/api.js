import { state, POI_CATEGORIES } from './state.js';
import { getDistance } from './geo.js';
import { getRawJSONPopulation } from './grid.js';
import { getBaselineData, getEffectivePopulation } from './baseline.js';
import { fetchOverpassBatch } from './overpass.js';

export function getSegmentGeometry(prevId, nextId) {
    const key = `${prevId}||${nextId}`;
    if (state.segmentOverrides && state.segmentOverrides[key]) {
        return state.segmentOverrides[key].path;
    }
    if (state.segmentCache && state.segmentCache[key]) {
        return state.segmentCache[key];
    }
    return null;
}

function hash01(lat, lon) {
    const s = Math.sin(lat * 12.9898 + lon * 78.233) * 43758.5453;
    return Math.abs(s - Math.floor(s));
}

function estimatePopulation(lat, lon) {
    const d = getDistance(lat, lon, 54.735, 55.958);
    const base = d < 2 ? 1200 : d < 5 ? 800 : d < 10 ? 400 : 100;
    return Math.max(50, base + Math.floor(hash01(lat, lon) * 200) - 100);
}

// v2.3.11.1 (A13): Multi-label classification — mirrors classify_poi in
// generate_osm_baseline.py (Python has authority). Previously this was an
// else-if chain (single-label), which produced discontinuous attraction
// mass at the bbox boundary between baseline-processed and Overpass-fallback
// stops. Now an element contributes to ALL matching categories, matching
// the Python pipeline.
function parseStopOSMData(osmElements) {
    if (!osmElements) {
        return { poisSource: 'estimate', residentialRatio: null };
    }
    let totalBuildings = 0;
    let residentialBuildings = 0;
    const rawPois = { office: 0, retail: 0, factory: 0, health: 0, edu: 0, park: 0, culture: 0, transport: 0 };

    osmElements.forEach(el => {
        const tags = el.tags || {};

        // Residential building counting (matches Python RESIDENTIAL_TAGS handling)
        if (tags.building) {
            totalBuildings++;
            if (['residential', 'apartments', 'house', 'dormitory'].includes(tags.building)) {
                residentialBuildings++;
            }
        }

        // Multi-label classification (Python: generate_osm_baseline.py → classify_poi)
        const amenity = tags.amenity;
        const shop = tags.shop;
        const office = tags.office;
        const tourism = tags.tourism;
        const leisure = tags.leisure;
        const landuse = tags.landuse;
        const man_made = tags.man_made;
        const aeroway = tags.aeroway;
        const healthcare = tags.healthcare;
        const building = tags.building;

        const categories = new Set();

        if (amenity === 'university' || amenity === 'college') categories.add('edu');
        if (amenity === 'hospital' || amenity === 'clinic' || amenity === 'doctors' || amenity === 'dentist' || healthcare) categories.add('health');
        if (shop || amenity === 'restaurant' || amenity === 'cafe' || amenity === 'bar' || amenity === 'fast_food' || amenity === 'marketplace' || amenity === 'pharmacy') categories.add('retail');
        if (office || amenity === 'bank' || amenity === 'post_office' || amenity === 'company' || amenity === 'government') categories.add('office');
        if (man_made === 'works' || landuse === 'industrial' || building === 'industrial') categories.add('factory');
        if (leisure === 'park' || leisure === 'garden' || leisure === 'playground' || landuse === 'recreation_ground') categories.add('park');
        if (amenity === 'theatre' || amenity === 'cinema' || amenity === 'stadium' || amenity === 'place_of_worship' || amenity === 'library' || leisure === 'sports_centre' || tourism === 'museum') categories.add('culture');
        if (amenity === 'bus_station' || aeroway === 'terminal' || building === 'train_station') categories.add('transport');

        for (const cat of categories) rawPois[cat]++;
    });

    let residentialRatio = null;
    if (totalBuildings > 0) residentialRatio = residentialBuildings / totalBuildings;
    return { rawPois, poisSource: 'osm', residentialRatio };
}

export async function fetchStopDataBatch(stops, onProgress, onResult, abortSignal) {
    const outsideBboxIndices = [];
    const results = new Array(stops.length).fill(null);

    for (let i = 0; i < stops.length; i++) {
        const s = stops[i];
        const bl = getBaselineData(s.lat, s.lon);
        if (bl) {
            const result = {
                rawPopulation: bl.rawPopulation,
                population: bl.effectivePopulation,
                populationSource: 'json',
                populationSourceReason: null,
                poisSource: 'baseline',
                residentialRatio: bl.residentialRatio
            };
            for (const cat of POI_CATEGORIES) {
                result['pois_' + cat] = bl['pois_' + cat];
                result['pois_attraction_' + cat] = bl['pois_attraction_' + cat];
            }
            results[i] = result;
            if (onResult) onResult(i, result);
        } else {
            outsideBboxIndices.push(i);
        }
    }

    if (outsideBboxIndices.length === 0) return results;

    const outsideStops = outsideBboxIndices.map(i => stops[i]);
    const osmDataList = await fetchOverpassBatch(outsideStops, onProgress, abortSignal);

    for (let k = 0; k < outsideBboxIndices.length; k++) {
        const i = outsideBboxIndices[k];
        const s = stops[i];
        const hadOsm = osmDataList[k] !== null;

        // v2.3.11.1 (A7): use `continue` rather than `break` so cached
        // Overpass results for later stops are still applied. Previously
        // an abort silently discarded every stop after the first uncached
        // one, even if those stops had already been returned by
        // fetchOverpassBatch from its cache.
        if (abortSignal?.aborted && !hadOsm) continue;

        let rawPopulation = getRawJSONPopulation(s.lat, s.lon);
        let populationSource = 'json';
        if (rawPopulation === null) {
            rawPopulation = estimatePopulation(s.lat, s.lon);
            populationSource = 'estimate';
        }

        const osmData = osmDataList[k];
        let parsed = parseStopOSMData(osmData?.elements);

        let population = rawPopulation;
        let residentialRatio = parsed.residentialRatio;
        if (residentialRatio !== null && populationSource === 'json') {
            population = Math.floor(population * residentialRatio);
        }

        const result = {
            rawPopulation,
            population,
            populationSource,
            populationSourceReason: null,
            poisSource: parsed.poisSource || 'estimate',
            residentialRatio
        };
        
        for (const cat of POI_CATEGORIES) {
            const raw = parsed.rawPois ? (parsed.rawPois[cat] || 0) : 0;
            result['pois_' + cat] = raw;
            // Attraction for Overpass uses raw * weight (no ghost-pop distribution —
            // ghost pop is a baseline-only concept; documented in handoff as known
            // asymmetry for out-of-bbox stops. Not a bug for 2.3.11.1 scope.)
            result['pois_attraction_' + cat] = raw * (state.weights[cat] || 0);
        }

        results[i] = result;
        if (onResult) onResult(i, result);
    }

    return results;
}

export async function fetchStopData(lat, lon) {
    let result = null;
    await fetchStopDataBatch([{ lat, lon }], null, (idx, r) => { result = r; }, null);
    return result;
}

export async function fetchRoadPath(s1, s2) {
    const url = `https://router.project-osrm.org/route/v1/driving/${s1.lon},${s1.lat};${s2.lon},${s2.lat}?overview=full&geometries=geojson`;
    try {
        const response = await fetch(url);
        const data = await response.json();
        if (data.routes && data.routes.length > 0) {
            return data.routes[0].geometry.coordinates.map(coord => [coord[1], coord[0]]);
        }
    } catch (e) { }
    return null;
}