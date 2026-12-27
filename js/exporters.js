/**
 * Strava-Compatible TCX v2 & GPX 1.1 Exporters
 * Honors Strava's official upload specification:
 *  - GPX: creator="... with barometer" + Garmin TrackPointExtension v1 (hr, cad, atemp) + general power/distance
 *  - TCX: Activity Sport, Creator/Name, Lap totals (Time, Distance, Calories, HR, Cadence), TPX (Speed, RunCadence, Watts)
 */

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function isoUtc(unixSec) {
  return new Date(unixSec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function creatorWithBarometer(deviceCfg) {
  const base = deviceCfg.creatorString || `${deviceCfg.productName || 'Suunto Race 2'} with barometer`;
  if (deviceCfg.hasBarometer && !/barometer/i.test(base)) {
    return `${base} with barometer`;
  }
  return base;
}

function sportToTcx(sport) {
  if (['ride', 'gravel', 'mtb'].includes(sport)) return 'Biking';
  if (['run', 'trail_run', 'treadmill', 'track_run', 'hike', 'walk'].includes(sport)) return 'Running';
  return 'Other';
}

function sportToGpxType(sport) {
  const map = {
    run: 'running',
    trail_run: 'trail_running',
    treadmill: 'treadmill_running',
    track_run: 'running',
    ride: 'cycling',
    gravel: 'gravel_cycling',
    mtb: 'mountain_biking',
    hike: 'hiking',
    walk: 'walking',
  };
  return map[sport] || 'running';
}

export function encodeGpxActivity(sim, deviceCfg, activityName = 'Morning Run') {
  const creator = escapeXml(creatorWithBarometer(deviceCfg));
  const isRunning = ['run', 'trail_run', 'treadmill', 'track_run', 'hike', 'walk'].includes(sim.sport);
  const gpxType = sportToGpxType(sim.sport);
  const startIso = isoUtc(sim.startUnixSec);

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<gpx version="1.1" creator="${creator}"`,
    '  xmlns="http://www.topografix.com/GPX/1/1"',
    '  xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1"',
    '  xmlns:gpxx="http://www.garmin.com/xmlschemas/GpxExtensions/v3"',
    '  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
    '  xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">',
    '  <metadata>',
    `    <name>${escapeXml(activityName)}</name>`,
    `    <time>${startIso}</time>`,
    `    <author><name>${creator}</name></author>`,
    '  </metadata>',
    '  <trk>',
    `    <name>${escapeXml(activityName)}</name>`,
    `    <type>${gpxType}</type>`,
    '    <trkseg>',
  ];

  for (const r of sim.records) {
    // Garmin GPX TrackPointExtension stores running cadence as single-leg cycles/min (Strava doubles)
    const cadVal = Math.round(isRunning ? r.cadence / 2 : r.cadence);
    lines.push(
      `      <trkpt lat="${r.lat.toFixed(6)}" lon="${r.lng.toFixed(6)}">`,
      `        <ele>${r.alt.toFixed(1)}</ele>`,
      `        <time>${isoUtc(r.unixSec)}</time>`,
      '        <extensions>',
      `          <power>${Math.round(r.power)}</power>`,
      `          <distance>${r.dist.toFixed(1)}</distance>`,
      '          <gpxtpx:TrackPointExtension>',
      `            <gpxtpx:atemp>${r.temp.toFixed(1)}</gpxtpx:atemp>`,
      `            <gpxtpx:hr>${Math.round(r.hr)}</gpxtpx:hr>`,
      `            <gpxtpx:cad>${cadVal}</gpxtpx:cad>`,
      '          </gpxtpx:TrackPointExtension>',
      '        </extensions>',
      '      </trkpt>',
    );
  }

  lines.push('    </trkseg>', '  </trk>', '</gpx>', '');
  return lines.join('\n');
}

export function encodeTcxActivity(sim, deviceCfg, activityName = 'Morning Run') {
  const creatorName = escapeXml(creatorWithBarometer(deviceCfg));
  const tcxSport = sportToTcx(sim.sport);
  const isRunning = ['run', 'trail_run', 'treadmill', 'track_run', 'hike', 'walk'].includes(sim.sport);
  const startIso = isoUtc(sim.startUnixSec);
  const swVer = Number(deviceCfg.softwareVersion ?? 2.56);
  const verMaj = Math.floor(swVer);
  const verMin = Math.round((swVer - verMaj) * 100);

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<TrainingCenterDatabase',
    '  xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2"',
    '  xmlns:ns3="http://www.garmin.com/xmlschemas/ActivityExtension/v2"',
    '  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
    '  xsi:schemaLocation="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2 http://www.garmin.com/xmlschemas/TrainingCenterDatabasev2.xsd">',
    '  <Activities>',
    `    <Activity Sport="${tcxSport}">`,
    `      <Id>${startIso}</Id>`,
  ];

  // Assign records to laps based on time span
  for (const lap of sim.laps) {
    const lapRecords = sim.records.slice(lap.startIdx, lap.endIdx + 1);
    lines.push(
      `      <Lap StartTime="${isoUtc(lap.startUnixSec)}">`,
      `        <TotalTimeSeconds>${lap.timerSec.toFixed(1)}</TotalTimeSeconds>`,
      `        <DistanceMeters>${lap.distanceM.toFixed(1)}</DistanceMeters>`,
      `        <MaximumSpeed>${lap.maxSpeed.toFixed(2)}</MaximumSpeed>`,
      `        <Calories>${Math.round(lap.calories)}</Calories>`,
      `        <AverageHeartRateBpm><Value>${Math.round(lap.avgHr)}</Value></AverageHeartRateBpm>`,
      `        <MaximumHeartRateBpm><Value>${Math.round(lap.maxHr)}</Value></MaximumHeartRateBpm>`,
      '        <Intensity>Active</Intensity>',
      `        <Cadence>${Math.round(isRunning ? lap.avgCadence / 2 : lap.avgCadence)}</Cadence>`,
      '        <TriggerMethod>Distance</TriggerMethod>',
      '        <Track>',
    );

    for (const r of lapRecords) {
      const cad = Math.round(isRunning ? r.cadence / 2 : r.cadence);
      lines.push(
        '          <Trackpoint>',
        `            <Time>${isoUtc(r.unixSec)}</Time>`,
      );
      if (sim.hasGps !== false) {
        lines.push(
          '            <Position>',
          `              <LatitudeDegrees>${r.lat.toFixed(6)}</LatitudeDegrees>`,
          `              <LongitudeDegrees>${r.lng.toFixed(6)}</LongitudeDegrees>`,
          '            </Position>',
        );
      }
      lines.push(
        `            <AltitudeMeters>${r.alt.toFixed(1)}</AltitudeMeters>`,
        `            <DistanceMeters>${r.dist.toFixed(1)}</DistanceMeters>`,
        `            <HeartRateBpm><Value>${Math.round(r.hr)}</Value></HeartRateBpm>`,
        `            <Cadence>${cad}</Cadence>`,
        '            <Extensions>',
        '              <ns3:TPX>',
        `                <ns3:Speed>${r.speed.toFixed(3)}</ns3:Speed>`,
        isRunning ? `                <ns3:RunCadence>${cad}</ns3:RunCadence>` : '',
        `                <ns3:Watts>${Math.round(r.power)}</ns3:Watts>`,
        '              </ns3:TPX>',
        '            </Extensions>',
        '          </Trackpoint>',
      );
    }

    lines.push('        </Track>', '      </Lap>');
  }

  lines.push(
    `      <Notes>${escapeXml(activityName)}</Notes>`,
    '      <Creator xsi:type="Device_t">',
    `        <Name>${creatorName}</Name>`,
    `        <UnitId>${deviceCfg.serialNumber >>> 0}</UnitId>`,
    `        <ProductID>${deviceCfg.product & 0xFFFF}</ProductID>`,
    '        <Version>',
    `          <VersionMajor>${verMaj}</VersionMajor>`,
    `          <VersionMinor>${verMin}</VersionMinor>`,
    '          <BuildMajor>0</BuildMajor>',
    '          <BuildMinor>0</BuildMinor>',
    '        </Version>',
    '      </Creator>',
    '    </Activity>',
    '  </Activities>',
    '</TrainingCenterDatabase>',
    '',
  );

  return lines.filter((l) => l !== '').join('\n');
}
