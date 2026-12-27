/**
 * Geospatial Engine: Distance/Bearing, Path Resampling, Shape Generators,
 * OSRM Road Snapping, Nominatim Search, Open-Meteo Terrain Elevation, GPX Import
 */

const EARTH_R = 6371000; // meters

export function toRad(deg) {
  return (deg * Math.PI) / 180;
}

export function toDeg(rad) {
  return (rad * 180) / Math.PI;
}

export function haversine(lat1, lng1, lat2, lng2) {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function offsetLatLng(lat, lng, northM, eastM) {
  const dLat = (northM / EARTH_R) * (180 / Math.PI);
  const dLng = (eastM / (EARTH_R * Math.cos(toRad(lat)))) * (180 / Math.PI);
  return { lat: lat + dLat, lng: lng + dLng };
}

export function polylineLength(pts) {
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    total += haversine(pts[i - 1].lat, pts[i - 1].lng, pts[i].lat, pts[i].lng);
  }
  return total;
}

export function computeCumulativeDistances(pts) {
  const cum = [0];
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    total += haversine(pts[i - 1].lat, pts[i - 1].lng, pts[i].lat, pts[i].lng);
    cum.push(total);
  }
  return cum;
}

/**
 * Interpolate a point { lat, lng, ele } at distance d (meters) along a polyline with cumulative dists.
 */
export function interpolateAtDistance(pts, cumDists, d) {
  if (pts.length === 0) return { lat: 0, lng: 0, ele: 0 };
  if (pts.length === 1 || d <= 0) {
    return { lat: pts[0].lat, lng: pts[0].lng, ele: pts[0].ele ?? 0 };
  }
  const total = cumDists[cumDists.length - 1];
  if (d >= total) {
    const last = pts[pts.length - 1];
    return { lat: last.lat, lng: last.lng, ele: last.ele ?? 0 };
  }
  // binary search
  let lo = 0;
  let hi = cumDists.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (cumDists[mid] <= d) lo = mid;
    else hi = mid;
  }
  const segLen = cumDists[hi] - cumDists[lo];
  const t = segLen > 0 ? (d - cumDists[lo]) / segLen : 0;
  const a = pts[lo];
  const b = pts[hi];
  return {
    lat: a.lat + (b.lat - a.lat) * t,
    lng: a.lng + (b.lng - a.lng) * t,
    ele: (a.ele ?? 0) + ((b.ele ?? 0) - (a.ele ?? 0)) * t,
  };
}

/**
 * Resample polyline to evenly spaced points (~spacingM meters apart) for elevation lookups
 */
export function resamplePath(pts, maxSamples = 200) {
  if (pts.length <= 2) return pts.slice();
  const cum = computeCumulativeDistances(pts);
  const total = cum[cum.length - 1];
  if (total <= 0) return [pts[0]];
  const n = Math.max(2, Math.min(maxSamples, Math.ceil(total / 25)));
  const out = [];
  for (let i = 0; i < n; i++) {
    const d = (i / (n - 1)) * total;
    out.push(interpolateAtDistance(pts, cum, d));
  }
  return out;
}

/**
 * Generate preset GPS route shapes centered at (centerLat, centerLng) scaled to exact targetDistM.
 */
export function generateShapeRoute(shape, centerLat, centerLng, targetDistM = 10000) {
  let rawXY = []; // array of [east, north] in unit scale
  const N = 80;

  switch (shape) {
    case 'loop': {
      // Slightly organic oval loop (looks like a real park/city run)
      for (let i = 0; i <= N; i++) {
        const t = (i / N) * Math.PI * 2;
        const r = 1 + 0.18 * Math.sin(2 * t + 0.4) + 0.08 * Math.cos(3 * t);
        rawXY.push([Math.cos(t) * r * 1.15, Math.sin(t) * r * 0.85]);
      }
      break;
    }
    case 'circle': {
      for (let i = 0; i <= N; i++) {
        const t = (i / N) * Math.PI * 2;
        rawXY.push([Math.cos(t), Math.sin(t)]);
      }
      break;
    }
    case 'out_and_back': {
      // Slight gentle curve out and back
      const half = 24;
      for (let i = 0; i <= half; i++) {
        const u = i / half;
        rawXY.push([u * 2.0, Math.sin(u * Math.PI) * 0.14]);
      }
      for (let i = half - 1; i >= 0; i--) {
        const u = i / half;
        rawXY.push([u * 2.0, Math.sin(u * Math.PI) * 0.14 + 0.008]);
      }
      break;
    }
    case 'heart': {
      for (let i = 0; i <= 100; i++) {
        const t = (i / 100) * Math.PI * 2;
        const x = 16 * Math.pow(Math.sin(t), 3);
        const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
        rawXY.push([x / 16, y / 16]);
      }
      break;
    }
    case 'figure8': {
      for (let i = 0; i <= 100; i++) {
        const t = (i / 100) * Math.PI * 2;
        const x = Math.sin(t);
        const y = Math.sin(t) * Math.cos(t) * 1.45;
        rawXY.push([x, y]);
      }
      break;
    }
    case 'star': {
      const spikes = 5;
      for (let i = 0; i <= spikes * 2; i++) {
        const r = i % 2 === 0 ? 1.0 : 0.42;
        const ang = (i * Math.PI) / spikes + Math.PI / 2;
        rawXY.push([Math.cos(ang) * r, Math.sin(ang) * r]);
      }
      break;
    }
    case 'track': {
      // Standard 400m athletics oval repeated to match targetDistM
      const straight = 84.39;
      const radius = 36.5;
      const laps = Math.max(1, Math.round(targetDistM / 400));
      const pts = [];
      for (let lap = 0; lap < laps; lap++) {
        const steps = 16;
        // East straight going north
        pts.push(offsetLatLng(centerLat, centerLng, -straight / 2, radius));
        pts.push(offsetLatLng(centerLat, centerLng, straight / 2, radius));
        // North curve
        for (let k = 1; k <= steps; k++) {
          const a = (k / steps) * Math.PI;
          pts.push(offsetLatLng(centerLat, centerLng, straight / 2 + Math.sin(a) * radius, Math.cos(a) * radius));
        }
        // West straight going south
        pts.push(offsetLatLng(centerLat, centerLng, -straight / 2, -radius));
        // South curve
        for (let k = 1; k <= steps; k++) {
          const a = Math.PI + (k / steps) * Math.PI;
          pts.push(offsetLatLng(centerLat, centerLng, -straight / 2 + Math.sin(a) * radius, Math.cos(a) * radius));
        }
      }
      return pts;
    }
    default:
      return generateShapeRoute('loop', centerLat, centerLng, targetDistM);
  }

  // Compute raw perimeter and scale to exact targetDistM
  let rawLen = 0;
  for (let i = 1; i < rawXY.length; i++) {
    const dx = rawXY[i][0] - rawXY[i - 1][0];
    const dy = rawXY[i][1] - rawXY[i - 1][1];
    rawLen += Math.hypot(dx, dy);
  }
  const scale = rawLen > 0 ? targetDistM / rawLen : 1000;
  return rawXY.map(([x, y]) => offsetLatLng(centerLat, centerLng, y * scale, x * scale));
}

