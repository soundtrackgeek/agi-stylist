import { DEFAULT_PEN, plotPen, type Pen } from './brush.ts';
import { agiFillDual } from './fill.ts';
import { Framebuffer } from './framebuffer.ts';
import { agiLine } from './line.ts';
import type { LineStyle, Op } from './ops.ts';
import { PRIORITY_EMPTY } from './palette.ts';

/** Applies ops one at a time to visual and priority framebuffers, holding AGI drawing state between them. */
export class Painter {
  readonly fb: Framebuffer;
  readonly priorityFb: Framebuffer;
  color = 15;
  enabled = false;
  priorityColor = PRIORITY_EMPTY;
  priorityEnabled = false;
  pen: Pen = { ...DEFAULT_PEN };
  /** When set, every visual pixel any op writes (even white on white) is marked with 1 - used by lint. */
  touched?: Uint8Array;
  /** When set, every priority pixel any op writes is marked with 1. */
  priorityTouched?: Uint8Array;
  /**
   * When set, hears the index of every visual pixel a line or plot writes (even over the same colour) and
   * every visual pixel a fill fills, in the current colour; not remaps. Used to record ops for playback.
   */
  onWrite?: (index: number) => void;
  /** Same as `onWrite`, for writes to the priority framebuffer. */
  onPriorityWrite?: (index: number) => void;

  constructor(fb = new Framebuffer(), priorityFb = Framebuffer.priority()) {
    this.fb = fb;
    this.priorityFb = priorityFb;
  }

  private readonly plot = (x: number, y: number) => {
    if (!this.fb.inBounds(x, y)) return;
    const idx = y * this.fb.width + x;
    if (this.enabled) {
      this.fb.pixels[idx] = this.color;
      if (this.touched) this.touched[idx] = 1;
      this.onWrite?.(idx);
    }
    if (this.priorityEnabled) {
      this.priorityFb.pixels[idx] = this.priorityColor;
      if (this.priorityTouched) this.priorityTouched[idx] = 1;
      this.onPriorityWrite?.(idx);
    }
  };

  apply(op: Op): void {
    switch (op.kind) {
      case 'color':
        this.color = op.color & 15;
        this.enabled = true;
        return;
      case 'nocolor':
        this.enabled = false;
        return;
      case 'priority':
        this.priorityColor = op.color & 15;
        this.priorityEnabled = true;
        return;
      case 'nopriority':
        this.priorityEnabled = false;
        return;
      case 'pen':
        this.pen = { size: op.size & 7, shape: op.shape, splatter: op.splatter };
        return;
      case 'remap':
        // a remap recolours existing visual pixels; it does not affect priority or count as painting (lint relies on this)
        for (let i = 0; i < this.fb.pixels.length; i++) this.fb.pixels[i] = op.map[this.fb.pixels[i]];
        return;
    }
    if (!this.enabled && !this.priorityEnabled) return;
    const pts = op.points;
    switch (op.kind) {
      case 'line':
        if (pts.length < 2) return;
        if (pts.length === 2) {
          agiLine(pts[0], pts[1], pts[0], pts[1], this.plot);
          return;
        }
        for (let i = 2; i + 1 < pts.length; i += 2) agiLine(pts[i - 2], pts[i - 1], pts[i], pts[i + 1], this.plot);
        return;
      case 'fill': {
        const { touched, onWrite, priorityTouched, onPriorityWrite } = this;
        const onVis = touched || onWrite
          ? (i: number) => {
              if (touched) touched[i] = 1;
              onWrite?.(i);
            }
          : undefined;
        const onPri = priorityTouched || onPriorityWrite
          ? (i: number) => {
              if (priorityTouched) priorityTouched[i] = 1;
              onPriorityWrite?.(i);
            }
          : undefined;
        for (let i = 0; i + 1 < pts.length; i += 2) {
          agiFillDual(
            this.fb,
            this.priorityFb,
            pts[i],
            pts[i + 1],
            this.color,
            this.priorityColor,
            this.enabled,
            this.priorityEnabled,
            onVis,
            onPri,
          );
        }
        return;
      }
      case 'plot':
        for (let i = 0, n = 0; i + 1 < pts.length; i += 2, n++) {
          plotPen(this.pen, pts[i], pts[i + 1], op.textures?.[n] ?? 0, this.plot);
        }
        return;
    }
  }
}

/** Paint a whole op list (or its first `limit` ops) onto fresh visual + priority framebuffers. */
export function executeScreens(ops: readonly Op[], limit = ops.length): { visual: Framebuffer; priority: Framebuffer } {
  const painter = new Painter();
  const n = Math.min(limit, ops.length);
  for (let i = 0; i < n; i++) painter.apply(ops[i]);
  return { visual: painter.fb, priority: painter.priorityFb };
}

/** Paint a whole op list (or its first `limit` ops) onto a fresh white visual framebuffer. */
export function execute(ops: readonly Op[], limit = ops.length): Framebuffer {
  return executeScreens(ops, limit).visual;
}

/** True if the op list ever enables priority-screen drawing. */
export function hasPriorityOps(ops: readonly Op[]): boolean {
  return ops.some((op) => op.kind === 'priority');
}

/**
 * Bytes a line op would take as its AGI opcode (falls back to F6 when relative steps don't fit F7).
 * Note: in AGI F7 relative lines, dx = -7 encodes as 0xF0..0xFF which collides with opcodes, so dx ∈ [-6, 7] and dy ∈ [-7, 7].
 */
function lineBytes(points: number[], style: LineStyle | undefined): number {
  const n = points.length / 2;
  if (style === 'rel') {
    let fits = true;
    for (let i = 2; i < points.length; i += 2) {
      const dx = points[i] - points[i - 2];
      const dy = points[i + 1] - points[i - 1];
      if (dx < -6 || dx > 7 || dy < -7 || dy > 7) fits = false;
    }
    if (fits) return 1 + 2 + (n - 1);
  }
  if (style === 'xcorner' || style === 'ycorner') return 1 + 2 + (n - 1);
  return 1 + points.length;
}

/** Rough size of the op list as AGI PICTURE bytes (remap has no AGI equivalent and counts 0). */
export function estimateAgiBytes(ops: readonly Op[]): number {
  let bytes = 1; // 0xFF terminator
  let splatter = false;
  for (const op of ops) {
    switch (op.kind) {
      case 'color':
      case 'priority':
        bytes += 2;
        break;
      case 'pen':
        splatter = op.splatter;
        bytes += 2;
        break;
      case 'nocolor':
      case 'nopriority':
        bytes += 1;
        break;
      case 'line':
        bytes += lineBytes(op.points, op.style);
        break;
      case 'fill':
        bytes += 1 + op.points.length;
        break;
      case 'plot':
        bytes += 1 + op.points.length + (splatter ? op.points.length / 2 : 0);
        break;
      case 'remap':
        break;
    }
  }
  return bytes;
}
