/**
 * Device Presets & Metadata Management
 * ANT+/FIT manufacturer IDs verified against the official FIT SDK Profile:
 *   suunto = 23, garmin = 1, wahoo_fitness = 32, polar_electro = 123, coros = 294, zwift = 260
 */

export const MANUFACTURER_MAP = {
  1: 'garmin',
  2: 'garmin_fr405_antfs',
  23: 'suunto',
  32: 'wahoo_fitness',
  123: 'polar_electro',
  255: 'development',
  260: 'zwift',
  294: 'coros',
};

export const DEVICE_PRESETS = [
  {
    id: 'suunto_race_2',
    label: 'Suunto Race 2',
    badge: 'Suunto Race 2',
    brand: 'Suunto',
    modelCode: 'OW243',
    manufacturer: 23, // suunto
    product: 66,      // Cloned from real Suunto Race 2 .FIT
    productName: 'Suunto Race 2',
    softwareVersion: 2.56, // 2.56 -> FIT scale 100 = 256
    hardwareVersion: 30,
    serialPrefix: 415000000,
    defaultSerial: 415348972,
    hasBarometer: true,
    batteryStatus: 2, // good
    sourceType: 5,    // local
    deviceType: 0,
    notes: 'ANT+ manufacturer 23 (Suunto), product 66, model OW243, firmware 2.56, FusedAlti™ barometer enabled.',
    creatorString: 'Suunto Race 2 with barometer',
    defaultGpsJitter: 1.4,
    defaultDistanceFilter: 0.0,
    includeSuuntoDevFields: true,
  },
  {
    id: 'suunto_race',
    label: 'Suunto Race',
    badge: 'Suunto Race',
    brand: 'Suunto',
    modelCode: 'OW224',
    manufacturer: 23,
    product: 224,
    productName: 'Suunto Race',
    softwareVersion: 2.40,
    hardwareVersion: 24,
    serialPrefix: 382000000,
    hasBarometer: true,
    batteryStatus: 2,
    sourceType: 5,
    deviceType: 0,
    notes: 'Original Suunto Race (OW224) with dual-band GNSS and barometric altimeter.',
    creatorString: 'Suunto Race with barometer',
    defaultGpsJitter: 1.2,
    defaultDistanceFilter: 0.0,
    includeSuuntoDevFields: true,
  },
  {
    id: 'suunto_vertical_2',
    label: 'Suunto Vertical 2',
    badge: 'Suunto Vertical 2',
    brand: 'Suunto',
    modelCode: 'OW244',
    manufacturer: 23,
    product: 244,
    productName: 'Suunto Vertical 2',
    softwareVersion: 2.56,
    hardwareVersion: 12,
    serialPrefix: 425000000,
    hasBarometer: true,
    batteryStatus: 2,
    sourceType: 5,
    deviceType: 0,
    notes: 'Suunto Vertical 2 flagship AMOLED adventure watch with barometer.',
    creatorString: 'Suunto Vertical 2 with barometer',
    defaultGpsJitter: 1.3,
    defaultDistanceFilter: 0.0,
    includeSuuntoDevFields: true,
  },
  {
    id: 'suunto_race_s',
    label: 'Suunto Race S',
    badge: 'Suunto Race S',
    brand: 'Suunto',
    modelCode: 'OW231',
    manufacturer: 23,
    product: 231,
    productName: 'Suunto Race S',
    softwareVersion: 2.43,
    hardwareVersion: 15,
    serialPrefix: 398000000,
    hasBarometer: true,
    batteryStatus: 2,
    sourceType: 5,
    deviceType: 0,
    notes: 'Suunto Race S compact AMOLED multisport watch with barometer.',
    creatorString: 'Suunto Race S with barometer',
    defaultGpsJitter: 1.2,
    defaultDistanceFilter: 0.0,
    includeSuuntoDevFields: true,
  },
  {
    id: 'garmin_fr965',
    label: 'Garmin Forerunner 965',
    badge: 'Garmin FR 965',
    brand: 'Garmin',
    modelCode: 'FR965',
    manufacturer: 1,
    product: 4315,
    productName: 'Forerunner 965',
    softwareVersion: 20.32,
    hardwareVersion: 1,
    serialPrefix: 3440000000,
    hasBarometer: true,
    batteryStatus: 2,
    sourceType: 5,
    deviceType: 0,
    notes: 'Garmin Forerunner 965 (mfr=1, product=4315) recognized natively by Strava.',
    creatorString: 'Garmin Forerunner 965 with barometer',
    defaultGpsJitter: 1.0,
    defaultDistanceFilter: 0.0,
    includeSuuntoDevFields: false,
  },
  {
    id: 'garmin_fenix8',
    label: 'Garmin fēnix 8',
    badge: 'Garmin fēnix 8',
    brand: 'Garmin',
    modelCode: 'FENIX8',
    manufacturer: 1,
    product: 4532,
    productName: 'fenix 8',
    softwareVersion: 12.22,
    hardwareVersion: 1,
    serialPrefix: 3560000000,
    hasBarometer: true,
    batteryStatus: 2,
    sourceType: 5,
    deviceType: 0,
    notes: 'Garmin fēnix 8 multisport watch with barometric altimeter.',
    creatorString: 'Garmin fenix 8 with barometer',
    defaultGpsJitter: 1.0,
    defaultDistanceFilter: 0.0,
    includeSuuntoDevFields: false,
  },
  {
    id: 'coros_pace_3',
    label: 'COROS Pace 3',
    badge: 'COROS Pace 3',
    brand: 'COROS',
    modelCode: 'PACE3',
    manufacturer: 294,
    product: 300,
    productName: 'COROS PACE 3',
    softwareVersion: 3.07,
    hardwareVersion: 1,
    serialPrefix: 512000000,
    hasBarometer: true,
    batteryStatus: 2,
    sourceType: 5,
    deviceType: 0,
    notes: 'COROS (mfr=294) GPS running watch with barometric altimeter.',
    creatorString: 'COROS PACE 3 with barometer',
    defaultGpsJitter: 1.1,
    defaultDistanceFilter: 0.0,
    includeSuuntoDevFields: false,
  },
  {
    id: 'polar_vantage_v3',
    label: 'Polar Vantage V3',
    badge: 'Polar Vantage V3',
    brand: 'Polar',
    modelCode: 'VV3',
    manufacturer: 123,
    product: 100,
    productName: 'Polar Vantage V3',
    softwareVersion: 3.05,
    hardwareVersion: 1,
    serialPrefix: 601000000,
    hasBarometer: true,
    batteryStatus: 2,
    sourceType: 5,
    deviceType: 0,
    notes: 'Polar Electro (mfr=123) Vantage V3 multisport watch.',
    creatorString: 'Polar Vantage V3 with barometer',
    defaultGpsJitter: 1.2,
    defaultDistanceFilter: 0.0,
    includeSuuntoDevFields: false,
  },
  {
    id: 'wahoo_elemnt_bolt',
    label: 'Wahoo ELEMNT BOLT',
    badge: 'Wahoo BOLT',
    brand: 'Wahoo',
    modelCode: 'BOLT',
    manufacturer: 32,
    product: 30,
    productName: 'ELEMNT BOLT',
    softwareVersion: 1.72,
    hardwareVersion: 1,
    serialPrefix: 721000000,
    hasBarometer: true,
    batteryStatus: 2,
    sourceType: 5,
    deviceType: 0,
    notes: 'Wahoo Fitness (mfr=32) bike computer.',
    creatorString: 'Wahoo ELEMNT BOLT with barometer',
    defaultGpsJitter: 1.0,
    defaultDistanceFilter: 0.0,
    includeSuuntoDevFields: false,
  },
];

