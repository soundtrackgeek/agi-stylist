import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compositeActors, createGameState, findNpcAt, npcPoseAt, runParserCommand } from '../../src/engine/adventure.ts';
import { createEgo } from '../../src/engine/ego.ts';
import { executeScreens } from '../../src/engine/execute.ts';
import { Framebuffer, PIC_HEIGHT, PIC_WIDTH } from '../../src/engine/framebuffer.ts';
import { BUILTIN_VIEW_IDS, BUILTIN_VIEWS, decodeAgiView, encodeAgiView, parseAsciiCel } from '../../src/engine/view.ts';
import { compile, parse, PicError } from '../../src/lang/index.ts';

const stdlib = parse(readFileSync('app/src/lang/stdlib.pic', 'utf8'), 'stdlib.pic');

describe('Sierra AGI VIEW sprite system', () => {
  it('round-trips every built-in archetype pixel-for-pixel through AGI v2 VIEW binary format', () => {
    expect(BUILTIN_VIEW_IDS).toEqual(['knight', 'astronaut', 'wizard', 'guard', 'droid', 'cat']);
    for (const id of BUILTIN_VIEW_IDS) {
      const view = BUILTIN_VIEWS[id];
      expect(view.loops).toHaveLength(4);
      const bytes = encodeAgiView(view);
      expect(bytes.length).toBeGreaterThan(20);
      const decoded = decodeAgiView(bytes, id);
      expect(decoded.description).toBe(view.description);
      expect(decoded.loops).toHaveLength(view.loops.length);
      for (let l = 0; l < view.loops.length; l++) {
        expect(decoded.loops[l].cels).toHaveLength(view.loops[l].cels.length);
        for (let c = 0; c < view.loops[l].cels.length; c++) {
          const orig = view.loops[l].cels[c];
          const dec = decoded.loops[l].cels[c];
          expect(dec.width).toBe(orig.width);
          expect(dec.height).toBe(orig.height);
          expect(dec.transparent).toBe(orig.transparent);
          expect(Buffer.from(dec.pixels).equals(Buffer.from(orig.pixels))).toBe(true);
        }
      }
    }
  });

  it('picks a non-colliding transparent key in parseAsciiCel', () => {
    const cel = parseAsciiCel(['.KR.', 'KWWK']);
    expect(cel.width).toBe(4);
    expect(cel.height).toBe(2);
    expect(cel.transparent).not.toBe(0);
    expect(cel.transparent).not.toBe(4);
    expect(cel.transparent).not.toBe(15);
    expect(cel.pixels[0]).toBe(cel.transparent);
    expect(cel.pixels[1]).toBe(0);
    expect(cel.pixels[2]).toBe(4);
  });

  it('compiles PicScript ego, custom sprite, and npc declarations and validates arguments', () => {
    const src = `
      scene "Sprite Room"
      ego "astronaut"
      sprite "orb", ["..YY..", ".YWWY.", "..YY.."], ["..cc..", ".cWWc.", "..cc.."], desc: "Glowing orb"
      npc "guide", "orb", 40, 120, "Glowing Guide", "A floating orb.", "Hello!", patrol_x: 80, patrol_y: 120, sets: "met", gives: "token", points: 3
    `;
    const r = compile(src, { file: 'sprite-room.pic' });
    expect(r.egoView).toBe('astronaut');
    expect(r.sprites).toHaveLength(1);
    expect(r.sprites[0].id).toBe('orb');
    expect(r.sprites[0].loops[0].cels).toHaveLength(2);
    expect(r.npcs).toHaveLength(1);
    expect(r.npcs[0]).toMatchObject({ id: 'guide', view: 'orb', patrolX: 80, patrolY: 120, points: 3 });

    // Round-trip custom PicScript sprite through AGI VIEW binary too
    const dec = decodeAgiView(encodeAgiView(r.sprites[0]), 'orb');
    expect(dec.description).toBe('Glowing orb');
    expect(dec.loops[0].cels[0].width).toBe(6);

    expect(() => compile('ego 123', { file: 'bad.pic' })).toThrow(PicError);
    expect(() => compile('sprite "x", "not-a-list"', { file: 'bad.pic' })).toThrow(PicError);
    expect(() => compile('npc "a", "droid", 10, 10, "A", "B", "C", dir: "north"', { file: 'bad.pic' })).toThrow(PicError);
  });

  it('supports patrolling NPCs, hit-testing, talk/look parser commands, and priority occlusion', () => {
    const bridgePath = 'scenes/custom/starship-bridge.pic';
    const r = compile(readFileSync(bridgePath, 'utf8'), { file: bridgePath, prelude: stdlib });
    expect(r.egoView).toBe('astronaut');
    expect(r.npcs.map((n) => n.id)).toEqual(['b33p']);

    const game = createGameState();
    const room = {
      title: r.title ?? 'Starship Bridge',
      hotspots: r.hotspots,
      exits: r.exits,
      items: r.items,
      actions: r.actions,
      npcs: r.npcs,
    };

    // Patrol moves B33P horizontally over time
    const p0 = npcPoseAt(r.npcs[0], 0);
    const p15 = npcPoseAt(r.npcs[0], 15);
    expect(p0.x).not.toBe(p15.x);

    // Hit-test finds B33P right at its rendered pose
    const hit = findNpcAt(r.npcs, game, 15, p15.x, p15.y - 4);
    expect(hit?.id).toBe('b33p');

    // Look & talk via parser
    const lookRes = runParserCommand('look droid', room, game);
    expect(lookRes.title).toBe('Service Droid B33P');
    expect(lookRes.message).toContain('maintenance droid');

    const talkRes = runParserCommand('talk to droid', room, game);
    expect(talkRes.scored).toBe(2);
    expect(talkRes.stateChanged).toBe(true);
    expect(talkRes.message).toContain('warp power is offline');
    expect(game.flags.has('met-droid')).toBe(true);

    // After warp-ready flag is set, B33P switches to after_dialogue
    game.flags.add('warp-ready');
    const talkAfter = runParserCommand('talk', room, game);
    expect(talkAfter.message).toContain('Warp drive online');
    expect(talkAfter.scored).toBeUndefined(); // points only awarded once

    // Depth-sorted compositing draws both Astronaut Ego and B33P onto the framebuffer
    const { visual, priority } = executeScreens(r.ops);
    const base = visual.toRGBA(new Uint8ClampedArray(PIC_WIDTH * PIC_HEIGHT * 4));
    const withActors = visual.toRGBA(new Uint8ClampedArray(PIC_WIDTH * PIC_HEIGHT * 4));
    const ego = createEgo(priority, 76, 154, r.egoView);
    compositeActors(withActors, priority, { ego, npcs: r.npcs, game, tick: 10 });
    expect(Buffer.from(withActors).equals(Buffer.from(base))).toBe(false);

    // Priority occlusion: wall at priority 15 fully hides an NPC standing at y = 100 (priority 9)
    const priFb = new Framebuffer();
    priFb.pixels.fill(15);
    const blank = new Uint8ClampedArray(PIC_WIDTH * PIC_HEIGHT * 4);
    const occluded = new Uint8ClampedArray(PIC_WIDTH * PIC_HEIGHT * 4);
    compositeActors(occluded, priFb, { ego: null, npcs: r.npcs, game, tick: 0 });
    expect(Buffer.from(occluded).equals(Buffer.from(blank))).toBe(true);
  });

  it('compiles custom inline wisp sprite in Crystal Vault and NPCs in Keep and Clearing', () => {
    for (const [id, expectedNpcs] of [
      ['custom/forest-clearing', ['eldrin']],
      ['custom/torchlit-keep', ['sir-aldric', 'barnaby']],
      ['custom/crystal-vault', ['vault-wisp']],
    ] as const) {
      const path = `scenes/${id}.pic`;
      const r = compile(readFileSync(path, 'utf8'), { file: path, prelude: stdlib });
      expect(r.egoView).toBe('knight');
      expect(r.npcs.map((n) => n.id)).toEqual(expectedNpcs);
      if (id === 'custom/crystal-vault') {
        expect(r.sprites.map((s) => s.id)).toEqual(['wisp']);
      }
    }
  });
});
