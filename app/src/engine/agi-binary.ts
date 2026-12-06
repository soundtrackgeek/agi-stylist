import { DEFAULT_PEN, MAX_TEXTURE, type Pen } from './brush.ts';
import { executeScreens, hasPriorityOps } from './execute.ts';
import { Framebuffer, PIC_HEIGHT, PIC_WIDTH } from './framebuffer.ts';
import type { LineStyle, Op } from './ops.ts';
import { PRIORITY_EMPTY } from './palette.ts';
import { patchOps, traceOps } from '../trace/tracer.ts';

/** Sierra AGI v2 PICTURE resource opcodes (bytes >= 0xF0 are opcodes; 0x00-0xEF are data). */
export const AGI_OP = {
  COLOR: 0xf0,
  NOCOLOR: 0xf1,
  PRIORITY: 0xf2,
  NOPRIORITY: 0xf3,
  YCORNER: 0xf4,
  XCORNER: 0xf5,
  ABSLINE: 0xf6,
  RELLINE: 0xf7,
  FILL: 0xf8,
  PEN: 0xf9,
  PLOT: 0xfa,
  END: 0xff,
} as const;

export type RemapStrategy = 'auto' | 'trace' | 'drop';

export interface EncodeOptions {
  /**
   * How to handle PicScript `remap` ops (which have no native AGI opcode):
   * - `'auto'` (default): propagate remaps into earlier `color` ops when pixel-exact, else trace.
   * - `'trace'`: trace the final rasterized framebuffer(s) when any `remap` is present.
   * - `'drop'`: ignore `remap` ops and encode the remaining vector ops directly.
   */
  remap?: RemapStrategy;
  /** Choose compact line opcodes (F4/F5/F7) and coalesce redundant state ops (default true). */
  optimize?: boolean;
}

export type BakedMode = 'direct' | 'remapped-vector' | 'traced' | 'dropped';

export interface EncodeResult {
  bytes: Uint8Array;
  hadRemap: boolean;
  hasPriority: boolean;
  bakedMode: BakedMode;
  opCount: number;
}

const clampX = (x: number) => (x < 0 ? 0 : x >= PIC_WIDTH ? PIC_WIDTH - 1 : x | 0);
const clampY = (y: number) => (y < 0 ? 0 : y >= PIC_HEIGHT ? PIC_HEIGHT - 1 : y | 0);

/** True if polyline `pts` alternates horizontal-first (X) then vertical (Y) steps (AGI F5). */
function isXCorner(pts: number[]): boolean {
  if (pts.length < 4) return false;
  for (let i = 2, step = 0; i < pts.length; i += 2, step++) {
    if (step % 2 === 0) {
      if (pts[i + 1] !== pts[i - 1]) return false;
    } else {
      if (pts[i] !== pts[i - 2]) return false;
    }
  }
  return true;
}

/** True if polyline `pts` alternates vertical-first (Y) then horizontal (X) steps (AGI F4). */
function isYCorner(pts: number[]): boolean {
  if (pts.length < 4) return false;
  for (let i = 2, step = 0; i < pts.length; i += 2, step++) {
    if (step % 2 === 0) {
      if (pts[i] !== pts[i - 2]) return false;
    } else {
      if (pts[i + 1] !== pts[i - 1]) return false;
    }
  }
  return true;
}

/**
 * True if every segment fits AGI F7 relative encoding: dx in [-6, 7], dy in [-7, 7].
 * (dx = -7 would encode with high nibble 0xF, colliding with 0xF0..0xFF opcodes.)
 */
function fitsRelLine(pts: number[]): boolean {
  if (pts.length < 4) return false;
  for (let i = 2; i < pts.length; i += 2) {
    const dx = pts[i] - pts[i - 2];
    const dy = pts[i + 1] - pts[i - 1];
    if (dx < -6 || dx > 7 || dy < -7 || dy > 7) return false;
  }
  return true;
}

function encodeRelByte(dx: number, dy: number): number {
  const xb = (dx < 0 ? 0x80 : 0) | ((Math.abs(dx) & 7) << 4);
  const yb = (dy < 0 ? 0x08 : 0) | (Math.abs(dy) & 7);
  return xb | yb;
}

function encodePenByte(size: number, shape: 'circle' | 'rect', splatter: boolean): number {
  return (splatter ? 0x20 : 0) | (shape === 'rect' ? 0x10 : 0) | (size & 7);
}

