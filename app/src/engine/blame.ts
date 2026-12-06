import { Painter } from './execute.ts';
import { PIC_HEIGHT, PIC_WIDTH } from './framebuffer.ts';
import type { Op } from './ops.ts';

export interface BlameMap {
  /** Index into `ops` of the last op that painted each visual pixel (-1 if never painted). */
  visualOp: Int32Array;
  /** Index into `ops` of the last op that painted each priority pixel (-1 if never painted). */
  priorityOp: Int32Array;
  /** Index into `ops` of the last `remap` op that recoloured each visual pixel (-1 if none). */
  remapOp: Int32Array;
}

export interface BlameInfo {
  x: number;
  y: number;
  screen: 'visual' | 'priority';
  opIndex: number;
  op: Op;
  line: number;
  col: number;
  file: string;
  remappedLine?: number;
}

/**
 * Build a per-pixel provenance map recording which PicScript op last painted every
 * visual and priority pixel (plus any subsequent `remap` that altered its colour).
 */
export function buildBlameMap(ops: readonly Op[]): BlameMap {
  const n = PIC_WIDTH * PIC_HEIGHT;
  const visualOp = new Int32Array(n).fill(-1);
  const priorityOp = new Int32Array(n).fill(-1);
  const remapOp = new Int32Array(n).fill(-1);

  const painter = new Painter();
  let cur = -1;
  painter.onWrite = (idx) => {
    visualOp[idx] = cur;
    remapOp[idx] = -1;
  };
  painter.onPriorityWrite = (idx) => {
    priorityOp[idx] = cur;
  };

  for (let i = 0; i < ops.length; i++) {
    cur = i;
    const op = ops[i];
    if (op.kind === 'remap') {
      const px = painter.fb.pixels;
      for (let p = 0; p < n; p++) {
        const before = px[p];
        const after = op.map[before];
        if (after !== before) {
          px[p] = after;
          remapOp[p] = i;
        }
      }
    } else {
      painter.apply(op);
    }
  }

  return { visualOp, priorityOp, remapOp };
}

/** Look up which PicScript op and source line last painted `(x, y)` on `screen`. */
export function blamePixel(
  map: BlameMap,
  ops: readonly Op[],
  x: number,
  y: number,
  screen: 'visual' | 'priority' = 'visual',
): BlameInfo | null {
  if (x < 0 || y < 0 || x >= PIC_WIDTH || y >= PIC_HEIGHT) return null;
  const idx = y * PIC_WIDTH + x;
  const opIndex = screen === 'priority' ? map.priorityOp[idx] : map.visualOp[idx];
  if (opIndex < 0 || opIndex >= ops.length) return null;
  const op = ops[opIndex];
  const src = op.src;
  const remapIdx = screen === 'visual' ? map.remapOp[idx] : -1;
  const remappedLine = remapIdx >= 0 ? ops[remapIdx]?.src?.line : undefined;
  return {
    x,
    y,
    screen,
    opIndex,
    op,
    line: src?.line ?? -1,
    col: src?.col ?? 1,
    file: src?.file ?? '',
    remappedLine,
  };
}