function decodePolyline6(str) {
  const coords = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < str.length) {
    let result = 0;
    let shift = 0;
    let b;
    do {
      b = str.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lat += (result & 1) ? ~(result >> 1) : (result >> 1);

    result = 0;
    shift = 0;
    do {
      b = str.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lng += (result & 1) ? ~(result >> 1) : (result >> 1);
    coords.push({ lat: lat / 1e6, lng: lng / 1e6 });
  }
  return coords;
}

const FORBIDDEN_ROAD_RE = /\b(interstate|motorway|freeway|expressway|turnpike|thruway|i-\d+|private\s+road|private\s+drive)\b/i;

// Additional highway patterns avoided strongly for running routes (matched against street_names / ref only)
const RUN_HIGHWAY_RE = /\b(highway|hwy|us[\s-]*hwy|us[\s-]+\d+|state\s+(?:route|highway|hwy)|county\s+(?:highway|hwy)|(?:sr|sh|cr|ks|tx|ca|ny|fl|il|pa|oh|ga|nc|mi|nj|va|wa|az|ma|tn|in|mo|md|wi|co|mn|sc|al|la|ky|or|ok|ct|ut|ia|nv|ar|ms|nm|ne|id|wv|hi|nh|me|mt|ri|de|sd|nd|ak|vt|wy)[\s-]+\d+|route\s+\d+)\b/i;

function valhallaHasForbiddenRoad(trip) {
  if (!trip || !Array.isArray(trip.legs)) return false;
  for (const leg of trip.legs) {
    if (!Array.isArray(leg.maneuvers)) continue;
    for (const m of leg.maneuvers) {
      if (m.highway === true || m.ferry === true || m.travel_mode === 'ferry') return true;
      const text = `${m.instruction || ''} ${(m.street_names || []).join(' ')}`;
      if (FORBIDDEN_ROAD_RE.test(text)) return true;
    }
  }
  return false;
}

function valhallaHighwayDistanceM(trip) {
  if (!trip || !Array.isArray(trip.legs)) return 0;
  let hwyM = 0;
  for (const leg of trip.legs) {
    if (!Array.isArray(leg.maneuvers)) continue;
    for (const m of leg.maneuvers) {
      const names = (m.street_names || []).join(' ');
      if (m.highway === true || (names && RUN_HIGHWAY_RE.test(names))) {
        hwyM += (Number(m.length) || 0) * 1000;
      }
    }
  }
  return hwyM;
}

function osrmHasForbiddenRoad(route) {
  if (!route || !Array.isArray(route.legs)) return false;
  for (const leg of route.legs) {
    if (!Array.isArray(leg.steps)) continue;
    for (const s of leg.steps) {
      if (s.mode === 'ferry') return true;
      if (FORBIDDEN_ROAD_RE.test(s.name || '') || FORBIDDEN_ROAD_RE.test(s.ref || '')) return true;
      if (s.intersections?.some((ix) => Array.isArray(ix.classes) && (ix.classes.includes('motorway') || ix.classes.includes('ferry')))) {
        return true;
      }
    }
  }
  return false;
}

function osrmHighwayDistanceM(route) {
  if (!route || !Array.isArray(route.legs)) return 0;
  let hwyM = 0;
  for (const leg of route.legs) {
    if (!Array.isArray(leg.steps)) continue;
    for (const s of leg.steps) {
      const nameAndRef = `${s.name || ''} ${s.ref || ''}`.trim();
      if (nameAndRef && RUN_HIGHWAY_RE.test(nameAndRef)) {
        hwyM += Number(s.distance) || 0;
      }
    }
  }
  return hwyM;
}

function extractValhallaIntersections(trip) {
  const out = [];
  if (!trip || !Array.isArray(trip.legs)) return out;
  const totalLen = trip.legs.reduce((s, l) => s + (Number(l.summary?.length) || 0), 0);
  if (totalLen <= 0) return out;
  let distSoFar = 0;
  for (const leg of trip.legs) {
    if (!Array.isArray(leg.maneuvers)) {
      distSoFar += Number(leg.summary?.length) || 0;
      continue;
    }
    for (const m of leg.maneuvers) {
      const mType = Number(m.type);
      const frac = distSoFar / totalLen;
      // Valhalla maneuver types:
      // 9/10 right/slight-right, 11 sharp-right, 12/13 u-turn, 14/15/16 sharp-left/left/slight-left, 26/27 roundabout
      const isLeft = mType === 14 || mType === 15;
      const isSharpRight = mType === 11;
      const isMajorTurn = mType === 9 || mType === 12 || mType === 13 || mType === 26 || mType === 27;
      if (frac > 0.03 && frac < 0.97 && (isLeft || isSharpRight || isMajorTurn)) {
        const names = (m.street_names || []).join(' ');
        const majorRoad = /\b(ave|avenue|blvd|boulevard|pkwy|parkway|hwy|highway|rd|road|broadway)\b/i.test(names);
        if (!majorRoad && !isLeft && !isSharpRight && mType === 9) {
          distSoFar += Number(m.length) || 0;
          continue;
        }
        const weight = isLeft ? (majorRoad ? 1.6 : 1.25) : isSharpRight ? 1.25 : (majorRoad ? 1.1 : 0.85);
        out.push({
          frac,
          weight,
          kind: weight >= 1.3 ? 'heavy_intersection' : 'intersection',
        });
      }
      distSoFar += Number(m.length) || 0;
    }
  }
  return out;
}

function bearingBetween(a, b) {
  const phi1 = (a.lat * Math.PI) / 180;
  const phi2 = (b.lat * Math.PI) / 180;
  const dl = ((b.lng - a.lng) * Math.PI) / 180;
  return Math.atan2(
    Math.sin(dl) * Math.cos(phi2),
    Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dl),
  );
}

/**
 * Measure how much a route backtracks along itself (retraced meters + sharp U-turns).
 * Used to select the cleanest loop/P2P candidate and verify dead-end spur removal.
 */
