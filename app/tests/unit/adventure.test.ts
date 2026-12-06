import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkExit, compositeItems, createGameState, runParserCommand, visibleItems } from '../../src/engine/adventure.ts';
import { executeScreens } from '../../src/engine/execute.ts';
import { compile, parse } from '../../src/lang/index.ts';

const stdlib = parse(readFileSync('app/src/lang/stdlib.pic', 'utf8'), 'stdlib.pic');

function loadRoom(id: string) {
  const path = `scenes/${id}.pic`;
  const r = compile(readFileSync(path, 'utf8'), { file: path, prelude: stdlib });
  return {
    result: r,
    room: {
      title: r.title ?? id,
      hotspots: r.hotspots,
      exits: r.exits,
      items: r.items,
      actions: r.actions,
    },
  };
}

describe('playable 3-room Sierra AGI mini-quest', () => {
  it('completes the full Forest Clearing → Torchlit Keep → Crystal Vault puzzle loop for 20 points', () => {
    const clearing = loadRoom('custom/forest-clearing');
    const keep = loadRoom('custom/torchlit-keep');
    const vault = loadRoom('custom/crystal-vault');
    const game = createGameState();

    // 1. In Forest Clearing: brass key is visible; taking from far away asks to move closer
    expect(visibleItems(clearing.room.items, game).map((i) => i.id)).toEqual(['brass-key']);
    const tooFar = runParserCommand('take key', clearing.room, game, { x: 80, y: 160 });
    expect(tooFar.message).toContain('closer');
    expect(game.score).toBe(0);

    // Move next to the boulder and pick up the brass key (+5 pts)
    const takeKey = runParserCommand('get brass key', clearing.room, game, { x: 58, y: 80 });
    expect(takeKey.scored).toBe(5);
    expect(game.score).toBe(5);
    expect(game.inventory.has('brass-key')).toBe(true);
    expect(visibleItems(clearing.room.items, game)).toEqual([]);

    // Step onto north trail exit → transitions to Torchlit Keep
    const toKeep = checkExit(clearing.room.exits, { x: 78, y: 41 }, game);
    expect(toKeep).toMatchObject({ kind: 'transition', exit: { target: 'custom/torchlit-keep' } });

    // 2. In Torchlit Keep: north portcullis is initially locked
    const blockedGate = checkExit(keep.room.exits, { x: 76, y: 109 }, game);
    expect(blockedGate?.kind).toBe('blocked');
    const tryUnlockEarly = runParserCommand('unlock gate', keep.room, game);
    expect(tryUnlockEarly.message).toContain('gate key');

    // Open chest with brass key → gets Iron Gate Key (+5 pts)
    const openChest = runParserCommand('open chest', keep.room, game);
    expect(openChest.scored).toBe(5);
    expect(game.score).toBe(10);
    expect(game.inventory.has('gate-key')).toBe(true);

    // Unlock portcullis with gate key (+5 pts), now north exit transitions to Crystal Vault
    const unlockGate = runParserCommand('use key on gate', keep.room, game);
    expect(unlockGate.scored).toBe(5);
    expect(game.score).toBe(15);
    const toVault = checkExit(keep.room.exits, { x: 76, y: 109 }, game);
    expect(toVault).toMatchObject({ kind: 'transition', exit: { target: 'custom/crystal-vault' } });

    // 3. In Crystal Vault: Golden Crown renders on pedestal until taken (+5 pts → 20 total!)
    const { visual, priority } = executeScreens(vault.result.ops);
    const base = visual.toRGBA(new Uint8ClampedArray(160 * 168 * 4));
    const withCrown = visual.toRGBA(new Uint8ClampedArray(160 * 168 * 4));
    compositeItems(withCrown, priority, vault.room.items, game, 0);
    expect(Buffer.from(withCrown).equals(Buffer.from(base))).toBe(false);

    const takeCrown = runParserCommand('take crown', vault.room, game, { x: 76, y: 120 });
    expect(takeCrown.scored).toBe(5);
    expect(game.score).toBe(20);
    expect(takeCrown.message).toContain('Victory');

    // Inventory lists all 3 items and score
    const inv = runParserCommand('inv', vault.room, game);
    expect(inv.title).toContain('20');
    expect(inv.message).toContain('Brass Key');
    expect(inv.message).toContain('Iron Gate Key');
    expect(inv.message).toContain('Golden Crown');

    // Reset command signals reset
    expect(runParserCommand('reset', vault.room, game).reset).toBe(true);
  });
});
