import { PIC_HEIGHT, PIC_WIDTH } from '../engine/framebuffer.ts';
import { COLOR_NAMES } from '../engine/palette.ts';

export interface PicPoint {
  x: number;
  y: number;
}

export type SnippetKind = 'line' | 'polygon' | 'rect' | 'fill' | 'plot' | 'hotspot' | 'exit' | 'item' | 'barrier' | 'water';

/** Map client pointer coordinates over a stage bounding rect into AGI picture pixels (0-159, 0-167). */
export function clientToPicCoord(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
): PicPoint | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  const rx = (clientX - rect.left) / rect.width;
  const ry = (clientY - rect.top) / rect.height;
  if (rx < 0 || ry < 0 || rx > 1 || ry > 1) return null;
  return {
    x: Math.max(0, Math.min(PIC_WIDTH - 1, Math.floor(rx * PIC_WIDTH))),
    y: Math.max(0, Math.min(PIC_HEIGHT - 1, Math.floor(ry * PIC_HEIGHT))),
  };
}

/** Measure delta and inclusive pixel dimensions between two AGI points. */
export function measureSpan(a: PicPoint, b: PicPoint): { dx: number; dy: number; w: number; h: number } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return { dx, dy, w: Math.abs(dx) + 1, h: Math.abs(dy) + 1 };
}

function boundsOf(points: readonly PicPoint[]): { x1: number; y1: number; x2: number; y2: number } {
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const p of points) {
    if (p.x < x1) x1 = p.x;
    if (p.y < y1) y1 = p.y;
    if (p.x > x2) x2 = p.x;
    if (p.y > y2) y2 = p.y;
  }
  return { x1, y1, x2, y2 };
}

/** Build a ready-to-paste PicScript command from picked AGI points. */
export function formatSnippet(kind: SnippetKind, points: readonly PicPoint[]): string {
  if (!points.length) return '';
  if (kind === 'rect') {
    if (points.length < 2) return '';
    const { x1, y1, x2, y2 } = boundsOf(points);
    return `rect ${x1}, ${y1}, ${x2}, ${y2}`;
  }
  if (kind === 'hotspot') {
    if (points.length < 2) return '';
    const { x1, y1, x2, y2 } = boundsOf(points);
    return `hotspot ${x1}, ${y1}, ${x2}, ${y2}, "Object", "You inspect it closely."`;
  }
  if (kind === 'exit') {
    if (points.length < 2) return '';
    const { x1, y1, x2, y2 } = boundsOf(points);
    const sx = Math.round((x1 + x2) / 2);
    const sy = Math.min(PIC_HEIGHT - 4, y2 + 4);
    return `exit ${x1}, ${y1}, ${x2}, ${y2}, "custom/target-room", ${sx}, ${sy}, "up"`;
  }
  if (kind === 'item') {
    const p = points[points.length - 1];
    return `item "new-item", ${p.x}, ${p.y}, "Shiny Item", "Something glints on the ground.", "You pick it up!", c: yellow, points: 5`;
  }
  if (kind === 'barrier') {
    if (points.length < 2) return '';
    const pairs = points.map((p) => `${p.x},${p.y}`).join('  ');
    return `nocolor\npriority 0\nline ${pairs}\nnopriority`;
  }
  if (kind === 'water') {
    if (points.length < 2) return '';
    const { x1, y1, x2, y2 } = boundsOf(points);
    return `nocolor\npriority 3\nrect ${x1}, ${y1}, ${x2}, ${y2}\nnopriority`;
  }
  if (kind === 'polygon') {
    if (points.length < 3) return '';
    return `polygon ${points.map((p) => `${p.x},${p.y}`).join(', ')}`;
  }
  const pairs = points.map((p) => `${p.x},${p.y}`).join('  ');
  return `${kind} ${pairs}`;
}

/** Human-readable status readout for a hovered pixel (and live ruler delta from the last pinned point). */
export function formatHoverReadout(pt: PicPoint, colorIdx: number, priIdx: number, anchor?: PicPoint): string {
  const cname = COLOR_NAMES[colorIdx] ?? String(colorIdx);
  let text = `(${pt.x}, ${pt.y}) · ${cname} #${colorIdx} · pri ${priIdx}`;
  if (anchor) {
    const s = measureSpan(anchor, pt);
    const sx = s.dx >= 0 ? `+${s.dx}` : `${s.dx}`;
    const sy = s.dy >= 0 ? `+${s.dy}` : `${s.dy}`;
    text += ` · Δ(${sx},${sy}) ${s.w}×${s.h}`;
  }
  return text;
}

export interface OverlayState {
  hover: PicPoint | null;
  points: readonly PicPoint[];
  /** Active click-and-drag box selection preview (if dragging). */
  dragBox?: { start: PicPoint; end: PicPoint } | null;
}