export function computeBacktrackMetrics(pts) {
  if (!pts || pts.length < 4) return { backtrackM: 0, backtrackRatio: 0, uturns: 0, score: 0 };
  const totalM = polylineLength(pts);
  if (totalM < 50) return { backtrackM: 0, backtrackRatio: 0, uturns: 0, score: 0 };

  let uturns = 0;
  const cum = computeCumulativeDistances(pts);
  // Count sharp U-turns over a ~35m window so single intersection corners don't false-trigger
  for (let i = 1; i < pts.length - 1; i++) {
    let bIdx = i - 1;
    while (bIdx > 0 && cum[i] - cum[bIdx] < 32) bIdx--;
    let fIdx = i + 1;
    while (fIdx < pts.length - 1 && cum[fIdx] - cum[i] < 32) fIdx++;
    if (cum[i] - cum[bIdx] < 20 || cum[fIdx] - cum[i] < 20) continue;
    const b1 = bearingBetween(pts[bIdx], pts[i]);
    const b2 = bearingBetween(pts[i], pts[fIdx]);
    let diff = Math.abs(b2 - b1);
    if (diff > Math.PI) diff = 2 * Math.PI - diff;
    if (diff > 2.55) { // > ~146 deg
      uturns++;
      // Skip forward past the same U-turn apex
      while (i < pts.length - 2 && cum[i + 1] - cum[i] < 25) i++;
    }
  }

  // Approximate retraced distance using spatial grid buckets (~40m cells) with opposite heading check
  const cellDeg = 0.00042;
  const grid = new Map();
  let backtrackM = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const segLen = haversine(a.lat, a.lng, b.lat, b.lng);
    if (segLen < 1.5) continue;
    const mx = (a.lat + b.lat) * 0.5;
    const my = (a.lng + b.lng) * 0.5;
    const gx = Math.floor(mx / cellDeg);
    const gy = Math.floor(my / cellDeg);
    const h = bearingBetween(a, b);
    const vx = Math.cos(h);
    const vy = Math.sin(h);

    let matchedOpposite = false;
    for (let dx = -1; dx <= 1 && !matchedOpposite; dx++) {
      for (let dy = -1; dy <= 1 && !matchedOpposite; dy++) {
        const list = grid.get(`${gx + dx}_${gy + dy}`);
        if (!list) continue;
        for (const prev of list) {
          // Only compare segments separated by at least ~80m along the route
          if (cum[i] - prev.d < 80) continue;
          if (haversine(mx, my, prev.lat, prev.lng) > 36) continue;
          const dot = vx * prev.vx + vy * prev.vy;
          if (dot < -0.55) {
            matchedOpposite = true;
            break;
          }
        }
      }
    }
    if (matchedOpposite) backtrackM += segLen;

    const key = `${gx}_${gy}`;
    let bucket = grid.get(key);
    if (!bucket) { bucket = []; grid.set(key, bucket); }
    bucket.push({ lat: mx, lng: my, vx, vy, d: cum[i] });
  }

  const backtrackRatio = Math.min(1, backtrackM / totalM);
  const score = backtrackRatio * 10 + uturns * 0.65;
  return { backtrackM, backtrackRatio, uturns, score };
}

function parseValhallaTrip(trip, profile = 'foot') {
  if (!trip || !Array.isArray(trip.legs) || trip.legs.length === 0) return null;
  if (valhallaHasForbiddenRoad(trip)) return null;
  const pts = [];
  for (const leg of trip.legs) {
    if (typeof leg.shape === 'string' && leg.shape.length > 0) {
      const decoded = decodePolyline6(leg.shape);
      pts.push(...(pts.length > 0 ? decoded.slice(1) : decoded));
    }
  }
  if (pts.length < 2) return null;
  const highwayM = profile === 'bike' ? 0 : valhallaHighwayDistanceM(trip);
  return { points: pts, intersections: extractValhallaIntersections(trip), highwayM };
}

