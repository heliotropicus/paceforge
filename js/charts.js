/**
 * High-DPI Canvas Multi-Stream Telemetry Chart
 * Renders Elevation area fill + synchronized Heart Rate, Power, Pace/Speed, and Cadence traces.
 * Supports smooth hover scrubbing synced bidirectionally to the Leaflet map marker!
 */

import { formatDuration, formatPace } from './simulator.js';

export class TelemetryChart {
  constructor(canvas, tooltipEl, onHoverRecord) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.tooltipEl = tooltipEl;
    this.onHoverRecord = onHoverRecord;
    this.sim = null;
    this.units = 'km';
    this.visibleStreams = {
      ele: true,
      hr: true,
      power: true,
      pace: true,
      cadence: false,
    };
    this.hoverIdx = -1;

    this._bindEvents();
    this._ro = new ResizeObserver(() => this.draw());
    this._ro.observe(canvas.parentElement);
  }

  _bindEvents() {
    this.canvas.addEventListener('pointermove', (e) => {
      if (!this.sim || this.sim.records.length < 2) return;
      const rect = this.canvas.getBoundingClientRect();
      const padL = 44;
      const padR = 14;
      const plotW = Math.max(1, rect.width - padL - padR);
      const x = Math.max(0, Math.min(plotW, e.clientX - rect.left - padL));
      const frac = x / plotW;
      const idx = Math.min(this.sim.records.length - 1, Math.max(0, Math.round(frac * (this.sim.records.length - 1))));
      if (idx !== this.hoverIdx) {
        this.hoverIdx = idx;
        this.draw();
        this._updateTooltip(e.clientX - rect.left, idx);
        if (this.onHoverRecord) this.onHoverRecord(this.sim.records[idx], idx);
      }
    });

    this.canvas.addEventListener('pointerleave', () => {
      this.hoverIdx = -1;
      if (this.tooltipEl) this.tooltipEl.classList.add('hidden');
      this.draw();
      if (this.onHoverRecord) this.onHoverRecord(null, -1);
    });
  }

  setStreamVisibility(key, enabled) {
    this.visibleStreams[key] = enabled;
    this.draw();
  }

  setData(sim, units = 'km') {
    this.sim = sim;
    this.units = units;
    this.hoverIdx = -1;
    if (this.tooltipEl) this.tooltipEl.classList.add('hidden');
    this.draw();
  }

  _cssVar(name, fallback) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
  }

  _updateTooltip(cursorX, idx) {
    if (!this.tooltipEl || !this.sim) return;
    const r = this.sim.records[idx];
    const distUnit = this.units === 'mi' ? `${(r.dist / 1609.344).toFixed(2)} mi` : `${(r.dist / 1000).toFixed(2)} km`;
    const altVal = this.units === 'mi' ? `${Math.round(r.alt * 3.28084)} ft` : `${Math.round(r.alt)} m`;
    const paceOrSpd = this.sim.isCycling
      ? `${(r.speed * 3.6).toFixed(1)} km/h`
      : `${formatPace(r.speed, this.units)}/${this.units}`;
    const cadUnit = this.sim.isCycling ? 'rpm' : 'spm';

    this.tooltipEl.innerHTML = `
      <div class="tt-head"><span>${distUnit}</span><span>${formatDuration(r.timerSec)}</span></div>
      <div class="tt-grid">
        <span class="tt-dot" style="background:#64748B"></span><span>Elev</span><strong>${altVal} (${(r.grade * 100).toFixed(1)}%)</strong>
        <span class="tt-dot" style="background:#0EA5E9"></span><span>${this.sim.isCycling ? 'Speed' : 'Pace'}</span><strong>${paceOrSpd}</strong>
        <span class="tt-dot" style="background:#EF4444"></span><span>HR</span><strong>${Math.round(r.hr)} bpm</strong>
        <span class="tt-dot" style="background:#F59E0B"></span><span>Power</span><strong>${Math.round(r.power)} W</strong>
        <span class="tt-dot" style="background:#10B981"></span><span>Cadence</span><strong>${Math.round(r.cadence)} ${cadUnit}</strong>
      </div>
    `;
    this.tooltipEl.classList.remove('hidden');

    const parentW = this.canvas.parentElement.clientWidth;
    const ttW = this.tooltipEl.offsetWidth || 180;
    const left = cursorX + 16 + ttW > parentW ? Math.max(8, cursorX - ttW - 16) : cursorX + 16;
    this.tooltipEl.style.left = `${left}px`;
  }

  draw() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const width = Math.max(200, parent.clientWidth);
    const height = Math.max(120, parent.clientHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;

    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const inkMuted = this._cssVar('--ink-muted', '#6B7280');
    const gridColor = this._cssVar('--border-subtle', '#E6E9EF');
    const eleFill = this._cssVar('--chart-ele-fill', 'rgba(100,116,139,0.16)');
    const eleStroke = this._cssVar('--chart-ele-stroke', 'rgba(100,116,139,0.55)');

    if (!this.sim || this.sim.records.length < 2) {
      ctx.fillStyle = inkMuted;
      ctx.font = '12px Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Draw a route or select a shape preset to preview live telemetry.', width / 2, height / 2);
      return;
    }

    const recs = this.sim.records;
    const padL = 44;
    const padR = 28;
    const padT = 14;
    const padB = 22;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;

    // Horizontal gridlines
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 4]);
    for (let i = 0; i <= 3; i++) {
      const y = padT + (i / 3) * plotH;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(width - padR, y);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // X-axis distance labels
    const totalD = recs[recs.length - 1].dist;
    const factor = this.units === 'mi' ? 1609.344 : 1000;
    const totalU = totalD / factor;
    ctx.fillStyle = inkMuted;
    ctx.font = '10px "JetBrains Mono", monospace';
    const xTicks = Math.min(6, Math.max(2, Math.floor(plotW / 95)));
    for (let i = 0; i <= xTicks; i++) {
      const f = i / xTicks;
      const x = padL + f * plotW;
      ctx.textAlign = i === 0 ? 'left' : i === xTicks ? 'right' : 'center';
      ctx.fillText(`${(f * totalU).toFixed(1)} ${this.units}`, x, height - 6);
    }

    const stride = Math.max(1, Math.floor(recs.length / 450));
    const xOf = (i) => padL + (i / (recs.length - 1)) * plotW;

    // 1. Elevation fill
    const alts = recs.map((r) => r.alt);
    const minAlt = Math.min(...alts);
    const maxAlt = Math.max(...alts);
    const altSpan = Math.max(8, maxAlt - minAlt);
    if (this.visibleStreams.ele) {
      ctx.beginPath();
      ctx.moveTo(xOf(0), padT + plotH);
      for (let i = 0; i < recs.length; i += stride) {
        const y = padT + plotH - ((recs[i].alt - minAlt) / altSpan) * (plotH * 0.78);
        ctx.lineTo(xOf(i), y);
      }
      const last = recs.length - 1;
      ctx.lineTo(xOf(last), padT + plotH - ((recs[last].alt - minAlt) / altSpan) * (plotH * 0.78));
      ctx.lineTo(xOf(last), padT + plotH);
      ctx.closePath();
      ctx.fillStyle = eleFill;
      ctx.fill();

      ctx.beginPath();
      for (let i = 0; i < recs.length; i += stride) {
        const y = padT + plotH - ((recs[i].alt - minAlt) / altSpan) * (plotH * 0.78);
        if (i === 0) ctx.moveTo(xOf(i), y);
        else ctx.lineTo(xOf(i), y);
      }
      ctx.strokeStyle = eleStroke;
      ctx.lineWidth = 1.25;
      ctx.stroke();

      // Left Y-axis labels for elevation (or HR if ele hidden)
      ctx.fillStyle = inkMuted;
      ctx.textAlign = 'right';
      const altUnitMult = this.units === 'mi' ? 3.28084 : 1;
      ctx.fillText(`${Math.round(maxAlt * altUnitMult)}${this.units === 'mi' ? 'ft' : 'm'}`, padL - 6, padT + 10);
      ctx.fillText(`${Math.round(minAlt * altUnitMult)}${this.units === 'mi' ? 'ft' : 'm'}`, padL - 6, padT + plotH);
    }

    const drawSeries = (getter, color, lineW = 1.65, minPad = 0.08, maxPad = 0.08) => {
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = 0; i < recs.length; i += stride) {
        const v = getter(recs[i]);
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) return;
      const span = Math.max(1e-3, hi - lo);
      const yMin = lo - span * minPad;
      const yMax = hi + span * maxPad;
      const ySpan = Math.max(1e-3, yMax - yMin);

      ctx.beginPath();
      let started = false;
      for (let i = 0; i < recs.length; i += stride) {
        const v = getter(recs[i]);
        const x = xOf(i);
        const y = padT + plotH - ((v - yMin) / ySpan) * plotH;
        if (!started) { ctx.moveTo(x, y); started = true; }
        else ctx.lineTo(x, y);
      }
      const last = recs.length - 1;
      ctx.lineTo(xOf(last), padT + plotH - ((getter(recs[last]) - yMin) / ySpan) * plotH);
      ctx.strokeStyle = color;
      ctx.lineWidth = lineW;
      ctx.lineJoin = 'round';
      ctx.stroke();
    };

    if (this.visibleStreams.pace) {
      drawSeries((r) => r.speed, '#0EA5E9', 1.5, 0.25, 0.15);
    }
    if (this.visibleStreams.cadence) {
      drawSeries((r) => r.cadence, '#10B981', 1.4, 0.20, 0.15);
    }
    if (this.visibleStreams.power) {
      drawSeries((r) => r.power, '#F59E0B', 1.6, 0.12, 0.12);
    }
    if (this.visibleStreams.hr) {
      drawSeries((r) => r.hr, '#EF4444', 1.9, 0.10, 0.10);
    }

    // Pause markers along X axis
    if (this.sim.pauses && this.sim.pauses.length > 0) {
      ctx.fillStyle = 'rgba(245, 158, 11, 0.7)';
      for (const p of this.sim.pauses) {
        const x = xOf(Math.min(recs.length - 1, p.afterIndex));
        ctx.fillRect(x - 1, padT, 2, plotH);
      }
    }

    // Hover crosshair
    if (this.hoverIdx >= 0 && this.hoverIdx < recs.length) {
      const hx = xOf(this.hoverIdx);
      ctx.strokeStyle = this._cssVar('--ink', '#111827');
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, padT);
      ctx.lineTo(hx, padT + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }
}
