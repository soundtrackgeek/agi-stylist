import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGI_OP, decompileAgiPicture, decodeAgiPicture, encodeAgiPicture, isAgiPictureBinary } from '../../src/engine/agi-binary.ts';
import { compositeEgo, createEgo, egoPriority, moveEgo } from '../../src/engine/ego.ts';
import { executeScreens, hasPriorityOps, Painter } from '../../src/engine/execute.ts';
import type { Op } from '../../src/engine/ops.ts';
import { PRIORITY_EMPTY, priorityForY } from '../../src/engine/palette.ts';
import { Playback } from '../../src/engine/playback.ts';
import { compile, compileProgram, parse } from '../../src/lang/index.ts';

const stdlib = parse(readFileSync('app/src/lang/stdlib.pic', 'utf8'), 'stdlib.pic');
const compileScene = (src: string, variant?: string) => compile(src, { file: 'test.pic', variant, prelude: stdlib });

describe('priority screen (F2/F3 and dual-screen semantics)', () => {
  it('initialises the priority framebuffer to 4 (red) and maps rows with AGI v2 bands', () => {
    const { visual, priority } = executeScreens([]);
    expect(visual.get(0, 0)).toBe(15);
    expect(priority.get(0, 0)).toBe(PRIORITY_EMPTY);
    expect(priorityForY(0)).toBe(4);
    expect(priorityForY(47)).toBe(4);
    expect(priorityForY(48)).toBe(5);
    expect(priorityForY(96)).toBe(9);
    expect(priorityForY(156)).toBe(14);
    expect(priorityForY(167)).toBe(14);
  });

  it('draws to priority alone when visual is off (nocolor), and fills priority-only on red (4)', () => {
    const ops = compileScene(`
      nocolor
      priority 9
      line 10,10  30,10  30,30  10,30  10,10
      fill 20,20
      priority 0
      line 0,40  50,40
      nopriority
      line 0,50  50,50
    `).ops;
    const { visual, priority } = executeScreens(ops);
    expect(hasPriorityOps(ops)).toBe(true);
    // Visual screen remains untouched white
    expect(visual.get(20, 20)).toBe(15);
    expect(visual.get(10, 40)).toBe(15);
    // Priority screen has filled box (9), barrier line (0), and nothing after nopriority
    expect(priority.get(20, 20)).toBe(9);
    expect(priority.get(5, 5)).toBe(PRIORITY_EMPTY);
    expect(priority.get(25, 40)).toBe(0);
    expect(priority.get(25, 50)).toBe(PRIORITY_EMPTY);
  });

  it('follows exact AGI dual-screen fill: visual boundaries govern fill when both screens are enabled', () => {
    const ops = compileScene(`
      # Draw a visual box (blue) without priority
      color blue
      line 10,10  30,10  30,30  10,30  10,10
      # Draw a priority-only divider down the middle of the box
      nocolor
      priority 0
      line 20,10  20,30
      # Now enable both visual (green) and priority (12) and fill from left half:
      # AGI checks visual WHITE only, so the fill crosses the priority-only divider!
      color green
      priority 12
      fill 15,20
    `).ops;
    const { visual, priority } = executeScreens(ops);
    expect(visual.get(15, 20)).toBe(2);
    expect(visual.get(25, 20)).toBe(2);
    expect(priority.get(15, 20)).toBe(12);
    expect(priority.get(20, 20)).toBe(12);
    expect(priority.get(25, 20)).toBe(12);
    expect(priority.get(5, 5)).toBe(PRIORITY_EMPTY);
  });

  it('does not fill priority when both screens are enabled and visual colour is white', () => {
    const p = new Painter();
    p.apply({ kind: 'color', color: 15 });
    p.apply({ kind: 'priority', color: 9 });
    p.apply({ kind: 'fill', points: [50, 50] });
    expect(p.priorityFb.get(50, 50)).toBe(PRIORITY_EMPTY);
  });

  it('remap recolours visual pixels only and leaves priority untouched', () => {
    const ops = compileScene(`
      color blue
      priority 11
      rect 10, 10, 20, 20
      remap { blue: black }
    `).ops;
    const { visual, priority } = executeScreens(ops);
    expect(visual.get(15, 15)).toBe(0);
    expect(priority.get(15, 15)).toBe(11);
  });

  it('Playback reproduces priorityFb identically with and without delay blocks', () => {
    const ops = compileScene(`
      delay {
        color blue
        priority 4
        rect 0, 0, 159, 80
      }
      color green
      priority priority_at(120)
      rect 40, 40, 80, 120
      nocolor
      priority 0
      line 0, 120, 159, 120
    `).ops;
    const expected = executeScreens(ops);
    for (const recorded of [false, true]) {
      const pb = new Playback(ops, { recorded });
      pb.finish();
      expect(pb.fb.diffCount(expected.visual)).toBe(0);
      expect(pb.priorityFb.diffCount(expected.priority)).toBe(0);
      pb.seek(2);
      pb.finish();
      expect(pb.priorityFb.diffCount(expected.priority)).toBe(0);
    }
  });
});

