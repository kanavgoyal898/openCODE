import type { CSSProperties } from 'react';

/** RGB (0–255) to HSL (degrees, percent, percent). */
function hsl(r: number, g: number, b: number): [number, number, number] {
  const [rn, gn, bn] = [r / 255, g / 255, b / 255];
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, Math.round(l * 100)];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h =
    max === rn ? (gn - bn) / d + (gn < bn ? 6 : 0) : max === gn ? (bn - rn) / d + 2 : (rn - gn) / d + 4;
  return [Math.round(h * 60), Math.round(s * 100), Math.round(l * 100)];
}

/**
 * A GitHub issue label. Like github.com, it passes the label's colour as CSS variables and lets the
 * stylesheet derive readable text, background and border colours for light and dark mode.
 */
export function GhLabel({ name, color }: { name: string; color: string }) {
  const r = parseInt(color.slice(0, 2), 16);
  const g = parseInt(color.slice(2, 4), 16);
  const b = parseInt(color.slice(4, 6), 16);
  const [h, s, l] = hsl(r, g, b);
  const style = {
    '--label-r': r,
    '--label-g': g,
    '--label-b': b,
    '--label-h': h,
    '--label-s': s,
    '--label-l': l,
  } as CSSProperties;
  return (
    <span className="gh-label" style={style}>
      {name}
    </span>
  );
}
