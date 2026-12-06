// Tandy 1000 / IBM PCjr 3-voice (SN76496) & IBM PC Speaker retro audio engine,
// MML parser, classic Sierra AGI SFX presets, and Sierra AGI v2 SOUND binary encoder.

export type AudioHardwareMode = 'tandy' | 'pcspeaker';

export type SfxKind = 'score' | 'pickup' | 'unlock' | 'bump' | 'step' | 'talk' | 'transition' | 'warp';

export interface MmlNote {
  /** Frequency in Hz (0 = rest). */
  freq: number;
  /** Duration in seconds at the track's tempo. */
  durationSec: number;
  /** Duration in authentic 60 Hz AGI sound ticks. */
  ticks: number;
  /** Volume 0..15 (15 = loudest). */
  volume: number;
}

export interface SceneMusic {
  /** 1 to 3 Tandy SN76496 square-wave MML voices (0 = lead, 1 = harmony, 2 = bass). */
  voices: string[];
  tempo: number;
  loop: boolean;
  title?: string;
}

const NOTE_SEMITONE: Record<string, number> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

/** Convert MIDI note number (A4 = 69) to frequency in Hz. */
export function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Parse a compact MML (Music Macro Language) voice string into timed note events.
 * Supports:
 * - Notes `A`-`G` with optional `#`/`+` or `-`/`b`, optional length (`1`..`64`), optional `.` (dotted)
 * - Rests `R` or `P` with optional length & `.`
 * - Octave `O1`..`O7`, `<` (down), `>` (up)
 * - Default length `L1`..`L64` (default `L4`)
 * - Tempo `T40`..`T300` (default `defaultTempo`)
 * - Volume `V0`..`V15` (default `12`)
 */
