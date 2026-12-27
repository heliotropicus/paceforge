/**
 * Physically Coupled Activity Simulation Engine
 * Generates 1-second (1Hz) physiologically coherent telemetry streams:
 *  - GPS coordinates with realistic Sony dual-band GNSS drift/jitter
 *  - Elevation with terrain mode presets & Suunto FusedAlti™ smoothing
 *  - Pace / Speed with Minetti Grade-Adjusted Pace (GAP), strategy profiles, intervals & correlated OU noise
 *  - Heart Rate with first-order cardiac lag (tau_up / tau_down), warm-up ramp, cardiac drift, temp effect & optional OHR smoothing
 *  - Physics-based Running Power (W) & Cycling Power (W), NP, IF, TSS, total_work (kJ)
 *  - Cadence (spm/rpm), exact Step Count, Running Dynamics (step_length, vertical_oscillation, stance_time)
 *  - Calories (Keytel HR + metabolic work), wrist-equilibrium Temperature with lapse rate
 *  - Chronological Pause Events (elapsed_time vs timer_time)
 *  - Exact per-km or per-mile splits & HR/Power Zone histograms
 */

import { computeCumulativeDistances, interpolateAtDistance, offsetLatLng } from './geo.js';
import { getPowerMeterPreset } from './devices.js';

/**
 * Deterministic seeded PRNG (Mulberry32) so slider tweaks stay smooth & reproducible
 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussianRand(rng) {
  const u1 = Math.max(1e-7, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Minetti (2002) energy cost of running/walking on a gradient g (rise/run).
 * Returns ratio relative to flat running (g=0 -> 1.0).
 */
export function minettiCostRatio(grade) {
  const g = Math.max(-0.30, Math.min(0.30, grade));
  const c =
    155.4 * g ** 5 -
    30.4 * g ** 4 -
    43.3 * g ** 3 +
    46.3 * g ** 2 +
    19.5 * g +
    3.6;
  return Math.max(0.55, c / 3.6);
}

/**
 * Smooth an array with a moving average window (radius r).
 */
function smoothArray(arr, radius = 4) {
  if (radius <= 0 || arr.length <= 2) return arr.slice();
  const out = new Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    let sum = 0;
    let cnt = 0;
    const lo = Math.max(0, i - radius);
    const hi = Math.min(arr.length - 1, i + radius);
    for (let j = lo; j <= hi; j++) {
      sum += arr[j];
      cnt++;
    }
    out[i] = sum / cnt;
  }
  return out;
}

/**
 * Build synthetic elevation profile from raw route elevations + terrain mode.
 */
function buildElevationSeries(totalDistM, rawEleAtDist, cfg, rng) {
  const mode = cfg.elevationMode || 'real';
  const targetGain = Math.max(0, Number(cfg.targetElevationGainM ?? 120));
  const baseAlt = Number(cfg.baseAltitudeM ?? 35);

  if (mode === 'real') {
    return (d) => rawEleAtDist(d);
  }
  if (mode === 'flat') {
    const p1 = rng() * Math.PI * 2;
    return (d) => {
      const u = totalDistM > 0 ? d / totalDistM : 0;
      return baseAlt + 2.2 * Math.sin(u * Math.PI * 2 + p1) + 0.8 * Math.sin(u * Math.PI * 7);
    };
  }

  // Synthesize smooth undulating / climb profile matched to targetGain
  const phase1 = rng() * Math.PI * 2;
  const phase2 = rng() * Math.PI * 2;
  const freq = mode === 'rolling' ? 3 : mode === 'hilly' ? 5 : 2;
  const rawFn = (u) => {
    if (mode === 'mountain') {
      // Big out-and-back summit climb
      const bell = Math.sin(u * Math.PI);
      return bell ** 1.3 + 0.12 * Math.sin(u * Math.PI * 6 + phase1) * bell;
    }
    return (
      0.65 * Math.sin(u * Math.PI * freq + phase1) +
      0.30 * Math.sin(u * Math.PI * (freq * 2.1) + phase2) +
      0.15 * Math.cos(u * Math.PI * (freq * 3.4))
    );
  };

  // Measure raw ascent over 200 steps to scale cleanly to targetGain
  let rawGain = 0;
  let prev = rawFn(0);
  for (let i = 1; i <= 200; i++) {
    const cur = rawFn(i / 200);
    if (cur > prev) rawGain += cur - prev;
    prev = cur;
  }
  const scale = rawGain > 0 ? targetGain / rawGain : 1;
  const startOffset = rawFn(0) * scale;
  return (d) => {
    const u = totalDistM > 0 ? d / totalDistM : 0;
    return baseAlt + rawFn(u) * scale - startOffset;
  };
}

/**
 * Compute Normalized Power (30s rolling average raised to 4th power, avg, 4th root)
 */
function computeNormalizedPower(powerArr) {
  if (powerArr.length === 0) return 0;
  if (powerArr.length < 30) {
    return Math.round(powerArr.reduce((a, b) => a + b, 0) / powerArr.length);
  }
  let sum4 = 0;
  let count = 0;
  let winSum = 0;
  for (let i = 0; i < powerArr.length; i++) {
    winSum += powerArr[i];
    if (i >= 30) winSum -= powerArr[i - 30];
    if (i >= 29) {
      const avg30 = winSum / 30;
      sum4 += avg30 ** 4;
      count++;
    }
  }
  return count > 0 ? Math.round((sum4 / count) ** 0.25) : 0;
}

/**
 * Main Simulation Entrypoint
 */
