/* A stand-in for the Google Maps JavaScript API, used only by tests/smoke.cjs, so the checks never load a real
   map (each real map load is billed). Every google.maps.X is a class whose objects accept any method call and
   return another stand-in; numbers read from them are 0. It draws nothing: the checks look at the page's own
   buttons, lists and messages, not at the map. Calls window.initMap like the real script does. */
(function () {
  'use strict';
  const calls = (window.__mapsCalls = []);
  const handler = {
    get(t, k) {
      if (k === Symbol.toPrimitive) return () => 0;
      if (k === 'then') return undefined; // not a promise
      if (k === 'toJSON') return () => null;
      if (k === 'length') return 0;
      if (k === Symbol.iterator) return function* () {};
      if (k in t) return t[k];
      return make(String(k));
    },
    set(t, k, v) { t[k] = v; return true; },
    apply(t, self, args) { calls.push(t.__n); return make(t.__n + '()'); },
    construct(t, args) { calls.push('new ' + t.__n); const o = make(t.__n + '#'); o.__args = args; return o; }
  };
  function make(n) {
    const f = function () {};
    f.__n = n;
    return new Proxy(f, handler);
  }
  // The few that the page reads real values from
  class LatLng {
    constructor(a, b) { if (a && typeof a === 'object') { this._a = +a.lat; this._b = +a.lng; } else { this._a = +a || 0; this._b = +b || 0; } }
    lat() { return this._a; } lng() { return this._b; }
    toJSON() { return { lat: this._a, lng: this._b }; }
    equals(o) { return !!o && o.lat() === this._a && o.lng() === this._b; }
  }
  class LatLngBounds {
    constructor() { this.pts = []; }
    extend(p) { this.pts.push(p && typeof p.lat === 'function' ? p : new LatLng(p)); return this; }
    isEmpty() { return !this.pts.length; }
    getCenter() { const n = this.pts.length || 1; return new LatLng(this.pts.reduce((s, p) => s + p.lat(), 0) / n, this.pts.reduce((s, p) => s + p.lng(), 0) / n); }
    getNorthEast() { return this.getCenter(); } getSouthWest() { return this.getCenter(); }
    contains() { return true; } union() { return this; }
  }
  class MVCObject { set(k, v) { this[k] = v; } get(k) { return this[k]; } addListener() { return { remove() {} }; } bindTo() {} notify() {} setValues() {} }
  class OverlayView extends MVCObject {
    setMap(m) { this.map = m; if (m && this.onAdd) { try { this.onAdd(); } catch (e) { /* drawn nothing */ } } }
    getMap() { return this.map; } getPanes() { const d = () => document.createElement('div'); return { overlayLayer: d(), overlayMouseTarget: d(), floatPane: d(), markerLayer: d(), overlayImage: d() }; }
    getProjection() { return { fromLatLngToDivPixel: () => ({ x: 0, y: 0 }), fromLatLngToContainerPixel: () => ({ x: 0, y: 0 }), fromContainerPixelToLatLng: () => new LatLng(0, 0), fromDivPixelToLatLng: () => new LatLng(0, 0) }; }
  }
  OverlayView.preventMapHitsAndPanesFrom = () => {};
  OverlayView.preventMapHitsFrom = () => {};
  const base = {
    LatLng, LatLngBounds, MVCObject, OverlayView,
    event: { addListener: (o, ev, fn) => { (window.__mapsListeners = window.__mapsListeners || []).push({ o, ev, fn }); return { remove() {} }; }, addListenerOnce: () => ({ remove() {} }), addDomListener: () => ({ remove() {} }), clearInstanceListeners() {}, clearListeners() {}, removeListener() {}, trigger() {} },
    ControlPosition: new Proxy({}, { get: (t, k) => String(k) }),
    MapTypeId: { ROADMAP: 'roadmap', SATELLITE: 'satellite', HYBRID: 'hybrid', TERRAIN: 'terrain' },
    SymbolPath: { CIRCLE: 0, FORWARD_CLOSED_ARROW: 1, FORWARD_OPEN_ARROW: 2, BACKWARD_CLOSED_ARROW: 3, BACKWARD_OPEN_ARROW: 4 },
    Animation: { BOUNCE: 1, DROP: 2 },
    geometry: { spherical: { computeDistanceBetween: (a, b) => { const R = 6371000, r = Math.PI / 180; const la1 = a.lat() * r, la2 = b.lat() * r, dl = (b.lng() - a.lng()) * r; return R * Math.acos(Math.min(1, Math.sin(la1) * Math.sin(la2) + Math.cos(la1) * Math.cos(la2) * Math.cos(dl))) || 0; }, computeHeading: () => 0, interpolate: (a) => a, computeOffset: (a) => a } },
    importLibrary: () => Promise.resolve(make('library'))
  };
  window.google = { maps: new Proxy(base, { get: (t, k) => (k in t ? t[k] : (t[k] = make(String(k)))) }) };
  // like the real async script: the callback runs once the page's own scripts have defined it
  const go = () => { if (typeof window.initMap === 'function') window.initMap(); else setTimeout(go, 50); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(go, 0)); else setTimeout(go, 0);
})();