async function routeWithValhalla(waypoints, profile = 'foot', timeoutMs = 6000) {
  const isBike = profile === 'bike';
  const isP2p = waypoints.length === 2;
  const body = {
    locations: waypoints.map((p, idx) => ({
      lat: p.lat,
      lon: p.lng,
      type: idx === 0 || idx === waypoints.length - 1 ? 'break' : 'through',
      ...(idx > 0 && idx < waypoints.length - 1 ? { radius: isBike ? 180 : 120 } : {}),
    })),
    costing: isBike ? 'bicycle' : 'pedestrian',
    ...(isP2p ? { alternates: 1 } : {}),
    costing_options: isBike
      ? {
          bicycle: {
            bicycle_type: 'road',
            use_roads: 0.32,
            use_hills: 0.45,
            use_ferry: 0,
            avoid_bad_surfaces: 0.55,
            exclude_unpaved: false,
            shortest: false,
          },
        }
      : {
          pedestrian: {
            use_ferry: 0,
            use_living_streets: 0.95,
            use_tracks: 0.75,
            walkway_factor: 0.45,
            sidewalk_factor: 0.55,
            alley_factor: 4.0,
            driveway_factor: 10.0,
            max_hiking_difficulty: 2,
            shortest: false,
          },
        },
    units: 'kilometers',
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch('https://valhalla1.openstreetmap.de/route', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    const candidates = [];
    const primary = parseValhallaTrip(data?.trip, profile);
    if (primary) candidates.push(primary);
    if (Array.isArray(data?.alternates)) {
      for (const alt of data.alternates) {
        const parsed = parseValhallaTrip(alt?.trip, profile);
        if (parsed) candidates.push(parsed);
      }
    }
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];

    // Prefer highway-free and lowest-backtrack alternate (allow slightly longer detour to avoid highways)
    const baseLen = polylineLength(candidates[0].points);
    const scoreCand = (c) => {
      const cLen = polylineLength(c.points);
      const lenRatio = baseLen > 100 ? cLen / baseLen : 1;
      const hwyRatio = !isBike && cLen > 50 ? (c.highwayM || 0) / cLen : 0;
      const hwyPenalty = !isBike && (c.highwayM || 0) > 25 ? 4.0 + hwyRatio * 12.0 : 0;
      return computeBacktrackMetrics(c.points).score + Math.max(0, lenRatio - 1) * 0.8 + hwyPenalty;
    };
    let best = candidates[0];
    let bestCost = scoreCand(best);
    for (let i = 1; i < candidates.length; i++) {
      const c = candidates[i];
      const lenRatio = baseLen > 100 ? polylineLength(c.points) / baseLen : 1;
      if (lenRatio > 1.5 && (best.highwayM || 0) <= 25) continue;
      const cost = scoreCand(c);
      if (cost < bestCost) {
        bestCost = cost;
        best = c;
      }
    }
    return best;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function routeWithOsmProfile(waypoints, profile = 'foot', timeoutMs = 6500) {
  const isBike = profile === 'bike';
  const coordStr = waypoints.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
  const url = `https://routing.openstreetmap.de/${isBike ? 'routed-bike' : 'routed-foot'}/route/v1/driving/${coordStr}?overview=full&geometries=geojson&steps=true`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { signal: ctrl.signal });
    if (!resp.ok) return null;
    const data = await resp.json();
    const route = data?.routes?.[0];
    if (!route || osrmHasForbiddenRoad(route)) return null;
    const coords = route?.geometry?.coordinates;
    if (Array.isArray(coords) && coords.length >= 2) {
      return {
        points: coords.map(([lng, lat]) => ({ lat, lng })),
        intersections: [],
        highwayM: isBike ? 0 : osrmHighwayDistanceM(route),
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Snap a segment strictly using foot/bicycle OSM routing (Valhalla -> routed-foot/bike).
 * Prunes dead-end backtracking tails and never falls back to car routing.
 */
export async function snapSegmentOSRM(fromPt, toPt, profile = 'foot') {
  if (!fromPt || !toPt || !Number.isFinite(fromPt.lat) || !Number.isFinite(toPt.lat)) {
    return { snapped: false, points: [], intersections: [], highwayM: 0 };
  }
  const pair = [fromPt, toPt];
  const valRes = await routeWithValhalla(pair, profile, 7500);
  if (valRes && (profile === 'bike' || (valRes.highwayM || 0) <= 25)) {
    return {
      snapped: true,
      points: cleanRoutedGeometry(valRes.points),
      intersections: valRes.intersections,
      highwayM: valRes.highwayM || 0,
    };
  }

  const osmRes = await routeWithOsmProfile(pair, profile, 7500);
  if (osmRes && (!valRes || (osmRes.highwayM || 0) < (valRes.highwayM || 0))) {
    return {
      snapped: true,
      points: cleanRoutedGeometry(osmRes.points),
      intersections: osmRes.intersections,
      highwayM: osmRes.highwayM || 0,
    };
  }
  if (valRes) {
    return {
      snapped: true,
      points: cleanRoutedGeometry(valRes.points),
      intersections: valRes.intersections,
      highwayM: valRes.highwayM || 0,
    };
  }

  return {
    snapped: false,
    points: [
      { lat: fromPt.lat, lng: fromPt.lng },
      { lat: toPt.lat, lng: toPt.lng },
    ],
    intersections: [],
    highwayM: 0,
  };
}

/**
 * Snap an entire polyline of sparse control points strictly using pedestrian/bicycle routing
 * (Valhalla -> OSM routed-foot/bike), rejecting motorways/interstates/ferries/private roads
 * and strongly avoiding US/State/County highways for runs.
 */
export async function snapRouteToRoads(waypoints, profile = 'foot') {
  if (waypoints.length < 2) return { snapped: false, points: waypoints, intersections: [], highwayM: 0 };
  // Downsample to max 20 waypoints to stay well within request limits
  const maxWp = 20;
  let chosen = waypoints;
  if (waypoints.length > maxWp) {
    chosen = [];
    for (let i = 0; i < maxWp; i++) {
      const idx = Math.round((i / (maxWp - 1)) * (waypoints.length - 1));
      chosen.push(waypoints[idx]);
    }
  }

  const valRes = await routeWithValhalla(chosen, profile, 7000);
  if (valRes && (profile === 'bike' || (valRes.highwayM || 0) <= 25)) {
    return { snapped: true, points: valRes.points, intersections: valRes.intersections, highwayM: valRes.highwayM || 0 };
  }

  const osmRes = await routeWithOsmProfile(chosen, profile, 7000);
  if (osmRes && (!valRes || (osmRes.highwayM || 0) < (valRes.highwayM || 0))) {
    return { snapped: true, points: osmRes.points, intersections: osmRes.intersections, highwayM: osmRes.highwayM || 0 };
  }
  if (valRes) {
    return { snapped: true, points: valRes.points, intersections: valRes.intersections, highwayM: valRes.highwayM || 0 };
  }

  return { snapped: false, points: waypoints, intersections: [], highwayM: 0 };
}

/**
 * Detect and remove dead-end U-turn spurs and backtracking tails where a routed path
 * leaves a corridor, doubles back along the same road/peninsula, and rejoins shortly after.
 * Runs two passes using distance-bounded lookahead (never collapses a legitimate full loop).
 */
export function pruneDeadEndSpurs(pts, opts = {}) {
  if (!pts || pts.length < 8) return pts;
  const origLen = polylineLength(pts);
  if (origLen < 120) return pts;

  const isClosedLoop = haversine(pts[0].lat, pts[0].lng, pts[pts.length - 1].lat, pts[pts.length - 1].lng) < 80;
  // Never prune away more than 38% of the route in a single jump (protects genuine loops & out-and-backs)
  const defaultMaxDetourM = Math.min(origLen * 0.38, origLen > 12000 ? 4200 : origLen > 4000 ? 1800 : 850);
  const maxDetourM = Number.isFinite(opts.maxDetourOverrideM) ? Math.min(defaultMaxDetourM, opts.maxDetourOverrideM) : defaultMaxDetourM;
  const defaultMaxChordM = origLen > 12000 ? 58 : 42;
  const maxChordM = Number.isFinite(opts.maxChordOverrideM) ? Math.min(defaultMaxChordM, opts.maxChordOverrideM) : defaultMaxChordM;
  const maxJumpPts = opts.maxDetourOverrideM ? 28 : (origLen > 12000 ? 140 : 80);

  let cur = pts;
  for (let pass = 0; pass < 2; pass++) {
    const out = [];
    let i = 0;
    let changed = false;
    while (i < cur.length) {
      out.push(cur[i]);
      let jumpTo = -1;
      let detourLen = 0;
      const limit = Math.min(cur.length - 1, i + maxJumpPts);
      const startHead = i < cur.length - 2 ? bearingBetween(cur[i], cur[Math.min(cur.length - 1, i + 2)]) : null;

      // Never allow pruning from start straight to end of a closed loop
      const safeLimit = isClosedLoop && i < 6 ? Math.min(limit, Math.floor(cur.length * 0.45)) : limit;
      for (let j = i + 1; j <= safeLimit; j++) {
        detourLen += haversine(cur[j - 1].lat, cur[j - 1].lng, cur[j].lat, cur[j].lng);
        if (detourLen > maxDetourM) break;
        if (j >= i + 3 && detourLen > 32) {
          const chord = haversine(cur[i].lat, cur[i].lng, cur[j].lat, cur[j].lng);
          if (chord <= maxChordM && detourLen > Math.max(40, chord * 2.8)) {
            let reverses = false;
            if (startHead != null && j >= 2) {
              const endHead = bearingBetween(cur[Math.max(0, j - 2)], cur[j]);
              const dot = Math.cos(startHead) * Math.cos(endHead) + Math.sin(startHead) * Math.sin(endHead);
              if (dot < -0.25) reverses = true;
            }
            // Prune tight cul-de-sac loops OR clear out-and-back tails
            if (reverses || (chord < 28 && detourLen > chord * 3.2)) {
              jumpTo = j;
            }
          }
        }
      }
      if (jumpTo > i) {
        i = jumpTo;
        changed = true;
      } else {
        i += 1;
      }
    }
    cur = out;
    if (!changed) break;
  }
  return cur;
}

/**
 * Light Chaikin corner-rounding pass so razor-sharp road centerline 90° vertices
 * resemble natural runner sidewalk arcs & GPS curve smoothing.
 */
export function smoothCorners(pts, iterations = 1) {
  let cur = pts.slice();
  for (let it = 0; it < iterations; it++) {
    if (cur.length < 3) return cur;
    const next = [cur[0]];
    for (let i = 0; i < cur.length - 1; i++) {
      const a = cur[i];
      const b = cur[i + 1];
      const seg = haversine(a.lat, a.lng, b.lat, b.lng);
      // Only subdivide medium segments so intersections round smoothly without shrinking long blocks
      if (seg > 10 && seg < 140) {
        next.push({
          lat: a.lat * 0.78 + b.lat * 0.22,
          lng: a.lng * 0.78 + b.lng * 0.22,
          ...(a.ele != null && b.ele != null ? { ele: a.ele * 0.78 + b.ele * 0.22 } : {}),
        });
        next.push({
          lat: a.lat * 0.22 + b.lat * 0.78,
          lng: a.lng * 0.22 + b.lng * 0.78,
          ...(a.ele != null && b.ele != null ? { ele: a.ele * 0.22 + b.ele * 0.78 } : {}),
        });
      } else {
        next.push(b);
      }
    }
    next.push(cur[cur.length - 1]);
    cur = next;
  }
  return cur;
}

function cleanRoutedGeometry(rawPts, opts = {}) {
  const pruned = pruneDeadEndSpurs(rawPts, opts);
  return smoothCorners(pruned, 1);
}

/**
 * Generate a realistic road-snapped route starting & ending at (lat, lng)
 * matching targetDistM as closely as possible. Generates multiple headings in parallel,
 * prunes dead-end backtracking tails, and selects the cleanest lowest-backtrack route.
 */
export async function generateSmartRouteHere(lat, lng, targetDistM = 8047, kind = 'loop', profile = 'foot') {
  const baseHeading = Math.random() * Math.PI * 2;
  const isOutBack = kind === 'out_and_back';
  const cleanOpts = isOutBack ? { maxDetourOverrideM: 260, maxChordOverrideM: 28 } : {};

  const makeWaypoints = (radiusM, h = baseHeading) => {
    if (isOutBack) {
      const far = offsetLatLng(lat, lng, Math.sin(h) * radiusM, Math.cos(h) * radiusM);
      return [
        { lat, lng },
        far,
        { lat, lng },
      ];
    }
    // 4 clean cardinal waypoints form much cleaner, spur-free loops than cramped polygons
    const cN = Math.sin(h) * radiusM;
    const cE = Math.cos(h) * radiusM;
    const wobble1 = 0.88 + Math.random() * 0.24;
    const wobble2 = 0.88 + Math.random() * 0.24;
    const wobble3 = 0.88 + Math.random() * 0.24;
    const p1 = offsetLatLng(lat, lng, cN + Math.sin(h - Math.PI * 0.5) * radiusM * wobble1, cE + Math.cos(h - Math.PI * 0.5) * radiusM * wobble1);
    const p2 = offsetLatLng(lat, lng, cN + Math.sin(h) * radiusM * wobble2, cE + Math.cos(h) * radiusM * wobble2);
    const p3 = offsetLatLng(lat, lng, cN + Math.sin(h + Math.PI * 0.5) * radiusM * wobble3, cE + Math.cos(h + Math.PI * 0.5) * radiusM * wobble3);
    return [{ lat, lng }, p1, p2, p3, { lat, lng }];
  };

  // Road networks detour ~1.22x-1.35x vs straight line
  let radius = isOutBack
    ? (targetDistM / 2) * 0.80
    : (targetDistM / (2 * Math.PI)) * 0.78;

  // Try 4 evenly spaced headings in parallel so we can pick the lowest-backtrack loop without extra latency
  const numHeadings = isOutBack ? 3 : 4;
  const headingJobs = Array.from({ length: numHeadings }, (_, idx) => {
    const hTry = baseHeading + idx * ((Math.PI * 2) / numHeadings);
    return snapRouteToRoads(makeWaypoints(radius, hTry), profile).then((attemptRes) => {
      if (!attemptRes.snapped || attemptRes.points.length < 4) return null;
      const cleaned = cleanRoutedGeometry(attemptRes.points, cleanOpts);
      const len = polylineLength(cleaned);
      const bt = isOutBack ? { backtrackRatio: 0, uturns: 0, score: 0 } : computeBacktrackMetrics(cleaned);
      const distErr = targetDistM > 50 ? Math.abs(len - targetDistM) / targetDistM : 0;
      const hwyM = profile === 'bike' ? 0 : (attemptRes.highwayM || 0);
      const hwyRatio = len > 50 ? hwyM / len : 0;
      const hwyPenalty = profile !== 'bike' && hwyM > 25 ? 4.0 + hwyRatio * 12.0 : 0;
      const rank = bt.score + distErr * 1.4 + hwyPenalty;
      return { heading: hTry, cleaned, len, bt, highwayM: hwyM, rank, intersections: attemptRes.intersections || [] };
    });
  });

  const candidates = (await Promise.all(headingJobs)).filter(Boolean);
  if (candidates.length > 0) {
    candidates.sort((a, b) => a.rank - b.rank);
    let best = candidates[0];
    let heading = best.heading;
    let cleaned = best.cleaned;
    const actualLen = best.len;
    const ratio = actualLen > 100 ? targetDistM / actualLen : 1;
    let intersections = best.intersections;

    // One fast radius refinement if off by more than 14%
    if (ratio < 0.86 || ratio > 1.14) {
      radius = Math.max(150, Math.min(250000, radius * Math.max(0.45, Math.min(1.85, ratio))));
      const retry = await snapRouteToRoads(makeWaypoints(radius, heading), profile);
      if (retry.snapped && retry.points.length >= 4) {
        const retryClean = cleanRoutedGeometry(retry.points, cleanOpts);
        const retryLen = polylineLength(retryClean);
        const retryBt = isOutBack ? { score: 0, backtrackRatio: 0 } : computeBacktrackMetrics(retryClean);
        const retryHwyM = profile === 'bike' ? 0 : (retry.highwayM || 0);
        const closerDist = Math.abs(retryLen - targetDistM) < Math.abs(actualLen - targetDistM);
        const acceptableBt = isOutBack || retryBt.score <= best.bt.score + 0.8;
        const acceptableHwy = profile === 'bike' || retryHwyM <= Math.max(25, best.highwayM || 0);
        if (closerDist && acceptableBt && acceptableHwy) {
          cleaned = retryClean;
          intersections = retry.intersections || [];
        }
      }
    }

    // For out-and-back routes, subtly shift the return half ~2.2m to look like a real GPS trace
    if (isOutBack && cleaned.length > 6) {
      const half = Math.floor(cleaned.length / 2);
      const perpN = Math.cos(heading) * 2.2;
      const perpE = -Math.sin(heading) * 2.2;
      for (let i = half; i < cleaned.length - 1; i++) {
        const w = Math.sin(((i - half) / Math.max(1, cleaned.length - 1 - half)) * Math.PI);
        const shifted = offsetLatLng(cleaned[i].lat, cleaned[i].lng, perpN * w, perpE * w);
        cleaned[i] = { ...cleaned[i], lat: shifted.lat, lng: shifted.lng };
      }
    }

    return { snapped: true, points: cleaned, intersections };
  }

  // Offline fallback: clean geometric shape anchored so start point is right at (lat, lng)
  const fallback = generateShapeRoute(isOutBack ? 'out_and_back' : 'loop', lat, lng, targetDistM);
  const dLat = lat - fallback[0].lat;
  const dLng = lng - fallback[0].lng;
  return {
    snapped: false,
    points: fallback.map((p) => ({ lat: p.lat + dLat, lng: p.lng + dLng, ele: 25 })),
    intersections: [],
  };
}

let _nominatimCooldownUntil = 0;

/**
 * Geocode a place name using OpenStreetMap Nominatim with fast Photon fallback.
 */
export async function searchLocation(query) {
  const q = String(query || '').trim();
  if (q.length < 2) return [];

  if (Date.now() >= _nominatimCooldownUntil) {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(q)}`;
    try {
      const resp = await fetch(url, {
        headers: { 'Accept-Language': 'en' },
      });
      if (resp.status === 403 || resp.status === 429) {
        _nominatimCooldownUntil = Date.now() + 60_000;
      } else if (resp.ok) {
        const data = await resp.json();
        if (Array.isArray(data) && data.length > 0) {
          return data.map((item) => ({
            name: item.display_name,
            lat: parseFloat(item.lat),
            lng: parseFloat(item.lon),
          }));
        }
      }
    } catch {
      // fall through to Photon
    }
  }

  try {
    const pUrl = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=5&lang=en`;
    const resp = await fetch(pUrl);
    if (!resp.ok) return [];
    const data = await resp.json();
    return (data.features || []).map((f) => {
      const p = f.properties || {};
      const parts = [p.name, p.street, p.city || p.county, p.state, p.country].filter(Boolean);
      const unique = parts.filter((v, i) => parts.indexOf(v) === i);
      return {
        name: unique.join(', ') || q,
        lat: f.geometry.coordinates[1],
        lng: f.geometry.coordinates[0],
      };
    });
  } catch {
    return [];
  }
}

function applySampledElevations(routePts, sampled, rawElevations) {
  // Fill any null/missing samples from nearest valid neighbor instead of injecting artificial 20m spikes
  const filled = new Array(sampled.length);
  let lastValid = null;
  for (let i = 0; i < sampled.length; i++) {
    const v = Number(rawElevations[i]);
    if (rawElevations[i] != null && Number.isFinite(v)) {
      lastValid = v;
      filled[i] = v;
    } else {
      filled[i] = lastValid;
    }
  }
  let nextValid = lastValid ?? 20;
  for (let i = filled.length - 1; i >= 0; i--) {
    if (filled[i] == null) filled[i] = nextValid;
    else nextValid = filled[i];
  }

  const sampledWithEle = sampled.map((p, i) => ({
    lat: p.lat,
    lng: p.lng,
    ele: filled[i] ?? 20,
  }));
  const sCum = computeCumulativeDistances(sampledWithEle);
  const sTotal = sCum[sCum.length - 1];
  const rCum = computeCumulativeDistances(routePts);
  const rTotal = rCum[rCum.length - 1];

  return routePts.map((p, idx) => {
    const d = rTotal > 0 ? (rCum[idx] / rTotal) * sTotal : 0;
    const interp = interpolateAtDistance(sampledWithEle, sCum, d);
    return { lat: p.lat, lng: p.lng, ele: interp.ele };
  });
}

async function fetchValhallaHeight(sampled) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const resp = await fetch('https://valhalla1.openstreetmap.de/height', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        shape: sampled.map((p) => ({
          lat: Number(p.lat.toFixed(5)),
          lon: Number(p.lng.toFixed(5)),
        })),
        range: false,
      }),
      signal: ctrl.signal,
    });
    if (!resp.ok) throw new Error(`Valhalla HTTP ${resp.status}`);
    const json = await resp.json();
    if (!Array.isArray(json.height) || json.height.length !== sampled.length) {
      throw new Error('Malformed Valhalla height response');
    }
    return { ok: true, elevations: json.height };
  } catch (err) {
    return { ok: false, error: err?.message || 'Valhalla height failed' };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOpenMeteoElevation(sampled) {
  const elevations = [];
  const chunkSize = 50; // Short URLs avoid GET length/proxy limits on long rides
  try {
    for (let i = 0; i < sampled.length; i += chunkSize) {
      const chunk = sampled.slice(i, i + chunkSize);
      const lats = chunk.map((p) => p.lat.toFixed(4)).join(',');
      const lngs = chunk.map((p) => p.lng.toFixed(4)).join(',');
      const url = `https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lngs}`;

      let chunkEle = null;
      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 9000);
        try {
          const resp = await fetch(url, { signal: ctrl.signal });
          if (!resp.ok) throw new Error(`Open-Meteo HTTP ${resp.status}`);
          const json = await resp.json();
          if (!Array.isArray(json.elevation) || json.elevation.length !== chunk.length) {
            throw new Error('Malformed Open-Meteo response');
          }
          chunkEle = json.elevation;
          break;
        } catch (err) {
          lastErr = err;
          if (attempt === 0) await new Promise((r) => setTimeout(r, 350));
        } finally {
          clearTimeout(timer);
        }
      }
      if (!chunkEle) throw lastErr || new Error('Open-Meteo chunk failed');
      elevations.push(...chunkEle);
    }
    return { ok: true, elevations };
  } catch (err) {
    return { ok: false, error: err?.message || 'Open-Meteo failed' };
  }
}

