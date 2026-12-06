import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { clientToPicCoord, formatHoverReadout, formatSnippet, measureSpan } from '../../src/app/picker.ts';
import { compositeAnimations, findHotspot } from '../../src/engine/animate.ts';
import { decodeAgiPicture, encodeAgiPicture } from '../../src/engine/agi-binary.ts';
import { executeScreens } from '../../src/engine/execute.ts';
import { Framebuffer } from '../../src/engine/framebuffer.ts';
import { DISPLAY_PALETTES, PALETTE_IDS } from '../../src/engine/palette.ts';
import { compile, parse } from '../../src/lang/index.ts';

const stdlib = parse(readFileSync('app/src/lang/stdlib.pic', 'utf8'), 'stdlib.pic');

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

describe('animated elements and interactive hotspots', () => {
  it('compiles hotspot() and animate() metadata cleanly without affecting AGI binary output', () => {
    const src = readFileSync('scenes/custom/torchlit-keep.pic', 'utf8');
    const lit = compile(src, { file: 'scenes/custom/torchlit-keep.pic', variant: 'lit', prelude: stdlib });
    const dark = compile(src, { file: 'scenes/custom/torchlit-keep.pic', variant: 'dark', prelude: stdlib });

    expect(lit.hotspots.length).toBeGreaterThanOrEqual(5);
    expect(lit.animations.some((a) => a.kind === 'torch')).toBe(true);
    expect(lit.animations.some((a) => a.kind === 'smoke')).toBe(true);
    expect(dark.animations.some((a) => a.kind === 'twinkle')).toBe(true);

    // Clicking the archway hits Iron Portcullis; topmost hotspot wins on overlap
    expect(findHotspot(lit.hotspots, 80, 70)?.name).toBe('Iron Portcullis');
    expect(findHotspot(lit.hotspots, 115, 108)?.name).toBe('Ironbound Chest');
    expect(findHotspot(lit.hotspots, 0, 0)).toBeUndefined();

    // Animations change pixels across ticks and honour palette switching
    const { visual } = executeScreens(lit.ops);
    const frame0 = visual.toRGBA(new Uint8ClampedArray(160 * 168 * 4));
    const frame1 = visual.toRGBA(new Uint8ClampedArray(160 * 168 * 4));
    compositeAnimations(frame0, visual, lit.animations, 0);
    compositeAnimations(frame1, visual, lit.animations, 1);
    expect(Buffer.from(frame0).equals(Buffer.from(frame1))).toBe(false);

    // Binary AGI export still round-trips pixel-exact on both visual and priority screens
    for (const r of [lit, dark]) {
      const enc = encodeAgiPicture(r.ops);
      const expected = executeScreens(r.ops);
      const decoded = executeScreens(decodeAgiPicture(enc.bytes));
      expect(expected.visual.diffCount(decoded.visual)).toBe(0);
      expect(expected.priority.diffCount(decoded.priority)).toBe(0);
    }
  });

  it('water animation shimmers only over water pixels and never leaks onto surrounding grass', () => {
    const src = readFileSync('scenes/custom/forest-clearing.pic', 'utf8');
    const r = compile(src, { file: 'scenes/custom/forest-clearing.pic', variant: 'day', prelude: stdlib });
    const { visual } = executeScreens(r.ops);
    const base = visual.toRGBA(new Uint8ClampedArray(160 * 168 * 4));
    const anim = visual.toRGBA(new Uint8ClampedArray(160 * 168 * 4));
    compositeAnimations(anim, visual, r.animations, 3);
    // Corner pixel of water bounding box (101, 105) is lightgreen grass (10): must remain untouched
    expect(visual.get(101, 105)).toBe(10);
    const off = (105 * 160 + 101) * 4;
    expect([anim[off], anim[off + 1], anim[off + 2]]).toEqual([base[off], base[off + 1], base[off + 2]]);
  });
});
