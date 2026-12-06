import type { Framebuffer } from './framebuffer.ts';
import { PRIORITY_EMPTY, WHITE } from './palette.ts';

function scanlineFill(
  fb: Framebuffer,
  matchColor: number,
  x: number,
  y: number,
  visit: (index: number) => void,
): number {
  if (!fb.inBounds(x, y) || fb.get(x, y) !== matchColor) return 0;
  const { width, height, pixels } = fb;
  const fillable = (px: number, py: number) => px >= 0 && py >= 0 && px < width && py < height && pixels[py * width + px] === matchColor;

  let painted = 0;
  const stack: number[] = [x, y];
  while (stack.length) {
    const py = stack.pop()!;
    const px = stack.pop()!;
    if (!fillable(px, py)) continue;
    let c = px - 1;
    while (fillable(c, py)) c--;
    let spanUp = true;
    let spanDown = true;
    for (c++; fillable(c, py); c++) {
      visit(py * width + c);
      painted++;
      if (fillable(c, py - 1)) {
        if (spanUp) {
          stack.push(c, py - 1);
          spanUp = false;
        }
      } else spanUp = true;
      if (fillable(c, py + 1)) {
        if (spanDown) {
          stack.push(c, py + 1);
          spanDown = false;
        }
      } else spanDown = true;
    }
  }
  return painted;
}

/**
 * AGI flood fill on the visual screen: starting at (x, y), replace the 4-connected
 * area of white pixels with `color`. Filling with white, or from a non-white seed,
 * does nothing - exactly as in AGI, where the canvas is white and fills only spread
 * into unpainted pixels. `onPaint` hears the index of every pixel it fills.
 */
export function agiFill(fb: Framebuffer, x: number, y: number, color: number, onPaint?: (index: number) => void): number {
  if (color === WHITE) return 0;
  const pixels = fb.pixels;
  return scanlineFill(fb, WHITE, x, y, (idx) => {
    pixels[idx] = color;
    onPaint?.(idx);
  });
}

/**
 * Full Sierra AGI dual-screen flood fill:
 * - Visual enabled (with or without priority): spreads into 4-connected WHITE pixels on
 *   the visual screen (no-op if visual colour is white). When priority is also enabled,
 *   writes `priorityColor` to the same pixels on the priority screen, stopping at visual
 *   boundaries rather than priority ones.
 * - Priority enabled alone (visual disabled): spreads into 4-connected PRIORITY_EMPTY (4)
 *   pixels on the priority screen (no-op if priority colour is 4).
 */
export function agiFillDual(
  visualFb: Framebuffer,
  priorityFb: Framebuffer,
  x: number,
  y: number,
  visualColor: number,
  priorityColor: number,
  visualEnabled: boolean,
  priorityEnabled: boolean,
  onVisualPaint?: (index: number) => void,
  onPriorityPaint?: (index: number) => void,
): number {
  if (!visualEnabled && !priorityEnabled) return 0;
  const vPixels = visualFb.pixels;
  const pPixels = priorityFb.pixels;
  if (visualEnabled) {
    if (visualColor === WHITE) return 0;
    return scanlineFill(visualFb, WHITE, x, y, (idx) => {
      vPixels[idx] = visualColor;
      onVisualPaint?.(idx);
      if (priorityEnabled) {
        pPixels[idx] = priorityColor;
        onPriorityPaint?.(idx);
      }
    });
  }
  if (priorityColor === PRIORITY_EMPTY) return 0;
  return scanlineFill(priorityFb, PRIORITY_EMPTY, x, y, (idx) => {
    pPixels[idx] = priorityColor;
    onPriorityPaint?.(idx);
  });
}