/**
 * Fetch real terrain elevation along any route (short runs up to 300 mi rides).
 * Uses Valhalla POST /height (single request, no URL limits, CORS *) as primary,
 * with chunked Open-Meteo (50-pt chunks + retry) as seamless fallback.
 */
export async function fetchTerrainElevation(routePts) {
  if (routePts.length === 0) return { ok: false, points: routePts, error: 'No route points' };
  const totalDist = polylineLength(routePts);
  const maxSamples = totalDist > 160000 ? 240 : 180;
  const sampled = resamplePath(routePts, maxSamples);

  const val = await fetchValhallaHeight(sampled);
  if (val.ok) {
    return { ok: true, source: 'valhalla', points: applySampledElevations(routePts, sampled, val.elevations) };
  }

  const om = await fetchOpenMeteoElevation(sampled);
  if (om.ok) {
    return { ok: true, source: 'open-meteo', points: applySampledElevations(routePts, sampled, om.elevations) };
  }

  return {
    ok: false,
    points: routePts,
    error: `${val.error}; ${om.error}`,
  };
}

/**
 * Parse an uploaded GPX file into an array of { lat, lng, ele } route points.
 */
export function parseGpxFile(xmlText) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, 'application/xml');
  const err = doc.querySelector('parsererror');
  if (err) throw new Error('Invalid GPX XML file.');

  const nodes = doc.querySelectorAll('trkpt, rtept');
  const pts = [];
  nodes.forEach((n) => {
    const lat = parseFloat(n.getAttribute('lat'));
    const lng = parseFloat(n.getAttribute('lon'));
    const eleNode = n.querySelector('ele');
    const ele = eleNode ? parseFloat(eleNode.textContent) : undefined;
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      pts.push({ lat, lng, ...(Number.isFinite(ele) ? { ele } : {}) });
    }
  });
  if (pts.length < 2) throw new Error('GPX file contains fewer than 2 trackpoints.');
  return pts;
}