/** Propagate PicScript `remap` ops backwards onto preceding `color` ops and strip `remap` ops. */
function propagateRemaps(ops: readonly Op[]): Op[] {
  const map = Array.from({ length: 16 }, (_, i) => i);
  const out: Op[] = [];
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i];
    if (op.kind === 'remap') {
      const next = new Array<number>(16);
      for (let c = 0; c < 16; c++) next[c] = map[op.map[c]];
      for (let c = 0; c < 16; c++) map[c] = next[c];
      continue;
    }
    if (op.kind === 'color') {
      out.push({ ...op, color: map[op.color & 15] });
      continue;
    }
    out.push(op);
  }
  out.reverse();
  return out;
}

/** Encode a priority framebuffer's non-default pixels as compact horizontal line ops (nocolor + priority). */
function priorityFramebufferToOps(priorityFb: Framebuffer): Op[] {
  const ops: Op[] = [{ kind: 'nocolor' }];
  const px = priorityFb.pixels;
  const byColor = new Map<number, Array<[number, number, number]>>();
  for (let y = 0; y < PIC_HEIGHT; y++) {
    let x = 0;
    while (x < PIC_WIDTH) {
      const c = px[y * PIC_WIDTH + x];
      if (c === PRIORITY_EMPTY) {
        x++;
        continue;
      }
      const x0 = x;
      while (x + 1 < PIC_WIDTH && px[y * PIC_WIDTH + x + 1] === c) x++;
      let runs = byColor.get(c);
      if (!runs) {
        runs = [];
        byColor.set(c, runs);
      }
      runs.push([x0, y, x]);
      x++;
    }
  }
  for (const [c, runs] of byColor) {
    ops.push({ kind: 'priority', color: c });
    for (const [x0, y, x1] of runs) {
      ops.push(x0 === x1 ? { kind: 'line', points: [x0, y] } : { kind: 'line', points: [x0, y, x1, y], style: 'xcorner' });
    }
  }
  return ops;
}

