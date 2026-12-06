import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildWorldGraph } from '../../src/app/worldmap.ts';
import { checkExit, createGameState, runParserCommand, visibleItems } from '../../src/engine/adventure.ts';
import { execute } from '../../src/engine/execute.ts';
import { parseMmlTrack } from '../../src/engine/sound.ts';
import { compile, parse } from '../../src/lang/index.ts';

const stdlib = parse(readFileSync('app/src/lang/stdlib.pic', 'utf8'), 'stdlib.pic');

function loadRoom(id: string, opts?: { variant?: string; flags?: Iterable<string>; inventory?: Iterable<string> }) {
  const path = `scenes/${id}.pic`;
  const r = compile(readFileSync(path, 'utf8'), { file: path, prelude: stdlib, ...opts });
  return {
    result: r,
    room: {
      title: r.title ?? id,
      hotspots: r.hotspots,
      exits: r.exits,
      items: r.items,
      actions: r.actions,
      npcs: r.npcs,
    },
  };
}

describe('interactive World Map and 3-room Space Quest mini-adventure', () => {
  it('auto-discovers both 3-room connected quests (Fantasy + Sci-Fi) in buildWorldGraph', () => {
    const ids = [
      'custom/forest-clearing',
      'custom/torchlit-keep',
      'custom/crystal-vault',
      'custom/starship-bridge',
      'custom/airlock-bay',
      'custom/xenon-surface',
      'custom/golden-apple-meadow', // standalone room without exits -> excluded
    ];
    const rooms = ids.map((id) => {
      const { result } = loadRoom(id);
      return {
        id,
        title: result.title ?? id,
        exits: result.exits,
        itemsCount: result.items.length,
        npcsCount: result.npcs.length,
      };
    });

    const graph = buildWorldGraph(rooms);
    expect(graph.totalRooms).toBe(6);
    expect(graph.clusters).toHaveLength(2);
    expect(graph.clusters.map((c) => c.label)).toContain('Fantasy Quest (Daventry)');
    expect(graph.clusters.map((c) => c.label)).toContain('Sci-Fi Quest (Starship Arcada)');

    const sciFi = graph.clusters.find((c) => c.label.includes('Sci-Fi'))!;
    expect(sciFi.nodes.map((n) => n.id).sort()).toEqual([
      'custom/airlock-bay',
      'custom/starship-bridge',
      'custom/xenon-surface',
    ]);
    expect(sciFi.edges.some((e) => e.requires === 'airlock-open')).toBe(true);
  });

  it('plays through Starship Bridge → Deck B Airlock Bay → Xenon IV Crater Rim with dynamic visuals & synced 3-voice music', () => {
    const bridge = loadRoom('custom/starship-bridge');
    const airlock = loadRoom('custom/airlock-bay');
    const xenon = loadRoom('custom/xenon-surface');
    const game = createGameState();

    // 1. Bridge: pick up StarCon keycard (+5), walk through left airlock door to Deck B Airlock Bay
    const takeCard = runParserCommand('take keycard', bridge.room, game, { x: 116, y: 114 });
    expect(takeCard.scored).toBe(5);
    const toBay = checkExit(bridge.room.exits, { x: 30, y: 111 }, game);
    expect(toBay).toMatchObject({ kind: 'transition', exit: { target: 'custom/airlock-bay' } });

    // 2. Deck B Airlock Bay: outer airlock is blocked until cycled with keycard
    expect(checkExit(airlock.room.exits, { x: 76, y: 110 }, game)?.kind).toBe('blocked');
    const takeCell = runParserCommand('take cell', airlock.room, game, { x: 52, y: 122 });
    expect(takeCell.scored).toBe(5);
    const openAirlock = runParserCommand('use keycard on panel', airlock.room, game);
    expect(openAirlock.scored).toBe(5);
    expect(game.flags.has('airlock-open')).toBe(true);

    // Dynamic visual update: outer blast doors visibly open
    const airlockOpen = loadRoom('custom/airlock-bay', { flags: game.flags });
    expect(execute(airlockOpen.result.ops).hash()).not.toBe(execute(airlock.result.ops).hash());

    // Step through outer airlock to Xenon IV
    const toXenon = checkExit(airlock.room.exits, { x: 76, y: 110 }, game);
    expect(toXenon).toMatchObject({ kind: 'transition', exit: { target: 'custom/xenon-surface' } });

    // 3. Xenon IV Crater Rim: talk to custom alien scout, energize monolith, claim Star Crystal!
    expect(xenon.result.sprites.map((s) => s.id)).toEqual(['alien']);
    expect(visibleItems(xenon.room.items, game)).toEqual([]); // Star Crystal hidden until beacon-lit
    const talkAlien = runParserCommand('talk scout', xenon.room, game);
    expect(talkAlien.message).toContain('Ancient Monolith');

    const lightMonolith = runParserCommand('use plasma cell on monolith', xenon.room, game);
    expect(lightMonolith.scored).toBe(5);
    expect(game.flags.has('beacon-lit')).toBe(true);

    // Dynamic visual update: starlight beacon fires into the sky & Star Crystal becomes visible
    const xenonLit = loadRoom('custom/xenon-surface', { flags: game.flags });
    expect(execute(xenonLit.result.ops).hash()).not.toBe(execute(xenon.result.ops).hash());
    expect(visibleItems(xenonLit.room.items, game).map((i) => i.id)).toEqual(['star-crystal']);

    const takeCrystal = runParserCommand('take crystal', xenonLit.room, game, { x: 76, y: 124 });
    expect(takeCrystal.scored).toBe(10);
    expect(game.score).toBe(30);

    // Verify 3-voice Tandy themes stay in exact measure sync across all new rooms & states
    for (const r of [
      airlock.result,
      xenon.result,
      loadRoom('custom/xenon-surface', { variant: 'storm' }).result,
      xenonLit.result,
    ]) {
      expect(r.music).toBeDefined();
      const durs = r.music!.voices.map((v) => parseMmlTrack(v, r.music!.tempo).reduce((s, n) => s + n.durationSec, 0));
      expect(durs[1]).toBeCloseTo(durs[0], 3);
      expect(durs[2]).toBeCloseTo(durs[0], 3);
    }
  });
});