/**
 * Curated iconic starter route (Central Park Loop-inspired in NYC) so app loads immediately alive!
 */
export const DEFAULT_ROUTES = {
  central_park: {
    name: 'Morning Loop — Central Park',
    lat: 40.7812,
    lng: -73.9665,
    points: [
      { lat: 40.7681, lng: -73.9819, ele: 24 },
      { lat: 40.7712, lng: -73.9772, ele: 27 },
      { lat: 40.7745, lng: -73.9721, ele: 31 },
      { lat: 40.7796, lng: -73.9690, ele: 29 },
      { lat: 40.7834, lng: -73.9631, ele: 35 },
      { lat: 40.7889, lng: -73.9574, ele: 32 },
      { lat: 40.7938, lng: -73.9532, ele: 28 },
      { lat: 40.7968, lng: -73.9502, ele: 33 },
      { lat: 40.7995, lng: -73.9548, ele: 39 },
      { lat: 40.8002, lng: -73.9585, ele: 41 },
      { lat: 40.7955, lng: -73.9628, ele: 34 },
      { lat: 40.7897, lng: -73.9672, ele: 30 },
      { lat: 40.7848, lng: -73.9708, ele: 26 },
      { lat: 40.7799, lng: -73.9742, ele: 28 },
      { lat: 40.7748, lng: -73.9781, ele: 25 },
      { lat: 40.7705, lng: -73.9808, ele: 22 },
      { lat: 40.7681, lng: -73.9819, ele: 24 },
    ],
  },
  golden_gate: {
    name: 'Golden Gate Bridge Out & Back',
    lat: 37.8199,
    lng: -122.4783,
    points: [
      { lat: 37.8065, lng: -122.4718, ele: 14 },
      { lat: 37.8080, lng: -122.4765, ele: 36 },
      { lat: 37.8124, lng: -122.4773, ele: 68 },
      { lat: 37.8199, lng: -122.4783, ele: 72 },
      { lat: 37.8275, lng: -122.4793, ele: 70 },
      { lat: 37.8325, lng: -122.4801, ele: 85 },
      { lat: 37.8330, lng: -122.4810, ele: 87 },
      { lat: 37.8275, lng: -122.4795, ele: 70 },
      { lat: 37.8199, lng: -122.4785, ele: 72 },
      { lat: 37.8124, lng: -122.4775, ele: 68 },
      { lat: 37.8080, lng: -122.4767, ele: 36 },
      { lat: 37.8065, lng: -122.4718, ele: 14 },
    ],
  },
  chamonix: {
    name: 'Chamonix Valley Trail Loop',
    lat: 45.9237,
    lng: 6.8694,
    points: [
      { lat: 45.9237, lng: 6.8694, ele: 1035 },
      { lat: 45.9292, lng: 6.8748, ele: 1098 },
      { lat: 45.9345, lng: 6.8832, ele: 1185 },
      { lat: 45.9380, lng: 6.8935, ele: 1290 },
      { lat: 45.9340, lng: 6.9012, ele: 1365 },
      { lat: 45.9265, lng: 6.8960, ele: 1260 },
      { lat: 45.9201, lng: 6.8874, ele: 1142 },
      { lat: 45.9185, lng: 6.8768, ele: 1068 },
      { lat: 45.9237, lng: 6.8694, ele: 1035 },
    ],
  },
};