/**
 * Render a 10-pixel AGI coordinate grid, live crosshair/ruler, and pinned point markers
 * onto a transparent overlay canvas sized to an integer multiple of 320×168 (e.g. 640×336).
 */
export function drawPickerOverlay(canvas: HTMLCanvasElement, state: OverlayState): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const W = canvas.width;
  const H = canvas.height;
  const sx = W / PIC_WIDTH;
  const sy = H / PIC_HEIGHT;
  ctx.clearRect(0, 0, W, H);

  // 10-pixel AGI grid
  ctx.save();
  ctx.lineWidth = 1;
  for (let x = 10; x < PIC_WIDTH; x += 10) {
    const px = Math.round(x * sx) + 0.5;
    ctx.strokeStyle = x % 20 === 0 ? 'rgba(255, 85, 255, 0.35)' : 'rgba(255, 85, 255, 0.18)';
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, H);
    ctx.stroke();
  }
  for (let y = 10; y < PIC_HEIGHT; y += 10) {
    const py = Math.round(y * sy) + 0.5;
    ctx.strokeStyle = y % 20 === 0 ? 'rgba(255, 85, 255, 0.35)' : 'rgba(255, 85, 255, 0.18)';
    ctx.beginPath();
    ctx.moveTo(0, py);
    ctx.lineTo(W, py);
    ctx.stroke();
  }

  // Ruler tick labels every 20 AGI pixels
  ctx.font = 'bold 10px monospace';
  ctx.textBaseline = 'top';
  for (let x = 20; x < PIC_WIDTH; x += 20) {
    const px = Math.round(x * sx) + 2;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
    ctx.fillRect(px - 1, 1, 20, 11);
    ctx.fillStyle = '#ffff55';
    ctx.fillText(String(x), px, 2);
  }
  for (let y = 20; y < PIC_HEIGHT; y += 20) {
    const py = Math.round(y * sy) + 2;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
    ctx.fillRect(1, py - 1, 20, 11);
    ctx.fillStyle = '#ffff55';
    ctx.fillText(String(y), 2, py);
  }

  // Connected pinned polyline + point markers
  const pts = state.points;
  if (pts.length >= 2) {
    ctx.strokeStyle = '#ffff55';
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) {
      const cx = (pts[i].x + 0.5) * sx;
      const cy = (pts[i].y + 0.5) * sy;
      if (i === 0) ctx.moveTo(cx, cy);
      else ctx.lineTo(cx, cy);
    }
    ctx.stroke();
  }

  // Live dashed ruler from last pinned point to hovered pixel
  if (state.hover && pts.length >= 1) {
    const last = pts[pts.length - 1];
    ctx.save();
    ctx.strokeStyle = '#55ffff';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo((last.x + 0.5) * sx, (last.y + 0.5) * sy);
    ctx.lineTo((state.hover.x + 0.5) * sx, (state.hover.y + 0.5) * sy);
    ctx.stroke();
    ctx.restore();
  }

  // Live drag-to-box region preview
  if (state.dragBox) {
    const b = boundsOf([state.dragBox.start, state.dragBox.end]);
    const bx = b.x1 * sx;
    const by = b.y1 * sy;
    const bw = (b.x2 - b.x1 + 1) * sx;
    const bh = (b.y2 - b.y1 + 1) * sy;
    ctx.save();
    ctx.fillStyle = 'rgba(85, 255, 255, 0.16)';
    ctx.fillRect(bx, by, bw, bh);
    ctx.strokeStyle = '#55ffff';
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 3]);
    ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
    ctx.restore();
  }

  // Draw pinned dots + indices
  for (let i = 0; i < pts.length; i++) {
    const cx = (pts[i].x + 0.5) * sx;
    const cy = (pts[i].y + 0.5) * sy;
    ctx.fillStyle = '#000000';
    ctx.fillRect(cx - 4, cy - 4, 8, 8);
    ctx.fillStyle = '#ffff55';
    ctx.fillRect(cx - 3, cy - 3, 6, 6);
  }

  // Hovered pixel crosshair + highlight cell
  if (state.hover) {
    const hx = state.hover.x * sx;
    const hy = state.hover.y * sy;
    const cx = hx + sx / 2;
    const cy = hy + sy / 2;
    ctx.strokeStyle = 'rgba(85, 255, 255, 0.55)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(cx) + 0.5, 0);
    ctx.lineTo(Math.round(cx) + 0.5, H);
    ctx.moveTo(0, Math.round(cy) + 0.5);
    ctx.lineTo(W, Math.round(cy) + 0.5);
    ctx.stroke();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(hx + 0.5, hy + 0.5, sx - 1, sy - 1);
  }
  ctx.restore();
}
