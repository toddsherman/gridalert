'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { compact, num } from '@/lib/format';

const HEIGHT = 220;
const PAD = { top: 14, right: 12, bottom: 26, left: 44 };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function niceMax(v: number): number {
  const base = 10 ** Math.floor(Math.log10(Math.max(v, 1)));
  return [1, 2, 2.5, 5, 10].map((m) => m * base).find((m) => m >= v) ?? v;
}

const fullLabel = (t: number) => new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** Local-time axis ticks: hours for a short window, days for a long one. */
function timeTicks(start: number, end: number, width: number): Array<{ at: number; label: string }> {
  const span = end - start;
  if (span > 2 * DAY) {
    const step = span <= 8 * DAY ? 1 : width < 500 ? 4 : width < 900 ? 2 : 1;
    const d = new Date(start);
    d.setHours(24, 0, 0, 0);
    const ticks = [];
    for (let i = 0; d.getTime() < end; d.setDate(d.getDate() + 1), i++) {
      if (i % step === 0) {
        const at = d.getTime();
        ticks.push({ at, label: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) });
      }
    }
    return ticks;
  }
  const hours = [1, 2, 3, 4, 6, 12].find((h) => (span / (h * HOUR)) * 70 < width) ?? 24;
  const d = new Date(start);
  d.setMinutes(0, 0, 0);
  const ticks = [];
  for (let at = d.getTime() + HOUR; at < end; at += HOUR) {
    if (new Date(at).getHours() % hours === 0) {
      ticks.push({ at, label: new Date(at).toLocaleTimeString('en-US', { hour: 'numeric' }) });
    }
  }
  return ticks;
}

export function TrendChart({ t, people, alertLevel, label }: { t: number[]; people: number[]; alertLevel?: number; label: string }) {
  const box = useRef<HTMLDivElement>(null);
  // Measured so type stays the same size at every width. Null until mounted:
  // time labels depend on the viewer's zone, which the server can't know.
  const [width, setWidth] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const W = width ?? 720;
  const len = Math.min(t.length, people.length);
  const { ts, ys, x, y, line, area, ticks, max } = useMemo(() => {
    const ts = t.slice(0, len);
    const ys = people.slice(0, len);
    const peak = Math.max(...ys, 1);
    // Only stretch the axis to the alert level when the data gets near it.
    const max = niceMax(alertLevel && peak > alertLevel * 0.4 ? Math.max(peak, alertLevel) : peak);
    const plotW = W - PAD.left - PAD.right;
    const plotH = HEIGHT - PAD.top - PAD.bottom;
    const t0 = ts[0] ?? 0;
    const tEnd = ts[ts.length - 1] ?? t0;
    const span = Math.max(tEnd - t0, 1);
    const x = (ms: number) => PAD.left + ((ms - t0) / span) * plotW;
    const y = (v: number) => PAD.top + plotH - (v / max) * plotH;
    const pts = ys.map((v, i) => `${x(ts[i]).toFixed(1)},${y(v).toFixed(1)}`);
    const line = pts.join(' ');
    const area = len > 0 ? `${x(t0)},${y(0)} ${line} ${x(tEnd)},${y(0)}` : '';
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * max);
    return { ts, ys, x, y, line, area, ticks, max };
  }, [t, people, len, alertLevel, W]);

  const onMove = (e: React.PointerEvent) => {
    if (len < 2 || !box.current) return;
    const rect = box.current.getBoundingClientRect();
    const plotW = Math.max(W - PAD.left - PAD.right, 1);
    const fraction = (e.clientX - rect.left - PAD.left) / plotW;
    const ms = ts[0] + fraction * (ts[ts.length - 1] - ts[0]);
    let best = 0;
    ts.forEach((v, i) => {
      if (Math.abs(v - ms) < Math.abs(ts[best] - ms)) best = i;
    });
    setHover(best);
  };

  const activeHover = hover !== null && hover < len ? hover : null;
  const showAlert = alertLevel !== undefined && alertLevel <= max;
  return (
    <div ref={box} className="relative">
      {len < 2 ? (
        <p className="py-10 text-center text-sm text-ink-2">The trend appears after the first hour of polling.</p>
      ) : (
        <>
          <svg width="100%" height={HEIGHT} viewBox={`0 0 ${W} ${HEIGHT}`} preserveAspectRatio="none" className="block touch-none" role="img" aria-label={label} onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
            {ticks.map((v) => (
              <g key={v}>
                <line x1={PAD.left} x2={W - PAD.right} y1={y(v)} y2={y(v)} stroke={v === 0 ? 'var(--axis)' : 'var(--line)'} strokeWidth={1} />
                <text x={PAD.left - 8} y={y(v) + 4} textAnchor="end" fontSize={11} fill="var(--muted)" className="tabular">
                  {compact(v)}
                </text>
              </g>
            ))}
            {width !== null &&
              timeTicks(ts[0], ts[ts.length - 1], W).map(({ at, label: text }) => (
                <text key={at} x={x(at)} y={HEIGHT - 8} textAnchor="middle" fontSize={11} fill="var(--muted)">
                  {text}
                </text>
              ))}
            <polygon points={area} fill="var(--series)" fillOpacity={0.12} />
            <polyline points={line} fill="none" stroke="var(--series)" strokeWidth={2} strokeLinejoin="round" />
            {showAlert && (
              <g>
                <line x1={PAD.left} x2={W - PAD.right} y1={y(alertLevel)} y2={y(alertLevel)} stroke="var(--critical)" strokeWidth={1} />
                <text x={W - PAD.right} y={y(alertLevel) - 5} textAnchor="end" fontSize={11} fill="var(--ink-2)">
                  Alert level {compact(alertLevel)}
                </text>
              </g>
            )}
            {activeHover !== null && (
              <g>
                <line x1={x(ts[activeHover])} x2={x(ts[activeHover])} y1={PAD.top} y2={y(0)} stroke="var(--axis)" strokeWidth={1} />
                <circle cx={x(ts[activeHover])} cy={y(ys[activeHover])} r={4} fill="var(--series)" stroke="var(--surface)" strokeWidth={2} />
              </g>
            )}
          </svg>
          {activeHover !== null && (
            <div className="card pointer-events-none absolute top-2 w-max px-3 py-2 text-xs" style={{ left: Math.max(8, Math.min(x(ts[activeHover]) - 70, W - 170)) }}>
              <div className="text-ink-2">{fullLabel(ts[activeHover])}</div>
              <div className="tabular font-semibold text-ink">About {num(ys[activeHover])} people</div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