// ================= REAL COLLEGE & SCHOOL RUNNING TRACK SNAPPING =================
const NON_RUNNING_TRACK_RE = /(horse|cycling|motor|kart|bmx|greyhound|dog|skating|ice|luge|bobsled|sled|velodrome)/i;
const RUNWAY_ATHLETICS_RE = /(pole_vault|long_jump|triple_jump|high_jump|javelin|shot_put|discus|hammer|steeplechase)/i;
const _trackBboxCache = new Map();

function isUsableRunningTrackTags(tags = {}) {
  if (tags.leisure !== 'track') return false;
  if (tags.sport && NON_RUNNING_TRACK_RE.test(tags.sport)) return false;
  if (tags.athletics && RUNWAY_ATHLETICS_RE.test(tags.athletics)) return false;
  return true;
}

function pointToRingDistM(lat, lng, ring) {
  let best = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const d = haversine(lat, lng, ring[i].lat, ring[i].lng);
    if (d < best) best = d;
  }
  return best;
}

function ensureClosedTrackRing(rawPts) {
  if (!rawPts || rawPts.length < 10) return null;
  const ring = rawPts.map((p) => ({ lat: p.lat, lng: p.lng ?? p.lon }));
  const closeGap = haversine(ring[0].lat, ring[0].lng, ring[ring.length - 1].lat, ring[ring.length - 1].lng);
  if (closeGap > 18) return null; // Not a closed oval loop
  if (closeGap < 1.5 && ring.length > 2) ring.pop();
  return ring;
}

function ringPerimeterM(ring) {
  let len = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    len += haversine(a.lat, a.lng, b.lat, b.lng);
  }
  return len;
}

function parseOsmElementsToTracks(elements) {
  const nodes = new Map();
  const ways = new Map();
  for (const el of elements || []) {
    if (el.type === 'node') nodes.set(el.id, { lat: el.lat, lng: el.lon });
    else if (el.type === 'way') ways.set(el.id, el);
  }

  const tracks = [];
  const usedWayIds = new Set();

  // Prefer multipolygon relations' inner ring (Lane 1 of 400m stadium/college tracks)
  for (const el of elements || []) {
    if (el.type !== 'relation' || !isUsableRunningTrackTags(el.tags)) continue;
    const innerMembers = (el.members || []).filter((m) => m.type === 'way' && m.role === 'inner');
    const outerMembers = (el.members || []).filter((m) => m.type === 'way' && m.role === 'outer');
    const candidates = innerMembers.length > 0 ? innerMembers : outerMembers;
    for (const m of candidates) {
      let rawPts = null;
      if (Array.isArray(m.geometry) && m.geometry.length >= 10) {
        rawPts = m.geometry;
      } else if (ways.has(m.ref)) {
        const w = ways.get(m.ref);
        rawPts = (w.nodes || []).map((id) => nodes.get(id)).filter(Boolean);
        usedWayIds.add(w.id);
      }
      const ring = ensureClosedTrackRing(rawPts);
      if (!ring) continue;
      const perim = ringPerimeterM(ring);
      if (perim >= 160 && perim <= 620) {
        tracks.push({
          id: `rel_${el.id}_${m.ref || 0}`,
          name: el.tags?.name || 'Running Track',
          perimeterM: perim,
          ring,
        });
      }
    }
  }

  // Also capture closed way["leisure"="track"] ovals (most high-school & college tracks)
  for (const el of elements || []) {
    if (el.type !== 'way' || usedWayIds.has(el.id) || !isUsableRunningTrackTags(el.tags)) continue;
    const rawPts = Array.isArray(el.geometry) && el.geometry.length >= 10
      ? el.geometry
      : (el.nodes || []).map((id) => nodes.get(id)).filter(Boolean);
    const ring = ensureClosedTrackRing(rawPts);
    if (!ring) continue;
    const perim = ringPerimeterM(ring);
    if (perim >= 160 && perim <= 620) {
      tracks.push({
        id: `way_${el.id}`,
        name: el.tags?.name || 'Running Track',
        perimeterM: perim,
        ring,
      });
    }
  }
  return tracks;
}

let _osmMapCooldownUntil = 0;

