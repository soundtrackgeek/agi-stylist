import { describe, expect, it } from 'vitest';
import { clientToPicCoord, formatHoverReadout, formatSnippet, measureSpan } from '../../src/app/picker.ts';
import { Framebuffer } from '../../src/engine/framebuffer.ts';
import { DISPLAY_PALETTES, PALETTE_IDS } from '../../src/engine/palette.ts';

describe('retro display palettes', () => {
  it('defines 16 valid RGB entries for every display palette', () => {
    for (const id of PALETTE_IDS) {
      const p = DISPLAY_PALETTES[id];
      expect(p.colors).toHaveLength(16);
      for (const [r, g, b] of p.colors) {
        expect(r).toBeGreaterThanOrEqual(0);
        expect(r).toBeLessThanOrEqual(255);
        expect(g).toBeGreaterThanOrEqual(0);
        expect(g).toBeLessThanOrEqual(255);
        expect(b).toBeGreaterThanOrEqual(0);
        expect(b).toBeLessThanOrEqual(255);
      }
    }
  });

  it('uses strictly 4 distinct colours for IBM CGA and monochrome ramps for Green/Amber CRT', () => {
    const cgaUnique = new Set(DISPLAY_PALETTES.cga.colors.map((c) => c.join(',')));
    expect(cgaUnique.size).toBe(4);
    // Green CRT stays green-dominant, Amber CRT stays red/orange-dominant
    expect(DISPLAY_PALETTES.green.colors[15][1]).toBeGreaterThan(DISPLAY_PALETTES.green.colors[15][0]);
    expect(DISPLAY_PALETTES.amber.colors[15][0]).toBeGreaterThan(DISPLAY_PALETTES.amber.colors[15][2]);
    // Framebuffer.toRGBA respects custom display palettes without mutating indices
    const fb = new Framebuffer();
    fb.set(0, 0, 2); // green
    const rgba = fb.toRGBA(new Uint8ClampedArray(160 * 168 * 4), DISPLAY_PALETTES.c64.colors);
    expect([rgba[0], rgba[1], rgba[2], rgba[3]]).toEqual([...DISPLAY_PALETTES.c64.colors[2], 255]);
    expect(fb.get(0, 0)).toBe(2);
  });
});

describe('coordinate picker & PicScript snippet generator', () => {
  const rect = { left: 100, top: 50, width: 640, height: 336 };

  it('maps client pointer coordinates cleanly into AGI 160x168 pixels', () => {
    expect(clientToPicCoord(100, 50, rect)).toEqual({ x: 0, y: 0 });
    expect(clientToPicCoord(420, 218, rect)).toEqual({ x: 80, y: 84 });
    expect(clientToPicCoord(740, 386, rect)).toEqual({ x: 159, y: 167 });
    expect(clientToPicCoord(99, 50, rect)).toBeNull();
    expect(clientToPicCoord(100, 50, { left: 0, top: 0, width: 0, height: 0 })).toBeNull();
  });

  it('computes deltas and generates line, polygon, rect, fill, and plot snippets', () => {
    const pts = [
      { x: 40, y: 80 },
      { x: 12, y: 50 },
      { x: 65, y: 90 },
    ];
    expect(measureSpan(pts[0], pts[1])).toEqual({ dx: -28, dy: -30, w: 29, h: 31 });
    expect(formatSnippet('line', pts)).toBe('line 40,80  12,50  65,90');
    expect(formatSnippet('polygon', pts)).toBe('polygon 40,80, 12,50, 65,90');
    expect(formatSnippet('polygon', pts.slice(0, 2))).toBe('');
    expect(formatSnippet('rect', pts)).toBe('rect 12, 50, 65, 90');
    expect(formatSnippet('rect', pts.slice(0, 1))).toBe('');
    expect(formatSnippet('fill', [pts[0]])).toBe('fill 40,80');
    expect(formatSnippet('plot', pts.slice(0, 2))).toBe('plot 40,80  12,50');
  });

  it('formats live hover readouts with optional ruler delta', () => {
    expect(formatHoverReadout({ x: 82, y: 114 }, 6, 10)).toBe('(82, 114) · brown #6 · pri 10');
    expect(formatHoverReadout({ x: 94, y: 106 }, 2, 9, { x: 82, y: 114 })).toBe(
      '(94, 106) · green #2 · pri 9 · Δ(+12,-8) 13×9',
    );
  });
});