describe('AGI v2 PICTURE binary encoder and decoder', () => {
  it('encodes and decodes every AGI opcode (F0-FA, FF) with exact byte layout', () => {
    const ops: Op[] = [
      { kind: 'color', color: 2 },
      { kind: 'priority', color: 9 },
      { kind: 'line', points: [10, 10, 30, 10, 30, 25], style: 'xcorner' },
      { kind: 'line', points: [40, 10, 40, 25, 55, 25], style: 'ycorner' },
      { kind: 'line', points: [60, 20, 65, 23, 59, 16], style: 'rel' }, // dx=+5,dy=+3 then dx=-6,dy=-7
      { kind: 'line', points: [70, 20, 110, 60], style: 'abs' },
      { kind: 'fill', points: [15, 15, 45, 20] },
      { kind: 'pen', size: 3, shape: 'rect', splatter: true },
      { kind: 'plot', points: [80, 80, 90, 90], textures: [17, 119] },
      { kind: 'pen', size: 2, shape: 'circle', splatter: false },
      { kind: 'plot', points: [100, 100] },
      { kind: 'nocolor' },
      { kind: 'nopriority' },
    ];
    const encoded = encodeAgiPicture(ops, { optimize: false });
    expect(encoded.bakedMode).toBe('direct');
    expect(encoded.hasPriority).toBe(true);
    expect(encoded.bytes.at(-1)).toBe(AGI_OP.END);

    // Verify F9 pen byte bit layout: splatter (0x20) | rect (0x10) | size (3) = 0x33
    const f9Idx = encoded.bytes.indexOf(AGI_OP.PEN);
    expect(f9Idx).toBeGreaterThanOrEqual(0);
    expect(encoded.bytes[f9Idx + 1]).toBe(0x33);

    // Round-trip decode and compare both screens pixel-for-pixel
    const decoded = decodeAgiPicture(encoded.bytes);
    const a = executeScreens(ops);
    const b = executeScreens(decoded);
    expect(a.visual.diffCount(b.visual)).toBe(0);
    expect(a.priority.diffCount(b.priority)).toBe(0);
  });

  it('never encodes dx = -7 into F7 relative lines (avoids 0xF0..0xFF opcode collision)', () => {
    const ops: Op[] = [
      { kind: 'color', color: 1 },
      { kind: 'line', points: [20, 20, 13, 20], style: 'rel' }, // dx = -7!
      { kind: 'line', points: [20, 30, 13, 25], style: 'rel' }, // dx = -7, dy = -5 (diagonal)
    ];
    const { bytes } = encodeAgiPicture(ops, { optimize: true });
    // Must not contain F7 with a >= 0xF0 displacement byte, and must decode pixel-exact
    const decoded = decodeAgiPicture(bytes);
    const a = executeScreens(ops);
    const b = executeScreens(decoded);
    expect(a.visual.diffCount(b.visual)).toBe(0);
  });

  it('handles remapped day/night scenes via remapped-vector and white-remaps via traced fallback', () => {
    const src = readFileSync('skills/old-adventure-game-draw/examples/priority-depth.pic', 'utf8');
    const prog = parse(src, 'priority-depth.pic');
    for (const variant of ['day', 'night']) {
      const r = compileProgram(prog, { prelude: stdlib, variant });
      const enc = encodeAgiPicture(r.ops);
      expect(enc.hasPriority).toBe(true);
      expect(enc.bakedMode).toBe(variant === 'day' ? 'direct' : 'remapped-vector');
      const expected = executeScreens(r.ops);
      const decoded = executeScreens(decodeAgiPicture(enc.bytes));
      expect(expected.visual.diffCount(decoded.visual), variant).toBe(0);
      expect(expected.priority.diffCount(decoded.priority), variant).toBe(0);
    }

    // Remapping white canvas + priority forces traced fallback, still 0 px diff on both screens
    const whiteRemap = compileScene(`
      color blue
      priority 10
      rect 20, 20, 60, 60
      remap { white: darkgrey, blue: lightblue }
    `).ops;
    const enc = encodeAgiPicture(whiteRemap);
    expect(enc.bakedMode).toBe('traced');
    const expected = executeScreens(whiteRemap);
    const decoded = executeScreens(decodeAgiPicture(enc.bytes));
    expect(expected.visual.diffCount(decoded.visual)).toBe(0);
    expect(expected.priority.diffCount(decoded.priority)).toBe(0);
  });

  it('round-trips every KQ1 scene pixel-for-pixel through AGI v2 binary bytes', () => {
    const files = readdirSync('scenes/kq1').filter((f) => f.endsWith('.pic')).sort();
    expect(files.length).toBeGreaterThanOrEqual(75);
    let totalBytes = 0;
    for (const f of files) {
      const p = join('scenes/kq1', f);
      const r = compile(readFileSync(p, 'utf8'), { file: p, prelude: stdlib });
      const enc = encodeAgiPicture(r.ops);
      expect(enc.bakedMode).toBe('direct');
      expect(enc.bytes.at(-1)).toBe(AGI_OP.END);
      totalBytes += enc.bytes.length;
      const expected = executeScreens(r.ops);
      const decoded = executeScreens(decodeAgiPicture(enc.bytes));
      expect(expected.visual.diffCount(decoded.visual), f).toBe(0);
    }
    expect(totalBytes).toBeGreaterThan(50_000);
  });

  it('export:agi and render --priority CLIs export, verify, decode, and render priority screens', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agi-export-'));
    try {
      const tsx = (...args: string[]) =>
        spawnSync(process.execPath, ['--import', 'tsx', ...args], { encoding: 'utf8' });

      const exp = tsx('app/scripts/export-agi.ts', 'skills/old-adventure-game-draw/examples/priority-depth.pic', '--variant', 'all', '--out', tmp);
      expect(exp.status, exp.stderr).toBe(0);
      expect(exp.stdout).toContain('verified 0 px diff');
      expect(exp.stdout).toContain('priority');
      expect(existsSync(join(tmp, 'priority-depth-day.agi'))).toBe(true);
      expect(existsSync(join(tmp, 'priority-depth-night.agi'))).toBe(true);

      const dec = tsx('app/scripts/export-agi.ts', '--decode', join(tmp, 'priority-depth-day.agi'), '--out', tmp, '--scale', '1');
      expect(dec.status, dec.stderr).toBe(0);
      expect(existsSync(join(tmp, 'priority-depth-day-decoded.png'))).toBe(true);
      expect(existsSync(join(tmp, 'priority-depth-day-decoded-priority.png'))).toBe(true);

      const ren = tsx('app/scripts/render.ts', 'skills/old-adventure-game-draw/examples/priority-depth.pic', '--out', tmp, '--scale', '1', '--priority');
      expect(ren.status, ren.stderr).toBe(0);
      expect(existsSync(join(tmp, 'priority-depth-priority.png'))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('walkable Ego (priority occlusion and control lines)', () => {
  it('stops at barriers (0/1), detects triggers (2) and water (3), and occludes behind higher priority', () => {
    const src = readFileSync('scenes/custom/forest-clearing.pic', 'utf8');
    const r = compile(src, { file: 'scenes/custom/forest-clearing.pic', prelude: stdlib });
    const { visual, priority } = executeScreens(r.ops);

    // Start on open ground below the horizon
    let ego = createEgo(priority, 78, 43);
    expect(ego.blocked).toBeNull();
    // Walk up onto the green trigger line at y = 41
    ego = moveEgo(ego, priority, 0, -1);
    ego = moveEgo(ego, priority, 0, -1);
    expect(ego.y).toBe(41);
    expect(ego.onTrigger).toBe(true);
    // Keep walking up into the black barrier at y = 39: must block
    ego = moveEgo(ego, priority, 0, -1);
    ego = moveEgo(ego, priority, 0, -1);
    expect(ego.blocked).toBe('barrier');
    expect(ego.y).toBe(40);

    // Wading in the cyan pond at (120, 116)
    const wading = createEgo(priority, 120, 116);
    expect(wading.inWater).toBe(true);

    // Occlusion test behind vs in front of the oak tree (priority 13 at x=34, canopy around y=105..130):
    const behind = createEgo(priority, 30, 130); // pri 11 < 13 → occluded behind oak
    expect(egoPriority(behind)).toBeLessThan(13);
    const rgbaBehind = visual.toRGBA(new Uint8ClampedArray(160 * 168 * 4));
    const beforeHash = Buffer.from(rgbaBehind).toString('hex');
    compositeEgo(rgbaBehind, priority, behind);
    expect(Buffer.from(rgbaBehind).toString('hex')).toBe(beforeHash); // completely hidden behind oak!

    const inFront = createEgo(priority, 30, 158); // pri 14 > 13 → drawn in front of oak
    expect(egoPriority(inFront)).toBeGreaterThan(13);
    const rgbaFront = visual.toRGBA(new Uint8ClampedArray(160 * 168 * 4));
    compositeEgo(rgbaFront, priority, inFront);
    expect(Buffer.from(rgbaFront).toString('hex')).not.toBe(beforeHash);
  });

  it('does not bleed Ego through control lines (0-3) crossing foreground pillars (Sierra downward priority scan)', () => {
    const src = readFileSync('scenes/custom/torchlit-keep.pic', 'utf8');
    const r = compile(src, { file: 'scenes/custom/torchlit-keep.pic', variant: 'lit', prelude: stdlib });
    const { visual, priority } = executeScreens(r.ops);
    // Right pillar spans x = 131..141 (priority 13); diagonal wall barrier (0) crosses it around y = 111..131.
    // Standing behind the pillar at x = 132, y = 132 (pri 12 < 13) must stay 100% occluded!
    const behindPillar = { x: 132, y: 132, dir: 'down' as const, step: 0, blocked: null, onTrigger: false, inWater: false };
    expect(egoPriority(behindPillar)).toBeLessThan(13);
    const base = visual.toRGBA(new Uint8ClampedArray(160 * 168 * 4));
    const composited = visual.toRGBA(new Uint8ClampedArray(160 * 168 * 4));
    compositeEgo(composited, priority, behindPillar);
    expect(Buffer.from(composited).equals(Buffer.from(base))).toBe(true);
  });
});

describe('AGI v2 PICTURE binary decompiler (full round-trip)', () => {
  it('distinguishes real AGI PICTURE binaries from PicScript UTF-8 text', () => {
    const picText = new TextEncoder().encode(readFileSync('scenes/custom/forest-clearing.pic', 'utf8'));
    expect(isAgiPictureBinary(picText)).toBe(false);

    const ops = compileScene(readFileSync('scenes/custom/forest-clearing.pic', 'utf8')).ops;
    const bin = encodeAgiPicture(ops).bytes;
    expect(isAgiPictureBinary(bin)).toBe(true);
  });

  it('decompiles scenes with visual, priority depth, control lines, corners, and splatter brushes with 0 pixel diff', () => {
    const splatterScene = `
      scene "Splatter & Corners"
      color blue
      xcorner 10,10 50 40 10 10
      fill 25,25
      color green
      ycorner 60,10 40 100 10 60
      fill 80,25
      color brown
      rline 20,60 5,3 4,-2 -3,6
      pen 3, circle, splatter
      color yellow
      plot 80,80, texture: 17
      plot 95,90, texture: 42
      pen 2, square, solid
      color red
      plot 120,120 130,120
      nocolor
      priority 0
      line 0,100 159,100
      priority 2
      line 70,105 90,105
      nopriority
    `;

    const cases: Array<{ name: string; source: string }> = [
      { name: 'splatter-corners', source: splatterScene },
      { name: 'forest-clearing', source: readFileSync('scenes/custom/forest-clearing.pic', 'utf8') },
      { name: 'torchlit-keep', source: readFileSync('scenes/custom/torchlit-keep.pic', 'utf8') },
      { name: 'starship-bridge', source: readFileSync('scenes/custom/starship-bridge.pic', 'utf8') },
      { name: 'kq1-r01-c01', source: readFileSync('scenes/kq1/r01-c01.pic', 'utf8') },
    ];

    for (const c of cases) {
      const origOps = compile(c.source, { file: `${c.name}.pic`, prelude: stdlib }).ops;
      const expected = executeScreens(origOps);
      const bin = encodeAgiPicture(origOps).bytes;
      const decompiled = decompileAgiPicture(bin, { title: c.name, sourceName: `${c.name}.agi` });
      expect(decompiled.source).toContain(`scene "${c.name}"`);
      expect(decompiled.stats.opCount).toBe(decompiled.ops.length);

      const recompiled = compile(decompiled.source, { file: `${c.name}-decompiled.pic` });
      expect(recompiled.warnings).toEqual([]);
      const actual = executeScreens(recompiled.ops);
      expect(actual.visual.diffCount(expected.visual), `${c.name} visual diff`).toBe(0);
      expect(actual.priority.diffCount(expected.priority), `${c.name} priority diff`).toBe(0);
    }
  });

  it('CLI export:agi --decode --pic writes verified round-trip PicScript', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agi-decompile-'));
    try {
      const exp = spawnSync(
        process.execPath,
        ['--import', 'tsx', 'app/scripts/export-agi.ts', 'scenes/custom/forest-clearing.pic', '--out', tmp, '--name', 'clearing'],
        { encoding: 'utf8', timeout: 20_000 },
      );
      expect(exp.status, exp.stderr).toBe(0);
      const agiFile = join(tmp, 'clearing.agi');
      expect(existsSync(agiFile)).toBe(true);

      const imp = spawnSync(
        process.execPath,
        ['--import', 'tsx', 'app/scripts/export-agi.ts', '--decode', agiFile, '--pic', '--out', tmp, '--name', 'clearing-decompiled'],
        { encoding: 'utf8', timeout: 20_000 },
      );
      expect(imp.status, imp.stderr).toBe(0);
      expect(imp.stdout).toContain('verified 0 px diff');
      const picFile = join(tmp, 'clearing-decompiled.pic');
      expect(existsSync(picFile)).toBe(true);
      expect(readFileSync(picFile, 'utf8')).toContain('priority 0  # barrier');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