export function simulateActivity(routePts, config) {
  const sport = config.sport || 'run';
  const isCycling = ['ride', 'gravel', 'mtb'].includes(sport);
  const isRunning = !isCycling;
  const hasGps = sport !== 'treadmill' && routePts.length >= 2;
  const seed = (config.seed ?? 20261225) >>> 0;
  const rng = mulberry32(seed);

  // Use a short fallback line if treadmill has no route
  const effectivePts = routePts.length >= 2
    ? routePts
    : [
        { lat: 40.7681, lng: -73.9819, ele: 20 },
        { lat: 40.7681, lng: -73.9300, ele: 20 },
      ];

  const cumDists = computeCumulativeDistances(effectivePts);
  const routeDistM = cumDists[cumDists.length - 1];
  const totalDistM = Math.max(40, sport === 'treadmill' ? (config.targetDistanceKm ?? 8) * 1000 : routeDistM);

  // Athlete parameters
  const weightKg = Math.max(35, Math.min(180, Number(config.weightKg ?? 66.2)));
  const maxHr = Math.max(140, Math.min(220, Number(config.maxHr ?? 212)));
  const restHr = Math.max(35, Math.min(100, Number(config.restHr ?? 47)));
  const lthr = Math.max(restHr + 40, Math.min(maxHr - 4, Number(config.lthr ?? 172)));
  const ftp = Math.max(80, Math.min(600, Number(config.ftp ?? 210)));
  const vo2max = Math.max(25, Math.min(90, Number(config.vo2max ?? 61)));
  const ambientTempC = Number(config.ambientTempC ?? 14);
  const hrLagScale = Number(config.hrLagScale ?? 1.0);
  const cardiacDriftPct = Number(config.cardiacDriftPct ?? 4.5);
  const ohrArtifacts = Boolean(config.ohrArtifacts);
  const paceVariabilityPct = Number(config.paceVariabilityPct ?? 4.0);
  const strategy = config.paceStrategy || 'steady';
  const gpsJitterM = Number(config.gpsJitterM ?? 1.4);
  const distanceFilterPct = Number(config.distanceFilterPct ?? 0); // Optional Suunto Race 2 1-1.5% realistic filter
  const includeRunningDynamics = config.includeRunningDynamics !== false;
  const splitLengthM = config.units === 'mi' ? 1609.344 : 1000;
  const splitOverrides = config.splitOverrides || {}; // { [splitIdx]: paceSecPerKm or speedKmh }

  // Base target speed (m/s) — allow true sprint speeds (down to ~2:17/mi / 1:25/km) and fast bike sprints
  let baseSpeedMs;
  if (isCycling) {
    baseSpeedMs = Math.max(1.5, Math.min(24, (Number(config.targetSpeedKmh ?? 29.5)) / 3.6));
  } else {
    const targetPaceSecPerKm = Math.max(85, Math.min(1500, Number(config.targetPaceSecPerKm ?? 300)));
    baseSpeedMs = 1000 / targetPaceSecPerKm;
  }

  // Build elevation lookup function
  const rawEleFn = (d) => interpolateAtDistance(effectivePts, cumDists, d).ele;
  const eleFn = buildElevationSeries(totalDistM, rawEleFn, config, rng);

  // HR zones (5 zones based on LTHR or Max HR)
  const hrZoneBounds = [
    maxHr * 0.60,
    maxHr * 0.70,
    maxHr * 0.80,
    maxHr * 0.90,
  ];
  // Power zones (5 zones based on FTP)
  const pwrZoneBounds = [
    ftp * 0.55,
    ftp * 0.75,
    ftp * 0.90,
    ftp * 1.05,
  ];

  // Interval workout config & stateful phase tracker (supports time & distance modes)
  const intervalMode = config.intervalMode === 'distance' ? 'distance' : 'time';
  const intervalWuSec = Math.max(0, Number(config.intervalWarmupMin ?? 5)) * 60;
  const intervalReps = Math.max(1, Math.min(30, Math.round(Number(config.intervalReps ?? 6))));
  const intervalOnSec = Math.max(10, Number(config.intervalOnSec ?? 90));
  const intervalOffSec = Math.max(5, Number(config.intervalOffSec ?? 60));
  const intervalOnM = Math.max(50, Number(config.intervalOnM ?? 400));
  const intervalOffM = Math.max(25, Number(config.intervalOffM ?? 200));
  const intervalOnSpd = Number(config.intervalOnSpeedMs) > 0
    ? Number(config.intervalOnSpeedMs)
    : baseSpeedMs * Number(config.intervalFastMult ?? 1.24);
  const intervalOffSpd = Number(config.intervalOffSpeedMs) > 0
    ? Number(config.intervalOffSpeedMs)
    : baseSpeedMs * Number(config.intervalSlowMult ?? 0.72);
  const intervalWuSpd = Math.min(baseSpeedMs * 0.85, intervalOffSpd * 1.12);
  const intervalCdSpd = Math.min(baseSpeedMs * 0.82, intervalOffSpd * 1.08);

  let curPhase = strategy === 'intervals'
    ? (intervalWuSec > 0
      ? { kind: 'warmup', label: 'WU', rep: 0, elapsedInPhase: 0, distInPhase: 0 }
      : { kind: 'work', label: 'Rep 1', rep: 1, elapsedInPhase: 0, distInPhase: 0 })
    : null;

  const advanceIntervalPhase = (stepDistM) => {
    if (!curPhase) return;
    curPhase.elapsedInPhase += 1;
    curPhase.distInPhase += stepDistM;
    if (curPhase.kind === 'warmup' && curPhase.elapsedInPhase >= intervalWuSec) {
      curPhase = { kind: 'work', label: 'Rep 1', rep: 1, elapsedInPhase: 0, distInPhase: 0 };
    } else if (curPhase.kind === 'work') {
      const done = intervalMode === 'distance'
        ? curPhase.distInPhase >= intervalOnM
        : curPhase.elapsedInPhase >= intervalOnSec;
      if (done) {
        if (curPhase.rep >= intervalReps) {
          curPhase = { kind: 'cooldown', label: 'CD', rep: intervalReps, elapsedInPhase: 0, distInPhase: 0 };
        } else {
          curPhase = { kind: 'rest', label: `Rest ${curPhase.rep}`, rep: curPhase.rep, elapsedInPhase: 0, distInPhase: 0 };
        }
      }
    } else if (curPhase.kind === 'rest') {
      const done = intervalMode === 'distance'
        ? curPhase.distInPhase >= intervalOffM
        : curPhase.elapsedInPhase >= intervalOffSec;
      if (done) {
        const nextRep = curPhase.rep + 1;
        curPhase = { kind: 'work', label: `Rep ${nextRep}`, rep: nextRep, elapsedInPhase: 0, distInPhase: 0 };
      }
    }
  };

  const currentIntervalTargetSpd = () => {
    if (!curPhase) return baseSpeedMs;
    if (curPhase.kind === 'warmup') {
      const frac = Math.min(1, curPhase.elapsedInPhase / Math.max(1, intervalWuSec));
      return intervalWuSpd * (0.94 + 0.12 * frac);
    }
    if (curPhase.kind === 'work') return intervalOnSpd;
    if (curPhase.kind === 'rest') return intervalOffSpd;
    return intervalCdSpd;
  };

  // Strategy pace multiplier at fractional progress u in [0, 1]
  const strategyMultiplier = (u) => {
    switch (strategy) {
      case 'easy':
        return 0.99 + 0.02 * Math.sin(u * Math.PI);
      case 'steady':
        return 0.97 + 0.04 * Math.min(1, u / 0.08) - 0.01 * Math.max(0, (u - 0.85) / 0.15);
      case 'progression':
        // Negative split: starts ~6% slower, finishes ~7% faster
        return 0.94 + 0.13 * u;
      case 'tempo':
        // 10% warm-up, 75% tempo (+5%), 15% cool-down
        if (u < 0.12) return 0.86 + (u / 0.12) * 0.19;
        if (u > 0.88) return 1.05 - ((u - 0.88) / 0.12) * 0.17;
        return 1.05;
      case 'race':
        // Fast start, steady grind, slight late fade + final kick
        if (u < 0.04) return 1.06 - (u / 0.04) * 0.05;
        if (u > 0.94) return 0.99 + ((u - 0.94) / 0.06) * 0.11;
        return 1.015 - 0.025 * u;
      default:
        return 1.0;
    }
  };

  // Start time
  const startDateStr = config.startDateTime || new Date(Date.now() - 3600 * 1000).toISOString().slice(0, 16);
  const startDateObj = new Date(startDateStr);
  const startUnixSec = Number.isFinite(startDateObj.getTime())
    ? Math.floor(startDateObj.getTime() / 1000)
    : Math.floor(Date.now() / 1000) - 3600;
  const utcOffsetSec = Number.isFinite(config.utcOffsetSec)
    ? config.utcOffsetSec
    : -new Date(startUnixSec * 1000).getTimezoneOffset() * 60;

  // Step through simulation at 1-second resolution
  const records = [];
  let distM = 0;
  let timerSec = 0;
  let elapsedOffsetSec = 0;
  const pauses = [];

  // Plan realistic stops / auto-pauses (auto by distance + heavy intersections, or manual)
  const autoStops = Boolean(config.autoStops);
  const pausePlan = []; // [{ frac, durationSec, reason }]
  const hasRealStopsSport = sport !== 'treadmill' && sport !== 'track_run';

  const bearingDeg = (a, b) => {
    const phi1 = (a.lat * Math.PI) / 180;
    const phi2 = (b.lat * Math.PI) / 180;
    const dl = ((b.lng - a.lng) * Math.PI) / 180;
    const y = Math.sin(dl) * Math.cos(phi2);
    const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dl);
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  };
  const angleDiffDeg = (b1, b2) => {
    const d = Math.abs(b2 - b1) % 360;
    return d > 180 ? 360 - d : d;
  };

  const detectGeometryIntersections = () => {
    const found = [];
    if (routeDistM < 600 || effectivePts.length < 4) return found;
    const edgeBufM = 180;
    const lookM = isCycling ? 42 : 30;
    const sampleStepM = isCycling ? 28 : 20;
    const minSpacingM = isCycling ? 600 : 380;
    let lastFoundD = -minSpacingM;

    for (let d = edgeBufM; d < routeDistM - edgeBufM; d += sampleStepM) {
      if (d - lastFoundD < minSpacingM) continue;
      const pPrev = interpolateAtDistance(effectivePts, cumDists, Math.max(0, d - lookM));
      const pMid = interpolateAtDistance(effectivePts, cumDists, d);
      const pNext = interpolateAtDistance(effectivePts, cumDists, Math.min(routeDistM, d + lookM));
      const turn = angleDiffDeg(bearingDeg(pPrev, pMid), bearingDeg(pMid, pNext));
      if (turn >= 56) {
        const weight = turn >= 85 ? 1.5 : 1.05;
        found.push({ frac: d / totalDistM, weight, kind: turn >= 85 ? 'heavy_intersection' : 'intersection' });
        lastFoundD = d;
      }
    }
    return found;
  };

  let stopMeta = { auto: autoStops, count: 0, intersectionCount: 0, fuelCount: 0, totalPauseSec: 0 };

  if (autoStops && hasRealStopsSport && totalDistM >= 1200) {
    const distMi = totalDistM / 1609.344;
    const isTrailOrOffroad = sport === 'trail_run' || sport === 'mtb' || sport === 'hike';

    // Gather intersection candidates: prefer Valhalla maneuver crossings when available
    let candidates = Array.isArray(config.routeIntersections) && config.routeIntersections.length > 0
      ? config.routeIntersections
          .filter((c) => Number.isFinite(c.frac) && c.frac > 0.04 && c.frac < 0.96)
          .map((c) => ({ frac: c.frac, weight: Number(c.weight) || 1.0, kind: c.kind || 'intersection' }))
      : detectGeometryIntersections();

    // Also supplement sparse routes with geometric detection
    if (candidates.length < 2) {
      const geo = detectGeometryIntersections();
      if (geo.length > candidates.length) candidates = geo;
    }

    const estRunMin = (totalDistM / Math.max(0.5, baseSpeedMs)) / 60;

    // Distance + time-based baseline stop rate (matches realistic Strava elapsed vs moving time)
    const miPerStop = isCycling
      ? (isTrailOrOffroad ? 11.0 : 6.5)
      : (isTrailOrOffroad ? 3.4 : sport === 'walk' ? 3.0 : 1.7);
    const distBase = Math.max(0, Math.round(distMi / miPerStop));
    const timeBase = isCycling ? 0 : Math.max(0, Math.round(estRunMin / (isTrailOrOffroad ? 22 : 12)));

    // Blend distance/time baseline + intersection density, clamped to realistic bounds
    const hitRate = isTrailOrOffroad ? 0.16 : (isCycling ? 0.24 : 0.25);
    const fromIntersections = Math.round(candidates.reduce((sum, c) => sum + hitRate * Math.min(1.25, c.weight), 0));
    const minStops = distMi >= (isCycling ? 5 : 1.5)
      ? Math.max(1, isCycling ? Math.floor(distMi / 10) : Math.max(Math.floor(distMi / 2.6), Math.floor(estRunMin / 16)))
      : 0;
    const maxStops = Math.min(40, Math.max(minStops, isCycling ? Math.ceil(distMi / 4.0) : Math.ceil(Math.max(distMi / 1.1, estRunMin / 8))));
    const rawDesired = isCycling
      ? Math.round(distBase * 0.68 + fromIntersections * 0.42 + (rng() - 0.35))
      : Math.round(Math.max(distBase, timeBase) * 0.72 + fromIntersections * 0.38 + (rng() - 0.3));
    const desiredCount = Math.max(minStops, Math.min(maxStops, rawDesired));

    // Weighted pick of real intersections first
    const pool = candidates.slice().sort((a, b) => (b.weight + rng() * 0.6) - (a.weight + rng() * 0.6));
    const minFracGap = Math.max(0.025, (isCycling ? 750 : 380) / totalDistM);
    const chosenFracs = [];
    for (const c of pool) {
      if (pausePlan.length >= desiredCount) break;
      if (chosenFracs.some((f) => Math.abs(f - c.frac) < minFracGap)) continue;
      const heavy = c.weight >= 1.3;
      const baseDur = isCycling ? (heavy ? 38 : 24) : (heavy ? 34 : 22);
      const dur = Math.max(12, Math.round(baseDur * (0.78 + rng() * 0.6)));
      pausePlan.push({ frac: c.frac, durationSec: dur, reason: c.kind });
      chosenFracs.push(c.frac);
    }

    // Fill remaining distance/time-based stops evenly where there aren't already pauses
    const remaining = Math.max(0, desiredCount - pausePlan.length);
    for (let i = 0; i < remaining; i++) {
      let bestF = (i + 1) / (remaining + 1) + (rng() - 0.5) * 0.08;
      bestF = Math.max(0.07, Math.min(0.93, bestF));
      if (chosenFracs.some((f) => Math.abs(f - bestF) < minFracGap)) {
        bestF = Math.max(0.07, Math.min(0.93, bestF + minFracGap * 1.15));
      }
      if (chosenFracs.some((f) => Math.abs(f - bestF) < minFracGap * 0.55)) continue;
      const dur = Math.max(14, Math.round((isCycling ? 32 : 28) * (0.75 + rng() * 0.65)));
      pausePlan.push({ frac: bestF, durationSec: dur, reason: 'distance' });
      chosenFracs.push(bestF);
    }

    // Add realistic water / fuel / restroom stops on longer rides (>= 30 mi) & longer runs (>= ~50 min or >= 7 mi)
    const addFuel = isCycling ? distMi >= 30 : (estRunMin >= 50 || distMi >= 7);
    if (addFuel) {
      const fuelCount = isCycling
        ? Math.min(6, Math.max(1, Math.floor(distMi / 40)))
        : Math.min(6, Math.max(1, Math.floor(estRunMin / 52)));
      for (let i = 0; i < fuelCount; i++) {
        const targetF = Math.max(0.18, Math.min(0.88, (i + 1) / (fuelCount + 1) + (rng() - 0.5) * 0.06));
        const fuelDur = Math.round((isCycling ? 155 : 115) * (0.78 + rng() * 0.5));
        const near = pausePlan.find((p) => Math.abs(p.frac - targetF) < 0.07);
        if (near) {
          near.durationSec = Math.max(near.durationSec, fuelDur);
          near.reason = 'fuel';
        } else if (pausePlan.length < 40) {
          pausePlan.push({ frac: targetF, durationSec: fuelDur, reason: 'fuel' });
        }
      }
    }

    // Scale running stop durations smoothly to match total run duration (~5-6m at 1h, ~10-13m at 22mi/165m)
    if (!isCycling && pausePlan.length > 0 && estRunMin >= 10) {
      const perMinSec = estRunMin <= 65 ? 5.6 : (3.8 + 117 / estRunMin);
      const trailScale = isTrailOrOffroad ? 0.85 : 1.0;
      const targetStopSec = Math.round(estRunMin * perMinSec * trailScale * (0.91 + rng() * 0.16));
      const curTotal = pausePlan.reduce((sum, p) => sum + p.durationSec, 0);
      if (curTotal > 0 && targetStopSec > curTotal * 1.08) {
        const scale = Math.min(2.6, targetStopSec / curTotal);
        for (const p of pausePlan) {
          const cap = p.reason === 'fuel' ? 240 : 75;
          p.durationSec = Math.max(12, Math.min(cap, Math.round(p.durationSec * scale)));
        }
      }
    }

    pausePlan.sort((a, b) => a.frac - b.frac);
    stopMeta.fuelCount = pausePlan.filter((p) => p.reason === 'fuel').length;
    stopMeta.intersectionCount = pausePlan.filter((p) => p.reason !== 'fuel' && p.reason !== 'distance').length;
  } else if (!autoStops) {
    const numPauses = Math.max(0, Math.min(40, Number(config.numPauses ?? 0)));
    const pauseAvgSec = Math.max(5, Number(config.pauseDurationSec ?? 22));
    for (let i = 0; i < numPauses; i++) {
      pausePlan.push({
        frac: (i + 1) / (numPauses + 1) + (rng() - 0.5) * 0.07,
        durationSec: Math.max(5, Math.round(pauseAvgSec * (0.7 + rng() * 0.6))),
        reason: 'manual',
      });
    }
    pausePlan.sort((a, b) => a.frac - b.frac);
  }
  stopMeta.count = pausePlan.length;
  stopMeta.totalPauseSec = pausePlan.reduce((sum, p) => sum + p.durationSec, 0);
  let nextPauseIdx = 0;

  // Ornstein-Uhlenbeck correlated noise state for natural pacing
  let ouPace = 0;
  let ouCad = 0;
  let ouGpsN = 0;
  let ouGpsE = 0;
  let gpsSmoothN = 0;
  let gpsSmoothE = 0;
  const maxSeconds = 60 * 60 * 48; // 48-hour safety cap for ultras & long rides

  // First pass: position, speed, grade, elevation, pauses
  const rawEle = [];
  while (distM < totalDistM && timerSec < maxSeconds) {
    const u = distM / totalDistM;
    const altHere = eleFn(Math.min(totalDistM, distM));
    const lookAhead = 25;
    const altAhead = eleFn(Math.min(totalDistM, distM + lookAhead));
    const altBack = eleFn(Math.max(0, distM - lookAhead));
    const span = Math.min(totalDistM, distM + lookAhead) - Math.max(0, distM - lookAhead);
    const grade = span > 1 ? Math.max(-0.28, Math.min(0.28, (altAhead - altBack) / span)) : 0;

    // Optional per-split override (or structured interval phase target)
    const splitIdx = Math.floor(distM / splitLengthM);
    let targetSpd = baseSpeedMs;
    if (strategy === 'intervals' && curPhase) {
      targetSpd = currentIntervalTargetSpd();
    } else if (splitOverrides[splitIdx] != null && Number(splitOverrides[splitIdx]) > 0) {
      targetSpd = isCycling
        ? Number(splitOverrides[splitIdx]) / 3.6
        : 1000 / Number(splitOverrides[splitIdx]);
    } else {
      targetSpd *= strategyMultiplier(u);
      if (isCycling) {
        const estHours = Math.max(0.1, (totalDistM / Math.max(1, baseSpeedMs)) / 3600);
        // Smooth endurance fade: minimal under 45m, ~4-5% power fade at 1h, ~10% at 2h, ~15% at 3h, ~20-23% on 4-5h+ rides
        const fadeScale = strategy === 'progression' ? 0.25 : (strategy === 'race' ? 1.15 : 1.0);
        const bikeFadeMax = Math.min(0.095, Math.max(0, (estHours - 0.35) * 0.025)) * fadeScale;
        if (bikeFadeMax > 0) {
          const bikeFadeShape = Math.pow(Math.max(0, (u - 0.16) / 0.84), 1.35);
          targetSpd *= (1 + bikeFadeMax * 0.36 - bikeFadeMax * bikeFadeShape);
        }
      }
    }

    // Grade adjustment via Minetti (running) or cycling power-grade equilibrium
    let gradeMult = 1.0;
    if (isRunning) {
      // Runners keep roughly similar effort (or slightly lower uphill), so speed scales ~ 1 / cost^0.78
      const costRatio = minettiCostRatio(grade);
      gradeMult = Math.pow(1 / costRatio, 0.78);
      if (grade < -0.10) gradeMult = Math.min(1.22, gradeMult); // braking limit on steep descents
      gradeMult = Math.max(0.32, Math.min(1.28, gradeMult));
    } else {
      // Cycling slows dramatically uphill, accelerates downhill
      if (grade >= 0) {
        gradeMult = 1 / (1 + grade * 12.5);
      } else {
        gradeMult = Math.min(1.85, 1 + Math.abs(grade) * 9.0);
      }
      gradeMult = Math.max(0.22, gradeMult);
    }

    // Smooth correlated pace micro-variability (OU process, tau ~ 18s)
    const sigma = paceVariabilityPct / 100;
    ouPace = ouPace * 0.94 + gaussianRand(rng) * sigma * 0.34;
    ouPace = Math.max(-0.20, Math.min(0.20, ouPace));

    // Gentle start acceleration in first 5s
    const startRamp = timerSec < 5 ? 0.55 + (timerSec / 5) * 0.45 : 1.0;
    const speed = Math.max(0.5, targetSpd * gradeMult * (1 + ouPace) * startRamp);

    // Coordinates (interpolated from real route)
    const routeD = routeDistM > 0 ? Math.min(routeDistM, (distM / totalDistM) * routeDistM) : 0;
    const pt = interpolateAtDistance(effectivePts, cumDists, routeD);

    // Realistic dual-band GNSS (L1+L5) drift: slow correlated multipath wander + Kalman-like low-pass smoothing
    // so the trace glides naturally along the road instead of zigzagging side-to-side, while never looking ruler-straight.
    if (hasGps && gpsJitterM > 0) {
      const stepNoise = gpsJitterM * 0.14;
      ouGpsN = ouGpsN * 0.972 + gaussianRand(rng) * stepNoise;
      ouGpsE = ouGpsE * 0.972 + gaussianRand(rng) * stepNoise;
      const maxDrift = gpsJitterM * 1.15;
      const rDrift = Math.hypot(ouGpsN, ouGpsE);
      if (rDrift > maxDrift) {
        const k = maxDrift / rDrift;
        ouGpsN *= k;
        ouGpsE *= k;
      }
      gpsSmoothN += (ouGpsN - gpsSmoothN) * 0.12;
      gpsSmoothE += (ouGpsE - gpsSmoothE) * 0.12;
    } else {
      ouGpsN = 0;
      ouGpsE = 0;
      gpsSmoothN = 0;
      gpsSmoothE = 0;
    }
    const drifted = offsetLatLng(pt.lat, pt.lng, gpsSmoothN, gpsSmoothE);
    const gpsAcc = Math.max(1.5, Math.min(9, 2.2 + Math.hypot(gpsSmoothN, gpsSmoothE) * 0.45 + rng() * 1.2));

    rawEle.push(altHere);
    records.push({
      timerSec,
      unixSec: startUnixSec + timerSec + elapsedOffsetSec,
      lat: drifted.lat,
      lng: drifted.lng,
      alt: altHere,
      dist: distM * (1 - distanceFilterPct / 100),
      trueDist: distM,
      speed,
      grade,
      gpsAcc,
      hr: 0,
      power: 0,
      cadence: 0,
      temp: ambientTempC,
      vo: 0,
      gct: 0,
      stepLen: 0,
      kcalAccum: 0,
      isIntervalHard: Boolean(curPhase && curPhase.kind === 'work'),
      intervalPhase: curPhase ? curPhase.label : null,
      intervalKind: curPhase ? curPhase.kind : null,
    });

    // Inject planned pause after this second?
    if (nextPauseIdx < pausePlan.length && u >= pausePlan[nextPauseIdx].frac) {
      const plan = pausePlan[nextPauseIdx];
      const pauseDur = Math.max(5, Math.round(plan.durationSec));
      const stopUnixSec = startUnixSec + timerSec + elapsedOffsetSec + 1;
      elapsedOffsetSec += pauseDur;
      pauses.push({
        afterIndex: records.length - 1,
        stopUnixSec,
        resumeUnixSec: stopUnixSec + pauseDur,
        durationSec: pauseDur,
        atDistM: distM,
        reason: plan.reason,
      });
      nextPauseIdx++;
    }

    if (curPhase) advanceIntervalPhase(speed);
    distM += speed;
    timerSec += 1;
  }

  // Smooth elevation slightly like Suunto FusedAlti™ barometer + tiny +/-0.12m barometric precision noise
  const smoothedEle = smoothArray(rawEle, 5);
  const startEle = smoothedEle[0] ?? 20;

  let ascentM = 0;
  let descentM = 0;
  let minAlt = Infinity;
  let maxAlt = -Infinity;
  let prevAscEle = smoothedEle[0] ?? 0;

  for (let i = 0; i < records.length; i++) {
    const alt = smoothedEle[i] + (rng() - 0.5) * 0.2;
    records[i].alt = alt;
    if (alt < minAlt) minAlt = alt;
    if (alt > maxAlt) maxAlt = alt;
    // Hysteresis threshold (1.2m) matching barometric altimeters
    const delta = alt - prevAscEle;
    if (delta > 1.2) {
      ascentM += delta;
      prevAscEle = alt;
    } else if (delta < -1.2) {
      descentM += Math.abs(delta);
      prevAscEle = alt;
    }
  }

  // Recompute smooth grade from final smoothed elevation
  for (let i = 0; i < records.length; i++) {
    const lo = Math.max(0, i - 6);
    const hi = Math.min(records.length - 1, i + 6);
    const dAlt = records[hi].alt - records[lo].alt;
    const dDist = records[hi].trueDist - records[lo].trueDist;
    records[i].grade = dDist > 2 ? Math.max(-0.28, Math.min(0.28, dAlt / dDist)) : 0;
  }

  // Second pass: Coupled Power, Cadence, Running Dynamics, Heart Rate (with lag & drift!), Calories, Temperature
  const baseCadenceRun = Number(config.baseCadence ?? (isCycling ? 86 : 195));
  let hrState = Math.min(108, Math.max(restHr + 18, restHr + 28 + gaussianRand(rng) * 3));
  let totalKcal = 0;
  let totalWorkJ = 0;
  let totalSteps = 0;
  let wristTempState = ambientTempC + 2.8; // Watch starts slightly warm from wrist

  // Threshold pace estimate for HR mapping (~VO2max/LTHR derived)
  const thresholdSpeedMs = isCycling
    ? Math.pow(ftp / 0.22, 1 / 2.75) / 3.6 * 3.6 // roughly ~10.5 m/s at 250W
    : 1000 / Math.max(195, Math.min(420, (54 / vo2max) * 255)); // ~4:15/km at VO2max 54

  // Pause recovery lookup
  const pauseBeforeIdx = new Map();
  for (const p of pauses) {
    pauseBeforeIdx.set(p.afterIndex + 1, p.durationSec);
  }

  // Track cadence-lock glitch window if OHR artifacts enabled
  const glitchStart = ohrArtifacts ? Math.floor(records.length * (0.22 + rng() * 0.2)) : -1;
  const glitchEnd = ohrArtifacts ? glitchStart + Math.min(95, Math.floor(records.length * 0.06)) : -1;

  const hrZonesSec = [0, 0, 0, 0, 0];
  const powerZonesSec = [0, 0, 0, 0, 0];
  const speedZonesSec = [0, 0, 0, 0, 0];
  const powerArr = [];
  let accumulatedPower = 0;

  // 5 speed zones relative to base target speed
  const spdZoneBounds = [
    baseSpeedMs * 0.72,
    baseSpeedMs * 0.88,
    baseSpeedMs * 1.00,
    baseSpeedMs * 1.12,
  ];

  // Power meter sensor metadata & optional target average watts override
  const powerMeterEnabled = config.powerMeterEnabled !== false;
  const pmPreset = getPowerMeterPreset(config.powerMeterSensor, isCycling);
  const powerMeterMeta = {
    enabled: powerMeterEnabled,
    sensorId: pmPreset.id,
    label: pmPreset.label,
    productName: pmPreset.productName,
    manufacturer: pmPreset.manufacturer,
    product: pmPreset.product,
    deviceType: pmPreset.deviceType,
    sourceType: pmPreset.sourceType,
    softwareVersion: pmPreset.softwareVersion,
    hardwareVersion: pmPreset.hardwareVersion,
    serialPrefix: pmPreset.serialPrefix,
    dualSided: Boolean(pmPreset.dualSided),
  };

  // Precompute raw physics power so optional targetAvgPower scales climbs/coasting/intervals coherently
  const rawPowers = new Float32Array(records.length);
  let rawPwrSum = 0;
  let activePwrCount = 0;
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const u = i / Math.max(1, records.length - 1);
    const v = r.speed;
    const g = r.grade;
    let p = 0;
    if (isRunning) {
      const m = weightKg;
      const flatW = 1.035 * m * v;
      const slopeFactor = minettiCostRatio(g) - 1;
      const gradeW = slopeFactor * m * v * 0.88;
      const airW = 0.5 * 0.24 * 1.225 * v ** 3;
      const formDrift = 1 + 0.015 * u;
      p = Math.max(85, (flatW + gradeW + airW) * formDrift + gaussianRand(rng) * 4.5);
    } else {
      const mTotal = weightKg + 8.5;
      const gravW = mTotal * 9.80665 * Math.sin(Math.atan(g)) * v;
      const rollW = mTotal * 9.80665 * 0.0045 * Math.cos(Math.atan(g)) * v;
      const aeroW = 0.5 * 0.32 * 1.225 * v ** 3;
      const rawW = (gravW + rollW + aeroW) / 0.97;
      p = rawW < 18 && g < -0.025 ? 0 : Math.max(0, Math.min(1200, rawW + gaussianRand(rng) * 8));
    }
    rawPowers[i] = p;
    rawPwrSum += p;
    if (p > 0) activePwrCount++;
  }

  const targetAvgPower = Number(config.targetAvgPower);
  const rawMeanAll = records.length > 0 ? rawPwrSum / records.length : 0;
  const powerScale = Number.isFinite(targetAvgPower) && targetAvgPower > 0 && rawMeanAll > 1 && activePwrCount > 0
    ? Math.max(0.25, Math.min(4.0, targetAvgPower / rawMeanAll))
    : 1.0;

  // Dual-sided power meter state (correlated L/R asymmetry + TE/PS drift)
  const baseRightBal = 50.6 + (rng() - 0.5) * 1.4; // realistic ~49.9% - 51.3% right bias
  let ouBal = 0;
  let ouTe = 0;
  let ouPs = 0;

  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const u = i / Math.max(1, records.length - 1);
    const v = r.speed;
    const g = r.grade;

    // --- POWER MODEL (scaled cleanly if user set Target Avg W) ---
    const power = rawPowers[i] === 0
      ? 0
      : Math.max(isRunning ? 50 : 1, Math.min(isRunning ? 1400 : 1800, rawPowers[i] * powerScale));
    r.power = power;
    accumulatedPower += Math.round(power);
    r.accumulatedPower = accumulatedPower;
    powerArr.push(power);
    totalWorkJ += power;

    // --- DUAL-SIDED POWER METER DYNAMICS (L/R balance, TE, PS) ---
    if (powerMeterEnabled && power > 0) {
      ouBal = ouBal * 0.90 + gaussianRand(rng) * 0.28;
      // Climbing / fatigue nudges asymmetry slightly
      const gradeAsym = Math.max(-0.6, Math.min(0.8, g * 8));
      const fatigueAsym = 0.35 * u;
      const rightBal = Math.max(46.0, Math.min(54.5, baseRightBal + gradeAsym + fatigueAsym + ouBal));
      r.rightBalancePct = rightBal;

      if (isCycling) {
        ouTe = ouTe * 0.88 + gaussianRand(rng) * 0.9;
        ouPs = ouPs * 0.88 + gaussianRand(rng) * 0.6;
        const relPwr = Math.max(0.4, Math.min(1.4, power / Math.max(80, ftp)));
        const baseTe = 71 + relPwr * 8.5 + Math.max(0, g * 35);
        const asymShift = (rightBal - 50) * 0.65;
        r.rightTe = Math.max(58, Math.min(92, baseTe + asymShift + ouTe));
        r.leftTe = Math.max(58, Math.min(92, baseTe - asymShift + ouTe + gaussianRand(rng) * 0.35));
        const basePs = 21 + relPwr * 5.0 + Math.max(0, g * 18);
        r.rightPs = Math.max(14, Math.min(38, basePs + asymShift * 0.35 + ouPs));
        r.leftPs = Math.max(14, Math.min(38, basePs - asymShift * 0.35 + ouPs + gaussianRand(rng) * 0.25));
      } else {
        r.leftTe = null; r.rightTe = null; r.leftPs = null; r.rightPs = null;
      }
    } else {
      r.rightBalancePct = null; r.leftTe = null; r.rightTe = null; r.leftPs = null; r.rightPs = null;
    }

    // --- CADENCE & RUNNING DYNAMICS ---
    ouCad = ouCad * 0.90 + gaussianRand(rng) * 0.65;
    if (isRunning) {
      // Cadence scales with speed and mildly rises on moderate uphill, drops slightly on steep hike
      const speedRef = baseSpeedMs;
      const speedDelta = (v - speedRef) / Math.max(0.5, speedRef);
      const gradeAdj = g > 0.12 ? -10 * (g - 0.12) * 3 : g * 18;
      const fatigueDrop = -2.2 * u;
      const cad = Math.max(115, Math.min(215, baseCadenceRun + speedDelta * 18 + gradeAdj + fatigueDrop + ouCad));
      r.cadence = cad;
      totalSteps += cad / 60;

      // Exact step length in mm: v (m/s) / (cad / 60 steps/s) * 1000
      const stepLenMm = Math.max(450, Math.min(2200, (v / Math.max(1.0, cad / 60)) * 1000));
      // Vertical oscillation (mm): ~65-105mm, decreases slightly at faster turnover
      const voMm = Math.max(55, Math.min(130, 96 - (cad - 165) * 0.45 + (v - 3.0) * 3.5 + gaussianRand(rng) * 1.2));
      // Ground contact time (ms): ~180-310ms, faster speed -> shorter GCT
      const gctMs = Math.max(165, Math.min(340, 295 - (v - 2.2) * 28 + gaussianRand(rng) * 2.5));
      r.stepLen = stepLenMm;
      r.vo = voMm;
      r.gct = gctMs;
      r.verticalRatio = Math.max(4.5, Math.min(15, (voMm / Math.max(400, stepLenMm)) * 100));
    } else {
      // Cycling cadence: 0 when coasting downhill, ~75-100 rpm otherwise
      if (power === 0 && g < -0.025) {
        r.cadence = 0;
      } else {
        const gradeDrop = g > 0.04 ? -Math.min(22, (g - 0.04) * 240) : 0;
        const pwrBoost = (power - ftp * 0.75) / ftp * 12;
        r.cadence = Math.max(45, Math.min(118, baseCadenceRun + gradeDrop + pwrBoost + ouCad * 1.6));
      }
      totalSteps += r.cadence / 60;
      r.verticalRatio = 0;
    }

    // --- HEART RATE (Physiological First-Order Lag + Drift + Warmup + Temp) ---
    // If paused right before this second, let HR recover realistically during the stop!
    if (pauseBeforeIdx.has(i)) {
      const stopDur = pauseBeforeIdx.get(i);
      const recTarget = restHr + 34;
      const tauRec = 55 * hrLagScale;
      hrState = recTarget + (hrState - recTarget) * Math.exp(-stopDur / tauRec);
    }

    // Intensity ratio relative to threshold power (FTP)
    const intensity = isCycling
      ? Math.max(0.25, Math.min(1.45, power / Math.max(100, ftp)))
      : Math.max(0.35, Math.min(1.38, power / Math.max(120, ftp)));

    // Steady-state target HR from intensity (calibrated so easy sits ~68% HRmax, steady ~77% HRmax, tempo ~86% HRmax)
    const hrr = maxHr - restHr;
    const baseHrFrac = 0.16 + 0.68 * Math.pow(Math.min(1.30, intensity), 1.25);
    let targetHr = restHr + hrr * Math.min(0.99, baseHrFrac);

    // Optional cardiac drift over time (+ aerobic decoupling on long rides + warmer weather mild thermal HR lift)
    const heatFactor = Math.max(0, (ambientTempC - 16) * 0.35); // bpm
    const rideHours = isCycling ? Math.max(0.1, (records.length || 1) / 3600) : 0;
    const decouplingPct = isCycling && strategy !== 'intervals'
      ? Math.min(11, Math.max(0, (rideHours - 0.5) * 2.5))
      : 0;
    const driftFactor = ((cardiacDriftPct + decouplingPct) / 100) * u * (intensity > 0.6 ? 1.0 : 0.65);
    targetHr += targetHr * driftFactor * 0.62 + heatFactor * Math.min(1, u * 2.5);

    // Apply asymmetric exponential cardiac lag (faster rise on hard surges, slower recovery)
    const isRising = targetHr > hrState;
    const tau = (isRising ? 28 : 48) * hrLagScale;
    hrState += (targetHr - hrState) * (1 - Math.exp(-1 / Math.max(5, tau)));

    // Add realistic beat-to-beat sensor wobble
    let measuredHr = hrState + gaussianRand(rng) * (ohrArtifacts ? 1.6 : 0.9);
    if (ohrArtifacts && i >= glitchStart && i <= glitchEnd) {
      // Simulate brief optical wrist HR cadence lock toward cadence/spm
      const blend = Math.sin(((i - glitchStart) / Math.max(1, glitchEnd - glitchStart)) * Math.PI);
      measuredHr = measuredHr * (1 - blend * 0.55) + Math.min(maxHr - 2, r.cadence) * (blend * 0.55);
    }
    r.hr = Math.max(restHr + 8, Math.min(maxHr, measuredHr));

    // --- TEMPERATURE (ambient - elevation lapse rate + wrist warmth equilibrium) ---
    const lapse = ((r.alt - startEle) / 100) * -0.65;
    const airTemp = ambientTempC + lapse;
    // Slight cooling from air speed on bike, wrist warmth retention while running
    const targetWrist = airTemp + (isCycling ? 1.2 : 2.2);
    wristTempState += (targetWrist - wristTempState) * 0.008;
    r.temp = wristTempState + gaussianRand(rng) * 0.08;

    // --- CALORIES (computed after targetAvgHr steering below so HR matches final curve) ---

    // --- ZONE ACCUMULATION ---
    if (r.hr < hrZoneBounds[0]) hrZonesSec[0]++;
    else if (r.hr < hrZoneBounds[1]) hrZonesSec[1]++;
    else if (r.hr < hrZoneBounds[2]) hrZonesSec[2]++;
    else if (r.hr < hrZoneBounds[3]) hrZonesSec[3]++;
    else hrZonesSec[4]++;

    if (r.power < pwrZoneBounds[0]) powerZonesSec[0]++;
    else if (r.power < pwrZoneBounds[1]) powerZonesSec[1]++;
    else if (r.power < pwrZoneBounds[2]) powerZonesSec[2]++;
    else if (r.power < pwrZoneBounds[3]) powerZonesSec[3]++;
    else powerZonesSec[4]++;

    if (r.speed < spdZoneBounds[0]) speedZonesSec[0]++;
    else if (r.speed < spdZoneBounds[1]) speedZonesSec[1]++;
    else if (r.speed < spdZoneBounds[2]) speedZonesSec[2]++;
    else if (r.speed < spdZoneBounds[3]) speedZonesSec[3]++;
    else speedZonesSec[4]++;
  }

  // Optional direct Target Avg HR steering (keeps warm-up, hills, pauses, lag & drift intact!)
  const desiredAvgHr = Number(config.targetAvgHr);
  if (Number.isFinite(desiredAvgHr) && desiredAvgHr >= restHr + 25 && desiredAvgHr <= maxHr - 2 && records.length > 0) {
    const curAvgHr = records.reduce((a, r) => a + r.hr, 0) / records.length;
    const shift = desiredAvgHr - curAvgHr;
    hrZonesSec[0] = hrZonesSec[1] = hrZonesSec[2] = hrZonesSec[3] = hrZonesSec[4] = 0;
    for (let i = 0; i < records.length; i++) {
      // Smoothly ramp in shift over first 45s so warm-up stays organic near standing HR
      const ramp = Math.min(1, i / 45);
      const nextHr = Math.max(restHr + 10, Math.min(maxHr, records[i].hr + shift * ramp));
      records[i].hr = nextHr;
      if (nextHr < hrZoneBounds[0]) hrZonesSec[0]++;
      else if (nextHr < hrZoneBounds[1]) hrZonesSec[1]++;
      else if (nextHr < hrZoneBounds[2]) hrZonesSec[2]++;
      else if (nextHr < hrZoneBounds[3]) hrZonesSec[3]++;
      else hrZonesSec[4]++;
    }
  }

  // Active calorie burn (computed on final steered HR & power — matches Suunto/Strava without double-counting BMR)
  totalKcal = 0;
  const hrrSpan = Math.max(40, maxHr - restHr);
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    let kcalPerSec = 0;
    if (isCycling) {
      // Power-meter standard: gross efficiency ~24% => 1 kJ mechanical work ≈ 1.00 kcal
      kcalPerSec = r.power / 1000;
    } else {
      // Net running cost (~0.90 kcal/kg/km * Minetti grade ratio), gently modulated by relative HRR
      const mechKcalSec = 0.90 * weightKg * (r.speed / 1000) * minettiCostRatio(r.grade);
      const hrRel = Math.max(0.2, Math.min(1.0, (r.hr - restHr) / hrrSpan));
      kcalPerSec = mechKcalSec * (0.93 + 0.14 * hrRel);
    }
    totalKcal += kcalPerSec;
    r.kcalAccum = totalKcal;
  }

  // Build exact splits (km or mi)
  const laps = [];
  let lapStartIdx = 0;
  let nextLapDist = splitLengthM;

  const finalizeLap = (startIdx, endIdx, lapIndex) => {
    const slice = records.slice(startIdx, endIdx + 1);
    if (slice.length === 0) return;
    const first = slice[0];
    const last = slice[slice.length - 1];
    const lapDist = Math.max(1, last.dist - first.dist + (startIdx === 0 ? 0 : slice[0].speed));
    const timerT = slice.length;
    const elapsedT = Math.max(timerT, last.unixSec - first.unixSec + 1);

    let sumHr = 0, maxH = 0, minH = 999;
    let sumPwr = 0, maxP = 0;
    let sumCad = 0, maxC = 0, cadCnt = 0;
    let sumSpd = 0, maxS = 0;
    let sumTemp = 0, maxT = -999;
    let sumVo = 0, sumGct = 0, sumSl = 0, sumVr = 0;
    let sumBal = 0, balCnt = 0;
    let sumLTe = 0, sumRTe = 0, sumLPs = 0, sumRPs = 0, teCnt = 0;
    let sumGrade = 0, maxPosG = 0, maxNegG = 0;
    let lapAsc = 0, lapDesc = 0;
    let lapMinAlt = Infinity, lapMaxAlt = -Infinity;
    let prevA = slice[0].alt;
    let lapSteps = 0;
    let lapWorkJ = 0;
    let eqFlatDist = 0;

    for (const r of slice) {
      sumHr += r.hr;
      if (r.hr > maxH) maxH = r.hr;
      if (r.hr < minH) minH = r.hr;
      sumPwr += r.power;
      lapWorkJ += r.power;
      if (r.power > maxP) maxP = r.power;
      if (r.rightBalancePct != null) { sumBal += r.rightBalancePct; balCnt++; }
      if (r.leftTe != null && r.rightTe != null) {
        sumLTe += r.leftTe; sumRTe += r.rightTe;
        sumLPs += r.leftPs; sumRPs += r.rightPs;
        teCnt++;
      }
      if (r.cadence > 0) { sumCad += r.cadence; cadCnt++; }
      if (r.cadence > maxC) maxC = r.cadence;
      sumSpd += r.speed;
      if (r.speed > maxS) maxS = r.speed;
      sumTemp += r.temp;
      if (r.temp > maxT) maxT = r.temp;
      sumVo += r.vo;
      sumGct += r.gct;
      sumSl += r.stepLen;
      sumVr += r.verticalRatio || 0;
      const gPct = r.grade * 100;
      sumGrade += gPct;
      if (gPct > maxPosG) maxPosG = gPct;
      if (gPct < maxNegG) maxNegG = gPct;
      if (r.alt < lapMinAlt) lapMinAlt = r.alt;
      if (r.alt > lapMaxAlt) lapMaxAlt = r.alt;
      const dA = r.alt - prevA;
      if (dA > 1.0) { lapAsc += dA; prevA = r.alt; }
      else if (dA < -1.0) { lapDesc += Math.abs(dA); prevA = r.alt; }
      lapSteps += r.cadence / 60;
      eqFlatDist += r.speed * minettiCostRatio(r.grade);
    }

    const kcalPrev = startIdx > 0 ? records[startIdx - 1].kcalAccum : 0;
    const lapCalories = Math.max(1, last.kcalAccum - kcalPrev);
    const lapAvgSpeed = lapDist / timerT;
    const lapGapSpeed = eqFlatDist / timerT;

    laps.push({
      index: lapIndex,
      label: slice[0].intervalPhase || null,
      intervalKind: slice[0].intervalKind || null,
      startIdx,
      endIdx,
      startUnixSec: first.unixSec,
      endUnixSec: last.unixSec,
      startLat: first.lat,
      startLng: first.lng,
      endLat: last.lat,
      endLng: last.lng,
      distanceM: lapDist,
      timerSec: timerT,
      elapsedSec: elapsedT,
      avgSpeed: lapAvgSpeed,
      gapSpeed: lapGapSpeed,
      maxSpeed: maxS,
      avgHr: sumHr / slice.length,
      maxHr: maxH,
      minHr: minH,
      avgPower: sumPwr / slice.length,
      maxPower: maxP,
      np: computeNormalizedPower(slice.map((x) => x.power)),
      workJ: lapWorkJ,
      avgRightBalancePct: balCnt > 0 ? sumBal / balCnt : null,
      avgLeftTe: teCnt > 0 ? sumLTe / teCnt : null,
      avgRightTe: teCnt > 0 ? sumRTe / teCnt : null,
      avgLeftPs: teCnt > 0 ? sumLPs / teCnt : null,
      avgRightPs: teCnt > 0 ? sumRPs / teCnt : null,
      avgCadence: cadCnt > 0 ? sumCad / cadCnt : 0,
      maxCadence: maxC,
      steps: Math.round(lapSteps),
      cycles: Math.round(lapSteps),
      calories: lapCalories,
      ascentM: lapAsc,
      descentM: lapDesc,
      elevDelta: last.alt - first.alt,
      minAlt: lapMinAlt,
      maxAlt: lapMaxAlt,
      avgGrade: sumGrade / slice.length,
      maxPosGrade: maxPosG,
      maxNegGrade: maxNegG,
      avgTemp: sumTemp / slice.length,
      maxTemp: maxT,
      avgVo: sumVo / slice.length,
      avgGct: sumGct / slice.length,
      avgStepLen: sumSl / slice.length,
      avgVerticalRatio: sumVr / slice.length,
    });
  };

  if (strategy === 'intervals' && records.length > 0 && records[0].intervalPhase) {
    for (let i = 1; i < records.length; i++) {
      if (records[i].intervalPhase !== records[lapStartIdx].intervalPhase) {
        finalizeLap(lapStartIdx, i - 1, laps.length);
        lapStartIdx = i;
      }
    }
    if (lapStartIdx < records.length) {
      finalizeLap(lapStartIdx, records.length - 1, laps.length);
    }
  } else {
    for (let i = 0; i < records.length; i++) {
      if (records[i].trueDist >= nextLapDist && i > lapStartIdx + 10) {
        finalizeLap(lapStartIdx, i, laps.length);
        lapStartIdx = i + 1;
        nextLapDist += splitLengthM;
      }
    }
    if (lapStartIdx < records.length) {
      finalizeLap(lapStartIdx, records.length - 1, laps.length);
    }
  }

  // Session summary aggregates
  const n = Math.max(1, records.length);
  const lastRec = records[records.length - 1];
  const totalReportedDistM = lastRec ? lastRec.dist : 0;
  const totalTimerSec = records.length;
  const totalPauseSec = pauses.reduce((acc, p) => acc + p.durationSec, 0);
  const totalElapsedSec = totalTimerSec + totalPauseSec;
  const endUnixSec = startUnixSec + totalElapsedSec;

  const avgHr = records.reduce((a, r) => a + r.hr, 0) / n;
  const maxHrActual = Math.max(...records.map((r) => r.hr));
  const minHrActual = Math.min(...records.map((r) => r.hr));
  const nonZeroCad = records.filter((r) => r.cadence > 0);
  const avgCadence = nonZeroCad.length > 0 ? nonZeroCad.reduce((a, r) => a + r.cadence, 0) / nonZeroCad.length : 0;
  const maxCadence = Math.max(...records.map((r) => r.cadence));
  const avgPower = records.reduce((a, r) => a + r.power, 0) / n;
  const maxPower = Math.max(...records.map((r) => r.power));
  const np = computeNormalizedPower(powerArr);
  const ifactor = np / Math.max(60, ftp);
  const tss = ((totalTimerSec * np * ifactor) / (ftp * 3600)) * 100;
  const balRecs = records.filter((r) => r.rightBalancePct != null);
  const avgRightBalancePct = balRecs.length > 0 ? balRecs.reduce((a, r) => a + r.rightBalancePct, 0) / balRecs.length : null;
  const teRecs = records.filter((r) => r.leftTe != null && r.rightTe != null);
  const avgLeftTe = teRecs.length > 0 ? teRecs.reduce((a, r) => a + r.leftTe, 0) / teRecs.length : null;
  const avgRightTe = teRecs.length > 0 ? teRecs.reduce((a, r) => a + r.rightTe, 0) / teRecs.length : null;
  const avgLeftPs = teRecs.length > 0 ? teRecs.reduce((a, r) => a + r.leftPs, 0) / teRecs.length : null;
  const avgRightPs = teRecs.length > 0 ? teRecs.reduce((a, r) => a + r.rightPs, 0) / teRecs.length : null;
  const avgSpeed = totalReportedDistM / Math.max(1, totalTimerSec);
  const maxSpeed = Math.max(...records.map((r) => r.speed));
  const avgTemp = records.reduce((a, r) => a + r.temp, 0) / n;
  const maxTemp = Math.max(...records.map((r) => r.temp));
  const avgVo = isRunning ? records.reduce((a, r) => a + r.vo, 0) / n : 0;
  const avgGct = isRunning ? records.reduce((a, r) => a + r.gct, 0) / n : 0;
  const avgStepLen = isRunning ? records.reduce((a, r) => a + r.stepLen, 0) / n : 0;
  const avgVerticalRatio = isRunning ? records.reduce((a, r) => a + (r.verticalRatio || 0), 0) / n : 0;
  const gapSpeed = records.reduce((a, r) => a + r.speed * minettiCostRatio(r.grade), 0) / n;

  let avgGrade = 0, maxPosGrade = 0, maxNegGrade = 0;
  let necLat = -90, necLong = -180, swcLat = 90, swcLong = 180;
  for (const r of records) {
    const gPct = r.grade * 100;
    avgGrade += gPct;
    if (gPct > maxPosGrade) maxPosGrade = gPct;
    if (gPct < maxNegGrade) maxNegGrade = gPct;
    if (r.lat > necLat) necLat = r.lat;
    if (r.lat < swcLat) swcLat = r.lat;
    if (r.lng > necLong) necLong = r.lng;
    if (r.lng < swcLong) swcLong = r.lng;
  }
  avgGrade /= n;

  // Estimate Aerobic & Anaerobic Training Effect (0.0 - 5.0) & Suunto Recovery Hours
  const trainingEffect = Math.min(5.0, Math.max(1.0, 1.0 + (tss / 32) * 0.9 + (ifactor > 0.9 ? 0.5 : 0)));
  const anaerobicSec = hrZonesSec[4] + powerZonesSec[4];
  const anaerobicTrainingEffect = Math.min(5.0, Math.max(0.0, anaerobicSec / 180 + (strategy === 'intervals' ? 1.8 : 0.2)));
  const recoveryHours = Math.max(4, Math.min(72, Math.round(tss * 0.36)));
  const fatCalories = Math.round(totalKcal * Math.max(0.18, Math.min(0.62, 0.72 - ifactor * 0.38)));

  return {
    sport,
    isRunning,
    isCycling,
    hasGps,
    includeRunningDynamics,
    powerMeter: powerMeterMeta,
    startUnixSec,
    endUnixSec,
    utcOffsetSec,
    athlete: {
      weightKg,
      heightM: Number(config.heightM ?? 1.78),
      age: Number(config.age ?? 28),
      maxHr,
      restHr,
      lthr,
      ftp,
      vo2max,
    },
    feeling: Number(config.feeling ?? 4),
    records,
    laps,
    pauses,
    stopMeta,
    summary: {
      distanceM: totalReportedDistM,
      rawRouteDistM: totalDistM,
      timerSec: totalTimerSec,
      elapsedSec: totalElapsedSec,
      pauseSec: totalPauseSec,
      avgSpeed,
      gapSpeed,
      maxSpeed,
      avgHr,
      maxHr: maxHrActual,
      minHr: minHrActual,
      avgCadence,
      maxCadence,
      totalSteps: Math.round(totalSteps),
      totalCycles: Math.round(totalSteps),
      avgPower,
      maxPower,
      np,
      totalWorkJ,
      avgRightBalancePct,
      avgLeftTe,
      avgRightTe,
      avgLeftPs,
      avgRightPs,
      ifactor,
      tss,
      calories: Math.round(totalKcal),
      fatCalories,
      ascentM,
      descentM,
      minAlt: Number.isFinite(minAlt) ? minAlt : 0,
      maxAlt: Number.isFinite(maxAlt) ? maxAlt : 0,
      avgGrade,
      maxPosGrade,
      maxNegGrade,
      necLat,
      necLong,
      swcLat,
      swcLong,
      avgTemp,
      maxTemp,
      avgVo,
      avgGct,
      avgStepLen,
      avgVerticalRatio,
      hrZonesSec,
      powerZonesSec,
      speedZonesSec,
      trainingEffect,
      anaerobicTrainingEffect,
      recoveryHours,
    },
  };
}

/**
 * Formatting helpers
 */
export function formatDuration(sec) {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${m}:${String(r).padStart(2, '0')}`;
}

export function formatPace(speedMs, units = 'km') {
  if (!speedMs || speedMs <= 0.1) return '--:--';
  const unitM = units === 'mi' ? 1609.344 : 1000;
  const secPerUnit = unitM / speedMs;
  const m = Math.floor(secPerUnit / 60);
  const s = Math.round(secPerUnit % 60);
  if (s === 60) return `${m + 1}:00`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatDistance(meters, units = 'km') {
  if (units === 'mi') return `${(meters / 1609.344).toFixed(2)} mi`;
  return `${(meters / 1000).toFixed(2)} km`;
}

export function formatElev(meters, units = 'km') {
  if (units === 'mi') return `${Math.round(meters * 3.28084)} ft`;
  return `${Math.round(meters)} m`;
}

export function formatTemp(c, units = 'km') {
  if (units === 'mi') return `${Math.round((c * 9) / 5 + 32)}°F`;
  return `${Math.round(c)}°C`;
}
