// leaflet.js — v2.3.6: shared Leaflet map instance. Extracted from map.js so
// overlays.js can reference it without importing map.js (which would create
// a cycle when map.js imports overlays.js).
// Requires the global L (loaded by index.html via CDN).

export const map = L.map('map').setView([54.735, 55.958], 12);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OpenStreetMap contributors' }).addTo(map);