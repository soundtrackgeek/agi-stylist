import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { encodeAgiSound, midiToHz, parseMmlTrack } from '../../src/engine/sound.ts';
import { compile, parse, PicError } from '../../src/lang/index.ts';

const stdlib = parse(readFileSync('app/src/lang/stdlib.pic', 'utf8'), 'stdlib.pic');

describe('Tandy 3-voice MML parser and Sierra AGI SOUND binary encoder', () => {
  it('parses MML notes, sharps, flats, octaves, dotted lengths, rests, and volumes', () => {
    const notes = parseMmlTrack('O4 L4 A A# B- > C8. R8 < V8 G2', 120);
    expect(notes).toHaveLength(6);
    expect(notes[0].freq).toBeCloseTo(440, 2); // A4
    expect(notes[1].freq).toBeCloseTo(midiToHz(70), 2); // A#4
    expect(notes[2].freq).toBeCloseTo(midiToHz(70), 2); // Bb4
    expect(notes[3].freq).toBeCloseTo(midiToHz(72), 2); // C5
    expect(notes[3].durationSec).toBeCloseTo(0.375, 4); // dotted 8th at 120 BPM
    expect(notes[4].freq).toBe(0); // rest
    expect(notes[4].volume).toBe(0);
    expect(notes[5].freq).toBeCloseTo(midiToHz(67), 2); // G4
    expect(notes[5].volume).toBe(8);
    expect(notes[5].durationSec).toBeCloseTo(1.0, 4);
  });

  it('encodes 3-voice music into valid Sierra AGI v2 SOUND binary structure', () => {
    const ags = encodeAgiSound({
      voices: ['O5 L4 C E G', 'O4 L4 E G > C', 'O3 L2 C G'],
      tempo: 120,
      loop: true,
    });
    expect(ags.length).toBeGreaterThan(8);
    // Read 4 little-endian channel offsets from 8-byte header
    const offsets = [0, 1, 2, 3].map((v) => ags[v * 2] | (ags[v * 2 + 1] << 8));
    expect(offsets[0]).toBe(8);
    expect(offsets[1]).toBeGreaterThan(offsets[0]);
    expect(offsets[2]).toBeGreaterThan(offsets[1]);
    expect(offsets[3]).toBeGreaterThan(offsets[2]);
    // Voice 0 has 3 notes * 5 bytes + 2-byte 0xFFFF terminator = 17 bytes
    expect(offsets[1] - offsets[0]).toBe(17);
    expect(ags[offsets[1] - 2]).toBe(0xff);
    expect(ags[offsets[1] - 1]).toBe(0xff);
    // Channel 3 (noise, empty) ends immediately with 0xFF 0xFF
    expect(ags[offsets[3]]).toBe(0xff);
    expect(ags[offsets[3] + 1]).toBe(0xff);
    expect(offsets[3] + 2).toBe(ags.length);
  });

  it('compiles PicScript music declarations and catches invalid MML with PicError', () => {
    const r = compile('music "O4 C D E", "O3 G A B", tempo: 130, loop: false, title: "Test"', { file: 'tune.pic' });
    expect(r.music).toEqual({
      voices: ['O4 C D E', 'O3 G A B'],
      tempo: 130,
      loop: false,
      title: 'Test',
    });

    expect(() => compile('music "O4 Z9"', { file: 'bad-mml.pic' })).toThrow(PicError);
    expect(() => compile('music "O4 C", tempo: 999', { file: 'bad-tempo.pic' })).toThrow(PicError);
  });

  it('verifies all 4 quest scenes have synced 3-voice Tandy themes across variants and flags', () => {
    const checkScene = (path: string, variant?: string, flags?: string[]) => {
      const r = compile(readFileSync(path, 'utf8'), { file: path, prelude: stdlib, variant, flags });
      expect(r.music, `${path} [${variant ?? 'default'}] should declare music`).toBeDefined();
      expect(r.music!.voices).toHaveLength(3);
      // Every voice should have identical total measure length so 3-voice loops stay in tight sync!
      const durations = r.music!.voices.map((v) =>
        parseMmlTrack(v, r.music!.tempo).reduce((sum, n) => sum + n.durationSec, 0),
      );
      expect(durations[0]).toBeGreaterThan(1);
      expect(durations[1]).toBeCloseTo(durations[0], 3);
      expect(durations[2]).toBeCloseTo(durations[0], 3);
      expect(encodeAgiSound(r.music!).length).toBeGreaterThan(40);
      return r.music!;
    };

    const dayForest = checkScene('scenes/custom/forest-clearing.pic', 'day');
    const nightForest = checkScene('scenes/custom/forest-clearing.pic', 'night');
    expect(nightForest.title).not.toBe(dayForest.title);

    checkScene('scenes/custom/torchlit-keep.pic', 'lit');

    const vaultNormal = checkScene('scenes/custom/crystal-vault.pic', 'glow');
    const vaultVictory = checkScene('scenes/custom/crystal-vault.pic', 'glow', ['taken:golden-crown']);
    expect(vaultVictory.title).not.toBe(vaultNormal.title);

    const bridgeNormal = checkScene('scenes/custom/starship-bridge.pic', 'normal');
    const bridgeAlert = checkScene('scenes/custom/starship-bridge.pic', 'alert');
    const bridgeWarp = checkScene('scenes/custom/starship-bridge.pic', 'normal', ['warp-ready']);
    expect(bridgeAlert.title).not.toBe(bridgeNormal.title);
    expect(bridgeWarp.title).not.toBe(bridgeNormal.title);
  });
});
