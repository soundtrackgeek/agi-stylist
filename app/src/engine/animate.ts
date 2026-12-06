import { Framebuffer, PIC_HEIGHT, PIC_WIDTH } from './framebuffer.ts';
import { EGA_PALETTE, type RgbPalette } from './palette.ts';

export type AnimationKind = 'torch' | 'water' | 'twinkle' | 'smoke';

export interface SceneAnimation {
  kind: AnimationKind;
  x: number;
  y: number;
  /** Width/height for region animations (e.g. `water`), or size for `torch`. */
  w?: number;
  h?: number;
  /** Primary EGA colour index (used by `twinkle` and `smoke`). */
  color?: number;
}

export interface Hotspot {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  name: string;
  description: string;
}

/** Find the topmost (last-declared) hotspot containing AGI pixel `(x, y)`, if any. */
export function findHotspot(hotspots: readonly Hotspot[], x: number, y: number): Hotspot | undefined {
  for (let i = hotspots.length - 1; i >= 0; i--) {
    const h = hotspots[i];
    if (x >= h.x1 && x <= h.x2 && y >= h.y1 && y <= h.y2) return h;
  }
  return undefined;
}

const TORCH_FRAMES: readonly (readonly string[])[] = [
  [
    '..Y..',
    '.rYr.',
    '.YMY.',
    'RYWYR',
    '.RRO.',
  ],
  [
    '.Y...',
    '.rYr.',
    'rYWr.',
    '.RYR.',
    '.ORO.',
  ],
  [
    '...Y.',
    '..Yr.',
    '.rYWr',
    '.RYR.',
    '.RRO.',
  ],
  [
    '..r..',
    '.YWr.',
    '.rYY.',
    'RYYR.',
    '.ORO.',
  ],
];

const FLAME_COLOR: Record<string, number> = {
  R: 4,  // red
  O: 6,  // brown/orange
  r: 12, // lightred
  Y: 14, // yellow
  M: 14, // bright yellow
  W: 15, // white core
};

function putPixel(rgba: { [index: number]: number }, x: number, y: number, colorIdx: number, palette: RgbPalette): void {
  if (x < 0 || y < 0 || x >= PIC_WIDTH || y >= PIC_HEIGHT) return;
  const [r, g, b] = palette[colorIdx & 15];
  const off = (y * PIC_WIDTH + x) * 4;
  rgba[off] = r;
  rgba[off + 1] = g;
  rgba[off + 2] = b;
  rgba[off + 3] = 255;
}

const WATER_BG = new Set([0, 1, 3, 9]);

/**
 * Composite live retro EGA animations onto a 160×168 RGBA buffer at discrete animation `tick`
 * (~8-10 ticks/sec gives authentic DOS adventure game cadence).
 */
export function compositeAnimations(
  rgba: { [index: number]: number },
  visualFb: Framebuffer,
  animations: readonly SceneAnimation[],
  tick: number,
  palette: RgbPalette = EGA_PALETTE,
): void {
  for (let idx = 0; idx < animations.length; idx++) {
    const a = animations[idx];
    const phase = (a.x * 13 + a.y * 7 + idx * 5) & 0xff;
    switch (a.kind) {
      case 'torch': {
        const frame = TORCH_FRAMES[(tick + phase) % TORCH_FRAMES.length];
        const topY = a.y - frame.length + 1;
        const leftX = a.x - 2;
        for (let row = 0; row < frame.length; row++) {
          const line = frame[row];
          for (let col = 0; col < line.length; col++) {
            const ch = line[col];
            if (ch === '.') continue;
            putPixel(rgba, leftX + col, topY + row, FLAME_COLOR[ch], palette);
          }
        }
        // Subtle flickering spark pixel 1-2 rows above the flame every few ticks
        if (((tick + phase) & 3) === 0) {
          const sx = a.x + (((tick + phase) % 3) - 1);
          putPixel(rgba, sx, topY - 1, 14, palette);
        }
        break;
      }
      case 'water': {
        const w = Math.max(4, a.w ?? 20);
        const h = Math.max(2, a.h ?? 8);
        const x0 = a.x;
        const y0 = a.y;
        const rows = Math.max(2, Math.min(8, Math.floor(h / 2)));
        for (let r = 0; r < rows; r++) {
          const ry = y0 + Math.floor(((r + 0.5) * h) / rows);
          if (ry < 0 || ry >= PIC_HEIGHT) continue;
          const speed = (r % 2 === 0 ? 1 : -1);
          const span = Math.max(3, Math.min(6, Math.floor(w / 5)));
          const offset = (((tick * speed + r * 7 + phase) % w) + w) % w;
          const rx = x0 + offset;
          for (let dx = 0; dx < span; dx++) {
            const px = rx + dx;
            if (px < x0 || px >= x0 + w || px < 0 || px >= PIC_WIDTH) continue;
            const bg = visualFb.get(px, ry);
            if (!WATER_BG.has(bg)) continue;
            const glint = bg === 0 ? (dx === 1 ? 9 : 1) : dx === 1 ? 11 : 9;
            putPixel(rgba, px, ry, glint, palette);
          }
        }
        break;
      }
      case 'twinkle': {
        const c = a.color ?? 15;
        const step = (tick + phase) % 10;
        if (step === 0 || step === 1) {
          // Bright cross sparkle
          putPixel(rgba, a.x, a.y, 15, palette);
          putPixel(rgba, a.x - 1, a.y, c, palette);
          putPixel(rgba, a.x + 1, a.y, c, palette);
          putPixel(rgba, a.x, a.y - 1, c, palette);
          putPixel(rgba, a.x, a.y + 1, c, palette);
        } else if (step === 2 || step === 9) {
          putPixel(rgba, a.x, a.y, c, palette);
        } else if (step === 5 || step === 6) {
          // Gentle dim pulse (single darkgrey or base pixel)
          putPixel(rgba, a.x, a.y, c === 14 ? 6 : 8, palette);
        }
        break;
      }
      case 'smoke': {
        const c = a.color ?? 7;
        for (let p = 0; p < 3; p++) {
          const age = (tick + phase + p * 4) % 12;
          const py = a.y - age;
          const sway = age < 4 ? 0 : age < 8 ? (p % 2 === 0 ? 1 : -1) : (p % 2 === 0 ? 2 : -1);
          const col = age > 8 ? 8 : c;
          putPixel(rgba, a.x + sway, py, col, palette);
          if (age >= 3 && age <= 9) putPixel(rgba, a.x + sway + 1, py, 8, palette);
        }
        break;
      }
    }
  }
}
