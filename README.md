# PaceForge

Client-side GPS route & telemetry simulator and binary `.FIT` viewer/exporter for running and cycling.

**Live app:** https://heliotropicus.github.io/paceforge/

## Features
- **Responsive studio UI:** Side-by-side Material 3 desktop workspace (`>= 900px`) and mobile bottom-sheet layout, plus PWA support (`Add to Home Screen`).
- **Run & Ride modes:** Distance up to `100 mi` (run) / `300 mi` (ride), editable exact distance & pace/speed pills, loop / out-and-back / point-to-point route generation, anti-backtracking routing, and nearby track snapping.
- **Realistic telemetry:** Heart rate lag & aerobic decoupling, duration-based long-ride cycling power fade, dual-sided power meter metrics (L/R balance, TE/PS), cadence, running dynamics, realistic auto-stops, interval workout studio, and live activity end time.
- **Binary `.FIT` Viewer & Exporter:** Open any Suunto, Garmin, Wahoo, COROS, Hammerhead, or PaceForge `.FIT` file via picker or drag-and-drop to inspect the GPS map, charts, HR zones, laps/splits, and raw CRC/header metadata. Exports concise filenames (`run_YYYY-MM-DD_HHMM-HHMM.fit`, `bike_YYYY-MM-DD_HHMM-HHMM.fit`).

## Notes
- 100% static client-side app — no backend or account required; everything runs locally in your browser.
- Uses free public map/routing/geocoding services (OpenStreetMap, Esri, Valhalla, OSRM, Overpass, Photon).
