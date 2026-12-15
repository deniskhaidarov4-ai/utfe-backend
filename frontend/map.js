// map.js — public map façade (C1).
//
// Rendering lives in mapLayers.js, inspector popups in mapInspector.js, and
// map click handling in mapInteraction.js. Existing consumers keep importing
// from map.js, so the split does not spread through the app.

export { map } from './leaflet.js';
export {
    globalMarkerLayer,
    catchmentLayer,
    popupCatchmentLayer,
    waypointIcon,
    buildUsedStopIdSet,
    initLayerGroups,
    updateAllLayerVisibilities,
    drawActiveGridLayer,
    drawAllRoutes
} from './mapLayers.js';
export { openGridInspector, openDemandZoneInspector } from './mapInspector.js';

// Register the map click handler exactly once.
import './mapInteraction.js';