function encodeOpStream(ops: readonly Op[], optimize: boolean): { bytes: Uint8Array; opCount: number } {
  const out: number[] = [];
  let visualEnabled = false;
  let visualColor = 15;
  let priorityEnabled = false;
  let priorityColor = PRIORITY_EMPTY;
  let pen: Pen = { ...DEFAULT_PEN };
  let penInitialized = false;
  let lastStreamOp: 'fill' | 'plot' | null = null;
  let opCount = 0;

  const emitLine = (rawPts: number[], style: LineStyle | undefined) => {
    if (rawPts.length < 2) return;
    const pts = new Array<number>(rawPts.length);
    for (let i = 0; i < rawPts.length; i += 2) {
      pts[i] = clampX(rawPts[i]);
      pts[i + 1] = clampY(rawPts[i + 1]);
    }
    lastStreamOp = null;
    opCount++;
    if (pts.length === 2) {
      out.push(AGI_OP.ABSLINE, pts[0], pts[1]);
      return;
    }

    const useXCorner = (style === 'xcorner' || optimize) && isXCorner(pts);
    const useYCorner = !useXCorner && (style === 'ycorner' || optimize) && isYCorner(pts);
    const useRel = !useXCorner && !useYCorner && (style === 'rel' || optimize) && fitsRelLine(pts);

    if (useXCorner) {
      out.push(AGI_OP.XCORNER, pts[0], pts[1]);
      for (let i = 2, step = 0; i < pts.length; i += 2, step++) {
        out.push(step % 2 === 0 ? pts[i] : pts[i + 1]);
      }
      return;
    }
    if (useYCorner) {
      out.push(AGI_OP.YCORNER, pts[0], pts[1]);
      for (let i = 2, step = 0; i < pts.length; i += 2, step++) {
        out.push(step % 2 === 0 ? pts[i + 1] : pts[i]);
      }
      return;
    }
    if (useRel) {
      out.push(AGI_OP.RELLINE, pts[0], pts[1]);
      for (let i = 2; i < pts.length; i += 2) {
        out.push(encodeRelByte(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1]));
      }
      return;
    }
    out.push(AGI_OP.ABSLINE);
    for (let i = 0; i < pts.length; i++) out.push(pts[i]);
  };

  for (const op of ops) {
    switch (op.kind) {
      case 'color': {
        const c = op.color & 15;
        if (optimize && visualEnabled && visualColor === c) break;
        visualColor = c;
        visualEnabled = true;
        lastStreamOp = null;
        out.push(AGI_OP.COLOR, c);
        opCount++;
        break;
      }
      case 'nocolor': {
        if (optimize && !visualEnabled) break;
        visualEnabled = false;
        lastStreamOp = null;
        out.push(AGI_OP.NOCOLOR);
        opCount++;
        break;
      }
      case 'priority': {
        const c = op.color & 15;
        if (optimize && priorityEnabled && priorityColor === c) break;
        priorityColor = c;
        priorityEnabled = true;
        lastStreamOp = null;
        out.push(AGI_OP.PRIORITY, c);
        opCount++;
        break;
      }
      case 'nopriority': {
        if (optimize && !priorityEnabled) break;
        priorityEnabled = false;
        lastStreamOp = null;
        out.push(AGI_OP.NOPRIORITY);
        opCount++;
        break;
      }
      case 'pen': {
        const size = op.size & 7;
        const shape = op.shape;
        const splatter = op.splatter;
        if (optimize && penInitialized && pen.size === size && pen.shape === shape && pen.splatter === splatter) break;
        pen = { size, shape, splatter };
        penInitialized = true;
        lastStreamOp = null;
        out.push(AGI_OP.PEN, encodePenByte(size, shape, splatter));
        opCount++;
        break;
      }
      case 'line': {
        if (optimize && !visualEnabled && !priorityEnabled) break;
        emitLine(op.points, op.style);
        break;
      }
      case 'fill': {
        if (op.points.length < 2) break;
        if (optimize && !visualEnabled && !priorityEnabled) break;
        if (!(optimize && lastStreamOp === 'fill')) {
          out.push(AGI_OP.FILL);
          opCount++;
          lastStreamOp = 'fill';
        }
        for (let i = 0; i + 1 < op.points.length; i += 2) {
          out.push(clampX(op.points[i]), clampY(op.points[i + 1]));
        }
        break;
      }
      case 'plot': {
        if (op.points.length < 2) break;
        if (optimize && !visualEnabled && !priorityEnabled) break;
        if (!(optimize && lastStreamOp === 'plot')) {
          out.push(AGI_OP.PLOT);
          opCount++;
          lastStreamOp = 'plot';
        }
        for (let i = 0, n = 0; i + 1 < op.points.length; i += 2, n++) {
          if (pen.splatter) {
            const tex = Math.max(0, Math.min(MAX_TEXTURE, Math.round(op.textures?.[n] ?? 0)));
            out.push((tex & 0x7f) << 1);
          }
          out.push(clampX(op.points[i]), clampY(op.points[i + 1]));
        }
        break;
      }
      case 'remap':
        // Remaps are resolved before encodeOpStream (or intentionally dropped in 'drop' mode).
        break;
    }
  }

  out.push(AGI_OP.END);
  return { bytes: new Uint8Array(out), opCount };
}

/**
 * Encode a PicScript op list into a real Sierra AGI v2 PICTURE binary resource
 * (`0xF0`-`0xFA`, terminated with `0xFF`), loadable by AGI Studio, WinAGI and ScummVM.
 */
export function encodeAgiPicture(ops: readonly Op[], opts: EncodeOptions = {}): EncodeResult {
  const strategy = opts.remap ?? 'auto';
  const optimize = opts.optimize ?? true;
  const hadRemap = ops.some((op) => op.kind === 'remap');
  const hasPriority = hasPriorityOps(ops);

  let effectiveOps: readonly Op[] = ops;
  let bakedMode: BakedMode = 'direct';

  if (hadRemap) {
    if (strategy === 'drop') {
      effectiveOps = ops.filter((op) => op.kind !== 'remap');
      bakedMode = 'dropped';
    } else {
      const target = executeScreens(ops);
      let resolved: Op[] | null = null;
      if (strategy === 'auto') {
        const candidate = propagateRemaps(ops);
        const check = executeScreens(candidate);
        if (check.visual.diffCount(target.visual) === 0 && check.priority.diffCount(target.priority) === 0) {
          resolved = candidate;
          bakedMode = 'remapped-vector';
        }
      }
      if (resolved) {
        effectiveOps = resolved;
      } else {
        const tracedVisual = patchOps(target.visual, traceOps(target.visual));
        effectiveOps = hasPriority ? [...tracedVisual, ...priorityFramebufferToOps(target.priority)] : tracedVisual;
        bakedMode = 'traced';
      }
    }
  }

  const { bytes, opCount } = encodeOpStream(effectiveOps, optimize);
  return { bytes, hadRemap, hasPriority, bakedMode, opCount };
}