const STORAGE_KEY = 'paceforge_device_config_v1';

export function randomSerial(prefix = 415000000) {
  return (prefix + Math.floor(Math.random() * 8999999)) >>> 0;
}

export function getPreset(id) {
  return DEVICE_PRESETS.find((p) => p.id === id) || DEVICE_PRESETS[0];
}

export function loadDeviceConfig() {
  const def = getPreset('suunto_race_2');
  const fallback = {
    presetId: def.id,
    manufacturer: def.manufacturer,
    product: def.product,
    productName: def.productName,
    serialNumber: def.defaultSerial ?? randomSerial(def.serialPrefix),
    softwareVersion: def.softwareVersion,
    hardwareVersion: def.hardwareVersion,
    hasBarometer: def.hasBarometer,
    creatorString: def.creatorString,
    includeSuuntoDevFields: def.includeSuuntoDevFields,
    clonedFromFile: null,
  };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    const merged = { ...fallback, ...parsed };
    // Migrate untouched legacy placeholder (product 243 -> real cloned Race 2 product 66)
    if (merged.presetId === 'suunto_race_2' && !merged.clonedFromFile && Number(merged.product) === 243) {
      merged.product = def.product;
      merged.serialNumber = def.defaultSerial;
      merged.softwareVersion = def.softwareVersion;
      merged.hasBarometer = true;
      merged.includeSuuntoDevFields = true;
    }
    return merged;
  } catch {
    return fallback;
  }
}

