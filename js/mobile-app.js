/**
 * PaceForge Android — Simplified 3-Tab Mobile Controller
 * Map tab puts Generate Route Here + Distance / Pace / Avg HR sliders + Export .FIT right at your thumb.
 */

import {
  DEVICE_PRESETS,
  MANUFACTURER_MAP,
  getPreset,
  loadDeviceConfig,
  saveDeviceConfig,
} from './devices.js';
import { encodeFitActivity, parseFitActivity, parseFitSummary } from './fit-encoder.js';
import { encodeGpxActivity, encodeTcxActivity } from './exporters.js';
import {
  buildTrackLaps,
  fetchTerrainElevation,
  findNearestRunningTrack,
  findNearestRunningTrackExpanding,
  generateShapeRoute,
  generateSmartRouteHere,
  parseGpxFile,
  polylineLength,
  searchLocation,
  snapRouteToRoads,
  snapSegmentAlongTrack,
  snapSegmentOSRM,
} from './geo.js';
import {
  formatDistance,
  formatDuration,
  formatElev,
  formatPace,
  formatTemp,
  simulateActivity,
} from './simulator.js';
import { TelemetryChart } from './charts.js';

const $ = (id) => document.getElementById(id);
const Android = window.PaceForgeAndroid || null;
const PROFILE_KEY = 'paceforge_athlete_profile_v2';

const TILE_LAYERS = {
  streets: {
    urls: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}'],
    attr: 'Tiles &copy; Esri',
    cssClass: 'map-tiles-strava-topo',
  },
  sat: {
    urls: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
    attr: 'Tiles &copy; Esri',
    cssClass: '',
  },
  topo: {
    urls: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
    attr: '&copy; OpenStreetMap',
    cssClass: 'map-tiles-osm',
  },
  dark: {
    urls: [
      'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
      'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
    ],
    attr: 'Tiles &copy; Esri',
    cssClass: '',
  },
};

const DEFAULT_ATHLETE_PROFILE = {
  hrRest: 47,
  hrLthr: 172,
  hrMax: 212,
  weightLbs: 146,
  runFtp: 210,
  rideFtp: 210,
  runCadence: 195,
  rideCadence: 86,
  vo2max: 61,
  gpsJitter: 1.4,
  distanceFilter: 0,
  paceVar: 4.0,
  cardiacDrift: 4.5,
  hrLag: 1.0,
  useTargetHr: true,
  ohrArtifacts: false,
  includeRdyn: true,
  powerMeterEnabled: true,
  ridePowerMeterSensor: 'favero_assioma',
  materialYou: true,
  autoStops: true,
};

function loadAthleteProfile() {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (!raw) return { ...DEFAULT_ATHLETE_PROFILE };
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_ATHLETE_PROFILE, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch {
    return { ...DEFAULT_ATHLETE_PROFILE };
  }
}

function saveAthleteProfile(profile) {
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify(profile));
  } catch {
    // ignore storage errors
  }
}

const state = {
  activeView: 'map',
  units: 'mi',
  theme: 'light',
  drawMode: 'snap',
  genKind: 'loop', // 'loop' | 'out_and_back'
  mapLayerKey: 'topo',
  lastRunSport: 'run',
  lastRideSport: 'ride',
  seed: 20261225,
  routePts: [],
  routeIntersections: [],
  waypointHistory: [],
  splitOverrides: {},
  exactDistVal: null,
  exactPaceVal: null,
  intervalMode: 'distance',
  p2pStart: null,
  p2pEnd: null,
  loopStartPt: null,
  deviceCfg: loadDeviceConfig(),
  athleteProfile: loadAthleteProfile(),
  sim: null,
  importedFit: null,
  userLatLng: null,
  userHasEditedRoute: false,
  centeredOnUser: false,
};

let map = null;
let tileLayer = null;
let routeHalo = null;
let routeLine = null;
let routeCasing = null;
let mileMarkersGroup = null;
let startMarker = null;
let customStartMarker = null;
let endMarker = null;
let hoverMarker = null;
let userLocMarker = null;
let userLocCircle = null;
let chart = null;
let simTimer = null;
let autoElevTimer = null;
let elevFetchSeq = 0;

