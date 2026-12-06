import { encodeAgiPicture, type EncodeResult } from '../engine/agi-binary.ts';
import { Framebuffer, PIC_HEIGHT, PIC_WIDTH } from '../engine/framebuffer.ts';
import type { Op } from '../engine/ops.ts';
import { EGA_PALETTE, type RgbPalette } from '../engine/palette.ts';
import { Playback } from '../engine/playback.ts';
import { encodeAgiSound, type SceneMusic } from '../engine/sound.ts';
import { encodeAgiView, type SpriteView } from '../engine/view.ts';
import { buildStandaloneHtml, type StandaloneRoomInput } from './standalone.ts';

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/** Paint a 160×168 framebuffer onto a display-aspect canvas (2*scale × scale), optionally with CRT scanlines. */
function blitDisplayCanvas(
  fb: Framebuffer,
  dest: HTMLCanvasElement,
  scratch: HTMLCanvasElement,
  palette: RgbPalette,
  crt: boolean,
): void {
  const sctx = scratch.getContext('2d')!;
  const img = sctx.createImageData(PIC_WIDTH, PIC_HEIGHT);
  fb.toRGBA(img.data, palette);
  sctx.putImageData(img, 0, 0);

  const ctx = dest.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, dest.width, dest.height);
  ctx.drawImage(scratch, 0, 0, dest.width, dest.height);

  if (crt) {
    const scaleY = Math.max(2, Math.round(dest.height / PIC_HEIGHT));
    ctx.fillStyle = 'rgba(0, 0, 0, 0.28)';
    for (let y = scaleY - 1; y < dest.height; y += scaleY) {
      ctx.fillRect(0, y, dest.width, 1);
    }
  }
}

export async function downloadPng(
  fb: Framebuffer,
  filename: string,
  opts: { scale?: number; palette?: RgbPalette; crt?: boolean } = {},
): Promise<{ width: number; height: number }> {
  const scale = opts.scale ?? 3;
  const palette = opts.palette ?? EGA_PALETTE;
  const canvas = document.createElement('canvas');
  canvas.width = PIC_WIDTH * 2 * scale;
  canvas.height = PIC_HEIGHT * scale;
  const scratch = document.createElement('canvas');
  scratch.width = PIC_WIDTH;
  scratch.height = PIC_HEIGHT;

  blitDisplayCanvas(fb, canvas, scratch, palette, opts.crt ?? false);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG export failed'))), 'image/png');
  });
  triggerDownload(blob, filename);
  return { width: canvas.width, height: canvas.height };
}

export function downloadPicScript(source: string, filename: string): number {
  const blob = new Blob([source], { type: 'text/plain;charset=utf-8' });
  triggerDownload(blob, filename);
  return blob.size;
}

export function downloadAgiBinary(ops: readonly Op[], filename: string): EncodeResult {
  const encoded = encodeAgiPicture(ops);
  const blob = new Blob([encoded.bytes as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' });
  triggerDownload(blob, filename);
  return encoded;
}

export function downloadAgiView(view: SpriteView, filename: string): number {
  const bytes = encodeAgiView(view);
  const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' });
  triggerDownload(blob, filename);
  return bytes.length;
}

export function downloadAgiSound(music: SceneMusic, filename: string): number {
  const bytes = encodeAgiSound(music);
  const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' });
  triggerDownload(blob, filename);
  return bytes.length;
}

export function downloadStandaloneHtml(rooms: readonly StandaloneRoomInput[], startRoomId: string, filename: string): number {
  const html = buildStandaloneHtml(rooms, startRoomId);
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  triggerDownload(blob, filename);
  return blob.size;
}

function pickWebmMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  for (const mime of ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return undefined;
}

/**
 * Record an animated stroke-by-stroke WebM replay of `ops` directly in the browser.
 * Targets ~4-5 seconds of playback plus a brief hold on the completed frame.
 */
export async function recordReplayWebm(
  ops: readonly Op[],
  filename: string,
  opts: { scale?: number; palette?: RgbPalette; showPriority?: boolean; crt?: boolean; onProgress?: (pct: number) => void } = {},
): Promise<{ byteLength: number; durationMs: number }> {
  const mime = pickWebmMime();
  if (!mime) throw new Error('WebM recording is not supported in this browser');
  const scale = opts.scale ?? 2;
  const palette = opts.palette ?? EGA_PALETTE;
  const showPriority = opts.showPriority ?? false;
  const crt = opts.crt ?? false;

  const canvas = document.createElement('canvas');
  canvas.width = PIC_WIDTH * 2 * scale;
  canvas.height = PIC_HEIGHT * scale;
  if (typeof canvas.captureStream !== 'function') throw new Error('Canvas stream capture is not supported in this browser');

  const scratch = document.createElement('canvas');
  scratch.width = PIC_WIDTH;
  scratch.height = PIC_HEIGHT;

  const play = new Playback(ops);
  const fps = 30;
  const targetFrames = 140; // ~4.6s for painting + 0.8s hold
  const opsPerFrame = Math.max(1, Math.ceil(ops.length / targetFrames));

  const stream = canvas.captureStream(fps);
  const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2_500_000 });
  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };

  const startedAt = performance.now();
  const done = new Promise<Blob>((resolve, reject) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: mime }));
    recorder.onerror = () => reject(new Error('WebM recording failed'));
  });

  // Paint initial blank frame before starting so the video starts cleanly
  blitDisplayCanvas(showPriority ? play.priorityFb : play.fb, canvas, scratch, showPriority ? EGA_PALETTE : palette, crt);
  recorder.start(100);

  await new Promise<void>((resolve) => {
    let holdFrames = 24;
    const tick = () => {
      if (!play.done) {
        for (let i = 0; i < opsPerFrame && !play.done; i++) play.step();
        blitDisplayCanvas(showPriority ? play.priorityFb : play.fb, canvas, scratch, showPriority ? EGA_PALETTE : palette, crt);
        opts.onProgress?.(Math.min(99, Math.round((play.position / Math.max(1, play.length)) * 100)));
        setTimeout(tick, Math.round(1000 / fps));
      } else if (holdFrames-- > 0) {
        blitDisplayCanvas(showPriority ? play.priorityFb : play.fb, canvas, scratch, showPriority ? EGA_PALETTE : palette, crt);
        setTimeout(tick, Math.round(1000 / fps));
      } else {
        opts.onProgress?.(100);
        resolve();
      }
    };
    tick();
  });

  recorder.stop();
  for (const track of stream.getTracks()) track.stop();
  const blob = await done;
  triggerDownload(blob, filename);
  return { byteLength: blob.size, durationMs: Math.round(performance.now() - startedAt) };
}