async function fetchLocalTracksOsmApi(lat, lng) {
  const key = `${Math.round(lat * 250)}_${Math.round(lng * 250)}`;
  if (_trackBboxCache.has(key)) return _trackBboxCache.get(key);
  if (Date.now() < _osmMapCooldownUntil) return null;
  const dLat = 0.0022;
  const dLng = 0.0028;
  const bbox = `${(lng - dLng).toFixed(5)},${(lat - dLat).toFixed(5)},${(lng + dLng).toFixed(5)},${(lat + dLat).toFixed(5)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3500);
  try {
    const resp = await fetch(`https://api.openstreetmap.org/api/0.6/map.json?bbox=${bbox}`, { signal: ctrl.signal });
    if (resp.status === 429 || resp.status >= 500) {
      _osmMapCooldownUntil = Date.now() + 60_000;
      return null;
    }
    if (!resp.ok) return null;
    const json = await resp.json();
    const tracks = parseOsmElementsToTracks(json.elements);
    _trackBboxCache.set(key, tracks);
    return tracks;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchNearbyTracksOverpass(lat, lng, radiusM = 2500) {
  const r = Math.round(radiusM);
  const filt = '["leisure"="track"]["sport"!~"horse|cycling|motor|kart|bmx|greyhound|dog|skating|ice|luge|bobsled|sled|velodrome"]["athletics"!~"pole_vault|long_jump|triple_jump|high_jump|javelin|shot_put|discus|hammer|steeplechase"]';
  const timeoutSec = r >= 25000 ? 15 : 10;
  const query = `[out:json][timeout:${timeoutSec}];(way${filt}(around:${r},${lat.toFixed(5)},${lng.toFixed(5)});relation${filt}(around:${r},${lat.toFixed(5)},${lng.toFixed(5)}););out geom;`;
  const mirrors = [
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
  ];
  const body = `data=${encodeURIComponent(query)}`;
  for (const base of mirrors) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), r >= 25000 ? 18000 : 12000);
    try {
      const resp = await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: ctrl.signal,
      });
      if (!resp.ok) continue;
      const json = await resp.json();
      if (!Array.isArray(json.elements)) continue;
      return parseOsmElementsToTracks(json.elements);
    } catch {
      // try next mirror
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function pickBestTrack(tracks, lat, lng, maxDistM) {
  let best = null;
  let bestScore = Infinity;
  for (const t of tracks) {
    const d = pointToRingDistM(lat, lng, t.ring);
    if (d > maxDistM) continue;
    // Slight preference for standard 400m ovals when two rings (inner/outer) overlap
    const stdPenalty = Math.abs(t.perimeterM - 400) * 0.08;
    const score = d + stdPenalty;
    if (score < bestScore) {
      bestScore = score;
      best = { ...t, distM: d };
    }
  }
  return best;
}

/**
 * Find the nearest real OSM college/school running track oval near (lat, lng).
 */
export async function findNearestRunningTrack(lat, lng, maxDistM = 120) {
  const key = `${Math.round(lat * 250)}_${Math.round(lng * 250)}`;
  let tracks = _trackBboxCache.has(key) ? _trackBboxCache.get(key) : null;

  if (tracks === null) {
    tracks = await fetchLocalTracksOsmApi(lat, lng);
    if (tracks === null || (tracks.length === 0 && maxDistM > 220)) {
      const searchR = maxDistM > 220 ? Math.min(3500, maxDistM) : 450;
      const overpassTracks = await fetchNearbyTracksOverpass(lat, lng, searchR);
      if (overpassTracks !== null) {
        tracks = overpassTracks;
        if (searchR <= 600) _trackBboxCache.set(key, tracks);
      } else {
        tracks = tracks || [];
      }
    }
  } else if (tracks.length === 0 && maxDistM > 220) {
    const overpassTracks = await fetchNearbyTracksOverpass(lat, lng, Math.min(3500, maxDistM));
    if (overpassTracks !== null) tracks = overpassTracks;
  }

  if (tracks.length === 0) return null;
  return pickBestTrack(tracks, lat, lng, maxDistM);
}

/**
 * Expand search outward across nearby towns/cities around the map focus (no GPS fallback, no fake oval).
 */
export async function findNearestRunningTrackExpanding(lat, lng, onProgress = null) {
  const key = `${Math.round(lat * 250)}_${Math.round(lng * 250)}`;
  if (_trackBboxCache.has(key)) {
    const cachedHit = pickBestTrack(_trackBboxCache.get(key), lat, lng, 3500);
    if (cachedHit) return { ...cachedHit, searchRadiusM: 3500 };
  }

  const rings = [3500, 12000, 28000, 50000];
  for (const radiusM of rings) {
    if (typeof onProgress === 'function') onProgress(radiusM);
    const tracks = await fetchNearbyTracksOverpass(lat, lng, radiusM);
    if (tracks && tracks.length > 0) {
      const hit = pickBestTrack(tracks, lat, lng, radiusM);
      if (hit) return { ...hit, searchRadiusM: radiusM };
    }
  }
  return null;
}

function ensureCCW(ring) {
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    area += (b.lng - a.lng) * (b.lat + a.lat);
  }
  // Shoelace sign in lat/lng: negative sum = CCW (standard track direction)
  return area > 0 ? ring.slice().reverse() : ring.slice();
}

function closestRingIndex(pt, ring) {
  let bestIdx = 0;
  let bestD = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const d = haversine(pt.lat, pt.lng, ring[i].lat, ring[i].lng);
    if (d < bestD) {
      bestD = d;
      bestIdx = i;
    }
  }
  return { idx: bestIdx, distM: bestD };
}

/**
 * Trace exact targetDistM along a real OSM running track oval in standard CCW direction.
 */
export function buildTrackLaps(trackRing, targetDistM, startLat, startLng) {
  const ccw = ensureCCW(trackRing);
  const { idx: startIdx } = closestRingIndex({ lat: startLat, lng: startLng }, ccw);
  const out = [{ lat: ccw[startIdx].lat, lng: ccw[startIdx].lng, ele: 25 }];
  let dist = 0;
  let cur = startIdx;
  const maxSteps = Math.max(100, Math.ceil((targetDistM / Math.max(150, ringPerimeterM(ccw))) * ccw.length) + 10);

  for (let s = 0; s < maxSteps && dist < targetDistM; s++) {
    const next = (cur + 1) % ccw.length;
    const segLen = haversine(ccw[cur].lat, ccw[cur].lng, ccw[next].lat, ccw[next].lng);
    if (dist + segLen >= targetDistM && segLen > 0.1) {
      const t = (targetDistM - dist) / segLen;
      out.push({
        lat: ccw[cur].lat + (ccw[next].lat - ccw[cur].lat) * t,
        lng: ccw[cur].lng + (ccw[next].lng - ccw[cur].lng) * t,
        ele: 25,
      });
      dist = targetDistM;
      break;
    }
    out.push({ lat: ccw[next].lat, lng: ccw[next].lng, ele: 25 });
    dist += segLen;
    cur = next;
  }
  return out;
}

/**
 * Snap a point-to-point click along the shorter curved arc of a real running track oval.
 */
export function snapSegmentAlongTrack(fromPt, toPt, trackRing) {
  const n = trackRing.length;
  const a = closestRingIndex(fromPt, trackRing);
  const b = closestRingIndex(toPt, trackRing);
  if (a.distM > 75 || b.distM > 75) return null;

  const fwd = [];
  let fwdLen = 0;
  let i = a.idx;
  for (let k = 0; k < n; k++) {
    fwd.push({ lat: trackRing[i].lat, lng: trackRing[i].lng });
    if (i === b.idx) break;
    const ni = (i + 1) % n;
    fwdLen += haversine(trackRing[i].lat, trackRing[i].lng, trackRing[ni].lat, trackRing[ni].lng);
    i = ni;
  }

  const rev = [];
  let revLen = 0;
  i = a.idx;
  for (let k = 0; k < n; k++) {
    rev.push({ lat: trackRing[i].lat, lng: trackRing[i].lng });
    if (i === b.idx) break;
    const pi = (i - 1 + n) % n;
    revLen += haversine(trackRing[i].lat, trackRing[i].lng, trackRing[pi].lat, trackRing[pi].lng);
    i = pi;
  }

  return fwdLen <= revLen ? fwd : rev;
}