function toast(msg, ms = 2400) {
  if (Android && typeof Android.showToast === 'function' && ms <= 2800) {
    Android.showToast(msg);
    return;
  }
  const wrap = $('toast-container');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

function uint8ToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function strToBase64(str) {
  return uint8ToBase64(new TextEncoder().encode(str));
}

function saveExport(data, filename, mimeType, shareSheet = true) {
  if (Android && typeof Android.saveFile === 'function') {
    const b64 = data instanceof Uint8Array ? uint8ToBase64(data) : strToBase64(data);
    Android.saveFile(filename, mimeType, b64, shareSheet);
    return;
  }
  const blob = new Blob([data], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`Exported ${filename}`);
}

function isCyclingSport(sport) {
  return ['ride', 'gravel', 'mtb'].includes(sport);
}

function formatSecPace(sec) {
  const s = Math.max(60, Math.round(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

function parsePaceInput(str) {
  const clean = String(str || '').trim();
  if (clean.includes(':')) {
    const [m, s] = clean.split(':').map((x) => parseFloat(x));
    if (Number.isFinite(m) && Number.isFinite(s)) return Math.max(85, Math.min(1800, m * 60 + s));
  }
  const num = parseFloat(clean);
  if (Number.isFinite(num) && num > 0) return Math.max(85, Math.min(1800, num < 30 ? num * 60 : num));
  return 450;
}

function parseExactPaceValue(str, cycling, isMi) {
  const clean = String(str || '').trim();
  if (!clean) return null;
  if (cycling) {
    const num = parseFloat(clean);
    if (!Number.isFinite(num) || num <= 0) return null;
    const minS = isMi ? 2 : 3;
    const maxS = isMi ? 55 : 88;
    return Math.max(minS, Math.min(maxS, Math.round(num * 100) / 100));
  }
  if (clean.includes(':')) {
    const [m, s] = clean.split(':').map((x) => parseFloat(x));
    if (!Number.isFinite(m) || !Number.isFinite(s) || m < 0 || s < 0 || s >= 60) return null;
    const total = m * 60 + s;
    const minP = isMi ? 140 : 87;
    const maxP = isMi ? 1800 : 1200;
    return Math.max(minP, Math.min(maxP, Math.round(total * 10) / 10));
  }
  const num = parseFloat(clean);
  if (!Number.isFinite(num) || num <= 0) return null;
  const total = num < 30 ? num * 60 : num;
  const minP = isMi ? 140 : 87;
  const maxP = isMi ? 1800 : 1200;
  return Math.max(minP, Math.min(maxP, Math.round(total * 10) / 10));
}

const INTERVAL_PRESETS = {
  '6x400m': { mode: 'distance', reps: 6, wu: 5, on: 400, off: 200, onPaceMi: 360, offPaceMi: 570, onMph: 22.5, offMph: 14.0 },
  '5x800m': { mode: 'distance', reps: 5, wu: 8, on: 800, off: 400, onPaceMi: 375, offPaceMi: 570, onMph: 22.0, offMph: 14.0 },
  '4x1k':   { mode: 'distance', reps: 4, wu: 10, on: 1000, off: 400, onPaceMi: 385, offPaceMi: 585, onMph: 21.5, offMph: 13.5 },
  '3x1mi':  { mode: 'distance', reps: 3, wu: 10, on: 1609, off: 400, onPaceMi: 395, offPaceMi: 600, onMph: 21.0, offMph: 13.5 },
  '8x200m': { mode: 'distance', reps: 8, wu: 8, on: 200, off: 200, onPaceMi: 300, offPaceMi: 585, onMph: 25.0, offMph: 14.0 },
  '4x4m':   { mode: 'time', reps: 4, wu: 10, on: 240, off: 180, onPaceMi: 390, offPaceMi: 600, onMph: 21.5, offMph: 13.5 },
  '10x1m':  { mode: 'time', reps: 10, wu: 8, on: 60, off: 60, onPaceMi: 360, offPaceMi: 570, onMph: 23.0, offMph: 14.0 },
};

function slugify(name) {
  return (name || 'activity').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 42) || 'activity';
}

function getExportFilename(ext) {
  const tw = getActivityTimeWindow();
  const isBike = state.sim ? Boolean(state.sim.isCycling) : isCyclingSport($('sport-select')?.value);
  const sportTag = isBike ? 'bike' : 'run';
  if (!tw) {
    const stamp = ($('start-datetime')?.value || '').slice(0, 10) || 'activity';
    return `${sportTag}_${stamp}.${ext}`;
  }
  const pad = (n) => String(n).padStart(2, '0');
  const s = new Date(tw.startUnixSec * 1000);
  const e = new Date(tw.endUnixSec * 1000);
  const sDate = `${s.getFullYear()}-${pad(s.getMonth() + 1)}-${pad(s.getDate())}`;
  const sTime = `${pad(s.getHours())}${pad(s.getMinutes())}`;
  const eTime = `${pad(e.getHours())}${pad(e.getMinutes())}`;
  const sameDay = s.getFullYear() === e.getFullYear() && s.getMonth() === e.getMonth() && s.getDate() === e.getDate();
  if (sameDay) {
    return `${sportTag}_${sDate}_${sTime}-${eTime}.${ext}`;
  }
  const eDate = s.getFullYear() === e.getFullYear()
    ? `${pad(e.getMonth() + 1)}-${pad(e.getDate())}`
    : `${e.getFullYear()}-${pad(e.getMonth() + 1)}-${pad(e.getDate())}`;
  return `${sportTag}_${sDate}_${sTime}-${eDate}_${eTime}.${ext}`;
}

function initDefaultStartDateTime() {
  const d = new Date(Date.now() - 65 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  $('start-datetime').value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatClockTime(unixSec) {
  if (!Number.isFinite(unixSec)) return '--:--';
  return new Date(unixSec * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function formatShortDateTime(unixSec) {
  if (!Number.isFinite(unixSec)) return '--';
  const d = new Date(unixSec * 1000);
  const datePart = d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  const timePart = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `${datePart} · ${timePart}`;
}

function getCalendarDayDiff(startUnixSec, endUnixSec) {
  if (!Number.isFinite(startUnixSec) || !Number.isFinite(endUnixSec)) return 0;
  const s = new Date(startUnixSec * 1000);
  const e = new Date(endUnixSec * 1000);
  const sDay = Date.UTC(s.getFullYear(), s.getMonth(), s.getDate());
  const eDay = Date.UTC(e.getFullYear(), e.getMonth(), e.getDate());
  return Math.round((eDay - sDay) / 86400000);
}

function getActivityTimeWindow() {
  const startStr = $('start-datetime')?.value || '';
  const startObj = startStr ? new Date(startStr) : null;
  const parsedStartUnix = startObj && Number.isFinite(startObj.getTime())
    ? Math.floor(startObj.getTime() / 1000)
    : null;

  if (state.sim && Number.isFinite(state.sim.startUnixSec) && Number.isFinite(state.sim.endUnixSec)) {
    const startUnixSec = state.importedFit ? state.sim.startUnixSec : (parsedStartUnix ?? state.sim.startUnixSec);
    const elapsedSec = Math.max(0, Math.round(state.sim.summary?.elapsedSec ?? (state.sim.endUnixSec - state.sim.startUnixSec)));
    const pauseSec = Math.max(0, Math.round(state.sim.summary?.pauseSec ?? 0));
    const timerSec = Math.max(0, Math.round(state.sim.summary?.timerSec ?? (elapsedSec - pauseSec)));
    return {
      startUnixSec,
      endUnixSec: state.importedFit ? state.sim.endUnixSec : (startUnixSec + elapsedSec),
      elapsedSec,
      timerSec,
      pauseSec,
      isEstimate: false,
    };
  }

  if (parsedStartUnix == null) return null;
  const distVal = getTargetDistValue();
  const paceVal = getTargetPaceValue();
  const cycling = isCyclingSport($('sport-select')?.value);
  const estTimerSec = cycling
    ? Math.max(0, Math.round((distVal / Math.max(1, paceVal)) * 3600))
    : Math.max(0, Math.round(distVal * paceVal));
  return {
    startUnixSec: parsedStartUnix,
    endUnixSec: parsedStartUnix + estTimerSec,
    elapsedSec: estTimerSec,
    timerSec: estTimerSec,
    pauseSec: 0,
    isEstimate: true,
  };
}

function updateEndTimeUI() {
  const pill = $('map-end-time-pill');
  const winText = $('stats-time-window-text');
  const endVal = $('end-time-val');
  const endSub = $('end-time-sub');

  const tw = getActivityTimeWindow();
  if (!tw) {
    if (pill) pill.textContent = '--:--';
    if (winText) winText.textContent = 'Set a start date & time';
    if (endVal) endVal.textContent = '--:--';
    if (endSub) endSub.textContent = 'Set a start time or generate a route';
    return;
  }

  const startClock = formatClockTime(tw.startUnixSec);
  const endClock = formatClockTime(tw.endUnixSec);
  const dayDiff = getCalendarDayDiff(tw.startUnixSec, tw.endUnixSec);
  const dayTag = dayDiff > 0 ? ` +${dayDiff}d` : '';
  const approx = tw.isEstimate ? '~' : '';

  if (pill) {
    pill.textContent = tw.isEstimate ? `~${endClock}${dayTag}` : `Ends ${endClock}${dayTag}`;
    pill.title = `${startClock} → ${endClock}${dayTag} (${formatDuration(tw.elapsedSec)}${tw.isEstimate ? ' est.' : ' elapsed'})`;
  }

  if (winText) {
    const dStr = new Date(tw.startUnixSec * 1000).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
    winText.textContent = `${dStr} · ${startClock} → ${approx}${endClock}${dayTag}`;
  }

  if (endVal) {
    endVal.textContent = `${formatShortDateTime(tw.endUnixSec)}${dayTag ? ` (${dayTag.trim()})` : ''}`;
  }

  if (endSub) {
    if (tw.isEstimate) {
      endSub.textContent = `${startClock} → ~${endClock}${dayTag} · ~${formatDuration(tw.timerSec)} moving (est.)`;
    } else if (tw.pauseSec > 0) {
      endSub.textContent = `${startClock} → ${endClock}${dayTag} · ${formatDuration(tw.elapsedSec)} elap (+${formatDuration(tw.pauseSec)} stops)`;
    } else {
      endSub.textContent = `${startClock} → ${endClock}${dayTag} · ${formatDuration(tw.elapsedSec)} elapsed`;
    }
  }
}

function switchView(viewName) {
  state.activeView = viewName;
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === viewName));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${viewName}`));
  if (viewName === 'map' && map) setTimeout(() => map.invalidateSize(), 60);
  if (viewName === 'stats' && chart) setTimeout(() => chart.draw(), 60);
}

window.__paceforgeHandleBack = () => {
  if (!$('options-modal').classList.contains('hidden')) {
    closeWorkoutOptions();
    return true;
  }
  if (!$('fit-modal').classList.contains('hidden')) {
    $('fit-modal').classList.add('hidden');
    return true;
  }
  if (state.activeView !== 'map') {
    switchView('map');
    return true;
  }
  return false;
};

function openWorkoutOptions() {
  syncWorkoutSheetChips();
  $('options-modal').classList.remove('hidden');
  document.querySelectorAll('#options-modal input[type="range"]').forEach(syncSliderFill);
}

function closeWorkoutOptions() {
  $('options-modal').classList.add('hidden');
}

function updateWorkoutSummaryChip() {
  const chip = $('workout-summary-chip');
  if (!chip) return;
  const stratLabels = {
    steady: 'Steady',
    easy: 'Easy Z2',
    progression: 'Prog.',
    tempo: 'Tempo',
    race: 'Race',
    intervals: 'Intervals',
  };
  const elevLabels = {
    real: 'Real',
    rolling: 'Rolling',
    hilly: 'Hilly',
    mountain: 'Mtn',
    flat: 'Flat',
  };
  let strat = stratLabels[$('pace-strategy').value] || 'Steady';
  if ($('pace-strategy').value === 'intervals') {
    const reps = parseInt($('int-reps')?.value, 10) || 6;
    const onVal = parseInt($('int-on')?.value, 10) || 400;
    strat = state.intervalMode === 'distance' ? `${reps}×${onVal}m` : `${reps}×${onVal}s`;
  }
  const elev = elevLabels[$('elev-mode').value] || 'Real';
  const stops = state.sim?.stopMeta != null ? state.sim.stopMeta.count : (parseInt($('num-pauses').value, 10) || 0);
  const stopTxt = stops === 0 ? 'No stops' : `${stops} stop${stops === 1 ? '' : 's'}`;
  const tempVal = parseFloat($('ambient-temp').value);
  const tempTxt = Number.isFinite(tempVal) ? `${Math.round(tempVal)}°${state.units === 'mi' ? 'F' : 'C'}` : '';
  chip.textContent = [strat, elev, stopTxt, tempTxt].filter(Boolean).join(' · ');
  updateEndTimeUI();
}

function getIntervalSpeedsMs() {
  const cycling = isCyclingSport($('sport-select').value);
  const isMi = state.units === 'mi';
  const basePace = getTargetPaceValue();
  const baseMs = cycling ? (isMi ? basePace * 0.44704 : basePace / 3.6) : (isMi ? 1609.344 / basePace : 1000 / basePace);
  const onParsed = parseExactPaceValue($('int-on-pace')?.value, cycling, isMi);
  const offParsed = parseExactPaceValue($('int-off-pace')?.value, cycling, isMi);
  const onMs = onParsed != null
    ? (cycling ? (isMi ? onParsed * 0.44704 : onParsed / 3.6) : (isMi ? 1609.344 / onParsed : 1000 / onParsed))
    : baseMs * 1.24;
  const offMs = offParsed != null
    ? (cycling ? (isMi ? offParsed * 0.44704 : offParsed / 3.6) : (isMi ? 1609.344 / offParsed : 1000 / offParsed))
    : baseMs * 0.72;
  return { onMs, offMs, wuMs: Math.min(baseMs * 0.85, offMs * 1.12), cdMs: Math.min(baseMs * 0.82, offMs * 1.08) };
}

function estimateIntervalWorkoutM() {
  const reps = Math.max(1, Math.min(30, parseInt($('int-reps')?.value, 10) || 6));
  const wuMin = Math.max(0, parseFloat($('int-wu')?.value) || 0);
  const onVal = Math.max(10, parseFloat($('int-on')?.value) || 400);
  const offVal = Math.max(5, parseFloat($('int-off')?.value) || 200);
  const { onMs, offMs, wuMs, cdMs } = getIntervalSpeedsMs();
  const wuDist = wuMin * 60 * wuMs;
  const repDist = state.intervalMode === 'distance'
    ? reps * onVal + Math.max(0, reps - 1) * offVal
    : reps * (onVal * onMs) + Math.max(0, reps - 1) * (offVal * offMs);
  const cdMin = wuMin > 0 ? Math.min(5, Math.max(3, Math.round(wuMin * 0.5))) : 0;
  return wuDist + repDist + cdMin * 60 * cdMs;
}

function syncIntervalUI() {
  const cycling = isCyclingSport($('sport-select').value);
  const isMi = state.units === 'mi';
  const isDist = state.intervalMode === 'distance';
  $('int-mode-dist')?.classList.toggle('active', isDist);
  $('int-mode-time')?.classList.toggle('active', !isDist);
  if ($('int-on-lbl')) $('int-on-lbl').textContent = isDist ? 'Work (m)' : 'Work (s)';
  if ($('int-off-lbl')) $('int-off-lbl').textContent = isDist ? 'Rest (m)' : 'Rest (s)';
  if ($('int-on-pace-lbl')) $('int-on-pace-lbl').textContent = cycling ? `Work (${isMi ? 'mph' : 'km/h'})` : `Work pace (/${state.units})`;
  if ($('int-off-pace-lbl')) $('int-off-pace-lbl').textContent = cycling ? `Rest (${isMi ? 'mph' : 'km/h'})` : `Rest pace (/${state.units})`;
  if ($('int-on-pace')) $('int-on-pace').inputMode = cycling ? 'decimal' : 'text';
  if ($('int-off-pace')) $('int-off-pace').inputMode = cycling ? 'decimal' : 'text';

  const note = $('int-summary-note');
  if (note) {
    const reps = Math.max(1, parseInt($('int-reps')?.value, 10) || 6);
    const wuMin = Math.max(0, parseInt($('int-wu')?.value, 10) || 0);
    const onVal = parseInt($('int-on')?.value, 10) || 400;
    const offVal = parseInt($('int-off')?.value, 10) || 200;
    const onLbl = isDist ? `${onVal}m` : `${onVal}s`;
    const offLbl = isDist ? `${offVal}m` : `${offVal}s`;
    const onP = ($('int-on-pace')?.value || '').trim();
    const offP = ($('int-off-pace')?.value || '').trim();
    const estM = estimateIntervalWorkoutM();
    const estDisp = isMi ? `${(estM / 1609.344).toFixed(2)} mi` : `${(estM / 1000).toFixed(2)} km`;
    const wuStr = wuMin > 0 ? `${wuMin}m WU + ` : '';
    const cdStr = wuMin > 0 ? ' + CD' : '';
    note.textContent = `Est. ~${estDisp} · ${wuStr}${reps}×${onLbl}${onP ? ' @ ' + onP : ''} / ${offLbl}${offP ? ' @ ' + offP : ''}${cdStr}`;
  }
}

function syncWorkoutSheetChips() {
  const sport = $('sport-select').value;
  const strategy = $('pace-strategy').value;
  const elev = $('elev-mode').value;
  document.querySelectorAll('[data-sport-val]').forEach((b) => b.classList.toggle('active', b.dataset.sportVal === sport));
  document.querySelectorAll('[data-strategy-val]').forEach((b) => b.classList.toggle('active', b.dataset.strategyVal === strategy));
  document.querySelectorAll('[data-elev-val]').forEach((b) => b.classList.toggle('active', b.dataset.elevVal === elev));
  const titleEl = $('options-sheet-title');
  if (titleEl) titleEl.textContent = isCyclingSport(sport) ? 'Ride Options' : 'Run Options';
  $('intervals-box').classList.toggle('hidden', strategy !== 'intervals');
  if (strategy === 'intervals') syncIntervalUI();
  updateWorkoutSummaryChip();
}

// ---------------- Slider Sync ----------------
function syncSliderFill(el) {
  if (!el) return;
  const min = parseFloat(el.min) || 0;
  const max = parseFloat(el.max) || 100;
  const val = parseFloat(el.value) || 0;
  const pct = Math.max(0, Math.min(100, ((val - min) / Math.max(1e-6, max - min)) * 100));
  el.style.setProperty('--pct', `${pct.toFixed(1)}%`);
}

function applyAthleteProfileToUI() {
  const p = state.athleteProfile;
  const isMi = state.units === 'mi';
  const cycling = isCyclingSport($('sport-select').value);

  $('hr-rest').value = p.hrRest;
  $('hr-lthr').value = p.hrLthr;
  $('hr-max').value = p.hrMax;
  $('athlete-weight').value = Math.round(isMi ? p.weightLbs : p.weightLbs * 0.453592);
  $('athlete-ftp').value = cycling ? p.rideFtp : p.runFtp;
  $('base-cadence').value = cycling ? p.rideCadence : p.runCadence;
  $('athlete-vo2').value = p.vo2max;

  $('gps-jitter').value = p.gpsJitter;
  $('val-jitter').textContent = `${Number(p.gpsJitter).toFixed(1)} m`;
  $('distance-filter').value = p.distanceFilter;
  $('val-dfilter').textContent = `${Number(p.distanceFilter).toFixed(1)}%`;
  $('pace-var').value = p.paceVar;
  $('val-pvar').textContent = `${Number(p.paceVar).toFixed(1)}%`;
  $('cardiac-drift').value = p.cardiacDrift;
  $('val-drift').textContent = `${Number(p.cardiacDrift).toFixed(1)}%`;
  $('hr-lag').value = p.hrLag;
  $('val-hrlag').textContent = `${Number(p.hrLag).toFixed(1)}×`;

  $('use-target-hr').checked = Boolean(p.useTargetHr);
  $('ohr-artifacts').checked = Boolean(p.ohrArtifacts);
  $('include-rdyn').checked = Boolean(p.includeRdyn) && !cycling;
  if ($('auto-stops-toggle')) $('auto-stops-toggle').checked = p.autoStops !== false;
  if ($('pm-enabled-toggle')) $('pm-enabled-toggle').checked = p.powerMeterEnabled !== false;
  if ($('pm-sensor-select')) $('pm-sensor-select').value = cycling ? (p.ridePowerMeterSensor || 'favero_assioma') : 'stryd_pod';
  if ($('material-you-toggle')) $('material-you-toggle').checked = p.materialYou !== false;
  applyMaterialYouTheme();
}

const MY_CSS_VARS = [
  '--md-sys-color-primary',
  '--md-sys-color-on-primary',
  '--md-sys-color-primary-container',
  '--md-sys-color-on-primary-container',
  '--md-sys-color-tertiary',
  '--md-sys-color-tertiary-container',
  '--md-sys-color-on-tertiary-container',
  '--primary-blue',
  '--accent',
];

function getDeviceMaterialYouPalette() {
  if (window.__PACEFORGE_MATERIAL_YOU && typeof window.__PACEFORGE_MATERIAL_YOU === 'object') {
    return window.__PACEFORGE_MATERIAL_YOU;
  }
  if (Android && typeof Android.getMaterialYouPalette === 'function') {
    try {
      const raw = Android.getMaterialYouPalette();
      if (raw) {
        const parsed = JSON.parse(raw);
        window.__PACEFORGE_MATERIAL_YOU = parsed;
        return parsed;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function applyMaterialYouTheme() {
  const root = document.documentElement;
  const enabled = state.athleteProfile?.materialYou !== false;
  const pal = enabled ? getDeviceMaterialYouPalette() : null;
  if (!pal || !pal.a1_600) {
    MY_CSS_VARS.forEach((v) => root.style.removeProperty(v));
    return;
  }
  const dark = state.theme === 'dark';
  const ride = isCyclingSport($('sport-select')?.value);

  // Run uses device accent1 (primary wallpaper hue); Ride uses device accent3 (complementary wallpaper hue)
  const pri = ride
    ? (dark ? (pal.a3_200 || pal.a1_200) : (pal.a3_600 || pal.a1_600))
    : (dark ? pal.a1_200 : pal.a1_600);
  const onPri = ride
    ? (dark ? (pal.a3_800 || pal.a1_800) : '#ffffff')
    : (dark ? pal.a1_800 : '#ffffff');
  const priCont = ride
    ? (dark ? (pal.a3_800 || pal.a1_700) : (pal.a3_100 || pal.a1_100))
    : (dark ? pal.a1_700 : pal.a1_100);
  const onPriCont = ride
    ? (dark ? (pal.a3_100 || pal.a1_50) : (pal.a3_900 || pal.a1_900))
    : (dark ? pal.a1_50 : pal.a1_900);

  const ter = ride
    ? (dark ? pal.a1_200 : pal.a1_600)
    : (dark ? (pal.a3_200 || pal.a1_200) : (pal.a3_600 || pal.a1_600));
  const terCont = ride
    ? (dark ? pal.a1_700 : pal.a1_100)
    : (dark ? (pal.a3_800 || pal.a1_700) : (pal.a3_100 || pal.a1_100));
  const onTerCont = ride
    ? (dark ? pal.a1_50 : pal.a1_900)
    : (dark ? (pal.a3_100 || pal.a1_50) : (pal.a3_900 || pal.a1_900));

  root.style.setProperty('--md-sys-color-primary', pri);
  root.style.setProperty('--md-sys-color-on-primary', onPri);
  root.style.setProperty('--md-sys-color-primary-container', priCont);
  root.style.setProperty('--md-sys-color-on-primary-container', onPriCont);
  root.style.setProperty('--md-sys-color-tertiary', ter);
  root.style.setProperty('--md-sys-color-tertiary-container', terCont);
  root.style.setProperty('--md-sys-color-on-tertiary-container', onTerCont);
  root.style.setProperty('--primary-blue', pri);
  root.style.setProperty('--accent', pri);
}

function captureAthleteProfileFromUI() {
  const p = state.athleteProfile;
  const isMi = state.units === 'mi';
  const cycling = isCyclingSport($('sport-select').value);

  const hrRest = parseInt($('hr-rest').value, 10);
  if (Number.isFinite(hrRest)) p.hrRest = hrRest;
  const hrLthr = parseInt($('hr-lthr').value, 10);
  if (Number.isFinite(hrLthr)) p.hrLthr = hrLthr;
  const hrMax = parseInt($('hr-max').value, 10);
  if (Number.isFinite(hrMax)) p.hrMax = hrMax;

  const wt = parseFloat($('athlete-weight').value);
  if (Number.isFinite(wt)) p.weightLbs = isMi ? wt : wt / 0.453592;

  const ftp = parseFloat($('athlete-ftp').value);
  if (Number.isFinite(ftp)) {
    if (cycling) p.rideFtp = ftp;
    else p.runFtp = ftp;
  }

  const cad = parseFloat($('base-cadence').value);
  if (Number.isFinite(cad)) {
    if (cycling) p.rideCadence = cad;
    else if ($('sport-select').value !== 'walk') p.runCadence = cad;
  }

  const vo2 = parseFloat($('athlete-vo2').value);
  if (Number.isFinite(vo2)) p.vo2max = vo2;

  p.gpsJitter = parseFloat($('gps-jitter').value) || 0;
  p.distanceFilter = parseFloat($('distance-filter').value) || 0;
  p.paceVar = parseFloat($('pace-var').value) || 0;
  p.cardiacDrift = parseFloat($('cardiac-drift').value) || 0;
  p.hrLag = parseFloat($('hr-lag').value) || 1.0;
  p.useTargetHr = $('use-target-hr').checked;
  p.ohrArtifacts = $('ohr-artifacts').checked;
  if ($('pm-enabled-toggle')) p.powerMeterEnabled = $('pm-enabled-toggle').checked;
  if ($('pm-sensor-select') && cycling && $('pm-sensor-select').value !== 'stryd_pod') {
    p.ridePowerMeterSensor = $('pm-sensor-select').value;
  }
  if ($('material-you-toggle')) p.materialYou = $('material-you-toggle').checked;
  if (!cycling) p.includeRdyn = $('include-rdyn').checked;
  if ($('auto-stops-toggle')) p.autoStops = $('auto-stops-toggle').checked;

  saveAthleteProfile(p);
}

function getTargetDistValue() {
  if (Number.isFinite(state.exactDistVal) && state.exactDistVal > 0) return state.exactDistVal;
  return parseFloat($('q-dist-slider').value) || (isCyclingSport($('sport-select').value) ? 20 : 5);
}

function getTargetPaceValue() {
  if (Number.isFinite(state.exactPaceVal) && state.exactPaceVal > 0) return state.exactPaceVal;
  return parseFloat($('q-pace-slider').value) || (isCyclingSport($('sport-select').value) ? 18.5 : 450);
}

function formatDistChip(val) {
  const rounded1 = Math.round(val * 10) / 10;
  return Math.abs(val - rounded1) > 0.004 ? `${val.toFixed(2)} ${state.units}` : `${val.toFixed(1)} ${state.units}`;
}

function updateSliderLabels() {
  const isMi = state.units === 'mi';
  const cycling = isCyclingSport($('sport-select').value);

  const distVal = getTargetDistValue();
  const distTxtEl = $('q-dist-val-text') || $('q-dist-val');
  distTxtEl.textContent = formatDistChip(distVal);
  const unitEl = $('q-dist-unit');
  if (unitEl) unitEl.textContent = state.units;

  const paceVal = getTargetPaceValue();
  const paceTxtEl = $('q-pace-val-text') || $('q-pace-val');
  const paceUnitEl = $('q-pace-unit');
  const paceInpEl = $('q-pace-input');
  if (cycling) {
    $('q-pace-label').textContent = 'Speed';
    const spdStr = Math.abs(paceVal - Math.round(paceVal * 10) / 10) > 0.004 ? paceVal.toFixed(2) : paceVal.toFixed(1);
    paceTxtEl.textContent = `${spdStr} ${isMi ? 'mph' : 'km/h'}`;
    if (paceUnitEl) paceUnitEl.textContent = isMi ? 'mph' : 'km/h';
    if (paceInpEl) { paceInpEl.inputMode = 'decimal'; paceInpEl.placeholder = isMi ? '18.5' : '29.5'; }
  } else {
    $('q-pace-label').textContent = 'Pace';
    paceTxtEl.textContent = `${formatSecPace(paceVal)} /${state.units}`;
    if (paceUnitEl) paceUnitEl.textContent = `/${state.units}`;
    if (paceInpEl) { paceInpEl.inputMode = 'text'; paceInpEl.placeholder = isMi ? '7:30' : '4:40'; }
  }

  const hrVal = parseInt($('q-hr-slider').value, 10) || 152;
  $('q-hr-val').textContent = `${hrVal} bpm`;

  document.querySelectorAll('input[type="range"]').forEach(syncSliderFill);
  updateEndTimeUI();
}

function configureDistSliderForSportAndUnits({ resetValue = false } = {}) {
  const isMi = state.units === 'mi';
  const cycling = isCyclingSport($('sport-select').value);
  const ds = $('q-dist-slider');
  const prevVal = getTargetDistValue();
  if (cycling) {
    ds.min = isMi ? '0.5' : '0.5';
    ds.max = isMi ? '300' : '485';
    ds.step = '0.5';
    if (resetValue) {
      state.exactDistVal = null;
      ds.value = isMi ? '20' : '32';
    } else {
      const clamped = Math.max(parseFloat(ds.min), Math.min(parseFloat(ds.max), prevVal));
      ds.value = String(Math.round(clamped * 2) / 2);
      if (state.exactDistVal != null) state.exactDistVal = clamped;
    }
  } else {
    ds.min = isMi ? '0.05' : '0.05';
    ds.max = isMi ? '100' : '160';
    ds.step = '0.05';
    if (resetValue) {
      state.exactDistVal = null;
      ds.value = isMi ? '5' : '8';
    } else {
      const clamped = Math.max(parseFloat(ds.min), Math.min(parseFloat(ds.max), prevVal));
      ds.value = String(Math.round(clamped * 20) / 20);
      if (state.exactDistVal != null) state.exactDistVal = clamped;
    }
  }
  const di = $('q-dist-input');
  if (di) {
    di.min = ds.min;
    di.max = ds.max;
  }
  updateSliderLabels();
}

function setDrawMode(mode) {
  state.drawMode = mode;
  $('mode-snap')?.classList.toggle('active', mode === 'snap');
  $('mode-free')?.classList.toggle('active', mode === 'free');
  $('mode-pin')?.classList.toggle('active', mode === 'pin');
  document.body.classList.toggle('pin-mode', mode === 'pin');
  if (mode === 'pin') {
    toast('Tap map to place loop start point');
  }
}

function updateLoopStartChip() {
  const chip = $('loop-start-chip');
  const txt = $('loop-start-text');
  if (!chip || !txt) return;
  if (!state.loopStartPt) {
    chip.classList.add('hidden');
    return;
  }
  chip.classList.remove('hidden');
  txt.textContent = `Start pinned · ${state.loopStartPt.lat.toFixed(4)}, ${state.loopStartPt.lng.toFixed(4)}`;
}

function setLoopStartPoint(lat, lng, { silent = false } = {}) {
  state.loopStartPt = { lat, lng };
  if (map) {
    if (!customStartMarker) {
      customStartMarker = L.marker([lat, lng], {
        draggable: true,
        zIndexOffset: 650,
        icon: L.divIcon({
          className: '',
          html: '<div class="custom-start-pin" title="Drag to move start point">S</div>',
          iconSize: [28, 28],
          iconAnchor: [14, 14],
        }),
      }).addTo(map);
      customStartMarker.on('dragend', () => {
        const pos = customStartMarker.getLatLng();
        state.loopStartPt = { lat: pos.lat, lng: pos.lng };
        updateLoopStartChip();
      });
    } else {
      customStartMarker.setLatLng([lat, lng]);
    }
  }
  updateLoopStartChip();
  setDrawMode('snap');
  syncSportUI();
  if (!silent) toast('Start point set — drag S pin to adjust');
}

function clearLoopStartPoint({ silent = false } = {}) {
  if (!state.loopStartPt && !customStartMarker) return;
  state.loopStartPt = null;
  if (customStartMarker && map) {
    map.removeLayer(customStartMarker);
  }
  customStartMarker = null;
  updateLoopStartChip();
  syncSportUI();
  if (!silent) toast('Using map center for route start');
}

function syncSportUI() {
  const sport = $('sport-select').value;
  const cycling = isCyclingSport(sport);
  document.body.classList.toggle('mode-ride', cycling);
  applyMaterialYouTheme();
  $('sport-pill-run').classList.toggle('active', !cycling);
  $('sport-pill-ride').classList.toggle('active', cycling);
  $('brand-icon-run').classList.toggle('hidden', cycling);
  $('brand-icon-ride').classList.toggle('hidden', !cycling);
  $('gen-here-label').textContent = sport === 'track_run'
    ? 'Find Track Near Map'
    : (state.genKind === 'point_to_point'
      ? 'Route A → B'
      : (state.loopStartPt
        ? (cycling ? 'Ride from Pin' : 'Run from Pin')
        : (cycling ? 'Generate Ride Here' : 'Generate Run Here')));
  const isP2pOpen = state.genKind === 'point_to_point' && sport !== 'track_run';
  if ($('p2p-panel')) {
    $('p2p-panel').classList.toggle('hidden', !isP2pOpen);
  }
  const prevP2p = document.body.classList.contains('p2p-active');
  document.body.classList.toggle('p2p-active', isP2pOpen);
  if (map && prevP2p !== isP2pOpen) {
    setTimeout(() => map.invalidateSize(), 20);
  }

  const pacePill = document.querySelector('.m3-filter-chip[data-stream="pace"]');
  if (pacePill) {
    pacePill.innerHTML = `<i style="background:#0EA5E9"></i>${cycling ? 'Speed' : 'Pace'}`;
  }
  const cadLbl = $('kpi-cad-lbl');
  if (cadLbl) cadLbl.textContent = cycling ? 'Cadence / Revs' : 'Cadence / Steps';
  const splitsTitle = $('splits-card-title');
  if (splitsTitle) splitsTitle.textContent = cycling ? 'Splits (Tap Speed to Edit)' : 'Splits (Tap Pace to Edit)';
  syncWorkoutSheetChips();
}

function configurePaceSliderForSportAndUnits() {
  const isMi = state.units === 'mi';
  const sport = $('sport-select').value;
  const cycling = isCyclingSport(sport);
  const ps = $('q-pace-slider');
  state.exactPaceVal = null;
  if (cycling) {
    ps.min = isMi ? '4' : '6';
    ps.max = isMi ? '45' : '72';
    ps.step = '0.5';
    ps.value = isMi ? '18.5' : '29.5';
  } else if (isMi) {
    ps.min = '150';  // 2:30 /mi (true 100m/400m sprint pace)
    ps.max = '1260'; // 21:00 /mi
    ps.step = '5';
    ps.value = sport === 'trail_run' ? '555' : sport === 'hike' ? '1140' : sport === 'walk' ? '1020' : '450'; // 7:30 /mi default
  } else {
    ps.min = '95';   // 1:35 /km (true sprint pace)
    ps.max = '780';  // 13:00 /km
    ps.step = '5';
    ps.value = sport === 'trail_run' ? '345' : sport === 'hike' ? '720' : sport === 'walk' ? '630' : '280'; // ~7:30 /mi
  }
  updateSliderLabels();
}

function switchSport(nextSport, { generate = false } = {}) {
  captureAthleteProfileFromUI();
  const prevSport = $('sport-select').value;
  const prevCycling = isCyclingSport(prevSport);
  const nextCycling = isCyclingSport(nextSport);
  $('sport-select').value = nextSport;
  if (nextCycling) state.lastRideSport = nextSport;
  else state.lastRunSport = nextSport;

  const titleEl = $('activity-name');
  const curTitle = (titleEl.value || '').trim();
  const isDefaultTitle = /^(Morning|Local|Out & Back) (Run|Ride|Trail Run|Track Run|Road Bike|Gravel Bike|MTB|Hike|Walk|Treadmill)/i.test(curTitle)
    || /^Track Run(?:\s*[—-].*)?$/i.test(curTitle);
  if (isDefaultTitle || !curTitle) {
    const sportLbl = $('sport-select').selectedOptions[0]?.textContent || (nextCycling ? 'Ride' : 'Run');
    const cleanLbl = sportLbl.replace(/ \(No GPS\)/i, '').replace(/Road Bike/i, 'Ride');
    const prefix = curTitle.startsWith('Out & Back') ? 'Out & Back' : curTitle.startsWith('Local') ? 'Local' : 'Morning';
    titleEl.value = `${prefix} ${cleanLbl}`;
  }

  configureDistSliderForSportAndUnits({ resetValue: prevCycling !== nextCycling });
  configurePaceSliderForSportAndUnits();
  $('base-cadence').value = nextCycling ? state.athleteProfile.rideCadence : (nextSport === 'walk' ? '118' : state.athleteProfile.runCadence);
  $('athlete-ftp').value = nextCycling ? state.athleteProfile.rideFtp : state.athleteProfile.runFtp;
  $('include-rdyn').checked = !nextCycling && nextSport !== 'walk' && nextSport !== 'hike' && Boolean(state.athleteProfile.includeRdyn);
  if ($('pm-sensor-select')) {
    $('pm-sensor-select').value = nextCycling ? (state.athleteProfile.ridePowerMeterSensor || 'favero_assioma') : 'stryd_pod';
  }

  syncSportUI();
  state.splitOverrides = {};
  if (generate && nextSport !== 'treadmill' && state.routePts.length > 0 && prevCycling !== nextCycling) {
    generateRouteHere({ silent: false });
  } else {
    scheduleSimulation();
  }
}

function computeElevationGainM(pts) {
  if (!pts || pts.length < 2) return 0;
  let gain = 0;
  let prev = pts[0].ele ?? 0;
  for (let i = 1; i < pts.length; i++) {
    const ele = pts[i].ele ?? prev;
    if (ele - prev > 1.2) {
      gain += ele - prev;
      prev = ele;
    } else if (ele - prev < -1.2) {
      prev = ele;
    }
  }
  return gain;
}

function syncTargetGainFromRoute(pts) {
  const gainM = computeElevationGainM(pts);
  const isMi = state.units === 'mi';
  const displayGain = Math.round(isMi ? gainM * 3.28084 : gainM);
  const gainEl = $('elev-gain-input');
  if (gainEl) gainEl.value = String(Math.max(0, displayGain));
  const statusEl = $('elev-status');
  if (statusEl) {
    statusEl.textContent = pts.length >= 2
      ? `Real elevation loaded (+${displayGain.toLocaleString()} ${isMi ? 'ft' : 'm'}).`
      : 'Real terrain elevation ready.';
  }
}

function scheduleAutoElevation() {
  clearTimeout(autoElevTimer);
  if ($('elev-mode').value !== 'real' || state.routePts.length === 0) return;
  autoElevTimer = setTimeout(async () => {
    const seq = ++elevFetchSeq;
    const snapshot = state.routePts.map((p) => ({ ...p }));
    if (snapshot.length === 0) return;
    $('elev-status').textContent = 'Updating real elevation...';
    const res = await fetchTerrainElevation(snapshot);
    if (seq !== elevFetchSeq || $('elev-mode').value !== 'real') return;
    if (!res.ok) {
      $('elev-status').textContent = `Elevation API unavailable (${res.error || 'network'}).`;
      return;
    }
    if (state.routePts.length !== snapshot.length) return;
    state.routePts = res.points;
    syncTargetGainFromRoute(res.points);
    scheduleSimulation();
  }, 550);
}

// ---------------- Map ----------------
function initMap() {
  if (typeof window.L === 'undefined') {
    $('map').innerHTML = '<div style="display:grid;place-items:center;height:100%;padding:24px;text-align:center;color:var(--ink-muted)">Map unavailable.</div>';
    return;
  }
  map = L.map('map', {
    center: [39.5, -98.35],
    zoom: 4,
    zoomControl: false,
    preferCanvas: true,
  });
  setMapLayer('topo');

  map.on('click', async (e) => {
    const pt = { lat: e.latlng.lat, lng: e.latlng.lng };
    if (state.drawMode === 'pin') {
      setLoopStartPoint(pt.lat, pt.lng);
      return;
    }
    const sport = $('sport-select').value;
    if (sport === 'treadmill') return;
    const cycling = isCyclingSport(sport);
    pushUndoSnapshot();

    if (state.routePts.length === 0) {
      state.routeIntersections = [];
      state.activeTrack = null;
      if (state.drawMode === 'snap' && !cycling) {
        const track = await findNearestRunningTrack(pt.lat, pt.lng, 85);
        if (track) {
          state.activeTrack = track;
          if (sport === 'track_run') {
            const distVal = getTargetDistValue();
            const targetDistM = state.units === 'mi' ? distVal * 1609.344 : distVal * 1000;
            state.routePts = buildTrackLaps(track.ring, targetDistM, pt.lat, pt.lng);
            state.splitOverrides = {};
            renderRouteOnMap(true);
            scheduleAutoElevation();
            scheduleSimulation();
            toast(`Snapped to ${track.name} (${Math.round(track.perimeterM)}m)`);
            return;
          }
          // Snap starting pin cleanly onto the real oval
          const snappedStart = snapSegmentAlongTrack(pt, pt, track.ring);
          const startPt = snappedStart?.[0] || pt;
          state.routePts = [{ lat: startPt.lat, lng: startPt.lng, ele: 25 }];
          renderRouteOnMap();
          scheduleAutoElevation();
          scheduleSimulation();
          toast(`On ${track.name} — tap along oval to snap`);
          return;
        }
      }
      state.routePts = [{ ...pt, ele: 25 }];
      renderRouteOnMap();
      scheduleAutoElevation();
      scheduleSimulation();
      return;
    }

    const prev = state.routePts[state.routePts.length - 1];
    state.routeIntersections = [];
    if (state.drawMode === 'snap') {
      let snappedOnTrack = false;
      if (!cycling) {
        const track = state.activeTrack || await findNearestRunningTrack(pt.lat, pt.lng, 85);
        if (track) {
          const arc = snapSegmentAlongTrack(prev, pt, track.ring);
          if (arc && arc.length >= 2) {
            state.activeTrack = track;
            state.routePts.push(...arc.slice(1).map((p) => ({ ...p, ele: prev.ele ?? 25 })));
            snappedOnTrack = true;
          }
        }
      }
      if (!snappedOnTrack) {
        state.activeTrack = null;
        const profile = cycling ? 'bike' : 'foot';
        const res = await snapSegmentOSRM(prev, pt, profile);
        state.routePts.push(...res.points.slice(1).map((p) => ({ ...p, ele: prev.ele ?? 25 })));
      }
    } else {
      state.routePts.push({ ...pt, ele: prev.ele ?? 25 });
    }
    syncDistSliderFromRoute();
    renderRouteOnMap();
    scheduleAutoElevation();
    scheduleSimulation();
  });
}

function setMapLayer(key) {
  state.mapLayerKey = key;
  document.querySelectorAll('.layer-btn').forEach((b) => b.classList.toggle('active', b.dataset.layer === key));
  if (!map) return;
  const spec = TILE_LAYERS[key] || TILE_LAYERS.streets;
  if (tileLayer) map.removeLayer(tileLayer);
  const group = L.layerGroup();
  spec.urls.forEach((url) => {
    L.tileLayer(url, { attribution: spec.attr, maxZoom: 19 }).addTo(group);
  });
  tileLayer = group.addTo(map);
  const el = $('map');
  el.classList.remove('map-tiles-strava-topo', 'map-tiles-osm', 'map-tiles-strava', 'map-tiles-clean', 'map-tiles-topo', 'map-tiles-dark');
  if (spec.cssClass) el.classList.add(spec.cssClass);
}

function pushUndoSnapshot() {
  state.userHasEditedRoute = true;
  state.simMatchesRoute = false;
  state.waypointHistory.push(state.routePts.map((p) => ({ ...p })));
  if (state.waypointHistory.length > 25) state.waypointHistory.shift();
}

function updateUserLocation(lat, lng, acc = 25, isInitial = false) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
  state.userLatLng = { lat, lng, acc };

  if (map) {
    const ll = [lat, lng];
    if (!userLocMarker) {
      userLocMarker = L.marker(ll, {
        icon: L.divIcon({ className: 'user-loc-marker', iconSize: [16, 16] }),
        interactive: false,
        zIndexOffset: 800,
      }).addTo(map);
    } else {
      userLocMarker.setLatLng(ll);
    }
    if (userLocCircle) {
      userLocCircle.setLatLng(ll).setRadius(Math.min(180, Math.max(12, acc || 25)));
    } else {
      userLocCircle = L.circle(ll, {
        radius: Math.min(180, Math.max(12, acc || 25)),
        color: '#2563eb',
        weight: 1,
        opacity: 0.35,
        fillColor: '#2563eb',
        fillOpacity: 0.1,
        interactive: false,
      }).addTo(map);
    }
  }

  if (isInitial && !state.centeredOnUser) {
    state.centeredOnUser = true;
    if (map) {
      map.setView([lat, lng], 14);
    }
  } else if (!isInitial && map) {
    map.setView([lat, lng], Math.max(map.getZoom(), 14), { animate: true });
  }
}

window.__paceforgeOnLocation = (lat, lng, acc, isInitial) => {
  updateUserLocation(Number(lat), Number(lng), Number(acc), Boolean(isInitial));
};

function requestUserLocation(isInitial = false) {
  if (Android && typeof Android.requestCurrentLocation === 'function') {
    if (typeof Android.getLastKnownLocationJson === 'function') {
      try {
        const raw = Android.getLastKnownLocationJson();
        if (raw) {
          const parsed = JSON.parse(raw);
          updateUserLocation(parsed.lat, parsed.lng, parsed.acc, isInitial);
        }
      } catch {}
    }
    if (!isInitial) Android.requestCurrentLocation();
    return;
  }
  if (navigator.geolocation) {
    navigator.geolocation.getCurrentPosition(
      (pos) => updateUserLocation(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy, isInitial),
      () => { if (!isInitial) toast('Location unavailable — using map center'); },
      { enableHighAccuracy: true, timeout: 6000, maximumAge: 60000 }
    );
  }
}

async function generateRouteHere({ silent = false } = {}) {
  if (state.importedFit) exitFitViewer({ silent: true });
  const btn = $('gen-here-btn');
  const lbl = $('gen-here-label');
  const origTxt = lbl.textContent;
  btn.disabled = true;
  lbl.textContent = 'Generating...';

  // Use pinned loop start point if set, otherwise wherever the map is currently centered
  const mapCenter = map ? map.getCenter() : { lat: 40.7812, lng: -73.9665 };
  const center = state.loopStartPt
    ? { lat: state.loopStartPt.lat, lng: state.loopStartPt.lng }
    : { lat: mapCenter.lat, lng: mapCenter.lng };

  const distVal = getTargetDistValue();
  const targetDistM = state.units === 'mi' ? distVal * 1609.344 : distVal * 1000;
  const sport = $('sport-select').value;
  const profile = isCyclingSport(sport) ? 'bike' : 'foot';

  try {
    if (sport === 'track_run') {
      lbl.textContent = 'Searching tracks...';
      const fmtRadius = (m) => (state.units === 'mi'
        ? `${(m / 1609.344).toFixed(m >= 10000 ? 0 : 1)} mi`
        : `${(m / 1000).toFixed(m >= 10000 ? 0 : 1)} km`);
      const track = await findNearestRunningTrackExpanding(mapCenter.lat, mapCenter.lng, (r) => {
        lbl.textContent = `Searching ${fmtRadius(r)}...`;
      });
      if (!track) {
        if (!silent) toast(`No real track found within ${fmtRadius(50000)} of map — pan near a city or school`);
        return;
      }
      pushUndoSnapshot();
      state.routeIntersections = [];
      state.splitOverrides = {};
      state.activeTrack = track;
      state.routePts = buildTrackLaps(track.ring, targetDistM, track.ring[0].lat, track.ring[0].lng);
      $('activity-name').value = `Track Run — ${track.name}`;
      renderRouteOnMap(true);
      scheduleSimulation();
      if (!silent) {
        const awayStr = track.distM >= 250 ? ` · ${fmtRadius(track.distM)} away` : '';
        toast(`Snapped to ${track.name} (${Math.round(track.perimeterM)}m${awayStr})`);
      }
      if ($('elev-mode').value === 'real') {
        const eleRes = await fetchTerrainElevation(state.routePts);
        if (eleRes.ok) {
          state.routePts = eleRes.points;
          syncTargetGainFromRoute(eleRes.points);
          scheduleSimulation();
        }
      }
      return;
    }

    if (state.genKind === 'point_to_point') {
      const startTxt = ($('p2p-start-input')?.value || '').trim();
      const endTxt = ($('p2p-end-input')?.value || '').trim();
      if (!state.p2pStart && !startTxt) {
        if (!silent) toast('Enter a start location');
        return;
      }
      if (!state.p2pEnd && !endTxt) {
        if (!silent) toast('Enter an end location');
        return;
      }

      let startPt = state.p2pStart;
      let endPt = state.p2pEnd;
      if (!startPt) {
        lbl.textContent = 'Finding start...';
        const hits = await searchLocation(startTxt);
        if (!hits.length) {
          if (!silent) toast(`Could not find "${startTxt}"`);
          return;
        }
        startPt = { lat: hits[0].lat, lng: hits[0].lng, label: hits[0].name.split(',')[0].trim() };
        state.p2pStart = startPt;
        if ($('p2p-start-input')) $('p2p-start-input').value = startPt.label;
      }
      if (!endPt) {
        lbl.textContent = 'Finding end...';
        const hits = await searchLocation(endTxt);
        if (!hits.length) {
          if (!silent) toast(`Could not find "${endTxt}"`);
          return;
        }
        endPt = { lat: hits[0].lat, lng: hits[0].lng, label: hits[0].name.split(',')[0].trim() };
        state.p2pEnd = endPt;
        if ($('p2p-end-input')) $('p2p-end-input').value = endPt.label;
      }

      lbl.textContent = 'Routing A → B...';
      const res = await snapSegmentOSRM(startPt, endPt, profile);
      if (!res || !res.points || res.points.length < 2) {
        if (!silent) toast('Could not route between those locations');
        return;
      }
      pushUndoSnapshot();
      state.activeTrack = null;
      state.routePts = res.points.map((p) => ({ ...p, ele: 25 }));
      state.routeIntersections = res.intersections || [];
      state.splitOverrides = {};
      const shortA = (startPt.label || 'Start').slice(0, 18);
      const shortB = (endPt.label || 'End').slice(0, 18);
      $('activity-name').value = `${shortA} → ${shortB}`;
      $('p2p-start-results')?.classList.add('hidden');
      $('p2p-end-results')?.classList.add('hidden');
      syncDistSliderFromRoute();
      renderRouteOnMap(true);
      scheduleSimulation();

      if ($('elev-mode').value === 'real') {
        const eleRes = await fetchTerrainElevation(state.routePts);
        if (eleRes.ok) {
          state.routePts = eleRes.points;
          syncTargetGainFromRoute(eleRes.points);
          scheduleSimulation();
        } else {
          $('elev-status').textContent = `Elevation API unavailable (${eleRes.error || 'network'}).`;
        }
      }
      if (!silent) {
        const distNow = formatDistChip(getTargetDistValue());
        toast(res.snapped ? `Routed ${shortA} → ${shortB} (${distNow})` : `Straight path (${distNow}) — road route unavailable`);
      }
      return;
    }

    const res = await generateSmartRouteHere(center.lat, center.lng, targetDistM, state.genKind, profile);
    pushUndoSnapshot();
    state.activeTrack = null;
    state.routePts = res.points;
    state.routeIntersections = res.intersections || [];
    state.splitOverrides = {};
    const rawSportLbl = $('sport-select').selectedOptions[0]?.textContent || 'Run';
    const sportLbl = rawSportLbl.replace(/ \(No GPS\)/i, '').replace(/Road Bike/i, 'Ride');
    $('activity-name').value = `${state.genKind === 'out_and_back' ? 'Out & Back' : 'Local'} ${sportLbl}`;
    renderRouteOnMap(true);
    scheduleSimulation();

    if ($('elev-mode').value === 'real') {
      const eleRes = await fetchTerrainElevation(state.routePts);
      if (eleRes.ok) {
        state.routePts = eleRes.points;
        syncTargetGainFromRoute(eleRes.points);
        scheduleSimulation();
      } else {
        $('elev-status').textContent = `Elevation API unavailable (${eleRes.error || 'network'}).`;
      }
    }
    if (!silent) {
      toast(res.snapped ? `Generated ${formatDistChip(distVal)} road ${isCyclingSport($('sport-select').value) ? 'ride' : 'run'}!` : `Generated ${formatDistChip(distVal)} route`);
    }
  } catch {
    if (!silent) toast('Could not generate route');
  } finally {
    btn.disabled = false;
    syncSportUI();
  }
}

function renderRouteOnMap(fitBounds = false) {
  if (!map) return;
  if (routeHalo) map.removeLayer(routeHalo);
  if (routeLine) map.removeLayer(routeLine);
  if (routeCasing) map.removeLayer(routeCasing);
  if (mileMarkersGroup) map.removeLayer(mileMarkersGroup);
  if (startMarker) map.removeLayer(startMarker);
  if (endMarker) map.removeLayer(endMarker);

  // Use the actual simulated GPS stream (subtle dual-band drift & smooth rounding) when matched!
  const useSimTrack = state.simMatchesRoute && state.sim && state.sim.hasGps && state.sim.records.length >= 2 && state.routePts.length >= 2;
  const sourcePts = useSimTrack
    ? (() => {
        const recs = state.sim.records;
        const stride = Math.max(3, Math.ceil(recs.length / 2200));
        return recs.filter((_, idx) => idx % stride === 0 || idx === recs.length - 1);
      })()
    : state.routePts;
  if (sourcePts.length === 0) return;

  const latlngs = sourcePts.map((p) => [p.lat, p.lng]);
  const routeColor = getComputedStyle(document.body).getPropertyValue('--accent').trim() || '#fc4c02';
  if (latlngs.length >= 2) {
    routeHalo = L.polyline(latlngs, {
      color: routeColor,
      weight: state.mapLayerKey === 'streets' ? 8.5 : 10,
      opacity: state.mapLayerKey === 'sat' || state.mapLayerKey === 'dark' ? 0.28 : 0.13,
      lineCap: 'round',
      lineJoin: 'round',
      interactive: false,
    }).addTo(map);
    routeCasing = L.polyline(latlngs, {
      color: '#ffffff',
      weight: state.mapLayerKey === 'streets' ? 5.6 : 6.4,
      opacity: state.mapLayerKey === 'sat' ? 0.92 : (state.theme === 'dark' ? 0.50 : 0.96),
      lineCap: 'round',
      lineJoin: 'round',
      interactive: false,
    }).addTo(map);
    routeLine = L.polyline(latlngs, {
      color: routeColor,
      weight: state.mapLayerKey === 'streets' ? 3.5 : 3.8,
      opacity: 0.98,
      lineCap: 'round',
      lineJoin: 'round',
      interactive: false,
    }).addTo(map);
  }

  // Add crisp Strava-style numbered mile/km split markers along the route (thinned on long rides)
  if (state.sim && state.sim.laps.length > 1) {
    mileMarkersGroup = L.layerGroup().addTo(map);
    const minDist = state.units === 'mi' ? 1400 : 850;
    const totalFull = state.sim.laps.length - 1;
    const step = totalFull > 120 ? 50 : totalFull > 60 ? 20 : totalFull > 30 ? 10 : totalFull > 14 ? 5 : totalFull > 8 ? 2 : 1;
    state.sim.laps.forEach((lap, idx) => {
      if (idx === state.sim.laps.length - 1) return; // finish pin sits at end
      if (lap.distanceM < minDist) return;
      const num = idx + 1;
      if (step > 1 && num % step !== 0) return;
      L.marker([lap.endLat, lap.endLng], {
        icon: L.divIcon({
          className: '',
          html: `<div class="mile-badge">${num}</div>`,
          iconSize: [20, 20],
          iconAnchor: [10, 10],
        }),
        interactive: false,
        zIndexOffset: 300,
      }).addTo(mileMarkersGroup);
    });
  }

  startMarker = L.marker(latlngs[0], {
    icon: L.divIcon({ className: 'start-marker', iconSize: [15, 15], iconAnchor: [7, 7] }),
    interactive: false,
    zIndexOffset: 500,
  }).addTo(map);
  if (latlngs.length >= 2) {
    endMarker = L.marker(latlngs[latlngs.length - 1], {
      icon: L.divIcon({ className: 'end-marker', iconSize: [15, 15], iconAnchor: [7, 7] }),
      interactive: false,
      zIndexOffset: 490,
    }).addTo(map);
  }
  if (fitBounds && routeLine) {
    const isP2p = document.body.classList.contains('p2p-active');
    map.invalidateSize();
    map.fitBounds(routeLine.getBounds(), {
      paddingTopLeft: isP2p ? [24, 52] : [28, 102],
      paddingBottomRight: [56, 26],
    });
  }
}

function updateHoverMarker(rec) {
  if (!map || !rec || state.sim?.hasGps === false) {
    if (hoverMarker) { map.removeLayer(hoverMarker); hoverMarker = null; }
    return;
  }
  const ll = [rec.lat, rec.lng];
  if (!hoverMarker) {
    hoverMarker = L.marker(ll, {
      icon: L.divIcon({ className: 'hover-marker', iconSize: [12, 12] }),
      interactive: false,
    }).addTo(map);
  } else {
    hoverMarker.setLatLng(ll);
  }
}

// ---------------- Simulation & Rendering ----------------
function gatherConfig() {
  const sport = $('sport-select').value;
  const cycling = isCyclingSport(sport);
  const isMi = state.units === 'mi';

  const paceSliderVal = getTargetPaceValue();
  const targetPaceSecPerKm = cycling ? 300 : (isMi ? paceSliderVal / 1.609344 : paceSliderVal);
  const targetSpeedKmh = cycling ? (isMi ? paceSliderVal * 1.609344 : paceSliderVal) : 29.5;
  const rawDist = getTargetDistValue();
  const targetDistanceKm = isMi ? rawDist * 1.609344 : rawDist;

  const rawElevGain = parseFloat($('elev-gain-input').value) || (isMi ? 400 : 120);
  const rawWeight = parseFloat($('athlete-weight').value) || (isMi ? 160 : 72);
  const rawTemp = parseFloat($('ambient-temp').value);
  const tempC = Number.isFinite(rawTemp) ? (isMi ? ((rawTemp - 32) * 5) / 9 : rawTemp) : 14;
  const useTargetHr = $('use-target-hr').checked;
  const targetAvgHr = useTargetHr ? parseInt($('q-hr-slider').value, 10) : null;
  const { onMs: intervalOnSpeedMs, offMs: intervalOffSpeedMs } = getIntervalSpeedsMs();
  const intOnRaw = parseFloat($('int-on')?.value);
  const intOffRaw = parseFloat($('int-off')?.value);

  return {
    sport,
    units: state.units,
    seed: state.seed,
    targetDistanceKm,
    elevationMode: $('elev-mode').value,
    targetElevationGainM: isMi ? rawElevGain / 3.28084 : rawElevGain,
    baseAltitudeM: state.routePts[0]?.ele ?? 25,
    gpsJitterM: parseFloat($('gps-jitter').value) || 0,
    distanceFilterPct: parseFloat($('distance-filter').value) || 0,
    autoStops: $('auto-stops-toggle') ? $('auto-stops-toggle').checked : true,
    routeIntersections: state.routeIntersections,
    numPauses: parseInt($('num-pauses').value, 10) || 0,
    pauseDurationSec: parseInt($('pause-dur').value, 10) || 20,
    paceStrategy: $('pace-strategy').value,
    targetPaceSecPerKm,
    targetSpeedKmh,
    targetAvgHr,
    intervalMode: state.intervalMode,
    intervalWarmupMin: parseFloat($('int-wu')?.value) ?? 5,
    intervalReps: parseInt($('int-reps')?.value, 10) || 6,
    intervalOnSec: state.intervalMode === 'time' ? (Number.isFinite(intOnRaw) ? intOnRaw : 90) : 90,
    intervalOffSec: state.intervalMode === 'time' ? (Number.isFinite(intOffRaw) ? intOffRaw : 60) : 60,
    intervalOnM: state.intervalMode === 'distance' ? (Number.isFinite(intOnRaw) ? intOnRaw : 400) : 400,
    intervalOffM: state.intervalMode === 'distance' ? (Number.isFinite(intOffRaw) ? intOffRaw : 200) : 200,
    intervalOnSpeedMs,
    intervalOffSpeedMs,
    paceVariabilityPct: parseFloat($('pace-var').value) || 4.0,
    startDateTime: $('start-datetime').value,
    restHr: parseInt($('hr-rest').value, 10) || 52,
    lthr: parseInt($('hr-lthr').value, 10) || 168,
    maxHr: parseInt($('hr-max').value, 10) || 188,
    cardiacDriftPct: parseFloat($('cardiac-drift').value) || 4.5,
    hrLagScale: parseFloat($('hr-lag').value) || 1.0,
    ohrArtifacts: $('ohr-artifacts').checked,
    weightKg: isMi ? rawWeight * 0.453592 : rawWeight,
    ftp: parseFloat($('athlete-ftp').value) || (cycling ? 245 : 310),
    baseCadence: parseFloat($('base-cadence').value) || (cycling ? 86 : 174),
    vo2max: parseFloat($('athlete-vo2').value) || 54,
    ambientTempC: tempC,
    includeRunningDynamics: $('include-rdyn').checked,
    powerMeterEnabled: $('pm-enabled-toggle') ? $('pm-enabled-toggle').checked : true,
    powerMeterSensor: $('pm-sensor-select')?.value || (cycling ? 'favero_assioma' : 'stryd_pod'),
    targetAvgPower: (() => {
      const n = parseFloat($('target-power-input')?.value);
      return Number.isFinite(n) && n >= 50 ? n : null;
    })(),
    feeling: parseInt($('feeling-slider').value, 10) || 4,
    splitOverrides: state.splitOverrides,
  };
}

function syncDistSliderFromRoute() {
  if (state.routePts.length < 2) return;
  const distM = polylineLength(state.routePts);
  if (distM < 10) return;
  const isMi = state.units === 'mi';
  const ds = $('q-dist-slider');
  const minV = parseFloat(ds.min) || (isMi ? 0.5 : 1);
  const maxV = parseFloat(ds.max) || (isMi ? 100 : 160);
  const step = parseFloat(ds.step) || 0.5;
  const rawVal = isMi ? distM / 1609.344 : distM / 1000;
  const exact = Math.max(minV, Math.min(maxV, Math.round(rawVal * 100) / 100));
  state.exactDistVal = exact;
  ds.value = String(Math.max(minV, Math.min(maxV, Math.round(exact / step) * step)));
  updateSliderLabels();
}

function scheduleSimulation() {
  clearTimeout(simTimer);
  simTimer = setTimeout(runSimulation, 40);
}

function runSimulation() {
  if (state.importedFit) {
    const sim = state.importedFit.parsed;
    state.sim = sim;
    state.simMatchesRoute = true;
    renderKPIs(sim);
    renderZones(sim);
    renderSplits(sim);
    renderRouteOnMap(false);
    if (chart) chart.setData(sim, state.units);
    $('chart-rec-count').textContent = `${sim.records.length.toLocaleString()} pts`;
    return;
  }
  if (state.routePts.length < 2 && $('sport-select').value !== 'treadmill') {
    state.sim = null;
    state.simMatchesRoute = false;
    $('mkpi-dist').textContent = `0.00 ${state.units}`;
    $('mkpi-time').textContent = '0:00';
    $('mkpi-pwr').textContent = '-- W';
    $('mkpi-elev').textContent = `+0 ${state.units === 'mi' ? 'ft' : 'm'}`;
    if ($('stops-auto-note')) $('stops-auto-note').textContent = 'Auto stops adapt to route length & turns.';
    updateWorkoutSummaryChip();
    renderRouteOnMap(false);
    return;
  }
  const sim = simulateActivity(state.routePts, gatherConfig());
  state.sim = sim;
  state.simMatchesRoute = true;
  renderKPIs(sim);
  renderZones(sim);
  renderSplits(sim);
  renderRouteOnMap(false);
  if (chart) chart.setData(sim, state.units);
  $('chart-rec-count').textContent = `${sim.records.length.toLocaleString()} @ 1Hz`;
}

function renderKPIs(sim) {
  const s = sim.summary;
  const u = state.units;
  const distTxt = formatDistance(s.distanceM, u);
  const timeTxt = formatDuration(s.timerSec);
  const paceTxt = sim.isCycling
    ? `${(s.avgSpeed * (u === 'mi' ? 2.23694 : 3.6)).toFixed(1)} ${u === 'mi' ? 'mph' : 'km/h'}`
    : `${formatPace(s.avgSpeed, u)}/${u}`;

  $('mkpi-dist').textContent = distTxt;
  $('mkpi-time').textContent = timeTxt;
  $('mkpi-pwr').textContent = `${Math.round(s.avgPower)} W`;
  $('mkpi-elev').textContent = `+${formatElev(s.ascentM, u)}`;

  $('kpi-dist').textContent = distTxt;
  $('kpi-elev-sub').textContent = `+${formatElev(s.ascentM, u)} / -${formatElev(s.descentM, u)}`;
  $('kpi-time').textContent = timeTxt;
  $('kpi-elapsed-sub').textContent = `elap ${formatDuration(s.elapsedSec)}`;
  $('kpi-pace-lbl').textContent = sim.isCycling ? 'Avg Speed' : 'Avg Pace / GAP';
  $('kpi-pace').textContent = paceTxt;
  $('kpi-gap-sub').textContent = sim.isCycling
    ? `max ${(s.maxSpeed * (u === 'mi' ? 2.23694 : 3.6)).toFixed(1)}`
    : `GAP ${formatPace(s.gapSpeed, u)}/${u}`;
  $('kpi-hr').textContent = `${Math.round(s.avgHr)} bpm`;
  $('kpi-hr-sub').textContent = `max ${Math.round(s.maxHr)} · min ${Math.round(s.minHr)}`;
  $('kpi-pwr').textContent = `${Math.round(s.avgPower)} W`;
  const hasBal = s.avgRightBalancePct != null;
  const rPct = hasBal ? Math.round(s.avgRightBalancePct) : 50;
  const lPct = 100 - rPct;
  $('kpi-pwr-sub').textContent = hasBal
    ? `NP ${Math.round(s.np)} W · ${lPct}/${rPct}%`
    : `NP ${Math.round(s.np)} W`;
  if ($('pm-summary-note')) {
    const pm = sim.powerMeter;
    if (!pm || !pm.enabled) {
      $('pm-summary-note').textContent = 'Paired power meter sensor off (watch watts only).';
    } else if (sim.isCycling && s.avgLeftTe != null && s.avgLeftPs != null) {
      $('pm-summary-note').textContent = `${pm.productName} · L/R ${((100 - s.avgRightBalancePct)).toFixed(1)}/${s.avgRightBalancePct.toFixed(1)}% · TE ${Math.round(s.avgLeftTe)}/${Math.round(s.avgRightTe)}% · PS ${Math.round(s.avgLeftPs)}/${Math.round(s.avgRightPs)}%`;
    } else if (hasBal) {
      $('pm-summary-note').textContent = `${pm.productName} · L/R ${((100 - s.avgRightBalancePct)).toFixed(1)}/${s.avgRightBalancePct.toFixed(1)}% · ${Math.round(s.avgPower)} W avg`;
    } else {
      $('pm-summary-note').textContent = `${pm.productName} · ${Math.round(s.avgPower)} W avg`;
    }
  }
  $('kpi-cad').textContent = `${Math.round(s.avgCadence)} ${sim.isCycling ? 'rpm' : 'spm'}`;
  $('kpi-steps-sub').textContent = `${s.totalSteps.toLocaleString()} ${sim.isCycling ? 'rev' : 'steps'}`;
  $('kpi-cal').textContent = `${s.calories.toLocaleString()} kcal`;
  $('kpi-temp-sub').textContent = `${formatTemp(s.avgTemp, u)} avg`;
  $('kpi-tss').textContent = `${Math.round(s.tss)} / ${s.ifactor.toFixed(2)}`;
  $('kpi-work-sub').textContent = `${Math.round(s.totalWorkJ / 1000)} kJ · TE ${s.trainingEffect.toFixed(1)}`;

  const sm = sim.stopMeta;
  if (sm) {
    if (sm.auto) {
      $('num-pauses').value = String(sm.count);
      $('pause-dur').value = sm.count > 0 ? String(Math.round(sm.totalPauseSec / sm.count)) : '0';
      const bits = [`${sm.count} stop${sm.count === 1 ? '' : 's'}`, `+${formatDuration(sm.totalPauseSec)}`];
      if (sm.intersectionCount > 0) bits.push(`${sm.intersectionCount} intersection${sm.intersectionCount === 1 ? '' : 's'}`);
      if (sm.fuelCount > 0) bits.push(`${sm.fuelCount} fuel`);
      $('stops-auto-note').textContent = sm.count === 0
        ? 'Auto: No stops (smooth route / track).'
        : `Auto: ${bits.join(' · ')} → elap ${formatDuration(s.elapsedSec)}`;
    } else {
      $('stops-auto-note').textContent = `Manual: ${sm.count} stop${sm.count === 1 ? '' : 's'} · +${formatDuration(sm.totalPauseSec)} → elap ${formatDuration(s.elapsedSec)}`;
    }
  }
  updateWorkoutSummaryChip();
}

function renderZones(sim) {
  const s = sim.summary;
  const totalSec = Math.max(1, s.hrZonesSec.reduce((a, b) => a + b, 0));
  const colors = ['#64748B', '#0EA5E9', '#10B981', '#F59E0B', '#EF4444'];
  const names = ['Easy', 'Aerobic', 'Tempo', 'Thr.', 'VO₂'];
  $('hr-zones-list').innerHTML = s.hrZonesSec.map((sec, i) => {
    const pct = (sec / totalSec) * 100;
    return `
      <div class="zone-row zone-row-pro">
        <span class="zone-pill" style="color:${colors[i]};background:${colors[i]}1a">Z${i + 1} ${names[i]}</span>
        <div class="zone-bar-bg"><div class="zone-bar-fill" style="width:${pct.toFixed(1)}%;background:${colors[i]}"></div></div>
        <span class="mono zone-pct">${Math.round(pct)}%</span>
        <span class="mono zone-dur">${formatDuration(sec)}</span>
      </div>
    `;
  }).join('');
  const sportBadge = $('stats-sport-badge');
  if (sportBadge) {
    if (sim.isImported && sim.sportLabel) {
      sportBadge.textContent = sim.sportLabel;
    } else {
      const raw = $('sport-select').selectedOptions[0]?.textContent || (sim.isCycling ? 'Ride' : 'Run');
      sportBadge.textContent = raw.replace(/ \(No GPS\)/i, '');
    }
  }
  const devBadge = $('stats-device-badge');
  if (devBadge) {
    devBadge.innerHTML = `<i></i>${sim.isImported && sim.deviceLabel ? sim.deviceLabel : (state.deviceCfg.productName || 'Suunto Race 2')}`;
  }
  const stepLenMm = s.avgStepLen ?? s.avgStepLengthMm ?? 0;
  const gctMs = s.avgGct ?? s.avgGroundContactMs ?? 0;
  const recHrs = s.recoveryHours ?? Math.max(1, Math.round((s.trainingEffect || 2) * 8));
  $('dyn-summary').textContent = sim.isRunning && stepLenMm > 0
    ? `Stride ${(stepLenMm / 1000).toFixed(2)}m · GCT ${Math.round(gctMs)}ms`
    : (sim.isImported && !sim.isCycling && gctMs === 0
      ? `TE ${(s.trainingEffect || 0).toFixed(1)} · ${sim.records.length.toLocaleString()} pts`
      : `Rec ${recHrs}h · TE ${(s.trainingEffect || 0).toFixed(1)}`);
}

function renderSplits(sim) {
  const u = state.units;
  $('th-pace-label').textContent = sim.isCycling ? (u === 'mi' ? 'mph' : 'km/h') : `Pace/${u}`;
  if ($('th-pace-label').nextElementSibling) {
    $('th-pace-label').nextElementSibling.textContent = sim.isCycling ? 'Max' : 'GAP';
  }
  const maxSpd = Math.max(...sim.laps.map((l) => l.avgSpeed), 0.1);
  $('splits-tbody').innerHTML = sim.laps.map((lap) => {
    const tag = lap.label
      ? lap.label
      : (lap.distanceM < (u === 'mi' ? 1450 : 900)
        ? (lap.distanceM / (u === 'mi' ? 1609.344 : 1000)).toFixed(2)
        : lap.index + 1);
    const lapCls = lap.intervalKind === 'work' ? 'split-lap-work' : (lap.intervalKind === 'rest' || lap.intervalKind === 'warmup' || lap.intervalKind === 'cooldown' ? 'split-lap-rest' : '');
    const paceVal = sim.isCycling
      ? (lap.avgSpeed * (u === 'mi' ? 2.23694 : 3.6)).toFixed(1)
      : formatPace(lap.avgSpeed, u);
    const gapTxt = sim.isCycling
      ? (lap.maxSpeed * (u === 'mi' ? 2.23694 : 3.6)).toFixed(0)
      : formatPace(lap.gapSpeed, u);
    const elevVal = u === 'mi' ? Math.round(lap.elevDelta * 3.28084) : Math.round(lap.elevDelta);
    const barW = Math.round((lap.avgSpeed / maxSpd) * 100);
    const ov = state.splitOverrides[lap.index];
    const inpVal = ov != null
      ? (sim.isCycling ? Number(ov).toFixed(1) : formatPace(1000 / Number(ov), 'km'))
      : paceVal;
    const paceCell = sim.isImported
      ? `<span class="mono" style="font-weight:600">${paceVal}</span>`
      : `<input class="split-input" data-idx="${lap.index}" value="${inpVal}" />`;
    return `
      <tr>
        <td><strong class="${lapCls}">${tag}</strong><div class="bar-inline" style="width:${barW}%"></div></td>
        <td>${paceCell}</td>
        <td class="muted">${gapTxt}</td>
        <td>${elevVal >= 0 ? '+' : ''}${elevVal}</td>
        <td style="color:#EF4444">${Math.round(lap.avgHr)}</td>
        <td style="color:#F59E0B">${Math.round(lap.avgPower)}</td>
        <td style="color:#10B981">${Math.round(lap.avgCadence)}</td>
      </tr>
    `;
  }).join('');
  if ($('splits-card-title')) {
    $('splits-card-title').textContent = sim.isImported ? 'Recorded Laps / Splits' : 'Splits (Tap Pace to Edit)';
  }
  if ($('reset-splits-btn')) {
    $('reset-splits-btn').classList.toggle('hidden', Boolean(sim.isImported));
  }

  $('splits-tbody').querySelectorAll('.split-input').forEach((inp) => {
    inp.addEventListener('change', (e) => {
      const idx = parseInt(e.target.dataset.idx, 10);
      const val = e.target.value.trim();
      if (!val) delete state.splitOverrides[idx];
      else if (sim.isCycling) {
        const n = parseFloat(val);
        if (Number.isFinite(n) && n > 5) state.splitOverrides[idx] = state.units === 'mi' ? n * 1.609344 : n;
      } else {
        const sec = parsePaceInput(val);
        state.splitOverrides[idx] = state.units === 'mi' ? sec / 1.609344 : sec;
      }
      scheduleSimulation();
    });
  });
}

// ---------------- Device ----------------
function populateDeviceUI() {
  $('device-preset').innerHTML = DEVICE_PRESETS.map((p) => `<option value="${p.id}">${p.label} (${p.modelCode})</option>`).join('');
  $('device-preset').value = state.deviceCfg.presetId || 'suunto_race_2';
  syncDeviceFieldsToUI();
}

function syncDeviceFieldsToUI() {
  const c = state.deviceCfg;
  $('dev-mfr').value = c.manufacturer;
  $('dev-prod').value = c.product;
  $('dev-name').value = c.productName;
  $('dev-serial').value = c.serialNumber;
  $('dev-sw').value = Number(c.softwareVersion ?? 2.56).toFixed(2);
  $('dev-baro').checked = Boolean(c.hasBarometer);
  $('dev-suunto-fields').checked = Boolean(c.includeSuuntoDevFields);
  const label = c.productName || 'Suunto Race 2';
  $('header-device-label').textContent = label;
  if ($('watch-hero-name')) $('watch-hero-name').textContent = label;
  if ($('stats-device-badge')) $('stats-device-badge').innerHTML = `<i></i>${label}`;

  const mfrName = MANUFACTURER_MAP[c.manufacturer] || `ID ${c.manufacturer}`;
  $('device-notes').innerHTML = `mfr=<strong>${c.manufacturer}</strong> (${mfrName}), product=<strong>${c.product}</strong>, name="<strong>${c.productName}</strong>"`;
  if (c.clonedFromFile) {
    $('clone-status').classList.remove('hidden');
    $('clone-status').classList.add('ok');
    $('clone-status').innerHTML = `Cloned exact ID from <strong>${c.clonedFromFile}</strong>.`;
  }
}

function readDeviceFieldsFromUI() {
  state.deviceCfg.manufacturer = parseInt($('dev-mfr').value, 10) || 23;
  state.deviceCfg.product = parseInt($('dev-prod').value, 10) || 66;
  state.deviceCfg.productName = $('dev-name').value.trim() || 'Suunto Race 2';
  state.deviceCfg.serialNumber = (parseInt($('dev-serial').value, 10) || 415348972) >>> 0;
  state.deviceCfg.softwareVersion = parseFloat($('dev-sw').value) || 2.56;
  state.deviceCfg.hasBarometer = $('dev-baro').checked;
  state.deviceCfg.includeSuuntoDevFields = $('dev-suunto-fields').checked;
  state.deviceCfg.creatorString = `${state.deviceCfg.productName}${state.deviceCfg.hasBarometer ? ' with barometer' : ''}`;
  $('header-device-label').textContent = state.deviceCfg.productName;
  if ($('watch-hero-name')) $('watch-hero-name').textContent = state.deviceCfg.productName;
  if ($('stats-device-badge')) $('stats-device-badge').innerHTML = `<i></i>${state.deviceCfg.productName}`;
  saveDeviceConfig(state.deviceCfg);
}

// ---------------- Elevation & Exports ----------------
async function handleFetchElevation() {
  if (state.routePts.length < 2) return;
  $('elev-status').textContent = 'Fetching real terrain elevation...';
  const res = await fetchTerrainElevation(state.routePts);
  if (res.ok) {
    state.routePts = res.points;
    $('elev-mode').value = 'real';
    syncTargetGainFromRoute(res.points);
    toast('Real elevation loaded');
  } else {
    $('elev-status').textContent = `Elevation API unavailable (${res.error || 'network'}).`;
  }
  scheduleSimulation();
}

function handleExportFit() {
  if (!state.sim) return;
  const bytes = encodeFitActivity(state.sim, state.deviceCfg);
  const check = parseFitSummary(bytes);
  if (!check.isValid) {
    toast('FIT verification failed');
    return;
  }
  saveExport(bytes, getExportFilename('fit'), 'application/octet-stream', true);
}

function handleExportTcx() {
  if (!state.sim) return;
  saveExport(encodeTcxActivity(state.sim, state.deviceCfg, $('activity-name').value), getExportFilename('tcx'), 'application/vnd.garmin.tcx+xml', true);
}

function handleExportGpx() {
  if (!state.sim) return;
  saveExport(encodeGpxActivity(state.sim, state.deviceCfg, $('activity-name').value), getExportFilename('gpx'), 'application/gpx+xml', true);
}

function openFitFilePicker() {
  const inp = $('fit-file-input');
  if (!inp) return;
  inp.value = '';
  inp.click();
}

function exitFitViewer({ silent = false } = {}) {
  if (!state.importedFit) return;
  state.importedFit = null;
  document.body.classList.remove('viewing-fit');
  const banner = $('fit-viewer-banner');
  if (banner) banner.classList.add('hidden');
  syncSportUI();
  populateDeviceUI();
  runSimulation();
  if (!silent) toast('Exited FIT viewer');
}

function loadFitFileBytes(bytes, filename = 'activity.fit') {
  try {
    const parsed = parseFitActivity(bytes, {
      units: state.units,
      maxHr: parseInt($('hr-max')?.value, 10) || state.athleteProfile?.hrMax || 185,
      ftp: parseInt($('athlete-ftp')?.value, 10) || state.athleteProfile?.ftp || 260,
    });
    state.importedFit = { filename, bytes, parsed };
    state.sim = parsed;
    state.simMatchesRoute = true;
    state.routePts = parsed.routePts;
    state.splitOverrides = {};
    document.body.classList.add('viewing-fit');
    document.body.classList.toggle('mode-ride', parsed.isCycling);
    document.body.classList.toggle('mode-run', !parsed.isCycling);
    applyMaterialYouTheme();
    $('sport-pill-run')?.classList.toggle('active', !parsed.isCycling);
    $('sport-pill-ride')?.classList.toggle('active', parsed.isCycling);
    $('brand-icon-run')?.classList.toggle('hidden', parsed.isCycling);
    $('brand-icon-ride')?.classList.toggle('hidden', !parsed.isCycling);
    if ($('gen-here-label')) {
      $('gen-here-label').textContent = parsed.isCycling ? 'Generate Ride Here' : 'Generate Run Here';
    }
    if ($('activity-name')) {
      $('activity-name').value = filename.replace(/\.fit$/i, '').replace(/[_-]+/g, ' ').trim() || parsed.sportLabel;
    }

    const banner = $('fit-viewer-banner');
    if (banner) {
      banner.classList.remove('hidden');
      if ($('fit-viewer-name')) $('fit-viewer-name').textContent = filename;
      if ($('fit-viewer-sub')) {
        $('fit-viewer-sub').textContent = `${parsed.deviceLabel} · ${parsed.sportLabel} · ${parsed.records.length.toLocaleString()} pts`;
      }
    }

    // Switch view FIRST so Leaflet/Canvas measure non-zero dimensions before fitting bounds
    if (!parsed.hasGps) {
      switchView('stats');
    } else if (state.activeView === 'settings') {
      switchView('map');
    }

    renderKPIs(parsed);
    renderZones(parsed);
    renderSplits(parsed);
    renderRouteOnMap(true);
    if (chart) chart.setData(parsed, state.units);
    $('chart-rec-count').textContent = `${parsed.records.length.toLocaleString()} pts`;
    toast(`Opened ${filename}`);

    if (map && parsed.hasGps) {
      setTimeout(() => {
        map.invalidateSize();
        renderRouteOnMap(true);
      }, 90);
    }
  } catch (err) {
    console.error('Failed to open FIT file:', err);
    toast(err?.message || 'Could not parse .FIT file');
  }
}

async function handleFitFile(file) {
  if (!file) return;
  try {
    const buf = await file.arrayBuffer();
    loadFitFileBytes(new Uint8Array(buf), file.name || 'activity.fit');
  } catch (err) {
    toast(err?.message || 'Could not read .FIT file');
  }
}

function openFitInspector() {
  if (!state.sim) {
    openFitFilePicker();
    return;
  }
  const isImp = Boolean(state.importedFit);
  const bytes = isImp ? state.importedFit.bytes : encodeFitActivity(state.sim, state.deviceCfg);
  const info = parseFitSummary(bytes);
  const mfrLabel = MANUFACTURER_MAP[info.fileId?.manufacturer] || (isImp ? (state.importedFit.parsed.deviceLabel || 'custom') : 'custom');
  const fitStart = info.session?.startUnixSec ?? state.sim.startUnixSec;
  const fitEnd = info.session?.endUnixSec ?? state.sim.endUnixSec;
  const fitDayDiff = getCalendarDayDiff(fitStart, fitEnd);
  const fitEndTag = fitDayDiff > 0 ? ` +${fitDayDiff}d` : '';
  const bannerLabel = isImp
    ? `${info.fileCrcOk ? '✓' : '⚠'} ${state.importedFit.filename} · ${(bytes.length / 1024).toFixed(1)} KB · CRC ${info.fileCrcHex}`
    : `✓ ${info.isValid ? 'Valid Binary FIT — Strava Ready' : 'Warning'} · ${(bytes.length / 1024).toFixed(1)} KB · CRC ${info.fileCrcHex}`;
  $('fit-modal-body').innerHTML = `
    <div class="verify-banner">${bannerLabel}</div>
    <div class="kv-grid">
      <div class="kv-item"><span>manufacturer</span><strong>${info.fileId?.manufacturer ?? '—'} (${mfrLabel})</strong></div>
      <div class="kv-item"><span>product</span><strong>${info.fileId?.product ?? '—'}</strong></div>
      <div class="kv-item"><span>product_name</span><strong>${info.fileId?.productName || '—'}</strong></div>
      <div class="kv-item"><span>firmware</span><strong>v${info.deviceInfos[0]?.softwareVersion?.toFixed(2) ?? '—'}</strong></div>
      <div class="kv-item"><span>records</span><strong>${info.counts.record.toLocaleString()}</strong></div>
      <div class="kv-item"><span>splits / laps</span><strong>${info.counts.split} / ${info.counts.lap}</strong></div>
      <div class="kv-item"><span>events / dev fields</span><strong>${info.counts.event} / ${info.counts.developer_data_id}</strong></div>
      <div class="kv-item"><span>profile / sport</span><strong>${info.counts.user_profile} / ${info.counts.sport}</strong></div>
      <div class="kv-item"><span>start time</span><strong>${formatShortDateTime(fitStart)}</strong></div>
      <div class="kv-item"><span>end time</span><strong>${formatShortDateTime(fitEnd)}${fitEndTag}</strong></div>
      <div class="kv-item"><span>timer / elapsed</span><strong>${formatDuration(info.session?.timerSec ?? state.sim.summary.timerSec)} / ${formatDuration(info.session?.elapsedSec ?? state.sim.summary.elapsedSec)}</strong></div>
      <div class="kv-item"><span>avg / max HR</span><strong>${Math.round(info.session?.avgHr ?? state.sim.summary.avgHr)} / ${Math.round(info.session?.maxHr ?? state.sim.summary.maxHr)} bpm</strong></div>
    </div>
    <div class="modal-btn-row">
      <button id="modal-fit-open" class="m3-btn m3-btn-tonal m3-btn-block" type="button">Open .FIT File</button>
      <button id="modal-fit-export" class="btn btn-primary btn-block" type="button">${isImp ? 'Re-export .FIT' : 'Export .FIT'}</button>
    </div>
  `;
  $('fit-modal').classList.remove('hidden');
  $('modal-fit-open').onclick = () => {
    $('fit-modal').classList.add('hidden');
    openFitFilePicker();
  };
  $('modal-fit-export').onclick = () => handleExportFit();
}

// ---------------- Events ----------------
function bindEvents() {
  document.querySelectorAll('.nav-btn').forEach((b) => {
    b.addEventListener('click', () => switchView(b.dataset.view));
  });

  // Generate Route Here button + Loop/Out/P2P toggle
  $('gen-here-btn').addEventListener('click', () => generateRouteHere({ silent: false }));
  const setGenKind = (kind) => {
    state.genKind = kind;
    $('gen-kind-loop').classList.toggle('active', kind === 'loop');
    $('gen-kind-out').classList.toggle('active', kind === 'out_and_back');
    $('gen-kind-p2p')?.classList.toggle('active', kind === 'point_to_point');
    syncSportUI();
    if (kind === 'point_to_point') {
      const inp = $('p2p-start-input');
      if (inp && !inp.value.trim()) inp.focus();
    }
  };
  $('gen-kind-loop').addEventListener('click', () => setGenKind('loop'));
  $('gen-kind-out').addEventListener('click', () => setGenKind('out_and_back'));
  $('gen-kind-p2p')?.addEventListener('click', () => setGenKind('point_to_point'));

  // Point-to-Point Start/End autocomplete + Here + Swap
  const bindP2pAutocomplete = (inputId, resultsId, stateKey) => {
    const inp = $(inputId);
    const box = $(resultsId);
    if (!inp || !box) return;
    let timer = null;
    inp.addEventListener('input', () => {
      state[stateKey] = null;
      clearTimeout(timer);
      const q = inp.value.trim();
      if (q.length < 3) {
        box.classList.add('hidden');
        box.innerHTML = '';
        return;
      }
      timer = setTimeout(async () => {
        const hits = await searchLocation(q);
        if (inp.value.trim() !== q) return;
        if (!hits.length) {
          box.classList.add('hidden');
          box.innerHTML = '';
          return;
        }
        box.innerHTML = hits.map((h, i) => {
          const safe = h.name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          return `<button class="p2p-result-item" type="button" data-idx="${i}">${safe}</button>`;
        }).join('');
        box.classList.remove('hidden');
        box.querySelectorAll('.p2p-result-item').forEach((btn) => {
          btn.addEventListener('click', () => {
            const pick = hits[parseInt(btn.dataset.idx, 10)];
            if (!pick) return;
            const shortLbl = pick.name.split(',')[0].trim();
            state[stateKey] = { lat: pick.lat, lng: pick.lng, label: shortLbl };
            inp.value = shortLbl;
            box.classList.add('hidden');
            if (state.p2pStart && state.p2pEnd) {
              generateRouteHere({ silent: false });
            }
          });
        });
      }, 320);
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        box.classList.add('hidden');
        generateRouteHere({ silent: false });
      }
    });
    inp.addEventListener('blur', () => {
      setTimeout(() => box.classList.add('hidden'), 180);
    });
  };
  bindP2pAutocomplete('p2p-start-input', 'p2p-start-results', 'p2pStart');
  bindP2pAutocomplete('p2p-end-input', 'p2p-end-results', 'p2pEnd');

  $('p2p-use-gps-btn')?.addEventListener('click', () => {
    const pt = state.userLatLng || (map ? map.getCenter() : null);
    if (!pt) { toast('Location unavailable'); return; }
    state.p2pStart = { lat: pt.lat, lng: pt.lng, label: state.userLatLng ? 'My Location' : 'Map Center' };
    if ($('p2p-start-input')) $('p2p-start-input').value = state.p2pStart.label;
    $('p2p-start-results')?.classList.add('hidden');
    if (state.p2pEnd) generateRouteHere({ silent: false });
  });

  $('p2p-swap-btn')?.addEventListener('click', () => {
    const tmpPt = state.p2pStart;
    state.p2pStart = state.p2pEnd;
    state.p2pEnd = tmpPt;
    const sInp = $('p2p-start-input');
    const eInp = $('p2p-end-input');
    if (sInp && eInp) {
      const tmpVal = sInp.value;
      sInp.value = eInp.value;
      eInp.value = tmpVal;
    }
    if (state.p2pStart && state.p2pEnd) generateRouteHere({ silent: false });
  });

  // 3 Live Quick Sliders right on Map tab
  $('q-dist-slider').addEventListener('input', () => {
    state.exactDistVal = null;
    updateSliderLabels();
    if ($('sport-select').value === 'treadmill') scheduleSimulation();
  });
  $('q-dist-slider').addEventListener('change', () => {
    state.exactDistVal = null;
    updateSliderLabels();
    if ($('sport-select').value !== 'treadmill' && state.genKind !== 'point_to_point') {
      generateRouteHere({ silent: false });
    }
  });

  // Inline exact distance fine-tune editor (tap distance chip)
  const openExactDist = () => {
    const ds = $('q-dist-slider');
    const di = $('q-dist-input');
    di.min = ds.min;
    di.max = ds.max;
    const cur = getTargetDistValue();
    di.value = (Math.round(cur * 100) / 100).toString();
    $('q-dist-val').classList.add('hidden');
    $('q-dist-edit-box').classList.remove('hidden');
    di.focus();
    di.select();
  };
  let commitLock = false;
  const commitExactDist = (applyChange = true) => {
    if (commitLock) return;
    commitLock = true;
    const box = $('q-dist-edit-box');
    const chip = $('q-dist-val');
    if (box.classList.contains('hidden')) {
      commitLock = false;
      return;
    }
    const ds = $('q-dist-slider');
    const di = $('q-dist-input');
    const minV = parseFloat(ds.min) || 0.5;
    const maxV = parseFloat(ds.max) || 100;
    const parsed = parseFloat(di.value);
    box.classList.add('hidden');
    chip.classList.remove('hidden');

    if (applyChange && Number.isFinite(parsed) && parsed > 0) {
      const clamped = Math.max(minV, Math.min(maxV, Math.round(parsed * 100) / 100));
      const changed = Math.abs(clamped - getTargetDistValue()) > 0.001;
      state.exactDistVal = clamped;
      const step = parseFloat(ds.step) || 0.5;
      ds.value = String(Math.max(minV, Math.min(maxV, Math.round(clamped / step) * step)));
      updateSliderLabels();
      if (changed) {
        if ($('sport-select').value === 'treadmill') {
          scheduleSimulation();
        } else {
          generateRouteHere({ silent: false });
        }
      }
    }
    commitLock = false;
  };
  $('q-dist-val').addEventListener('click', openExactDist);
  $('q-dist-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitExactDist(true);
    } else if (e.key === 'Escape') {
      commitExactDist(false);
    }
  });
  $('q-dist-input').addEventListener('blur', () => commitExactDist(true));

  $('q-pace-slider').addEventListener('input', () => {
    state.exactPaceVal = null;
    updateSliderLabels();
    if ($('pace-strategy').value === 'intervals') syncIntervalUI();
    state.splitOverrides = {};
    scheduleSimulation();
  });

  // Inline exact pace/speed fine-tune editor (tap pace/speed chip)
  const openExactPace = () => {
    const cycling = isCyclingSport($('sport-select').value);
    const pi = $('q-pace-input');
    const cur = getTargetPaceValue();
    pi.value = cycling
      ? (Math.round(cur * 100) / 100).toString()
      : formatSecPace(cur);
    $('q-pace-val').classList.add('hidden');
    $('q-pace-edit-box').classList.remove('hidden');
    pi.focus();
    pi.select();
  };
  let paceCommitLock = false;
  const commitExactPace = (applyChange = true) => {
    if (paceCommitLock) return;
    paceCommitLock = true;
    const box = $('q-pace-edit-box');
    const chip = $('q-pace-val');
    if (box.classList.contains('hidden')) {
      paceCommitLock = false;
      return;
    }
    const cycling = isCyclingSport($('sport-select').value);
    const isMi = state.units === 'mi';
    const ps = $('q-pace-slider');
    const pi = $('q-pace-input');
    const parsed = parseExactPaceValue(pi.value, cycling, isMi);
    box.classList.add('hidden');
    chip.classList.remove('hidden');

    if (applyChange && parsed != null) {
      state.exactPaceVal = parsed;
      const minV = parseFloat(ps.min);
      const maxV = parseFloat(ps.max);
      const step = parseFloat(ps.step) || (cycling ? 0.5 : 5);
      ps.value = String(Math.max(minV, Math.min(maxV, Math.round(parsed / step) * step)));
      state.splitOverrides = {};
      updateSliderLabels();
      if ($('pace-strategy').value === 'intervals') syncIntervalUI();
      scheduleSimulation();
    }
    paceCommitLock = false;
  };
  $('q-pace-val').addEventListener('click', openExactPace);
  $('q-pace-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitExactPace(true);
    } else if (e.key === 'Escape') {
      commitExactPace(false);
    }
  });
  $('q-pace-input').addEventListener('blur', () => commitExactPace(true));

  $('q-hr-slider').addEventListener('input', () => {
    $('use-target-hr').checked = true;
    captureAthleteProfileFromUI();
    updateSliderLabels();
    scheduleSimulation();
  });

  // Quick Run / Ride mode pills right in header
  $('sport-pill-run').addEventListener('click', () => {
    if (isCyclingSport($('sport-select').value)) switchSport(state.lastRunSport || 'run', { generate: true });
  });
  $('sport-pill-ride').addEventListener('click', () => {
    if (!isCyclingSport($('sport-select').value)) switchSport(state.lastRideSport || 'ride', { generate: true });
  });

  // Unit toggle (mi <-> km)
  $('unit-toggle').addEventListener('click', () => {
    captureAthleteProfileFromUI();
    const prevMi = state.units === 'mi';
    state.units = prevMi ? 'km' : 'mi';
    const isMi = state.units === 'mi';
    const cycling = isCyclingSport($('sport-select').value);
    $('unit-toggle').textContent = state.units;

    const ds = $('q-dist-slider');
    const dVal = getTargetDistValue();
    const converted = isMi ? dVal / 1.609344 : dVal * 1.609344;
    if (cycling) {
      ds.min = '0.5';
      ds.max = isMi ? '300' : '485';
      ds.step = '0.5';
    } else {
      ds.min = '0.05';
      ds.max = isMi ? '100' : '160';
      ds.step = '0.05';
    }
    const minV = parseFloat(ds.min);
    const maxV = parseFloat(ds.max);
    const clamped = Math.max(minV, Math.min(maxV, Math.round(converted * 100) / 100));
    if (state.exactDistVal != null) {
      state.exactDistVal = clamped;
    }
    ds.value = String(Math.max(minV, Math.min(maxV, Math.round(clamped / parseFloat(ds.step)) * parseFloat(ds.step))));
    const di = $('q-dist-input');
    if (di) { di.min = ds.min; di.max = ds.max; }

    // Convert interval work/rest pace inputs cleanly
    const onInp = $('int-on-pace');
    const offInp = $('int-off-pace');
    [onInp, offInp].forEach((inp) => {
      if (!inp) return;
      const pv = parseExactPaceValue(inp.value, cycling, prevMi);
      if (pv != null) {
        if (cycling) inp.value = (isMi ? pv / 1.609344 : pv * 1.609344).toFixed(1);
        else inp.value = formatSecPace(isMi ? pv * 1.609344 : pv / 1.609344);
      }
    });

    configurePaceSliderForSportAndUnits();

    $('elev-gain-label').textContent = isMi ? 'Target Gain (ft)' : 'Target Gain (m)';
    const eg = parseFloat($('elev-gain-input').value) || 0;
    $('elev-gain-input').value = Math.round(isMi ? eg * 3.28084 : eg / 3.28084);

    $('athlete-weight-label').textContent = isMi ? 'Weight (lbs)' : 'Weight (kg)';
    const wt = parseFloat($('athlete-weight').value) || 160;
    $('athlete-weight').value = Math.round(isMi ? wt / 0.453592 : wt * 0.453592);

    $('ambient-temp-label').textContent = isMi ? 'Temp (°F)' : 'Temp (°C)';
    const tm = parseFloat($('ambient-temp').value);
    if (Number.isFinite(tm)) $('ambient-temp').value = Math.round(isMi ? (tm * 9) / 5 + 32 : ((tm - 32) * 5) / 9);

    state.splitOverrides = {};
    updateSliderLabels();
    if ($('pace-strategy').value === 'intervals') syncIntervalUI();
    updateWorkoutSummaryChip();
    scheduleSimulation();
  });

  // Theme toggle
  $('theme-toggle').addEventListener('click', () => {
    state.theme = state.theme === 'light' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', state.theme);
    applyMaterialYouTheme();
    setMapLayer(state.theme === 'dark' ? 'dark' : 'topo');
    renderRouteOnMap(false);
    if (chart) chart.draw();
    if (Android && typeof Android.setSystemTheme === 'function') {
      Android.setSystemTheme(state.theme === 'dark');
    }
  });
  $('material-you-toggle')?.addEventListener('change', () => {
    captureAthleteProfileFromUI();
    applyMaterialYouTheme();
    renderRouteOnMap(false);
    toast($('material-you-toggle').checked ? 'Material You device colors enabled' : 'Using default PaceForge colors');
  });
  window.addEventListener('paceforge-material-you', () => {
    applyMaterialYouTheme();
    renderRouteOnMap(false);
  });

  // Map modes & layers
  $('mode-snap').addEventListener('click', () => setDrawMode('snap'));
  $('mode-free').addEventListener('click', () => setDrawMode('free'));
  $('mode-pin')?.addEventListener('click', () => setDrawMode(state.drawMode === 'pin' ? 'snap' : 'pin'));
  $('loop-start-clear-btn')?.addEventListener('click', () => clearLoopStartPoint());
  document.querySelectorAll('.layer-btn').forEach((b) => {
    b.addEventListener('click', () => setMapLayer(b.dataset.layer));
  });

  $('btn-locate').addEventListener('click', () => requestUserLocation(false));
  $('btn-undo').addEventListener('click', () => {
    if (!state.waypointHistory.length) return;
    state.routePts = state.waypointHistory.pop();
    state.routeIntersections = [];
    syncDistSliderFromRoute();
    renderRouteOnMap(false);
    scheduleAutoElevation();
    scheduleSimulation();
  });
  $('btn-fit').addEventListener('click', () => renderRouteOnMap(true));
  $('btn-clear').addEventListener('click', () => {
    pushUndoSnapshot();
    clearTimeout(autoElevTimer);
    elevFetchSeq++;
    clearLoopStartPoint({ silent: true });
    if (state.importedFit) {
      state.importedFit = null;
      document.body.classList.remove('viewing-fit');
      $('fit-viewer-banner')?.classList.add('hidden');
      syncSportUI();
      populateDeviceUI();
    }
    state.routePts = [];
    state.routeIntersections = [];
    state.activeTrack = null;
    state.splitOverrides = {};
    $('elev-status').textContent = 'Real terrain elevation ready.';
    renderRouteOnMap(false);
    scheduleSimulation();
  });

  // Search
  const runSearch = async () => {
    const q = $('location-search').value.trim();
    if (!q) return;
    const results = await searchLocation(q);
    const box = $('search-results');
    box.innerHTML = results.length
      ? results.map((r, i) => `<div class="search-item" data-i="${i}">${r.name}</div>`).join('')
      : '<div class="search-item">No matches found.</div>';
    box.querySelectorAll('.search-item').forEach((el) => {
      el.addEventListener('click', () => {
        const item = results[parseInt(el.dataset.i, 10)];
        if (!item) return;
        if (map) map.setView([item.lat, item.lng], 14);
        box.classList.add('hidden');
        $('location-search').value = item.name.split(',')[0];
      });
    });
    box.classList.remove('hidden');
  };
  $('location-search-btn').addEventListener('click', runSearch);
  $('location-search').addEventListener('keydown', (e) => { if (e.key === 'Enter') runSearch(); });

  // Centralized M3 Workout Options Sheet
  $('open-options-btn').addEventListener('click', openWorkoutOptions);
  $('options-modal-close').addEventListener('click', closeWorkoutOptions);
  $('options-done-btn').addEventListener('click', closeWorkoutOptions);
  $('options-modal').addEventListener('click', (e) => {
    if (e.target === $('options-modal')) closeWorkoutOptions();
  });

  // M3 Filter Chips synced to hidden selects
  document.querySelectorAll('[data-sport-val]').forEach((b) => {
    b.addEventListener('click', () => {
      const next = b.dataset.sportVal;
      const crossedMode = isCyclingSport($('sport-select').value) !== isCyclingSport(next);
      switchSport(next, { generate: crossedMode });
    });
  });
  document.querySelectorAll('[data-strategy-val]').forEach((b) => {
    b.addEventListener('click', () => {
      $('pace-strategy').value = b.dataset.strategyVal;
      syncWorkoutSheetChips();
      scheduleSimulation();
    });
  });
  document.querySelectorAll('[data-elev-val]').forEach((b) => {
    b.addEventListener('click', () => {
      $('elev-mode').value = b.dataset.elevVal;
      syncWorkoutSheetChips();
      if ($('elev-mode').value === 'real' && state.routePts.length >= 2) {
        scheduleAutoElevation();
      }
      scheduleSimulation();
    });
  });

  // Route Shapes (inside Workout Options Sheet)
  document.querySelectorAll('[data-shape]').forEach((b) => {
    b.addEventListener('click', async () => {
      const shape = b.dataset.shape;
      const rawVal = getTargetDistValue();
      const distM = state.units === 'mi' ? rawVal * 1609.344 : rawVal * 1000;
      const mapCenter = map ? map.getCenter() : { lat: 40.7812, lng: -73.9665 };
      const center = state.loopStartPt || mapCenter;
      closeWorkoutOptions();
      switchView('map');

      if (shape === 'track') {
        const fmtRadius = (m) => (state.units === 'mi'
          ? `${(m / 1609.344).toFixed(m >= 10000 ? 0 : 1)} mi`
          : `${(m / 1000).toFixed(m >= 10000 ? 0 : 1)} km`);
        toast('Searching for running tracks near map...');
        const track = await findNearestRunningTrackExpanding(mapCenter.lat, mapCenter.lng, (r) => {
          toast(`Searching ${fmtRadius(r)} around map...`);
        });
        if (!track) {
          toast(`No real track found within ${fmtRadius(50000)} of map — pan near a city or school`);
          return;
        }
        pushUndoSnapshot();
        state.routeIntersections = [];
        state.splitOverrides = {};
        state.activeTrack = track;
        state.routePts = buildTrackLaps(track.ring, distM, track.ring[0].lat, track.ring[0].lng);
        $('activity-name').value = `Track Run — ${track.name}`;
        renderRouteOnMap(true);
        scheduleSimulation();
        const awayStr = track.distM >= 250 ? ` · ${fmtRadius(track.distM)} away` : '';
        toast(`Snapped to ${track.name} (${Math.round(track.perimeterM)}m${awayStr})`);
        if ($('elev-mode').value === 'real') handleFetchElevation();
        return;
      }

      pushUndoSnapshot();
      state.routeIntersections = [];
      state.splitOverrides = {};
      state.activeTrack = null;
      state.routePts = generateShapeRoute(shape, center.lat, center.lng, distM);
      renderRouteOnMap(true);
      scheduleSimulation();
      toast(`Generated ${b.textContent.trim()} (${formatDistChip(rawVal)})`);
      if ($('elev-mode').value === 'real') handleFetchElevation();
    });
  });

  $('btn-reverse').addEventListener('click', () => {
    if (state.routePts.length < 2) return;
    pushUndoSnapshot();
    state.routePts.reverse();
    state.routeIntersections = state.routeIntersections.map((c) => ({ ...c, frac: 1 - c.frac }));
    closeWorkoutOptions();
    switchView('map');
    renderRouteOnMap(false);
    scheduleSimulation();
    toast('Route reversed');
  });

  $('fetch-elev-btn').addEventListener('click', handleFetchElevation);

  $('gpx-pick-btn').addEventListener('click', () => $('gpx-file-input').click());
  $('gpx-file-input').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const pts = parseGpxFile(await f.text());
      pushUndoSnapshot();
      state.routePts = pts;
      state.routeIntersections = [];
      state.splitOverrides = {};
      $('activity-name').value = f.name.replace(/\.gpx$/i, '');
      syncDistSliderFromRoute();
      syncTargetGainFromRoute(pts);
      closeWorkoutOptions();
      switchView('map');
      renderRouteOnMap(true);
      scheduleSimulation();
      toast(`Imported ${pts.length} GPX points`);
    } catch (err) {
      toast(`GPX error: ${err.message}`);
    }
  });

  // Sport & physics
  $('sport-select').addEventListener('change', () => {
    switchSport($('sport-select').value, { generate: false });
  });

  $('pace-strategy').addEventListener('change', () => {
    syncWorkoutSheetChips();
    scheduleSimulation();
  });

  const bindVal = (id, lblId, fmt, persist = false) => {
    $(id).addEventListener('input', (e) => {
      $(lblId).textContent = fmt(e.target.value);
      syncSliderFill(e.target);
      if (persist) captureAthleteProfileFromUI();
      scheduleSimulation();
    });
  };
  bindVal('gps-jitter', 'val-jitter', (v) => `${Number(v).toFixed(1)} m`, true);
  bindVal('distance-filter', 'val-dfilter', (v) => `${Number(v).toFixed(1)}%`, true);
  bindVal('pace-var', 'val-pvar', (v) => `${Number(v).toFixed(1)}%`, true);
  bindVal('cardiac-drift', 'val-drift', (v) => `${Number(v).toFixed(1)}%`, true);
  bindVal('hr-lag', 'val-hrlag', (v) => `${Number(v).toFixed(1)}×`, true);
  bindVal('feeling-slider', 'val-feeling', (v) => `${v} / 5`, false);

  $('reseed-btn').addEventListener('click', () => {
    state.seed = (Math.floor(Math.random() * 0xFFFFFFFF)) >>> 0;
    scheduleSimulation();
    toast('Shuffled micro-variations');
  });

  $('reset-splits-btn').addEventListener('click', () => {
    state.splitOverrides = {};
    scheduleSimulation();
  });

  const profileFieldIds = new Set([
    'hr-rest', 'hr-lthr', 'hr-max', 'use-target-hr', 'ohr-artifacts',
    'athlete-weight', 'athlete-ftp', 'base-cadence', 'athlete-vo2',
    'include-rdyn', 'auto-stops-toggle', 'pm-enabled-toggle', 'pm-sensor-select',
  ]);
  [
    'elev-mode', 'elev-gain-input', 'auto-stops-toggle', 'num-pauses', 'pause-dur',
    'pm-enabled-toggle', 'pm-sensor-select', 'target-power-input',
    'int-reps', 'int-wu', 'int-on', 'int-off', 'int-on-pace', 'int-off-pace',
    'start-datetime', 'hr-rest',
    'hr-lthr', 'hr-max', 'use-target-hr', 'ohr-artifacts',
    'athlete-weight', 'athlete-ftp', 'base-cadence', 'athlete-vo2',
    'ambient-temp', 'include-rdyn',
  ].forEach((id) => {
    const el = $(id);
    if (el) {
      const handler = () => {
        if ((id === 'num-pauses' || id === 'pause-dur') && $('auto-stops-toggle')?.checked) {
          $('auto-stops-toggle').checked = false;
          captureAthleteProfileFromUI();
        } else if (profileFieldIds.has(id)) {
          captureAthleteProfileFromUI();
        }
        if (id.startsWith('int-')) {
          document.querySelectorAll('.int-preset-chip').forEach((c) => c.classList.remove('active'));
          syncIntervalUI();
        }
        updateWorkoutSummaryChip();
        scheduleSimulation();
      };
      el.addEventListener('input', handler);
      el.addEventListener('change', handler);
    }
  });

  // Interval Workout Studio: Distance / Time mode toggle
  $('int-mode-dist')?.addEventListener('click', () => {
    if (state.intervalMode === 'distance') return;
    state.intervalMode = 'distance';
    $('int-on').value = '400';
    $('int-off').value = '200';
    $('int-on').step = '50';
    $('int-off').step = '25';
    document.querySelectorAll('.int-preset-chip').forEach((c) => c.classList.remove('active'));
    syncIntervalUI();
    updateWorkoutSummaryChip();
    scheduleSimulation();
  });
  $('int-mode-time')?.addEventListener('click', () => {
    if (state.intervalMode === 'time') return;
    state.intervalMode = 'time';
    $('int-on').value = '90';
    $('int-off').value = '60';
    $('int-on').step = '15';
    $('int-off').step = '15';
    document.querySelectorAll('.int-preset-chip').forEach((c) => c.classList.remove('active'));
    syncIntervalUI();
    updateWorkoutSummaryChip();
    scheduleSimulation();
  });

  // Interval Workout Studio: 1-tap Presets
  document.querySelectorAll('.int-preset-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = INTERVAL_PRESETS[btn.dataset.preset];
      if (!p) return;
      const cycling = isCyclingSport($('sport-select').value);
      const isMi = state.units === 'mi';
      state.intervalMode = p.mode;
      $('int-reps').value = String(p.reps);
      $('int-wu').value = String(p.wu);
      $('int-on').value = String(p.on);
      $('int-off').value = String(p.off);
      $('int-on').step = p.mode === 'distance' ? '50' : '15';
      $('int-off').step = p.mode === 'distance' ? '25' : '15';
      if (cycling) {
        $('int-on-pace').value = (isMi ? p.onMph : p.onMph * 1.609344).toFixed(1);
        $('int-off-pace').value = (isMi ? p.offMph : p.offMph * 1.609344).toFixed(1);
      } else {
        $('int-on-pace').value = formatSecPace(isMi ? p.onPaceMi : p.onPaceMi / 1.609344);
        $('int-off-pace').value = formatSecPace(isMi ? p.offPaceMi : p.offPaceMi / 1.609344);
      }
      document.querySelectorAll('.int-preset-chip').forEach((c) => c.classList.toggle('active', c === btn));
      syncIntervalUI();
      updateWorkoutSummaryChip();
      scheduleSimulation();
    });
  });

  // Interval Workout Studio: Fit route distance to workout total
  $('int-fit-dist-btn')?.addEventListener('click', () => {
    const estM = estimateIntervalWorkoutM();
    const isMi = state.units === 'mi';
    const ds = $('q-dist-slider');
    const minV = parseFloat(ds.min) || 0.05;
    const maxV = parseFloat(ds.max) || 100;
    const step = parseFloat(ds.step) || 0.05;
    const targetVal = Math.max(minV, Math.min(maxV, Math.round((isMi ? estM / 1609.344 : estM / 1000) * 100) / 100));
    state.exactDistVal = targetVal;
    ds.value = String(Math.max(minV, Math.min(maxV, Math.round(targetVal / step) * step)));
    updateSliderLabels();
    closeWorkoutOptions();
    if ($('sport-select').value === 'treadmill') {
      scheduleSimulation();
    } else {
      generateRouteHere({ silent: false });
    }
    toast(`Route distance set to ${formatDistChip(targetVal)}`);
  });

  document.querySelectorAll('.m3-filter-chip[data-stream]').forEach((b) => {
    b.addEventListener('click', () => {
      b.classList.toggle('active');
      if (chart) chart.setStreamVisibility(b.dataset.stream, b.classList.contains('active'));
    });
  });

  // Device
  $('device-preset').addEventListener('change', (e) => {
    const p = getPreset(e.target.value);
    state.deviceCfg = {
      presetId: p.id,
      manufacturer: p.manufacturer,
      product: p.product,
      productName: p.productName,
      serialNumber: p.serialPrefix + Math.floor(Math.random() * 8999999),
      softwareVersion: p.softwareVersion,
      hardwareVersion: p.hardwareVersion,
      hasBarometer: p.hasBarometer,
      creatorString: p.creatorString,
      includeSuuntoDevFields: p.includeSuuntoDevFields,
      clonedFromFile: null,
    };
    saveDeviceConfig(state.deviceCfg);
    syncDeviceFieldsToUI();
    toast(`Switched to ${p.label}`);
  });
  ['dev-mfr', 'dev-prod', 'dev-name', 'dev-serial', 'dev-sw', 'dev-baro', 'dev-suunto-fields'].forEach((id) => {
    $(id).addEventListener('input', readDeviceFieldsFromUI);
    $(id).addEventListener('change', readDeviceFieldsFromUI);
  });

  $('fit-clone-btn').addEventListener('click', () => $('fit-clone-input').click());
  $('fit-clone-input').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const parsed = parseFitSummary(await f.arrayBuffer());
      if (!parsed.fileId) throw new Error('No file_id message found.');
      const di = parsed.deviceInfos.find((d) => d.deviceIndex === 0) || parsed.deviceInfos[0] || {};
      state.deviceCfg.manufacturer = parsed.fileId.manufacturer ?? di.manufacturer ?? 23;
      state.deviceCfg.product = parsed.fileId.product ?? di.product ?? 66;
      state.deviceCfg.serialNumber = (parsed.fileId.serialNumber ?? di.serialNumber ?? state.deviceCfg.serialNumber) >>> 0;
      state.deviceCfg.productName = di.productName || parsed.fileId.productName || 'Suunto Race 2';
      if (di.softwareVersion > 0) state.deviceCfg.softwareVersion = di.softwareVersion;
      state.deviceCfg.creatorString = `${state.deviceCfg.productName} with barometer`;
      state.deviceCfg.clonedFromFile = f.name;
      saveDeviceConfig(state.deviceCfg);
      syncDeviceFieldsToUI();
      toast(`Cloned device ID from ${f.name}`);
    } catch (err) {
      toast(`FIT error: ${err.message}`);
    }
  });

  // Exports & modal
  $('quick-export-fit').addEventListener('click', handleExportFit);
  $('quick-inspect-fit').addEventListener('click', openFitInspector);
  $('export-tcx-btn').addEventListener('click', handleExportTcx);
  $('export-gpx-btn').addEventListener('click', handleExportGpx);
  $('inspect-fit-btn').addEventListener('click', openFitInspector);
  $('open-fit-btn')?.addEventListener('click', openFitFilePicker);
  $('stats-open-fit-btn')?.addEventListener('click', openFitFilePicker);
  $('fit-viewer-inspect-btn')?.addEventListener('click', openFitInspector);
  $('fit-viewer-exit-btn')?.addEventListener('click', () => exitFitViewer());
  $('fit-file-input')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) handleFitFile(file);
  });

  // Drag-and-drop .FIT file anywhere on desktop
  let dragDepth = 0;
  const dropOverlay = $('fit-drop-overlay');
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    if (dropOverlay) dropOverlay.classList.remove('hidden');
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 && dropOverlay) dropOverlay.classList.add('hidden');
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    if (dropOverlay) dropOverlay.classList.add('hidden');
    const file = e.dataTransfer.files?.[0];
    if (file) handleFitFile(file);
  });

  $('fit-modal-close').addEventListener('click', () => $('fit-modal').classList.add('hidden'));
  $('fit-modal').addEventListener('click', (e) => {
    if (e.target === $('fit-modal')) $('fit-modal').classList.add('hidden');
  });

  // Global Material 3 touch/click ink ripple across buttons, chips, FABs & nav pills
  const RIPPLE_SEL = '.m3-btn, .btn, .m3-fab, .m3-seg, .m3-filter-chip, .int-preset-chip, .qval-chip, .p2p-mini-btn, .m3-tonal-mini-btn, .m3-options-banner, .shape-btn, .m3-tonal-icon, .nav-pill';
  document.addEventListener('pointerdown', (e) => {
    const target = e.target.closest(RIPPLE_SEL);
    if (!target || target.disabled) return;
    const rect = target.getBoundingClientRect();
    const size = Math.max(rect.width, rect.height) * 2.1;
    const x = e.clientX - rect.left - size / 2;
    const y = e.clientY - rect.top - size / 2;
    const ripple = document.createElement('span');
    ripple.className = 'm3-ripple';
    ripple.style.width = `${size}px`;
    ripple.style.height = `${size}px`;
    ripple.style.left = `${x}px`;
    ripple.style.top = `${y}px`;
    target.appendChild(ripple);
    setTimeout(() => ripple.remove(), 560);
  });
}

function boot() {
  document.body.classList.toggle('is-web', !Android);
  initDefaultStartDateTime();
  populateDeviceUI();
  applyAthleteProfileToUI();
  configureDistSliderForSportAndUnits({ resetValue: true });
  configurePaceSliderForSportAndUnits();
  syncSportUI();
  chart = new TelemetryChart($('telemetry-chart'), $('chart-tooltip'), updateHoverMarker);
  initMap();
  bindEvents();

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (map) map.invalidateSize();
      if (chart && state.activeView === 'stats') chart.draw();
    }, 100);
  });

  // Start clean with no sample route; GPS fix or user tap/Generate Route Here creates the route
  state.routePts = [];
  runSimulation();
  requestUserLocation(true);
}

boot();
