/**
 * Pure-JavaScript Binary FIT Activity File Encoder & Decoder/Validator
 * Strictly follows Garmin FIT Protocol v2.0 (Activity file_type = 4).
 * All global message numbers, field numbers, base types, scales & offsets
 * verified against fitdecode 0.11.0 official FIT SDK Profile.
 */

export const GARMIN_EPOCH_UNIX = 631065600; // 1989-12-31T00:00:00Z
export const SEMICIRCLE_FACTOR = 2147483648 / 180; // 2^31 / 180

// FIT Base Types
const BT = {
  ENUM:    { id: 0x00, size: 1, invalid: 0xFF },
  SINT8:   { id: 0x01, size: 1, invalid: 0x7F },
  UINT8:   { id: 0x02, size: 1, invalid: 0xFF },
  SINT16:  { id: 0x83, size: 2, invalid: 0x7FFF },
  UINT16:  { id: 0x84, size: 2, invalid: 0xFFFF },
  SINT32:  { id: 0x85, size: 4, invalid: 0x7FFFFFFF },
  UINT32:  { id: 0x86, size: 4, invalid: 0xFFFFFFFF },
  STRING:  { id: 0x07, size: 1, invalid: 0x00 },
  FLOAT32: { id: 0x88, size: 4, invalid: 0xFFFFFFFF },
  FLOAT64: { id: 0x89, size: 8, invalid: 0xFFFFFFFFFFFFFFFFn },
  UINT8Z:  { id: 0x0A, size: 1, invalid: 0x00 },
  UINT16Z: { id: 0x8B, size: 2, invalid: 0x0000 },
  UINT32Z: { id: 0x8C, size: 4, invalid: 0x00000000 },
  BYTE:    { id: 0x0D, size: 1, invalid: 0xFF },
};

const CRC_TABLE = [
  0x0000, 0xCC01, 0xD801, 0x1400, 0xF001, 0x3C00, 0x2800, 0xE401,
  0xA001, 0x6C00, 0x7800, 0xB401, 0x5000, 0x9C01, 0x8801, 0x4400,
];

export function computeFitCrc(bytes, start = 0, end = bytes.length) {
  let crc = 0;
  for (let i = start; i < end; i++) {
    const b = bytes[i];
    let tmp = CRC_TABLE[crc & 0xF];
    crc = (crc >> 4) & 0x0FFF;
    crc = crc ^ tmp ^ CRC_TABLE[b & 0xF];

    tmp = CRC_TABLE[crc & 0xF];
    crc = (crc >> 4) & 0x0FFF;
    crc = crc ^ tmp ^ CRC_TABLE[(b >> 4) & 0xF];
  }
  return crc & 0xFFFF;
}

export function unixToFitTime(unixSec) {
  return Math.max(0, Math.round(unixSec - GARMIN_EPOCH_UNIX)) >>> 0;
}

export function fitTimeToUnix(fitSec) {
  return fitSec + GARMIN_EPOCH_UNIX;
}

export function degToSemicircles(deg) {
  return Math.round(deg * SEMICIRCLE_FACTOR) | 0;
}

export function semicirclesToDeg(sc) {
  return sc / SEMICIRCLE_FACTOR;
}

function encodeString(str, fixedLen) {
  const enc = new TextEncoder().encode(str || '');
  const out = new Uint8Array(fixedLen);
  const copyLen = Math.min(enc.length, fixedLen - 1); // guarantee null terminator
  out.set(enc.subarray(0, copyLen), 0);
  return out;
}

class BinaryWriter {
  constructor(initialSize = 65536) {
    this.buf = new Uint8Array(initialSize);
    this.view = new DataView(this.buf.buffer);
    this.pos = 0;
  }