export const POWER_METER_PRESETS = [
  {
    id: 'favero_assioma',
    label: 'Favero Assioma Duo',
    sport: 'ride',
    manufacturer: 263, // favero_electronics
    product: 12,
    productName: 'Assioma Duo',
    deviceType: 11,    // ANT+ bike_power
    sourceType: 1,     // antplus
    softwareVersion: 4.80,
    hardwareVersion: 2,
    serialPrefix: 281000000,
    dualSided: true,
  },
  {
    id: 'quarq_dzero',
    label: 'Quarq DZero',
    sport: 'ride',
    manufacturer: 7,   // quarq
    product: 1,
    productName: 'Quarq DZero',
    deviceType: 11,
    sourceType: 1,
    softwareVersion: 2.10,
    hardwareVersion: 3,
    serialPrefix: 194000000,
    dualSided: true,
  },
  {
    id: 'stages_lr',
    label: 'Stages LR',
    sport: 'ride',
    manufacturer: 69,  // stages_cycling
    product: 100,
    productName: 'Stages LR',
    deviceType: 11,
    sourceType: 1,
    softwareVersion: 1.72,
    hardwareVersion: 3,
    serialPrefix: 318000000,
    dualSided: true,
  },
  {
    id: 'garmin_rally',
    label: 'Garmin Rally RS200',
    sport: 'ride',
    manufacturer: 1,   // garmin
    product: 3772,
    productName: 'Rally RS200',
    deviceType: 11,
    sourceType: 1,
    softwareVersion: 4.10,
    hardwareVersion: 1,
    serialPrefix: 3390000000,
    dualSided: true,
  },
  {
    id: 'stryd_pod',
    label: 'Stryd Footpod',
    sport: 'run',
    manufacturer: 95,  // stryd
    product: 1,
    productName: 'Stryd Pod',
    deviceType: 124,   // ANT+ stride_speed_distance
    sourceType: 1,
    softwareVersion: 2.12,
    hardwareVersion: 1,
    serialPrefix: 512000000,
    dualSided: true,
  },
];

export function getPowerMeterPreset(id, isCycling = true) {
  const match = POWER_METER_PRESETS.find((p) => p.id === id);
  if (match && ((isCycling && match.sport === 'ride') || (!isCycling && match.sport === 'run'))) {
    return match;
  }
  return POWER_METER_PRESETS.find((p) => p.sport === (isCycling ? 'ride' : 'run')) || POWER_METER_PRESETS[0];
}

export function saveDeviceConfig(cfg) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // ignore storage errors
  }
}