export function parseMmlTrack(mml: string, defaultTempo = 120): MmlNote[] {
  const s = mml.toUpperCase();
  const out: MmlNote[] = [];
  let i = 0;
  let octave = 4;
  let defaultLen = 4;
  let tempo = Math.max(40, Math.min(300, Math.round(defaultTempo)));
  let volume = 12;

  const readInt = (): number | undefined => {
    const start = i;
    while (i < s.length && s[i] >= '0' && s[i] <= '9') i++;
    return i > start ? Number(s.slice(start, i)) : undefined;
  };

  while (i < s.length) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '|' || ch === ',') {
      i++;
      continue;
    }
    if (ch === '>') {
      octave = Math.min(7, octave + 1);
      i++;
      continue;
    }
    if (ch === '<') {
      octave = Math.max(1, octave - 1);
      i++;
      continue;
    }
    if (ch === 'O') {
      i++;
      const n = readInt();
      if (n === undefined || n < 1 || n > 7) throw new Error(`Invalid MML octave near "${s.slice(Math.max(0, i - 1), i + 4)}"`);
      octave = n;
      continue;
    }
    if (ch === 'L') {
      i++;
      const n = readInt();
      if (n === undefined || n < 1 || n > 64) throw new Error(`Invalid MML length near "${s.slice(Math.max(0, i - 1), i + 4)}"`);
      defaultLen = n;
      continue;
    }
    if (ch === 'T') {
      i++;
      const n = readInt();
      if (n === undefined || n < 40 || n > 300) throw new Error(`Invalid MML tempo near "${s.slice(Math.max(0, i - 1), i + 4)}"`);
      tempo = n;
      continue;
    }
    if (ch === 'V') {
      i++;
      const n = readInt();
      if (n === undefined || n < 0 || n > 15) throw new Error(`Invalid MML volume near "${s.slice(Math.max(0, i - 1), i + 4)}"`);
      volume = n;
      continue;
    }
    if (ch === 'R' || ch === 'P' || ch in NOTE_SEMITONE) {
      i++;
      let semi = ch in NOTE_SEMITONE ? NOTE_SEMITONE[ch] : -1;
      if (semi >= 0 && i < s.length) {
        if (s[i] === '#' || s[i] === '+') {
          semi += 1;
          i++;
        } else if (s[i] === '-' || (s[i] === 'B' && !(s[i + 1] >= '0' && s[i + 1] <= '9') && s[i] !== ch)) {
          // Only treat '-' as flat unconditionally to avoid ambiguity with note B
          if (s[i] === '-') {
            semi -= 1;
            i++;
          }
        }
      }
      const len = readInt() ?? defaultLen;
      if (len < 1 || len > 64) throw new Error(`Invalid MML note length ${len}`);
      let dotted = false;
      if (s[i] === '.') {
        dotted = true;
        i++;
      }
      const wholeSec = (60 / tempo) * 4;
      const durationSec = (wholeSec / len) * (dotted ? 1.5 : 1);
      const ticks = Math.max(1, Math.round(durationSec * 60));
      const freq = semi >= 0 ? midiToHz((octave + 1) * 12 + semi) : 0;
      out.push({ freq, durationSec, ticks, volume: semi >= 0 ? volume : 0 });
      continue;
    }
    throw new Error(`Unexpected MML token '${ch}' at position ${i}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Authentic Sierra AGI v2 SOUND binary resource encoder (Tandy SN76496 format)

/**
 * Encode a `SceneMusic` (up to 3 square-wave voices) into a genuine Sierra AGI v2 SOUND binary resource.
 * Format (per AGI Specs / ScummVM / AGI Studio):
 * - 8-byte header: 4 little-endian uint16 offsets for voices 0, 1, 2 (tone) and 3 (noise).
 * - Each voice is a sequence of 5-byte notes: `[durLo, durHi, freq1, freq2, atten]`, terminated by `0xFF 0xFF`.
 * - SN76496 frequency divider: `div = round(111860 / freq)` (clamped to 1..1023).
 */
export function encodeAgiSound(music: SceneMusic): Uint8Array {
  const voiceBlobs: Uint8Array[] = [];
  for (let v = 0; v < 4; v++) {
    const mml = v < 3 ? music.voices[v] : undefined;
    const notes = mml ? parseMmlTrack(mml, music.tempo) : [];
    const bytes: number[] = [];
    for (const note of notes) {
      let rem = Math.max(1, note.ticks);
      while (rem > 0) {
        const dur = Math.min(0x7fff, rem);
        rem -= dur;
        const durLo = dur & 0xff;
        const durHi = (dur >> 8) & 0xff;
        if (note.freq <= 0 || note.volume <= 0) {
          // Rest: attenuation 0x0F (silent)
          bytes.push(durLo, durHi, 0x00, 0x00, 0x9f | (v << 5));
        } else {
          const div = Math.max(1, Math.min(1023, Math.round(111860 / note.freq)));
          const freq1 = (div >> 4) & 0x3f;
          const freq2 = 0x80 | (v << 5) | (div & 0x0f);
          const atten = 0x90 | (v << 5) | ((15 - Math.max(0, Math.min(15, note.volume))) & 0x0f);
          bytes.push(durLo, durHi, freq1, freq2, atten);
        }
      }
    }
    bytes.push(0xff, 0xff); // end of channel
    voiceBlobs.push(Uint8Array.from(bytes));
  }

  let total = 8;
  for (const b of voiceBlobs) total += b.length;
  const out = new Uint8Array(total);
  let cursor = 8;
  for (let v = 0; v < 4; v++) {
    out[v * 2] = cursor & 0xff;
    out[v * 2 + 1] = (cursor >> 8) & 0xff;
    out.set(voiceBlobs[v], cursor);
    cursor += voiceBlobs[v].length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Classic Sierra AGI SFX presets & Web Audio Tandy 3-Voice / PC Speaker Synth

interface SfxTone {
  freq: number;
  start: number;
  dur: number;
  gain: number;
  wave?: OscillatorType;
}

const SFX_PRESETS: Record<SfxKind, readonly SfxTone[]> = {
  score: [
    { freq: 523.25, start: 0.0, dur: 0.09, gain: 0.06 },
    { freq: 659.25, start: 0.08, dur: 0.09, gain: 0.06 },
    { freq: 783.99, start: 0.16, dur: 0.09, gain: 0.06 },
    { freq: 1046.5, start: 0.24, dur: 0.22, gain: 0.07 },
    // Tandy harmony voice
    { freq: 329.63, start: 0.0, dur: 0.09, gain: 0.035 },
    { freq: 392.0, start: 0.08, dur: 0.09, gain: 0.035 },
    { freq: 523.25, start: 0.16, dur: 0.09, gain: 0.035 },
    { freq: 659.25, start: 0.24, dur: 0.22, gain: 0.04 },
  ],
  pickup: [
    { freq: 783.99, start: 0.0, dur: 0.07, gain: 0.06 },
    { freq: 1046.5, start: 0.07, dur: 0.13, gain: 0.06 },
  ],
  unlock: [
    { freq: 164.81, start: 0.0, dur: 0.07, gain: 0.07 },
    { freq: 220.0, start: 0.07, dur: 0.07, gain: 0.06 },
    { freq: 392.0, start: 0.15, dur: 0.09, gain: 0.06 },
    { freq: 493.88, start: 0.23, dur: 0.09, gain: 0.06 },
    { freq: 659.25, start: 0.31, dur: 0.22, gain: 0.065 },
  ],
  bump: [
    { freq: 120, start: 0.0, dur: 0.05, gain: 0.06 },
    { freq: 86, start: 0.045, dur: 0.06, gain: 0.05 },
  ],
  step: [{ freq: 190, start: 0.0, dur: 0.022, gain: 0.018 }],
  talk: [
    { freq: 440, start: 0.0, dur: 0.045, gain: 0.045 },
    { freq: 554.37, start: 0.05, dur: 0.055, gain: 0.045 },
  ],
  transition: [
    { freq: 261.63, start: 0.0, dur: 0.055, gain: 0.045 },
    { freq: 392.0, start: 0.055, dur: 0.055, gain: 0.045 },
    { freq: 523.25, start: 0.11, dur: 0.09, gain: 0.05 },
  ],
  warp: [
    { freq: 220.0, start: 0.0, dur: 0.08, gain: 0.05 },
    { freq: 329.63, start: 0.07, dur: 0.08, gain: 0.055 },
    { freq: 440.0, start: 0.14, dur: 0.08, gain: 0.06 },
    { freq: 659.25, start: 0.21, dur: 0.08, gain: 0.06 },
    { freq: 880.0, start: 0.28, dur: 0.1, gain: 0.065 },
    { freq: 1318.5, start: 0.37, dur: 0.26, gain: 0.07 },
  ],
};

interface ScheduledVoice {
  notes: MmlNote[];
  idx: number;
  nextTime: number;
  gainScale: number;
}

/**
 * Web Audio Tandy 3-voice / IBM PC Speaker synthesizer and background music sequencer.
 * Safe in headless/restricted browsers (gracefully no-ops if Web Audio is unavailable).
 */
export class TandySynth {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private timer: number | undefined;
  private activeOscs = new Set<OscillatorNode>();
  private voices: ScheduledVoice[] = [];
  private currentMusic: SceneMusic | null = null;
  private _enabled = false;
  private _mode: AudioHardwareMode = 'tandy';
  private lastBumpMs = 0;

  get enabled(): boolean {
    return this._enabled;
  }

  get mode(): AudioHardwareMode {
    return this._mode;
  }

  set mode(m: AudioHardwareMode) {
    if (this._mode === m) return;
    this._mode = m;
    if (this._enabled && this.currentMusic) {
      this.startSequencer(this.currentMusic);
    }
  }

  private ensureContext(): AudioContext | null {
    try {
      const Ctx =
        typeof window !== 'undefined'
          ? window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
          : undefined;
      if (!Ctx) return null;
      if (!this.ctx) {
        this.ctx = new Ctx();
        this.master = this.ctx.createGain();
        this.master.gain.value = 0.65;
        this.master.connect(this.ctx.destination);
      }
      if (this.ctx.state === 'suspended') void this.ctx.resume();
      return this.ctx;
    } catch {
      return null;
    }
  }

  setEnabled(on: boolean): void {
    this._enabled = on;
    if (!on) {
      this.stopSequencer();
      return;
    }
    this.ensureContext();
    if (this.currentMusic) this.startSequencer(this.currentMusic);
  }

  setMusic(music: SceneMusic | null): void {
    const same =
      music &&
      this.currentMusic &&
      music.tempo === this.currentMusic.tempo &&
      music.loop === this.currentMusic.loop &&
      music.voices.length === this.currentMusic.voices.length &&
      music.voices.every((v, i) => v === this.currentMusic!.voices[i]);
    if (same) return;
    this.currentMusic = music;
    if (!music || !this._enabled) {
      this.stopSequencer();
      return;
    }
    this.startSequencer(music);
  }

  stopSequencer(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    for (const osc of this.activeOscs) {
      try {
        osc.stop();
        osc.disconnect();
      } catch {
        // already stopped
      }
    }
    this.activeOscs.clear();
    this.voices = [];
  }

  private startSequencer(music: SceneMusic): void {
    this.stopSequencer();
    const ctx = this.ensureContext();
    if (!ctx) return;

    const voiceCount = this._mode === 'pcspeaker' ? 1 : Math.min(3, music.voices.length);
    const scales = [0.055, 0.036, 0.042];
    const startAt = ctx.currentTime + 0.04;
    this.voices = [];
    for (let v = 0; v < voiceCount; v++) {
      try {
        const notes = parseMmlTrack(music.voices[v], music.tempo);
        if (notes.length > 0) {
          this.voices.push({ notes, idx: 0, nextTime: startAt, gainScale: scales[v] ?? 0.035 });
        }
      } catch {
        // skip invalid voice
      }
    }
    if (!this.voices.length) return;

    const pump = () => {
      if (!this._enabled || !this.ctx || !this.master) return;
      const horizon = this.ctx.currentTime + 0.25;
      let anyLeft = false;
      for (const v of this.voices) {
        while (v.idx < v.notes.length && v.nextTime < horizon) {
          const note = v.notes[v.idx++];
          if (note.freq > 0 && note.volume > 0) {
            this.scheduleTone(note.freq, v.nextTime, Math.max(0.02, note.durationSec * 0.88), v.gainScale * (note.volume / 15));
          }
          v.nextTime += note.durationSec;
          if (v.idx >= v.notes.length && music.loop) {
            v.idx = 0;
          }
        }
        if (v.idx < v.notes.length) anyLeft = true;
      }
      if (!anyLeft && !music.loop) this.stopSequencer();
    };

    pump();
    this.timer = window.setInterval(pump, 60);
  }

  private scheduleTone(freq: number, start: number, dur: number, peakGain: number, wave: OscillatorType = 'square'): void {
    if (!this.ctx || !this.master) return;
    try {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = wave;
      osc.frequency.setValueAtTime(freq, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(peakGain, start + 0.006);
      gain.gain.setValueAtTime(peakGain * 0.85, start + Math.max(0.01, dur - 0.015));
      gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
      osc.connect(gain);
      gain.connect(this.master);
      this.activeOscs.add(osc);
      osc.onended = () => {
        this.activeOscs.delete(osc);
        osc.disconnect();
        gain.disconnect();
      };
      osc.start(start);
      osc.stop(start + dur + 0.01);
    } catch {
      // ignore audio scheduling errors in restricted contexts
    }
  }

  playSfx(kind: SfxKind): void {
    if (!this._enabled) return;
    if (kind === 'bump') {
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (nowMs - this.lastBumpMs < 240) return;
      this.lastBumpMs = nowMs;
    }
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime + 0.005;
    const tones = SFX_PRESETS[kind];
    // In PC Speaker mode, play only the lead notes of multi-voice chimes
    const limit = this._mode === 'pcspeaker' && kind === 'score' ? 4 : tones.length;
    for (let i = 0; i < limit; i++) {
      const t = tones[i];
      this.scheduleTone(t.freq, now + t.start, t.dur, t.gain, t.wave ?? 'square');
    }
  }
}