/**
 * Decode a Sierra AGI v2 PICTURE binary resource (`0xF0`-`0xFA`, `0xFF`) into paint ops.
 */
export function decodeAgiPicture(bytes: Uint8Array): Op[] {
  const ops: Op[] = [];
  let i = 0;
  let splatter = false;

  const isData = () => i < bytes.length && bytes[i] < 0xf0;

  while (i < bytes.length) {
    const code = bytes[i++];
    if (code === AGI_OP.END) break;
    switch (code) {
      case AGI_OP.COLOR:
        if (isData()) ops.push({ kind: 'color', color: bytes[i++] & 15 });
        break;
      case AGI_OP.NOCOLOR:
        ops.push({ kind: 'nocolor' });
        break;
      case AGI_OP.PRIORITY:
        if (isData()) ops.push({ kind: 'priority', color: bytes[i++] & 15 });
        break;
      case AGI_OP.NOPRIORITY:
        ops.push({ kind: 'nopriority' });
        break;
      case AGI_OP.YCORNER:
      case AGI_OP.XCORNER: {
        if (!isData()) break;
        let x = bytes[i++];
        if (!isData()) break;
        let y = bytes[i++];
        const points = [x, y];
        let moveX = code === AGI_OP.XCORNER;
        while (isData()) {
          const v = bytes[i++];
          if (moveX) x = v;
          else y = v;
          points.push(x, y);
          moveX = !moveX;
        }
        ops.push({ kind: 'line', points, style: code === AGI_OP.XCORNER ? 'xcorner' : 'ycorner' });
        break;
      }
      case AGI_OP.ABSLINE: {
        const points: number[] = [];
        while (isData()) {
          const x = bytes[i++];
          if (!isData()) break;
          const y = bytes[i++];
          points.push(x, y);
        }
        if (points.length >= 2) ops.push({ kind: 'line', points, style: 'abs' });
        break;
      }
      case AGI_OP.RELLINE: {
        if (!isData()) break;
        let x = bytes[i++];
        if (!isData()) break;
        let y = bytes[i++];
        const points = [x, y];
        while (isData()) {
          const b = bytes[i++];
          const dx = b & 0x80 ? -((b >> 4) & 7) : (b >> 4) & 7;
          const dy = b & 0x08 ? -(b & 7) : b & 7;
          x += dx;
          y += dy;
          points.push(x, y);
        }
        ops.push({ kind: 'line', points, style: 'rel' });
        break;
      }
      case AGI_OP.FILL: {
        const points: number[] = [];
        while (isData()) {
          const x = bytes[i++];
          if (!isData()) break;
          const y = bytes[i++];
          points.push(x, y);
        }
        if (points.length >= 2) ops.push({ kind: 'fill', points });
        break;
      }
      case AGI_OP.PEN: {
        if (!isData()) break;
        const b = bytes[i++];
        const size = b & 7;
        const shape = b & 0x10 ? 'rect' : 'circle';
        splatter = (b & 0x20) !== 0;
        ops.push({ kind: 'pen', size, shape, splatter });
        break;
      }
      case AGI_OP.PLOT: {
        const points: number[] = [];
        const textures: number[] = [];
        while (isData()) {
          if (splatter) {
            const texByte = bytes[i++];
            if (!isData()) break;
            const x = bytes[i++];
            if (!isData()) break;
            const y = bytes[i++];
            textures.push((texByte >> 1) & 0x7f);
            points.push(x, y);
          } else {
            const x = bytes[i++];
            if (!isData()) break;
            const y = bytes[i++];
            points.push(x, y);
          }
        }
        if (points.length >= 2) {
          ops.push(splatter ? { kind: 'plot', points, textures } : { kind: 'plot', points });
        }
        break;
      }
      default:
        // Unknown opcode (0xFB-0xFE) or stray data byte before first opcode: skip arguments until next opcode.
        while (isData()) i++;
        break;
    }
  }

  return ops;
}