  ensure(extra) {
    if (this.pos + extra <= this.buf.length) return;
    let newSize = this.buf.length * 2;
    while (newSize < this.pos + extra) newSize *= 2;
    const next = new Uint8Array(newSize);
    next.set(this.buf.subarray(0, this.pos), 0);
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  u8(v) {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xFF;
  }

  i8(v) {
    this.ensure(1);
    this.view.setInt8(this.pos, Math.max(-128, Math.min(127, Math.round(v))));
    this.pos += 1;
  }

  u16(v) {
    this.ensure(2);
    this.view.setUint16(this.pos, v & 0xFFFF, true);
    this.pos += 2;
  }

  i16(v) {
    this.ensure(2);
    this.view.setInt16(this.pos, Math.round(v), true);
    this.pos += 2;
  }

  u32(v) {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  i32(v) {
    this.ensure(4);
    this.view.setInt32(this.pos, v | 0, true);
    this.pos += 4;
  }

  f32(v) {
    this.ensure(4);
    this.view.setFloat32(this.pos, v, true);
    this.pos += 4;
  }

  bytes(arr) {
    this.ensure(arr.length);
    this.buf.set(arr, this.pos);
    this.pos += arr.length;
  }

  toUint8Array() {
    return this.buf.subarray(0, this.pos);
  }
}

class FitStreamEncoder {
  constructor() {
    this.w = new BinaryWriter();
    this.defs = new Map(); // localNum -> fieldDefs
  }

  define(localNum, globalMsgNum, fields, devFields = []) {
    const hasDev = devFields.length > 0;
    const header = (hasDev ? 0x60 : 0x40) | (localNum & 0x0F);
    this.w.u8(header);
    this.w.u8(0); // reserved
    this.w.u8(0); // little-endian
    this.w.u16(globalMsgNum);
    this.w.u8(fields.length);
    for (const f of fields) {
      const size = f.size ?? f.bt.size * (f.count ?? 1);
      this.w.u8(f.num);
      this.w.u8(size);
      this.w.u8(f.bt.id);
    }
    if (hasDev) {
      this.w.u8(devFields.length);
      for (const df of devFields) {
        this.w.u8(df.num);
        this.w.u8(df.size);
        this.w.u8(df.devIdx);
      }
    }
    this.defs.set(localNum, { fields, devFields });
  }

  writeField(f, val) {
    const bt = f.bt;
    const count = f.count ?? 1;
    if (bt === BT.STRING) {
      const len = f.size ?? 16;
      this.w.bytes(encodeString(val, len));
      return;
    }
    if (bt === BT.BYTE) {
      const len = f.size ?? count;
      if (val instanceof Uint8Array) {
        const out = new Uint8Array(len);
        out.set(val.subarray(0, len));
        this.w.bytes(out);
      } else {
        for (let i = 0; i < len; i++) this.w.u8(val?.[i] ?? 0xFF);
      }
      return;
    }
    const writeOne = (item) => {
      const v = item === undefined || item === null || Number.isNaN(item) ? bt.invalid : item;
      switch (bt) {
        case BT.ENUM:
        case BT.UINT8:
        case BT.UINT8Z:
          this.w.u8(v);
          break;
        case BT.SINT8:
          this.w.i8(v);
          break;
        case BT.UINT16:
        case BT.UINT16Z:
          this.w.u16(v);
          break;
        case BT.SINT16:
          this.w.i16(v);
          break;
        case BT.UINT32:
        case BT.UINT32Z:
          this.w.u32(v);
          break;
        case BT.SINT32:
          this.w.i32(v);
          break;
        case BT.FLOAT32:
          this.w.f32(v);
          break;
        default:
          throw new Error(`Unsupported FIT base type: ${bt.id}`);
      }
    };
    if (count > 1) {
      for (let i = 0; i < count; i++) writeOne(Array.isArray(val) ? val[i] : bt.invalid);
    } else {
      writeOne(val);
    }
  }

  writeData(localNum, values, devValues = {}) {
    const def = this.defs.get(localNum);
    if (!def) throw new Error(`Local message ${localNum} not defined`);
    this.w.u8(localNum & 0x0F);
    for (const f of def.fields) {
      this.writeField(f, values[f.key]);
    }
    for (const df of def.devFields) {
      this.writeField(df, devValues[df.key]);
    }
  }

  finalize() {
    const payload = this.w.toUint8Array();
    const headerSize = 14;
    const protocolVersion = 0x20; // FIT Protocol 2.0 (required for developer fields)
    const profileVersion = 21138; // Recent FIT SDK profile version
    const dataSize = payload.length;

    const total = new Uint8Array(headerSize + dataSize + 2);
    const dv = new DataView(total.buffer);

    total[0] = headerSize;
    total[1] = protocolVersion;
    dv.setUint16(2, profileVersion, true);
    dv.setUint32(4, dataSize, true);
    // ".FIT" ASCII signature
    total[8] = 0x2E;
    total[9] = 0x46;
    total[10] = 0x49;
    total[11] = 0x54;
    const headerCrc = computeFitCrc(total, 0, 12);
    dv.setUint16(12, headerCrc, true);

    total.set(payload, headerSize);
    const fileCrc = computeFitCrc(total, 0, headerSize + dataSize);
    dv.setUint16(headerSize + dataSize, fileCrc, true);

    return total;
  }
}

export const SPORT_CODES = {
  run:       { sport: 1, sub_sport: 0,  isRunning: true,  label: 'Run' },
  trail_run: { sport: 1, sub_sport: 3,  isRunning: true,  label: 'Trail Run' },
  treadmill: { sport: 1, sub_sport: 1,  isRunning: true,  label: 'Treadmill Run' },
  track_run: { sport: 1, sub_sport: 4,  isRunning: true,  label: 'Track Run' },
  ride:      { sport: 2, sub_sport: 7,  isRunning: false, label: 'Road Cycling' },
  gravel:    { sport: 2, sub_sport: 46, isRunning: false, label: 'Gravel Cycling' },
  mtb:       { sport: 2, sub_sport: 8,  isRunning: false, label: 'Mountain Biking' },
  hike:      { sport: 17, sub_sport: 0, isRunning: true,  label: 'Hike' },
  walk:      { sport: 11, sub_sport: 0, isRunning: true,  label: 'Walk' },
};

/**
 * Deterministic Suunto-like 16-byte application ID
 */
const SUUNTO_APP_ID = new Uint8Array([
  0x53, 0x55, 0x55, 0x4E, 0x54, 0x4F, 0x5F, 0x52,
  0x41, 0x43, 0x45, 0x32, 0x00, 0x01, 0x00, 0x01,
]);

/**
 * Encode a complete simulated activity into a spec-compliant binary .FIT Uint8Array.
 */
export function encodeFitActivity(sim, deviceCfg, options = {}) {
  const { includeSuuntoDevFields = deviceCfg.includeSuuntoDevFields } = options;
  const sportMeta = SPORT_CODES[sim.sport] || SPORT_CODES.run;
  const isRunning = sportMeta.isRunning;
  const hasGps = sim.hasGps !== false;
  const enc = new FitStreamEncoder();

  const startFit = unixToFitTime(sim.startUnixSec);
  const endFit = unixToFitTime(sim.endUnixSec);
  const localEndFit = unixToFitTime(sim.endUnixSec + sim.utcOffsetSec);

  const productNameStr = (deviceCfg.productName || 'Suunto Race 2').slice(0, 23);
  const prodNameLen = 24;
  const swVerScaled = Math.round((deviceCfg.softwareVersion ?? 2.56) * 100);
  const serialNum = (deviceCfg.serialNumber >>> 0) || 415348972;

  // Local message numbers:
  // 0: file_id, 1: file_creator, 2: device_info, 3: event, 4: record,
  // 5: lap, 6: session, 7: activity, 8: developer_data_id, 9: field_description,
  // 10: user_profile, 11: sport, 12: zones_target, 13: split

  // 1. file_id (global 0)
  enc.define(0, 0, [
    { key: 'type', num: 0, bt: BT.ENUM },
    { key: 'manufacturer', num: 1, bt: BT.UINT16 },
    { key: 'product', num: 2, bt: BT.UINT16 },
    { key: 'serial_number', num: 3, bt: BT.UINT32Z },
    { key: 'time_created', num: 4, bt: BT.UINT32 },
    { key: 'product_name', num: 8, bt: BT.STRING, size: prodNameLen },
  ]);
  enc.writeData(0, {
    type: 4, // activity
    manufacturer: deviceCfg.manufacturer & 0xFFFF,
    product: deviceCfg.product & 0xFFFF,
    serial_number: serialNum,
    time_created: startFit,
    product_name: productNameStr,
  });

  // 2. file_creator (global 49)
  enc.define(1, 49, [
    { key: 'software_version', num: 0, bt: BT.UINT16 },
    { key: 'hardware_version', num: 1, bt: BT.UINT8 },
  ]);
  enc.writeData(1, {
    software_version: swVerScaled,
    hardware_version: (deviceCfg.hardwareVersion ?? 30) & 0xFF,
  });

  // 2b. user_profile (global 3)
  enc.define(10, 3, [
    { key: 'age', num: 2, bt: BT.UINT8 },
    { key: 'height', num: 3, bt: BT.UINT8 },
    { key: 'weight', num: 4, bt: BT.UINT16 },
    { key: 'resting_heart_rate', num: 8, bt: BT.UINT8 },
    { key: 'default_max_heart_rate', num: 11, bt: BT.UINT8 },
  ]);
  enc.writeData(10, {
    age: Math.max(10, Math.min(110, Math.round(sim.athlete?.age ?? 28))),
    height: Math.max(100, Math.min(250, Math.round((sim.athlete?.heightM ?? 1.78) * 100))),
    weight: Math.max(300, Math.min(2000, Math.round((sim.athlete?.weightKg ?? 66.2) * 10))),
    resting_heart_rate: Math.max(30, Math.min(120, Math.round(sim.athlete?.restHr ?? 47))),
    default_max_heart_rate: Math.max(120, Math.min(230, Math.round(sim.athlete?.maxHr ?? 212))),
  });

  // 2c. sport (global 12)
  enc.define(11, 12, [
    { key: 'sport', num: 0, bt: BT.ENUM },
    { key: 'sub_sport', num: 1, bt: BT.ENUM },
    { key: 'name', num: 3, bt: BT.STRING, size: 16 },
  ]);
  enc.writeData(11, {
    sport: sportMeta.sport,
    sub_sport: sportMeta.sub_sport,
    name: sportMeta.label.slice(0, 15),
  });

  // 2d. zones_target (global 7)
  enc.define(12, 7, [
    { key: 'max_heart_rate', num: 1, bt: BT.UINT8 },
    { key: 'threshold_heart_rate', num: 2, bt: BT.UINT8 },
    { key: 'functional_threshold_power', num: 3, bt: BT.UINT16 },
    { key: 'hr_calc_type', num: 5, bt: BT.ENUM },
    { key: 'pwr_calc_type', num: 7, bt: BT.ENUM },
  ]);
  enc.writeData(12, {
    max_heart_rate: Math.round(sim.athlete?.maxHr ?? 188),
    threshold_heart_rate: Math.round(sim.athlete?.lthr ?? 168),
    functional_threshold_power: Math.round(sim.athlete?.ftp ?? (isRunning ? 310 : 245)),
    hr_calc_type: 1,  // percent_max_hr
    pwr_calc_type: 1, // percent_ftp
  });

  // 3. device_info (global 23) - creator watch
  enc.define(2, 23, [
    { key: 'timestamp', num: 253, bt: BT.UINT32 },
    { key: 'device_index', num: 0, bt: BT.UINT8 },
    { key: 'device_type', num: 1, bt: BT.UINT8 },
    { key: 'manufacturer', num: 2, bt: BT.UINT16 },
    { key: 'serial_number', num: 3, bt: BT.UINT32Z },
    { key: 'product', num: 4, bt: BT.UINT16 },
    { key: 'software_version', num: 5, bt: BT.UINT16 },
    { key: 'hardware_version', num: 6, bt: BT.UINT8 },
    { key: 'battery_status', num: 11, bt: BT.UINT8 },
    { key: 'source_type', num: 25, bt: BT.ENUM },
    { key: 'product_name', num: 27, bt: BT.STRING, size: prodNameLen },
  ]);
  enc.writeData(2, {
    timestamp: startFit,
    device_index: 0, // creator
    device_type: 0,
    manufacturer: deviceCfg.manufacturer & 0xFFFF,
    serial_number: serialNum,
    product: deviceCfg.product & 0xFFFF,
    software_version: swVerScaled,
    hardware_version: (deviceCfg.hardwareVersion ?? 30) & 0xFF,
    battery_status: 2, // good
    source_type: 5,    // local
    product_name: productNameStr,
  });

  // 3b. Optional paired power meter sensor device_info (device_index = 1)
  const pm = sim.powerMeter;
  const hasPowerMeter = Boolean(pm && pm.enabled);
  const hasCyclingDyn = hasPowerMeter && !isRunning;
  if (hasPowerMeter) {
    const pmName = pm.productName || (!isRunning ? 'Power Meter' : 'Stryd Pod');
    const pmNameLen = Math.max(8, pmName.length + 1);
    const pmSerial = ((pm.serialPrefix || 281000000) + ((serialNum & 0xFFFFF) ^ 0x4A2B)) >>> 0;
    enc.define(14, 23, [
      { key: 'timestamp', num: 253, bt: BT.UINT32 },
      { key: 'device_index', num: 0, bt: BT.UINT8 },
      { key: 'device_type', num: 1, bt: BT.UINT8 },
      { key: 'manufacturer', num: 2, bt: BT.UINT16 },
      { key: 'serial_number', num: 3, bt: BT.UINT32Z },
      { key: 'product', num: 4, bt: BT.UINT16 },
      { key: 'software_version', num: 5, bt: BT.UINT16 },
      { key: 'hardware_version', num: 6, bt: BT.UINT8 },
      { key: 'battery_status', num: 11, bt: BT.UINT8 },
      { key: 'source_type', num: 25, bt: BT.ENUM },
      { key: 'product_name', num: 27, bt: BT.STRING, size: pmNameLen },
    ]);
    enc.writeData(14, {
      timestamp: startFit,
      device_index: 1,
      device_type: (pm.deviceType ?? (!isRunning ? 11 : 124)) & 0xFF,
      manufacturer: (pm.manufacturer ?? (!isRunning ? 263 : 95)) & 0xFFFF,
      serial_number: pmSerial,
      product: (pm.product ?? 1) & 0xFFFF,
      software_version: Math.round((pm.softwareVersion ?? 4.8) * 100),
      hardware_version: (pm.hardwareVersion ?? 2) & 0xFF,
      battery_status: 2, // good
      source_type: (pm.sourceType ?? 1) & 0xFF, // antplus
      product_name: pmName,
    });
  }

  // Optional Suunto developer fields (declared before session message)
  const sessionDevFields = [];
  if (includeSuuntoDevFields) {
    enc.define(8, 207, [
      { key: 'developer_data_index', num: 3, bt: BT.UINT8 },
      { key: 'application_id', num: 1, bt: BT.BYTE, size: 16 },
      { key: 'application_version', num: 4, bt: BT.UINT32 },
    ]);
    enc.writeData(8, {
      developer_data_index: 0,
      application_id: SUUNTO_APP_ID,
      application_version: swVerScaled,
    });

    enc.define(9, 206, [
      { key: 'developer_data_index', num: 0, bt: BT.UINT8 },
      { key: 'field_definition_number', num: 1, bt: BT.UINT8 },
      { key: 'fit_base_type_id', num: 2, bt: BT.UINT8 },
      { key: 'field_name', num: 3, bt: BT.STRING, size: 24 },
      { key: 'units', num: 8, bt: BT.STRING, size: 8 },
      { key: 'native_mesg_num', num: 14, bt: BT.UINT16 },
    ]);

    const defs = [
      { num: 0, name: 'recovery_time', units: 's', bt: BT.UINT32, key: 'recovery_time' },
      { num: 1, name: 'peak_epoc', units: 'l/kg', bt: BT.FLOAT32, key: 'peak_epoc' },
      { num: 2, name: 'estimated_vo2_max', units: 'ml/kg/m', bt: BT.FLOAT32, key: 'vo2max' },
      { num: 3, name: 'feeling', units: 'score', bt: BT.UINT8, key: 'feeling' },
    ];
    for (const d of defs) {
      enc.writeData(9, {
        developer_data_index: 0,
        field_definition_number: d.num,
        fit_base_type_id: d.bt.id,
        field_name: d.name,
        units: d.units,
        native_mesg_num: 18, // session
      });
      sessionDevFields.push({ key: d.key, num: d.num, size: d.bt.size, devIdx: 0, bt: d.bt });
    }
  }

  // 4. event definition (global 21)
  enc.define(3, 21, [
    { key: 'timestamp', num: 253, bt: BT.UINT32 },
    { key: 'event', num: 0, bt: BT.ENUM },
    { key: 'event_type', num: 1, bt: BT.ENUM },
    { key: 'data', num: 3, bt: BT.UINT32 },
    { key: 'event_group', num: 4, bt: BT.UINT8 },
  ]);

  // 5. record definition (global 20)
  const recordFields = [
    { key: 'timestamp', num: 253, bt: BT.UINT32 },
  ];
  if (hasGps) {
    recordFields.push(
      { key: 'position_lat', num: 0, bt: BT.SINT32 },
      { key: 'position_long', num: 1, bt: BT.SINT32 },
    );
  }
  recordFields.push(
    { key: 'distance', num: 5, bt: BT.UINT32 },           // m * 100
    { key: 'enhanced_altitude', num: 78, bt: BT.UINT32 }, // (m + 500) * 5
    { key: 'altitude', num: 2, bt: BT.UINT16 },           // (m + 500) * 5
    { key: 'enhanced_speed', num: 73, bt: BT.UINT32 },    // m/s * 1000
    { key: 'speed', num: 6, bt: BT.UINT16 },              // m/s * 1000
    { key: 'heart_rate', num: 3, bt: BT.UINT8 },          // bpm
    { key: 'cadence', num: 4, bt: BT.UINT8 },             // rpm (or strides/min for run)
    { key: 'fractional_cadence', num: 53, bt: BT.UINT8 }, // * 128
    { key: 'power', num: 7, bt: BT.UINT16 },              // watts
    { key: 'accumulated_power', num: 29, bt: BT.UINT32 }, // cumulative watts
    { key: 'calories', num: 33, bt: BT.UINT16 },          // cumulative kcal
    { key: 'grade', num: 9, bt: BT.SINT16 },              // % * 100
    { key: 'temperature', num: 13, bt: BT.SINT8 },        // C
  );
  if (hasGps) {
    recordFields.push({ key: 'gps_accuracy', num: 31, bt: BT.UINT8 }); // m
  }
  if (isRunning && sim.includeRunningDynamics) {
    recordFields.push(
      { key: 'vertical_oscillation', num: 39, bt: BT.UINT16 }, // mm * 10
      { key: 'stance_time', num: 41, bt: BT.UINT16 },          // ms * 10
      { key: 'vertical_ratio', num: 83, bt: BT.UINT16 },       // % * 100
      { key: 'step_length', num: 85, bt: BT.UINT16 },          // mm * 10
    );
  }
  if (hasPowerMeter) {
    recordFields.push({ key: 'left_right_balance', num: 30, bt: BT.UINT8 }); // bit7=right ref, bits0..6=%
    if (hasCyclingDyn) {
      recordFields.push(
        { key: 'left_torque_effectiveness', num: 43, bt: BT.UINT8 },  // % * 2
        { key: 'right_torque_effectiveness', num: 44, bt: BT.UINT8 }, // % * 2
        { key: 'left_pedal_smoothness', num: 45, bt: BT.UINT8 },      // % * 2
        { key: 'right_pedal_smoothness', num: 46, bt: BT.UINT8 },     // % * 2
      );
    }
  }
  enc.define(4, 20, recordFields);

  // Build lookup of pause events keyed by record index (chronological placement)
  const pausesByAfterIdx = new Map();
  for (const p of sim.pauses || []) {
    pausesByAfterIdx.set(p.afterIndex, p);
  }

  // Initial timer start event
  enc.writeData(3, {
    timestamp: startFit,
    event: 0,      // timer
    event_type: 0, // start
    data: 0,       // manual trigger
    event_group: 0,
  });

  // Emit records chronologically with stop/start events around pauses
  for (let i = 0; i < sim.records.length; i++) {
    const r = sim.records[i];
    const tFit = unixToFitTime(r.unixSec);
    const rawAlt = Math.max(0, Math.round((r.alt + 500) * 5));
    const rawSpeed = Math.max(0, Math.round(r.speed * 1000));

    // FIT cadence for running is single-leg cycles/min (half of spm)
    const cadFloat = isRunning ? r.cadence / 2 : r.cadence;
    const cadInt = Math.max(0, Math.min(254, Math.floor(cadFloat)));
    const cadFrac = Math.max(0, Math.min(127, Math.round((cadFloat - cadInt) * 128)));

    const payload = {
      timestamp: tFit,
      distance: Math.max(0, Math.round(r.dist * 100)),
      enhanced_altitude: rawAlt,
      altitude: Math.min(65534, rawAlt),
      enhanced_speed: rawSpeed,
      speed: Math.min(65534, rawSpeed),
      heart_rate: Math.max(30, Math.min(240, Math.round(r.hr))),
      cadence: cadInt,
      fractional_cadence: cadFrac,
      power: Math.max(0, Math.min(3000, Math.round(r.power))),
      accumulated_power: Math.max(0, Math.round(r.accumulatedPower || 0)),
      calories: Math.max(0, Math.min(65534, Math.round(r.kcalAccum || 0))),
      grade: Math.max(-5000, Math.min(5000, Math.round((r.grade || 0) * 10000))),
      temperature: Math.max(-40, Math.min(60, Math.round(r.temp))),
    };
    if (hasGps) {
      payload.position_lat = degToSemicircles(r.lat);
      payload.position_long = degToSemicircles(r.lng);
      payload.gps_accuracy = Math.max(1, Math.min(20, Math.round(r.gpsAcc ?? 3)));
    }
    if (isRunning && sim.includeRunningDynamics) {
      payload.vertical_oscillation = Math.max(0, Math.round((r.vo ?? 82) * 10));
      payload.stance_time = Math.max(0, Math.round((r.gct ?? 240) * 10));
      payload.vertical_ratio = Math.max(0, Math.round((r.verticalRatio ?? 8.2) * 100));
      payload.step_length = Math.max(0, Math.round((r.stepLen ?? 1050) * 10));
    }
    if (hasPowerMeter) {
      payload.left_right_balance = r.rightBalancePct != null
        ? (0x80 | Math.max(0, Math.min(100, Math.round(r.rightBalancePct))))
        : 0xFF;
      if (hasCyclingDyn) {
        payload.left_torque_effectiveness = r.leftTe != null ? Math.max(0, Math.min(200, Math.round(r.leftTe * 2))) : 0xFF;
        payload.right_torque_effectiveness = r.rightTe != null ? Math.max(0, Math.min(200, Math.round(r.rightTe * 2))) : 0xFF;
        payload.left_pedal_smoothness = r.leftPs != null ? Math.max(0, Math.min(200, Math.round(r.leftPs * 2))) : 0xFF;
        payload.right_pedal_smoothness = r.rightPs != null ? Math.max(0, Math.min(200, Math.round(r.rightPs * 2))) : 0xFF;
      }
    }
    enc.writeData(4, payload);

    // Emit chronological stop/start timer events if a pause happens after this record
    const pause = pausesByAfterIdx.get(i);
    if (pause) {
      enc.writeData(3, {
        timestamp: unixToFitTime(pause.stopUnixSec),
        event: 0,      // timer
        event_type: 4, // stop_all
        data: 1,       // auto trigger
        event_group: 0,
      });
      enc.writeData(3, {
        timestamp: unixToFitTime(pause.resumeUnixSec),
        event: 0,      // timer
        event_type: 0, // start
        data: 1,       // auto trigger
        event_group: 0,
      });
    }
  }

  // Final stop_all event
  enc.writeData(3, {
    timestamp: endFit,
    event: 0,      // timer
    event_type: 4, // stop_all
    data: 0,       // manual trigger
    event_group: 0,
  });

  // 5b. split messages (global 312 — listed in Strava's official upload spec!)
  const splitFields = [
    { key: 'message_index', num: 254, bt: BT.UINT16 },
    { key: 'split_type', num: 0, bt: BT.ENUM },
    { key: 'start_time', num: 9, bt: BT.UINT32 },
    { key: 'total_elapsed_time', num: 1, bt: BT.UINT32 },
    { key: 'total_timer_time', num: 2, bt: BT.UINT32 },
    { key: 'total_moving_time', num: 110, bt: BT.UINT32 },
    { key: 'total_distance', num: 3, bt: BT.UINT32 },
    { key: 'avg_speed', num: 4, bt: BT.UINT32 },
    { key: 'total_ascent', num: 13, bt: BT.UINT16 },
    { key: 'total_descent', num: 14, bt: BT.UINT16 },
  ];
  if (hasGps) {
    splitFields.push(
      { key: 'start_position_lat', num: 21, bt: BT.SINT32 },
      { key: 'start_position_long', num: 22, bt: BT.SINT32 },
      { key: 'end_position_lat', num: 23, bt: BT.SINT32 },
      { key: 'end_position_long', num: 24, bt: BT.SINT32 },
    );
  }
  enc.define(13, 312, splitFields);
  sim.laps.forEach((lap, idx) => {
    const sp = {
      message_index: idx,
      split_type: isRunning ? 12 : 3, // run_active or interval_active
      start_time: unixToFitTime(lap.startUnixSec),
      total_elapsed_time: Math.round(lap.elapsedSec * 1000),
      total_timer_time: Math.round(lap.timerSec * 1000),
      total_moving_time: Math.round(lap.timerSec * 1000),
      total_distance: Math.round(lap.distanceM * 100),
      avg_speed: Math.round(lap.avgSpeed * 1000),
      total_ascent: Math.round(lap.ascentM),
      total_descent: Math.round(lap.descentM),
    };
    if (hasGps) {
      sp.start_position_lat = degToSemicircles(lap.startLat);
      sp.start_position_long = degToSemicircles(lap.startLng);
      sp.end_position_lat = degToSemicircles(lap.endLat);
      sp.end_position_long = degToSemicircles(lap.endLng);
    }
    enc.writeData(13, sp);
  });

  // 6. lap messages (global 19)
  const lapFields = [
    { key: 'timestamp', num: 253, bt: BT.UINT32 },
    { key: 'message_index', num: 254, bt: BT.UINT16 },
    { key: 'event', num: 0, bt: BT.ENUM },
    { key: 'event_type', num: 1, bt: BT.ENUM },
    { key: 'start_time', num: 2, bt: BT.UINT32 },
  ];
  if (hasGps) {
    lapFields.push(
      { key: 'start_position_lat', num: 3, bt: BT.SINT32 },
      { key: 'start_position_long', num: 4, bt: BT.SINT32 },
      { key: 'end_position_lat', num: 5, bt: BT.SINT32 },
      { key: 'end_position_long', num: 6, bt: BT.SINT32 },
    );
  }
  lapFields.push(
    { key: 'total_elapsed_time', num: 7, bt: BT.UINT32 },
    { key: 'total_timer_time', num: 8, bt: BT.UINT32 },
    { key: 'total_moving_time', num: 52, bt: BT.UINT32 },
    { key: 'total_distance', num: 9, bt: BT.UINT32 },
    { key: 'total_cycles', num: 10, bt: BT.UINT32 }, // total_strides for running
    { key: 'total_calories', num: 11, bt: BT.UINT16 },
    { key: 'avg_speed', num: 13, bt: BT.UINT16 },
    { key: 'max_speed', num: 14, bt: BT.UINT16 },
    { key: 'enhanced_avg_speed', num: 110, bt: BT.UINT32 },
    { key: 'enhanced_max_speed', num: 111, bt: BT.UINT32 },
    { key: 'avg_heart_rate', num: 15, bt: BT.UINT8 },
    { key: 'max_heart_rate', num: 16, bt: BT.UINT8 },
    { key: 'min_heart_rate', num: 63, bt: BT.UINT8 },
    { key: 'avg_cadence', num: 17, bt: BT.UINT8 },
    { key: 'max_cadence', num: 18, bt: BT.UINT8 },
    { key: 'avg_fractional_cadence', num: 80, bt: BT.UINT8 },
    { key: 'max_fractional_cadence', num: 81, bt: BT.UINT8 },
    { key: 'avg_power', num: 19, bt: BT.UINT16 },
    { key: 'max_power', num: 20, bt: BT.UINT16 },
    { key: 'normalized_power', num: 33, bt: BT.UINT16 },
    { key: 'total_work', num: 41, bt: BT.UINT32 },
    { key: 'total_ascent', num: 21, bt: BT.UINT16 },
    { key: 'total_descent', num: 22, bt: BT.UINT16 },
    { key: 'min_altitude', num: 62, bt: BT.UINT16 },
    { key: 'max_altitude', num: 43, bt: BT.UINT16 },
    { key: 'enhanced_min_altitude', num: 113, bt: BT.UINT32 },
    { key: 'enhanced_max_altitude', num: 114, bt: BT.UINT32 },
    { key: 'avg_grade', num: 45, bt: BT.SINT16 },
    { key: 'max_pos_grade', num: 48, bt: BT.SINT16 },
    { key: 'max_neg_grade', num: 49, bt: BT.SINT16 },
    { key: 'avg_temperature', num: 50, bt: BT.SINT8 },
    { key: 'max_temperature', num: 51, bt: BT.SINT8 },
    { key: 'intensity', num: 23, bt: BT.ENUM },
    { key: 'lap_trigger', num: 24, bt: BT.ENUM },
    { key: 'sport', num: 25, bt: BT.ENUM },
    { key: 'sub_sport', num: 39, bt: BT.ENUM },
  );
  if (isRunning && sim.includeRunningDynamics) {
    lapFields.push(
      { key: 'avg_vertical_oscillation', num: 77, bt: BT.UINT16 },
      { key: 'avg_stance_time', num: 79, bt: BT.UINT16 },
      { key: 'avg_vertical_ratio', num: 118, bt: BT.UINT16 },
      { key: 'avg_step_length', num: 120, bt: BT.UINT16 },
    );
  }
  if (hasPowerMeter) {
    lapFields.push({ key: 'left_right_balance', num: 34, bt: BT.UINT16 }); // bit15=right ref, bits0..14=%*100
    if (hasCyclingDyn) {
      lapFields.push(
        { key: 'avg_left_torque_effectiveness', num: 91, bt: BT.UINT8 },
        { key: 'avg_right_torque_effectiveness', num: 92, bt: BT.UINT8 },
        { key: 'avg_left_pedal_smoothness', num: 93, bt: BT.UINT8 },
        { key: 'avg_right_pedal_smoothness', num: 94, bt: BT.UINT8 },
      );
    }
  }
  enc.define(5, 19, lapFields);

  sim.laps.forEach((lap, idx) => {
    const avgCad = isRunning ? lap.avgCadence / 2 : lap.avgCadence;
    const avgCadI = Math.floor(avgCad);
    const avgCadF = Math.round((avgCad - avgCadI) * 128);
    const maxCad = isRunning ? lap.maxCadence / 2 : lap.maxCadence;
    const maxCadI = Math.floor(maxCad);
    const maxCadF = Math.round((maxCad - maxCadI) * 128);

    const payload = {
      timestamp: unixToFitTime(lap.endUnixSec),
      message_index: idx,
      event: 9,      // lap
      event_type: 1, // stop
      start_time: unixToFitTime(lap.startUnixSec),
      total_elapsed_time: Math.round(lap.elapsedSec * 1000),
      total_timer_time: Math.round(lap.timerSec * 1000),
      total_moving_time: Math.round(lap.timerSec * 1000),
      total_distance: Math.round(lap.distanceM * 100),
      total_cycles: Math.round(isRunning ? lap.steps / 2 : lap.cycles),
      total_calories: Math.round(lap.calories),
      avg_speed: Math.min(65534, Math.round(lap.avgSpeed * 1000)),
      max_speed: Math.min(65534, Math.round(lap.maxSpeed * 1000)),
      enhanced_avg_speed: Math.round(lap.avgSpeed * 1000),
      enhanced_max_speed: Math.round(lap.maxSpeed * 1000),
      avg_heart_rate: Math.round(lap.avgHr),
      max_heart_rate: Math.round(lap.maxHr),
      min_heart_rate: Math.round(lap.minHr),
      avg_cadence: avgCadI,
      max_cadence: maxCadI,
      avg_fractional_cadence: avgCadF,
      max_fractional_cadence: maxCadF,
      avg_power: Math.round(lap.avgPower),
      max_power: Math.round(lap.maxPower),
      normalized_power: Math.round(lap.np || lap.avgPower),
      total_work: Math.round(lap.workJ || lap.avgPower * lap.timerSec),
      total_ascent: Math.round(lap.ascentM),
      total_descent: Math.round(lap.descentM),
      min_altitude: Math.min(65534, Math.max(0, Math.round((lap.minAlt + 500) * 5))),
      max_altitude: Math.min(65534, Math.max(0, Math.round((lap.maxAlt + 500) * 5))),
      enhanced_min_altitude: Math.max(0, Math.round((lap.minAlt + 500) * 5)),
      enhanced_max_altitude: Math.max(0, Math.round((lap.maxAlt + 500) * 5)),
      avg_grade: Math.round((lap.avgGrade || 0) * 100),
      max_pos_grade: Math.round((lap.maxPosGrade || 0) * 100),
      max_neg_grade: Math.round((lap.maxNegGrade || 0) * 100),
      avg_temperature: Math.round(lap.avgTemp),
      max_temperature: Math.round(lap.maxTemp),
      intensity: 0, // active
      lap_trigger: idx === sim.laps.length - 1 ? 7 : 2, // session_end or distance
      sport: sportMeta.sport,
      sub_sport: sportMeta.sub_sport,
    };
    if (hasGps) {
      payload.start_position_lat = degToSemicircles(lap.startLat);
      payload.start_position_long = degToSemicircles(lap.startLng);
      payload.end_position_lat = degToSemicircles(lap.endLat);
      payload.end_position_long = degToSemicircles(lap.endLng);
    }
    if (isRunning && sim.includeRunningDynamics) {
      payload.avg_vertical_oscillation = Math.round((lap.avgVo ?? 82) * 10);
      payload.avg_stance_time = Math.round((lap.avgGct ?? 240) * 10);
      payload.avg_vertical_ratio = Math.round((lap.avgVerticalRatio ?? 8.2) * 100);
      payload.avg_step_length = Math.round((lap.avgStepLen ?? 1050) * 10);
    }
    if (hasPowerMeter) {
      payload.left_right_balance = lap.avgRightBalancePct != null
        ? (0x8000 | Math.max(0, Math.min(10000, Math.round(lap.avgRightBalancePct * 100))))
        : 0xFFFF;
      if (hasCyclingDyn) {
        payload.avg_left_torque_effectiveness = lap.avgLeftTe != null ? Math.max(0, Math.min(200, Math.round(lap.avgLeftTe * 2))) : 0xFF;
        payload.avg_right_torque_effectiveness = lap.avgRightTe != null ? Math.max(0, Math.min(200, Math.round(lap.avgRightTe * 2))) : 0xFF;
        payload.avg_left_pedal_smoothness = lap.avgLeftPs != null ? Math.max(0, Math.min(200, Math.round(lap.avgLeftPs * 2))) : 0xFF;
        payload.avg_right_pedal_smoothness = lap.avgRightPs != null ? Math.max(0, Math.min(200, Math.round(lap.avgRightPs * 2))) : 0xFF;
      }
    }
    enc.writeData(5, payload);
  });

  // 7. session message (global 18)
  const s = sim.summary;
  const sessionFields = [
    { key: 'timestamp', num: 253, bt: BT.UINT32 },
    { key: 'message_index', num: 254, bt: BT.UINT16 },
    { key: 'event', num: 0, bt: BT.ENUM },
    { key: 'event_type', num: 1, bt: BT.ENUM },
    { key: 'start_time', num: 2, bt: BT.UINT32 },
  ];
  if (hasGps) {
    sessionFields.push(
      { key: 'start_position_lat', num: 3, bt: BT.SINT32 },
      { key: 'start_position_long', num: 4, bt: BT.SINT32 },
      { key: 'end_position_lat', num: 38, bt: BT.SINT32 },
      { key: 'end_position_long', num: 39, bt: BT.SINT32 },
      { key: 'nec_lat', num: 29, bt: BT.SINT32 },
      { key: 'nec_long', num: 30, bt: BT.SINT32 },
      { key: 'swc_lat', num: 31, bt: BT.SINT32 },
      { key: 'swc_long', num: 32, bt: BT.SINT32 },
    );
  }
  sessionFields.push(
    { key: 'sport', num: 5, bt: BT.ENUM },
    { key: 'sub_sport', num: 6, bt: BT.ENUM },
    { key: 'total_elapsed_time', num: 7, bt: BT.UINT32 },
    { key: 'total_timer_time', num: 8, bt: BT.UINT32 },
    { key: 'total_moving_time', num: 59, bt: BT.UINT32 },
    { key: 'total_distance', num: 9, bt: BT.UINT32 },
    { key: 'total_cycles', num: 10, bt: BT.UINT32 },
    { key: 'total_calories', num: 11, bt: BT.UINT16 },
    { key: 'total_fat_calories', num: 13, bt: BT.UINT16 },
    { key: 'avg_speed', num: 14, bt: BT.UINT16 },
    { key: 'max_speed', num: 15, bt: BT.UINT16 },
    { key: 'enhanced_avg_speed', num: 124, bt: BT.UINT32 },
    { key: 'enhanced_max_speed', num: 125, bt: BT.UINT32 },
    { key: 'avg_heart_rate', num: 16, bt: BT.UINT8 },
    { key: 'max_heart_rate', num: 17, bt: BT.UINT8 },
    { key: 'min_heart_rate', num: 64, bt: BT.UINT8 },
    { key: 'avg_cadence', num: 18, bt: BT.UINT8 },
    { key: 'max_cadence', num: 19, bt: BT.UINT8 },
    { key: 'avg_fractional_cadence', num: 92, bt: BT.UINT8 },
    { key: 'max_fractional_cadence', num: 93, bt: BT.UINT8 },
    { key: 'avg_power', num: 20, bt: BT.UINT16 },
    { key: 'max_power', num: 21, bt: BT.UINT16 },
    { key: 'normalized_power', num: 34, bt: BT.UINT16 },
    { key: 'threshold_power', num: 45, bt: BT.UINT16 },
    { key: 'total_work', num: 48, bt: BT.UINT32 },
    { key: 'training_stress_score', num: 35, bt: BT.UINT16 },
    { key: 'intensity_factor', num: 36, bt: BT.UINT16 },
    { key: 'total_training_effect', num: 24, bt: BT.UINT8 },
    { key: 'total_anaerobic_training_effect', num: 137, bt: BT.UINT8 },
    { key: 'total_ascent', num: 22, bt: BT.UINT16 },
    { key: 'total_descent', num: 23, bt: BT.UINT16 },
    { key: 'min_altitude', num: 71, bt: BT.UINT16 },
    { key: 'max_altitude', num: 50, bt: BT.UINT16 },
    { key: 'enhanced_min_altitude', num: 127, bt: BT.UINT32 },
    { key: 'enhanced_max_altitude', num: 128, bt: BT.UINT32 },
    { key: 'avg_grade', num: 52, bt: BT.SINT16 },
    { key: 'max_pos_grade', num: 55, bt: BT.SINT16 },
    { key: 'max_neg_grade', num: 56, bt: BT.SINT16 },
    { key: 'avg_temperature', num: 57, bt: BT.SINT8 },
    { key: 'max_temperature', num: 58, bt: BT.SINT8 },
    { key: 'first_lap_index', num: 25, bt: BT.UINT16 },
    { key: 'num_laps', num: 26, bt: BT.UINT16 },
    { key: 'trigger', num: 28, bt: BT.ENUM },
    { key: 'time_in_hr_zone', num: 65, bt: BT.UINT32, count: 5 },
    { key: 'time_in_speed_zone', num: 66, bt: BT.UINT32, count: 5 },
    { key: 'time_in_power_zone', num: 68, bt: BT.UINT32, count: 5 },
  );
  if (isRunning && sim.includeRunningDynamics) {
    sessionFields.push(
      { key: 'avg_vertical_oscillation', num: 89, bt: BT.UINT16 },
      { key: 'avg_stance_time', num: 91, bt: BT.UINT16 },
      { key: 'avg_vertical_ratio', num: 132, bt: BT.UINT16 },
      { key: 'avg_step_length', num: 134, bt: BT.UINT16 },
    );
  }
  if (hasPowerMeter) {
    sessionFields.push({ key: 'left_right_balance', num: 37, bt: BT.UINT16 }); // bit15=right ref, bits0..14=%*100
    if (hasCyclingDyn) {
      sessionFields.push(
        { key: 'avg_left_torque_effectiveness', num: 101, bt: BT.UINT8 },
        { key: 'avg_right_torque_effectiveness', num: 102, bt: BT.UINT8 },
        { key: 'avg_left_pedal_smoothness', num: 103, bt: BT.UINT8 },
        { key: 'avg_right_pedal_smoothness', num: 104, bt: BT.UINT8 },
      );
    }
  }

  enc.define(6, 18, sessionFields, sessionDevFields);

  const avgSCad = isRunning ? s.avgCadence / 2 : s.avgCadence;
  const maxSCad = isRunning ? s.maxCadence / 2 : s.maxCadence;
  const sPayload = {
    timestamp: endFit,
    message_index: 0,
    event: 8,      // session
    event_type: 1, // stop
    start_time: startFit,
    sport: sportMeta.sport,
    sub_sport: sportMeta.sub_sport,
    total_elapsed_time: Math.round(s.elapsedSec * 1000),
    total_timer_time: Math.round(s.timerSec * 1000),
    total_moving_time: Math.round(s.timerSec * 1000),
    total_distance: Math.round(s.distanceM * 100),
    total_cycles: Math.round(isRunning ? s.totalSteps / 2 : s.totalCycles),
    total_calories: Math.round(s.calories),
    total_fat_calories: Math.round(s.fatCalories || 0),
    avg_speed: Math.min(65534, Math.round(s.avgSpeed * 1000)),
    max_speed: Math.min(65534, Math.round(s.maxSpeed * 1000)),
    enhanced_avg_speed: Math.round(s.avgSpeed * 1000),
    enhanced_max_speed: Math.round(s.maxSpeed * 1000),
    avg_heart_rate: Math.round(s.avgHr),
    max_heart_rate: Math.round(s.maxHr),
    min_heart_rate: Math.round(s.minHr),
    avg_cadence: Math.floor(avgSCad),
    max_cadence: Math.floor(maxSCad),
    avg_fractional_cadence: Math.round((avgSCad - Math.floor(avgSCad)) * 128),
    max_fractional_cadence: Math.round((maxSCad - Math.floor(maxSCad)) * 128),
    avg_power: Math.round(s.avgPower),
    max_power: Math.round(s.maxPower),
    normalized_power: Math.round(s.np),
    threshold_power: Math.round(sim.athlete?.ftp ?? (isRunning ? 310 : 245)),
    total_work: Math.round(s.totalWorkJ),
    training_stress_score: Math.round(s.tss * 10),
    intensity_factor: Math.round(s.ifactor * 1000),
    total_training_effect: Math.min(50, Math.round((s.trainingEffect || 3.2) * 10)),
    total_anaerobic_training_effect: Math.min(50, Math.round((s.anaerobicTrainingEffect || 0.4) * 10)),
    total_ascent: Math.round(s.ascentM),
    total_descent: Math.round(s.descentM),
    min_altitude: Math.min(65534, Math.max(0, Math.round((s.minAlt + 500) * 5))),
    max_altitude: Math.min(65534, Math.max(0, Math.round((s.maxAlt + 500) * 5))),
    enhanced_min_altitude: Math.max(0, Math.round((s.minAlt + 500) * 5)),
    enhanced_max_altitude: Math.max(0, Math.round((s.maxAlt + 500) * 5)),
    avg_grade: Math.round((s.avgGrade || 0) * 100),
    max_pos_grade: Math.round((s.maxPosGrade || 0) * 100),
    max_neg_grade: Math.round((s.maxNegGrade || 0) * 100),
    avg_temperature: Math.round(s.avgTemp),
    max_temperature: Math.round(s.maxTemp),
    first_lap_index: 0,
    num_laps: sim.laps.length,
    trigger: 0, // activity_end
    time_in_hr_zone: (s.hrZonesSec || [0, 0, 0, 0, 0]).slice(0, 5).map((v) => Math.round(v * 1000)),
    time_in_speed_zone: (s.speedZonesSec || [0, 0, 0, 0, 0]).slice(0, 5).map((v) => Math.round(v * 1000)),
    time_in_power_zone: (s.powerZonesSec || [0, 0, 0, 0, 0]).slice(0, 5).map((v) => Math.round(v * 1000)),
  };
  if (hasGps && sim.records.length > 0) {
    const first = sim.records[0];
    const last = sim.records[sim.records.length - 1];
    sPayload.start_position_lat = degToSemicircles(first.lat);
    sPayload.start_position_long = degToSemicircles(first.lng);
    sPayload.end_position_lat = degToSemicircles(last.lat);
    sPayload.end_position_long = degToSemicircles(last.lng);
    sPayload.nec_lat = degToSemicircles(s.necLat ?? first.lat);
    sPayload.nec_long = degToSemicircles(s.necLong ?? first.lng);
    sPayload.swc_lat = degToSemicircles(s.swcLat ?? first.lat);
    sPayload.swc_long = degToSemicircles(s.swcLong ?? first.lng);
  }
  if (isRunning && sim.includeRunningDynamics) {
    sPayload.avg_vertical_oscillation = Math.round((s.avgVo ?? 82) * 10);
    sPayload.avg_stance_time = Math.round((s.avgGct ?? 240) * 10);
    sPayload.avg_vertical_ratio = Math.round((s.avgVerticalRatio ?? 8.2) * 100);
    sPayload.avg_step_length = Math.round((s.avgStepLen ?? 1050) * 10);
  }
  if (hasPowerMeter) {
    sPayload.left_right_balance = s.avgRightBalancePct != null
      ? (0x8000 | Math.max(0, Math.min(10000, Math.round(s.avgRightBalancePct * 100))))
      : 0xFFFF;
    if (hasCyclingDyn) {
      sPayload.avg_left_torque_effectiveness = s.avgLeftTe != null ? Math.max(0, Math.min(200, Math.round(s.avgLeftTe * 2))) : 0xFF;
      sPayload.avg_right_torque_effectiveness = s.avgRightTe != null ? Math.max(0, Math.min(200, Math.round(s.avgRightTe * 2))) : 0xFF;
      sPayload.avg_left_pedal_smoothness = s.avgLeftPs != null ? Math.max(0, Math.min(200, Math.round(s.avgLeftPs * 2))) : 0xFF;
      sPayload.avg_right_pedal_smoothness = s.avgRightPs != null ? Math.max(0, Math.min(200, Math.round(s.avgRightPs * 2))) : 0xFF;
    }
  }
  const sDevPayload = includeSuuntoDevFields ? {
    recovery_time: Math.round((s.recoveryHours || 18) * 3600),
    peak_epoc: Math.round((s.tss || 55) * 1.15 * 10) / 10,
    vo2max: Math.round((sim.athlete?.vo2max || 52) * 10) / 10,
    feeling: sim.feeling || 4,
  } : {};
  enc.writeData(6, sPayload, sDevPayload);

  // 8. activity message (global 34)
  enc.define(7, 34, [
    { key: 'timestamp', num: 253, bt: BT.UINT32 },
    { key: 'total_timer_time', num: 0, bt: BT.UINT32 },
    { key: 'num_sessions', num: 1, bt: BT.UINT16 },
    { key: 'type', num: 2, bt: BT.ENUM },
    { key: 'event', num: 3, bt: BT.ENUM },
    { key: 'event_type', num: 4, bt: BT.ENUM },
    { key: 'local_timestamp', num: 5, bt: BT.UINT32 },
  ]);
  enc.writeData(7, {
    timestamp: endFit,
    total_timer_time: Math.round(s.timerSec * 1000),
    num_sessions: 1,
    type: 0,       // manual
    event: 26,     // activity
    event_type: 1, // stop
    local_timestamp: localEndFit,
  });

  return enc.finalize();
}

/**
 * Lightweight browser-side FIT Decoder/Inspector
 * Used both for:
 *   1) Self-verifying our generated .FIT bytes (magic, CRCs, message counts, headers)
 *   2) Cloning exact manufacturer / product / serial / software_version / product_name
 *      from a real Suunto Race 2 .FIT file uploaded by the user.
 */
export function parseFitSummary(arrayBufferOrBytes) {
  const bytes = arrayBufferOrBytes instanceof Uint8Array
    ? arrayBufferOrBytes
    : new Uint8Array(arrayBufferOrBytes);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (bytes.length < 14) throw new Error('File too small to be a valid FIT file.');
  const headerSize = bytes[0];
  const protocolVersion = bytes[1];
  const profileVersion = dv.getUint16(2, true);
  const dataSize = dv.getUint32(4, true);
  const magic = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (magic !== '.FIT') throw new Error(`Invalid FIT magic header: "${magic}"`);

  const headerCrcStored = headerSize >= 14 ? dv.getUint16(12, true) : 0;
  const headerCrcCalc = headerSize >= 14 ? computeFitCrc(bytes, 0, 12) : 0;
  const headerCrcOk = headerSize < 14 || headerCrcStored === headerCrcCalc || headerCrcStored === 0;

  const dataEnd = headerSize + dataSize;
  const fileCrcStored = dataEnd + 2 <= bytes.length ? dv.getUint16(dataEnd, true) : null;
  const fileCrcCalc = computeFitCrc(bytes, 0, Math.min(dataEnd, bytes.length));
  const fileCrcOk = fileCrcStored !== null && fileCrcStored === fileCrcCalc;

  const localDefs = new Map();
  const counts = {};
  let fileId = null;
  const deviceInfos = [];
  let session = null;
  let activity = null;
  const sampleRecords = [];
  const events = [];

  const readFieldVal = (offset, size, baseType, isLE) => {
    const btId = baseType & 0xFF;
    const decodeStr = () => {
      let end = offset;
      while (end < offset + size && bytes[end] !== 0) end++;
      return new TextDecoder().decode(bytes.subarray(offset, end)).trim();
    };
    switch (btId) {
      case 0x00: // enum
      case 0x02: // uint8
      case 0x0A: // uint8z
        return size === 1 ? bytes[offset] : Array.from(bytes.subarray(offset, offset + size));
      case 0x01: // sint8
        return size === 1 ? dv.getInt8(offset) : bytes[offset];
      case 0x83: // sint16
        return size === 2 ? dv.getInt16(offset, isLE) : null;
      case 0x84: // uint16
      case 0x8B: // uint16z
        return size === 2 ? dv.getUint16(offset, isLE) : null;
      case 0x85: // sint32
        return size === 4 ? dv.getInt32(offset, isLE) : null;
      case 0x86: // uint32
      case 0x8C: // uint32z
        if (size === 4) return dv.getUint32(offset, isLE);
        if (size % 4 === 0) {
          const arr = [];
          for (let i = 0; i < size; i += 4) arr.push(dv.getUint32(offset + i, isLE));
          return arr;
        }
        return null;
      case 0x07: // string
        return decodeStr();
      case 0x88: // float32
        return size === 4 ? dv.getFloat32(offset, isLE) : null;
      default:
        return null;
    }
  };

  let pos = headerSize;
  const end = Math.min(dataEnd, bytes.length);

  while (pos < end) {
    const recHdr = bytes[pos++];
    if ((recHdr & 0x80) !== 0) {
      // compressed timestamp header
      const localNum = (recHdr >> 5) & 0x03;
      const def = localDefs.get(localNum);
      if (!def) break;
      counts[def.global] = (counts[def.global] || 0) + 1;
      for (const f of def.fields) pos += f.size;
      for (const df of def.devFields) pos += df.size;
      continue;
    }

    const isDef = (recHdr & 0x40) !== 0;
    const hasDev = (recHdr & 0x20) !== 0;
    const localNum = recHdr & 0x0F;

    if (isDef) {
      pos++; // reserved
      const arch = bytes[pos++]; // 0 = LE, 1 = BE
      const isLE = arch === 0;
      const global = dv.getUint16(pos, isLE); pos += 2;
      const nFields = bytes[pos++];
      const fields = [];
      for (let i = 0; i < nFields; i++) {
        fields.push({ num: bytes[pos], size: bytes[pos + 1], bt: bytes[pos + 2] });
        pos += 3;
      }
      const devFields = [];
      if (hasDev) {
        const nDev = bytes[pos++];
        for (let i = 0; i < nDev; i++) {
          devFields.push({ num: bytes[pos], size: bytes[pos + 1], devIdx: bytes[pos + 2] });
          pos += 3;
        }
      }
      localDefs.set(localNum, { global, isLE, fields, devFields });
    } else {
      const def = localDefs.get(localNum);
      if (!def) throw new Error(`Missing definition for local message ${localNum} at offset ${pos - 1}`);
      counts[def.global] = (counts[def.global] || 0) + 1;
      const row = {};
      for (const f of def.fields) {
        if (pos + f.size > end) break;
        row[f.num] = readFieldVal(pos, f.size, f.bt, def.isLE);
        pos += f.size;
      }
      for (const df of def.devFields) {
        pos += df.size;
      }

      if (def.global === 0 && !fileId) fileId = row;
      if (def.global === 23) deviceInfos.push(row);
      if (def.global === 18) session = row;
      if (def.global === 34) activity = row;
      if (def.global === 21 && events.length < 20) events.push(row);
      if (def.global === 20 && sampleRecords.length < 5) sampleRecords.push(row);
    }
  }

  return {
    byteLength: bytes.length,
    headerSize,
    protocolVersion: `${protocolVersion >> 4}.${protocolVersion & 0xF}`,
    profileVersion,
    dataSize,
    magic,
    headerCrcOk,
    fileCrcOk,
    headerCrcHex: '0x' + headerCrcStored.toString(16).toUpperCase().padStart(4, '0'),
    fileCrcHex: fileCrcStored !== null ? '0x' + fileCrcStored.toString(16).toUpperCase().padStart(4, '0') : 'N/A',
    counts: {
      file_id: counts[0] || 0,
      file_creator: counts[49] || 0,
      user_profile: counts[3] || 0,
      sport: counts[12] || 0,
      zones_target: counts[7] || 0,
      device_info: counts[23] || 0,
      event: counts[21] || 0,
      record: counts[20] || 0,
      split: counts[312] || 0,
      lap: counts[19] || 0,
      session: counts[18] || 0,
      activity: counts[34] || 0,
      developer_data_id: counts[207] || 0,
      field_description: counts[206] || 0,
    },
    fileId: fileId ? {
      type: fileId[0],
      manufacturer: fileId[1],
      product: fileId[2],
      serialNumber: fileId[3],
      timeCreated: fileId[4],
      productName: fileId[8] || null,
    } : null,
    deviceInfos: deviceInfos.map((d) => ({
      deviceIndex: d[0],
      deviceType: d[1],
      manufacturer: d[2],
      serialNumber: d[3],
      product: d[4],
      softwareVersion: d[5] != null ? d[5] / 100 : null,
      hardwareVersion: d[6],
      productName: d[27] || null,
    })),
    session: session ? {
      sport: session[5],
      subSport: session[6],
      startUnixSec: session[2] != null ? session[2] + GARMIN_EPOCH_UNIX : null,
      endUnixSec: session[253] != null ? session[253] + GARMIN_EPOCH_UNIX : null,
      elapsedSec: session[7] != null ? session[7] / 1000 : null,
      timerSec: session[8] != null ? session[8] / 1000 : null,
      distanceM: session[9] != null ? session[9] / 100 : null,
      totalCycles: session[10],
      calories: session[11],
      avgSpeed: session[124] != null ? session[124] / 1000 : (session[14] != null ? session[14] / 1000 : null),
      avgHr: session[16],
      maxHr: session[17],
      avgCadence: session[18],
      avgPower: session[20],
      normalizedPower: session[34],
      ascentM: session[22],
      descentM: session[23],
      numLaps: session[26],
      avgTemp: session[57],
      totalWorkJ: session[48],
    } : null,
    activity: activity ? {
      timestamp: activity[253],
      localTimestamp: activity[5],
      numSessions: activity[1],
      totalTimerTime: activity[0] != null ? activity[0] / 1000 : null,
    } : null,
    events,
    sampleRecords,
    isValid: magic === '.FIT' && headerCrcOk && fileCrcOk && (counts[0] || 0) >= 1 && (counts[18] || 0) >= 1 && (counts[34] || 0) >= 1,
  };
}

const FIT_SPORT_META = {
  0:  { key: 'running',  label: 'Generic',    cycling: false, running: false },
  1:  { key: 'running',  label: 'Running',    cycling: false, running: true  },
  2:  { key: 'ride',     label: 'Cycling',    cycling: true,  running: false },
  5:  { key: 'running',  label: 'Swimming',   cycling: false, running: false },
  10: { key: 'running',  label: 'Training',   cycling: false, running: false },
  11: { key: 'walk',     label: 'Walking',    cycling: false, running: true  },
  17: { key: 'hike',     label: 'Hiking',     cycling: false, running: true  },
  18: { key: 'running',  label: 'Multisport', cycling: false, running: false },
};

const FIT_SUBSPORT_META = {
  1:  { key: 'treadmill', label: 'Treadmill' },
  3:  { key: 'running',   label: 'Street' },
  4:  { key: 'trail',     label: 'Trail' },
  5:  { key: 'track',     label: 'Track' },
  6:  { key: 'ride',      label: 'Spin' },
  7:  { key: 'ride',      label: 'Road' },
  8:  { key: 'mtb',       label: 'MTB' },
  11: { key: 'ride',      label: 'Indoor' },
  46: { key: 'gravel',    label: 'Gravel' },
};

const FIT_MFR_NAMES = {
  1: 'Garmin',
  7: 'Quarq',
  15: 'Dynastream',
  23: 'Suunto',
  32: 'Wahoo',
  38: 'Stages',
  41: 'Polar',
  69: 'Stages Cycling',
  95: 'Stryd',
  263: 'Favero',
  294: 'COROS',
  312: 'Hammerhead',
  255: 'Development',
};

function haversineDistM(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function minettiFactor(grade) {
  const g = Math.max(-0.25, Math.min(0.25, grade));
  return Math.max(0.55, 1 + 3.4 * g + 16.5 * g * g);
}

/**
 * Full binary FIT Activity decoder returning the same structure as simulateActivity()
 * so PaceForge's map, KPIs, telemetry charts, HR zones, splits table, and FIT inspector
 * can display real Suunto/Garmin/Wahoo/COROS/PaceForge .FIT files directly.
 */
export function parseFitActivity(arrayBufferOrBytes, opts = {}) {
  const bytes = arrayBufferOrBytes instanceof Uint8Array
    ? arrayBufferOrBytes
    : new Uint8Array(arrayBufferOrBytes);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (bytes.length < 14) throw new Error('File too small to be a valid FIT file.');
  const headerSize = bytes[0];
  const dataSize = dv.getUint32(4, true);
  const magic = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (magic !== '.FIT') throw new Error(`Not a valid .FIT file (header: "${magic}").`);

  const summaryInfo = parseFitSummary(bytes);
  const dataEnd = Math.min(headerSize + dataSize, bytes.length);

  const readVal = (offset, size, baseType, isLE) => {
    const btId = baseType & 0xFF;
    switch (btId) {
      case 0x00: // enum
      case 0x02: // uint8
      case 0x0D: { // byte
        if (size === 1) {
          const v = bytes[offset];
          return v === 0xFF ? null : v;
        }
        return null;
      }
      case 0x0A: { // uint8z
        if (size === 1) {
          const v = bytes[offset];
          return v === 0 ? null : v;
        }
        return null;
      }
      case 0x01: { // sint8
        if (size === 1) {
          const v = dv.getInt8(offset);
          return v === 0x7F ? null : v;
        }
        return null;
      }
      case 0x83: { // sint16
        if (size === 2) {
          const v = dv.getInt16(offset, isLE);
          return v === 0x7FFF ? null : v;
        }
        return null;
      }
      case 0x84: { // uint16
        if (size === 2) {
          const v = dv.getUint16(offset, isLE);
          return v === 0xFFFF ? null : v;
        }
        return null;
      }
      case 0x8B: { // uint16z
        if (size === 2) {
          const v = dv.getUint16(offset, isLE);
          return v === 0 ? null : v;
        }
        return null;
      }
      case 0x85: { // sint32
        if (size === 4) {
          const v = dv.getInt32(offset, isLE);
          return v === 0x7FFFFFFF ? null : v;
        }
        return null;
      }
      case 0x86: { // uint32
        if (size === 4) {
          const v = dv.getUint32(offset, isLE);
          return v === 0xFFFFFFFF ? null : v;
        }
        return null;
      }
      case 0x8C: { // uint32z
        if (size === 4) {
          const v = dv.getUint32(offset, isLE);
          return v === 0 ? null : v;
        }
        return null;
      }
      case 0x88: { // float32
        if (size === 4) {
          const raw = dv.getUint32(offset, isLE);
          if (raw === 0xFFFFFFFF) return null;
          const v = dv.getFloat32(offset, isLE);
          return Number.isFinite(v) ? v : null;
        }
        return null;
      }
      case 0x07: { // string
        let strEnd = offset;
        while (strEnd < offset + size && bytes[strEnd] !== 0) strEnd++;
        return new TextDecoder().decode(bytes.subarray(offset, strEnd)).trim() || null;
      }
      default:
        return null;
    }
  };

  const localDefs = new Map();
  const rawRecords = [];
  const rawLaps = [];
  const rawEvents = [];
  let rawSession = null;
  let lastFitTs = 0;

  let pos = headerSize;
  while (pos < dataEnd) {
    const recHdr = bytes[pos++];
    let compressedTs = null;
    let isDef = false;
    let hasDev = false;
    let localNum = 0;

    if ((recHdr & 0x80) !== 0) {
      localNum = (recHdr >> 5) & 0x03;
      const offset5 = recHdr & 0x1F;
      if (offset5 >= (lastFitTs & 0x1F)) {
        lastFitTs = (lastFitTs & ~0x1F) + offset5;
      } else {
        lastFitTs = (lastFitTs & ~0x1F) + 0x20 + offset5;
      }
      compressedTs = lastFitTs;
    } else {
      isDef = (recHdr & 0x40) !== 0;
      hasDev = (recHdr & 0x20) !== 0;
      localNum = recHdr & 0x0F;
    }

    if (isDef) {
      pos++; // reserved
      const isLE = bytes[pos++] === 0;
      const global = dv.getUint16(pos, isLE); pos += 2;
      const nFields = bytes[pos++];
      const fields = [];
      for (let i = 0; i < nFields; i++) {
        fields.push({ num: bytes[pos], size: bytes[pos + 1], bt: bytes[pos + 2] });
        pos += 3;
      }
      const devFields = [];
      if (hasDev) {
        const nDev = bytes[pos++];
        for (let i = 0; i < nDev; i++) {
          devFields.push({ num: bytes[pos], size: bytes[pos + 1], devIdx: bytes[pos + 2] });
          pos += 3;
        }
      }
      localDefs.set(localNum, { global, isLE, fields, devFields });
    } else {
      const def = localDefs.get(localNum);
      if (!def) break;
      const row = {};
      for (const f of def.fields) {
        if (pos + f.size > dataEnd) break;
        const v = readVal(pos, f.size, f.bt, def.isLE);
        if (v !== null) row[f.num] = v;
        pos += f.size;
      }
      for (const df of def.devFields) {
        pos += df.size;
      }
      if (compressedTs !== null && row[253] == null) {
        row[253] = compressedTs;
      } else if (row[253] != null) {
        lastFitTs = row[253];
      }

      if (def.global === 20) rawRecords.push(row);
      else if (def.global === 19) rawLaps.push(row);
      else if (def.global === 21) rawEvents.push(row);
      else if (def.global === 18) rawSession = row;
    }
  }

  if (rawRecords.length === 0 && !rawSession) {
    throw new Error('This .FIT file does not contain workout record or session data.');
  }

  const sportNum = rawSession?.[5] ?? 1;
  const subSportNum = rawSession?.[6] ?? 0;
  const sMeta = FIT_SPORT_META[sportNum] || { key: 'running', label: `Sport ${sportNum}`, cycling: false, running: true };
  const subMeta = FIT_SUBSPORT_META[subSportNum] || null;
  const isCycling = sMeta.cycling;
  const isRunning = sMeta.running && subSportNum !== 1 ? true : sMeta.running;
  const sportKey = subMeta?.key && (sMeta.key === 'running' || sMeta.key === 'ride') ? subMeta.key : sMeta.key;
  const sportLabel = subMeta?.label && !['Street', 'Road'].includes(subMeta.label)
    ? `${subMeta.label} ${sMeta.label === 'Running' ? 'Run' : sMeta.label === 'Cycling' ? 'Ride' : sMeta.label}`
    : (sMeta.label === 'Running' ? 'Run' : sMeta.label === 'Cycling' ? 'Ride' : sMeta.label);

  // Extract pauses from timer events (event=0, event_type: 1=stop, 4=stop_all, 0=start)
  const pauses = [];
  let pendingStopUnix = null;
  for (const ev of rawEvents) {
    if (ev[0] !== 0 || ev[253] == null) continue;
    const evType = ev[1];
    const uSec = ev[253] + GARMIN_EPOCH_UNIX;
    if ((evType === 1 || evType === 4) && pendingStopUnix === null) {
      pendingStopUnix = uSec;
    } else if (evType === 0 && pendingStopUnix !== null) {
      const dur = uSec - pendingStopUnix;
      if (dur >= 1) {
        pauses.push({ startUnixSec: pendingStopUnix, endUnixSec: uSec, durationSec: dur, kind: 'pause' });
      }
      pendingStopUnix = null;
    }
  }

  // Decode 1Hz (or variable-rate) records
  const records = [];
  let prevLat = null;
  let prevLng = null;
  let cumDist = 0;
  let firstUnix = null;
  let lastUnix = null;
  let pausedOffsetSec = 0;
  let hasGps = false;

  for (let i = 0; i < rawRecords.length; i++) {
    const r = rawRecords[i];
    const unixSec = r[253] != null ? r[253] + GARMIN_EPOCH_UNIX : (firstUnix != null ? firstUnix + i : Math.floor(Date.now() / 1000));
    if (firstUnix === null) firstUnix = unixSec;
    if (lastUnix !== null && unixSec - lastUnix > 6) {
      pausedOffsetSec += (unixSec - lastUnix - 1);
      if (pauses.length === 0) {
        pauses.push({
          startUnixSec: lastUnix + 1,
          endUnixSec: unixSec,
          durationSec: unixSec - lastUnix - 1,
          kind: 'gap',
        });
      }
    }
    lastUnix = unixSec;

    const lat = r[0] != null ? r[0] / SEMICIRCLE_FACTOR : null;
    const lng = r[1] != null ? r[1] / SEMICIRCLE_FACTOR : null;
    const validGps = lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
    if (validGps) hasGps = true;

    let dist = r[5] != null ? r[5] / 100 : null;
    if (dist === null) {
      if (validGps && prevLat !== null && prevLng !== null) {
        cumDist += haversineDistM(prevLat, prevLng, lat, lng);
      }
      dist = cumDist;
    } else {
      cumDist = Math.max(cumDist, dist);
    }
    if (validGps) { prevLat = lat; prevLng = lng; }

    const alt = r[78] != null
      ? r[78] / 5 - 500
      : (r[2] != null ? r[2] / 5 - 500 : 0);
    const speed = r[73] != null
      ? r[73] / 1000
      : (r[6] != null ? r[6] / 1000 : 0);
    const hr = r[3] ?? 0;
    const baseCad = r[4] ?? 0;
    const fracCad = r[53] != null ? r[53] / 128 : 0;
    const cadRaw = baseCad + fracCad;
    const cadence = isRunning ? cadRaw * 2 : cadRaw;
    const power = r[7] ?? 0;
    const temp = r[13] ?? null;

    let rightBalancePct = null;
    if (r[30] != null) {
      const pct = r[30] & 0x7F;
      const isRight = (r[30] & 0x80) !== 0;
      rightBalancePct = isRight ? pct : (100 - pct);
    }

    records.push({
      unixSec,
      timerSec: Math.max(0, unixSec - firstUnix - pausedOffsetSec),
      lat: validGps ? lat : null,
      lng: validGps ? lng : null,
      dist,
      alt,
      grade: 0,
      speed: Math.max(0, speed),
      hr,
      cadence,
      power,
      temp,
      rightBalancePct,
      leftTe: r[43] != null ? r[43] / 2 : null,
      rightTe: r[44] != null ? r[44] / 2 : null,
      leftPs: r[45] != null ? r[45] / 2 : null,
      rightPs: r[46] != null ? r[46] / 2 : null,
      verticalOscMm: r[39] != null ? r[39] / 10 : null,
      groundContactMs: r[41] != null ? r[41] / 10 : null,
      stepLengthMm: r[42] ?? null,
    });
  }

  // Fill smoothed grade, missing speed, and calculate elevation gain/loss
  let calcAscent = 0;
  let calcDescent = 0;
  let lastAltSmooth = records[0]?.alt ?? 0;
  for (let i = 0; i < records.length; i++) {
    const a = records[Math.max(0, i - 4)];
    const b = records[Math.min(records.length - 1, i + 4)];
    const dd = b.dist - a.dist;
    if (dd > 3) {
      records[i].grade = Math.max(-0.25, Math.min(0.25, (b.alt - a.alt) / dd));
    }
    if (i > 0 && records[i].speed === 0 && dd > 0 && b.unixSec > a.unixSec) {
      records[i].speed = dd / (b.unixSec - a.unixSec);
    }
    if (i > 0) {
      const altDelta = records[i].alt - lastAltSmooth;
      if (Math.abs(altDelta) >= 1.2) {
        if (altDelta > 0) calcAscent += altDelta;
        else calcDescent += -altDelta;
        lastAltSmooth = records[i].alt;
      }
    }
  }

  // Map pauses to chart timerSec coordinates
  for (const p of pauses) {
    if (p.timerSec == null && firstUnix != null) {
      const match = records.find((r) => r.unixSec >= p.startUnixSec);
      p.timerSec = match ? match.timerSec : Math.max(0, p.startUnixSec - firstUnix);
    }
  }

  // Compute summary stats with session values preferred when present
  const startUnixSec = summaryInfo.session?.startUnixSec ?? firstUnix ?? Math.floor(Date.now() / 1000);
  const endUnixSec = summaryInfo.session?.endUnixSec ?? lastUnix ?? startUnixSec;
  const elapsedSec = Math.max(1, Math.round(summaryInfo.session?.elapsedSec ?? Math.max(1, endUnixSec - startUnixSec)));
  const timerSec = Math.max(1, Math.round(summaryInfo.session?.timerSec ?? Math.max(1, elapsedSec - pauses.reduce((a, b) => a + b.durationSec, 0))));
  const pauseSec = Math.max(0, elapsedSec - timerSec);
  const distanceM = summaryInfo.session?.distanceM ?? (records[records.length - 1]?.dist || 0);
  const avgSpeed = summaryInfo.session?.avgSpeed ?? (distanceM / timerSec);
  const maxSpeed = rawSession?.[125] != null
    ? rawSession[125] / 1000
    : (rawSession?.[15] != null ? rawSession[15] / 1000 : records.reduce((m, r) => Math.max(m, r.speed), 0));

  const hrVals = records.map((r) => r.hr).filter((v) => v > 0);
  const avgHr = summaryInfo.session?.avgHr ?? (hrVals.length ? hrVals.reduce((a, b) => a + b, 0) / hrVals.length : 0);
  const maxHrActual = summaryInfo.session?.maxHr ?? (hrVals.length ? Math.max(...hrVals) : 0);
  const minHrActual = rawSession?.[64] ?? (hrVals.length ? Math.min(...hrVals) : 0);

  const cadVals = records.map((r) => r.cadence).filter((v) => v > 0);
  const rawSessCad = summaryInfo.session?.avgCadence;
  const avgCadence = rawSessCad != null
    ? (isRunning ? rawSessCad * 2 : rawSessCad)
    : (cadVals.length ? cadVals.reduce((a, b) => a + b, 0) / cadVals.length : 0);
  const maxCadence = cadVals.length ? Math.max(...cadVals) : 0;

  const pwrVals = records.map((r) => r.power);
  const pwrPos = pwrVals.filter((v) => v > 0);
  const avgPower = summaryInfo.session?.avgPower ?? (pwrVals.length ? pwrVals.reduce((a, b) => a + b, 0) / pwrVals.length : 0);
  const maxPower = rawSession?.[21] ?? (pwrPos.length ? Math.max(...pwrPos) : 0);

  // Normalized power (30s rolling average^4) if missing in session
  let np = summaryInfo.session?.normalizedPower ?? 0;
  if (!np && pwrPos.length >= 30) {
    let winSum = 0;
    let fourthSum = 0;
    let fourthN = 0;
    for (let i = 0; i < records.length; i++) {
      winSum += records[i].power;
      if (i >= 30) winSum -= records[i - 30].power;
      if (i >= 29) {
        const wAvg = winSum / 30;
        fourthSum += wAvg ** 4;
        fourthN++;
      }
    }
    if (fourthN > 0) np = (fourthSum / fourthN) ** 0.25;
  }
  if (!np) np = avgPower;

  const totalWorkJ = summaryInfo.session?.totalWorkJ ?? records.reduce((acc, r, i) => {
    const dt = i > 0 ? Math.min(10, Math.max(0, r.unixSec - records[i - 1].unixSec)) : 1;
    return acc + r.power * dt;
  }, 0);

  const tempVals = records.map((r) => r.temp).filter((v) => v !== null);
  const avgTemp = summaryInfo.session?.avgTemp ?? (tempVals.length ? tempVals.reduce((a, b) => a + b, 0) / tempVals.length : 14);

  const ascentM = summaryInfo.session?.ascentM ?? calcAscent;
  const descentM = summaryInfo.session?.descentM ?? calcDescent;

  // Dual-sided power meter averages
  const balVals = records.map((r) => r.rightBalancePct).filter((v) => v !== null);
  let avgRightBalancePct = null;
  if (rawSession?.[37] != null) {
    const rawBal = rawSession[37];
    const pct100 = (rawBal & 0x7FFF) / 100;
    const isRight = (rawBal & 0x8000) !== 0;
    avgRightBalancePct = isRight ? pct100 : (100 - pct100);
  } else if (balVals.length) {
    avgRightBalancePct = balVals.reduce((a, b) => a + b, 0) / balVals.length;
  }
  const avgLeftTe = rawSession?.[101] != null ? rawSession[101] / 2 : null;
  const avgRightTe = rawSession?.[102] != null ? rawSession[102] / 2 : null;
  const avgLeftPs = rawSession?.[103] != null ? rawSession[103] / 2 : null;
  const avgRightPs = rawSession?.[104] != null ? rawSession[104] / 2 : null;

  // Running dynamics averages
  const voVals = records.map((r) => r.verticalOscMm).filter((v) => v !== null && v > 0);
  const gctVals = records.map((r) => r.groundContactMs).filter((v) => v !== null && v > 0);
  const slVals = records.map((r) => r.stepLengthMm).filter((v) => v !== null && v > 0);
  const avgVerticalOscMm = voVals.length ? voVals.reduce((a, b) => a + b, 0) / voVals.length : 0;
  const avgGroundContactMs = gctVals.length ? gctVals.reduce((a, b) => a + b, 0) / gctVals.length : 0;
  const avgStepLengthMm = slVals.length ? slVals.reduce((a, b) => a + b, 0) / slVals.length : 0;

  // GAP estimate from records
  let gapWeighted = 0;
  let gapDt = 0;
  for (let i = 0; i < records.length; i++) {
    const dt = i > 0 ? Math.min(5, Math.max(0.5, records[i].unixSec - records[i - 1].unixSec)) : 1;
    gapWeighted += records[i].speed * minettiFactor(records[i].grade) * dt;
    gapDt += dt;
  }
  const gapSpeed = gapDt > 0 && isRunning ? gapWeighted / gapDt : avgSpeed;

  // HR zones computed from records (using athlete maxHr or detected maxHr)
  const zoneMaxHr = Math.max(150, Number(opts.maxHr) || 0, maxHrActual || 185);
  const hrZonesSec = [0, 0, 0, 0, 0];
  for (let i = 0; i < records.length; i++) {
    const hr = records[i].hr;
    if (!hr) continue;
    const dt = i > 0 ? Math.min(10, Math.max(0, records[i].unixSec - records[i - 1].unixSec)) : 1;
    const pct = hr / zoneMaxHr;
    if (pct < 0.60) hrZonesSec[0] += dt;
    else if (pct < 0.70) hrZonesSec[1] += dt;
    else if (pct < 0.80) hrZonesSec[2] += dt;
    else if (pct < 0.90) hrZonesSec[3] += dt;
    else hrZonesSec[4] += dt;
  }

  // Estimate TSS / IF
  const refFtp = Math.max(100, Number(opts.ftp) || (isCycling ? 250 : 280));
  const ifactor = np > 0 ? np / refFtp : (zoneMaxHr > 0 ? avgHr / (zoneMaxHr * 0.88) : 0);
  const tss = rawSession?.[35] != null
    ? rawSession[35] / 10
    : (timerSec / 3600) * (ifactor ** 2) * 100;

  const totalSteps = summaryInfo.session?.totalCycles != null
    ? (isRunning ? summaryInfo.session.totalCycles * 2 : summaryInfo.session.totalCycles)
    : Math.round(avgCadence * (timerSec / 60));

  // Build laps from FIT lap messages, else compute unit splits from records
  let laps = [];
  if (rawLaps.length >= 2) {
    laps = rawLaps.map((l, idx) => {
      const lStart = l[2] != null ? l[2] + GARMIN_EPOCH_UNIX : startUnixSec;
      const lEnd = l[253] != null ? l[253] + GARMIN_EPOCH_UNIX : lStart;
      const lTimer = Math.max(1, (l[8] ?? l[7] ?? 1000) / 1000);
      const lDist = (l[9] ?? 0) / 100;
      const lSpd = l[110] != null ? l[110] / 1000 : (l[13] != null ? l[13] / 1000 : lDist / lTimer);
      const lMaxSpd = l[111] != null ? l[111] / 1000 : (l[14] != null ? l[14] / 1000 : lSpd);
      const lRecs = records.filter((r) => r.unixSec >= lStart && r.unixSec <= lEnd);
      const lastGpsRec = [...lRecs].reverse().find((r) => r.lat !== null && r.lng !== null);
      const lAsc = l[21] ?? 0;
      const lDesc = l[22] ?? 0;
      const lGap = lRecs.length > 0 && isRunning
        ? lRecs.reduce((a, r) => a + r.speed * minettiFactor(r.grade), 0) / lRecs.length
        : lSpd;
      return {
        index: idx,
        startUnixSec: lStart,
        endUnixSec: lEnd,
        timerSec: lTimer,
        elapsedSec: Math.max(lTimer, (l[7] ?? lTimer * 1000) / 1000),
        distanceM: lDist,
        avgSpeed: lSpd,
        maxSpeed: lMaxSpd,
        gapSpeed: lGap,
        avgHr: l[15] ?? (lRecs.length ? lRecs.reduce((a, r) => a + r.hr, 0) / lRecs.length : avgHr),
        avgPower: l[19] ?? (lRecs.length ? lRecs.reduce((a, r) => a + r.power, 0) / lRecs.length : avgPower),
        avgCadence: l[17] != null ? (isRunning ? l[17] * 2 : l[17]) : avgCadence,
        elevDelta: lAsc - lDesc,
        endLat: lastGpsRec?.lat ?? (l[5] != null ? l[5] / SEMICIRCLE_FACTOR : null),
        endLng: lastGpsRec?.lng ?? (l[6] != null ? l[6] / SEMICIRCLE_FACTOR : null),
      };
    });
  } else if (records.length >= 2) {
    const splitLenM = opts.units === 'km' ? 1000 : 1609.344;
    let sStartIdx = 0;
    let nextTarget = splitLenM;
    for (let i = 1; i < records.length; i++) {
      const isLast = i === records.length - 1;
      if (records[i].dist >= nextTarget || isLast) {
        const seg = records.slice(sStartIdx, i + 1);
        const dM = Math.max(0, seg[seg.length - 1].dist - seg[0].dist);
        const tS = Math.max(1, seg[seg.length - 1].timerSec - seg[0].timerSec);
        const spd = dM / tS;
        const lastGps = [...seg].reverse().find((r) => r.lat !== null && r.lng !== null);
        laps.push({
          index: laps.length,
          startUnixSec: seg[0].unixSec,
          endUnixSec: seg[seg.length - 1].unixSec,
          timerSec: tS,
          elapsedSec: Math.max(tS, seg[seg.length - 1].unixSec - seg[0].unixSec),
          distanceM: dM,
          avgSpeed: spd,
          maxSpeed: seg.reduce((m, r) => Math.max(m, r.speed), spd),
          gapSpeed: isRunning ? seg.reduce((a, r) => a + r.speed * minettiFactor(r.grade), 0) / seg.length : spd,
          avgHr: seg.reduce((a, r) => a + r.hr, 0) / seg.length,
          avgPower: seg.reduce((a, r) => a + r.power, 0) / seg.length,
          avgCadence: seg.reduce((a, r) => a + r.cadence, 0) / seg.length,
          elevDelta: seg[seg.length - 1].alt - seg[0].alt,
          endLat: lastGps?.lat ?? null,
          endLng: lastGps?.lng ?? null,
        });
        sStartIdx = i;
        nextTarget += splitLenM;
      }
    }
  }

  // Downsample GPS routePts (keep smooth track without overloading Leaflet)
  const gpsRecs = records.filter((r) => r.lat !== null && r.lng !== null);
  const step = Math.max(1, Math.ceil(gpsRecs.length / 1200));
  const routePts = [];
  for (let i = 0; i < gpsRecs.length; i += step) {
    routePts.push({ lat: gpsRecs[i].lat, lng: gpsRecs[i].lng, ele: gpsRecs[i].alt });
  }
  if (gpsRecs.length > 0 && routePts[routePts.length - 1]?.lat !== gpsRecs[gpsRecs.length - 1].lat) {
    const last = gpsRecs[gpsRecs.length - 1];
    routePts.push({ lat: last.lat, lng: last.lng, ele: last.alt });
  }

  const mfrName = FIT_MFR_NAMES[summaryInfo.fileId?.manufacturer] || (summaryInfo.fileId?.manufacturer != null ? `Mfr ${summaryInfo.fileId.manufacturer}` : 'FIT Device');
  const deviceLabel = summaryInfo.fileId?.productName
    || summaryInfo.deviceInfos[0]?.productName
    || (summaryInfo.fileId?.product != null ? `${mfrName} (${summaryInfo.fileId.product})` : mfrName);

  // Detect paired power meter device_info if present
  const pmInfo = summaryInfo.deviceInfos.find((d) => d.deviceIndex > 0 && (d.deviceType === 11 || d.deviceType === 124));
  const hasPowerData = avgPower > 0 || avgRightBalancePct !== null;

  return {
    isImported: true,
    fitInfo: summaryInfo,
    deviceLabel,
    sport: sportKey,
    sportLabel,
    isRunning,
    isCycling,
    hasGps,
    includeRunningDynamics: voVals.length > 0 || gctVals.length > 0,
    powerMeter: hasPowerData ? {
      enabled: true,
      productName: pmInfo?.productName || (avgRightBalancePct !== null ? 'Dual-Sided PM' : 'Power Sensor'),
    } : { enabled: false },
    startUnixSec,
    endUnixSec,
    utcOffsetSec: -new Date(startUnixSec * 1000).getTimezoneOffset() * 60,
    athlete: {
      maxHr: zoneMaxHr,
      ftp: refFtp,
    },
    records,
    laps,
    pauses,
    routePts,
    stopMeta: {
      auto: false,
      count: pauses.length,
      totalPauseSec: pauseSec,
      intersectionCount: 0,
      fuelCount: 0,
    },
    summary: {
      distanceM,
      rawRouteDistM: distanceM,
      timerSec,
      elapsedSec,
      pauseSec,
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
      calories: Math.round(summaryInfo.session?.calories ?? 0),
      avgTemp,
      ascentM,
      descentM,
      hrZonesSec,
      avgVerticalOscMm,
      avgGroundContactMs,
      avgStepLengthMm,
      trainingEffect: rawSession?.[24] != null ? rawSession[24] / 10 : Math.min(5.0, (tss / 30) * 1.1),
    },
  };
}

