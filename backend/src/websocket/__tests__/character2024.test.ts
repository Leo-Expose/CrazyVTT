import { fifthEditionCharacterDataSchema } from '../../validators/game-systems/fifthEdition.schema';
import type { Server } from 'socket.io';
import type { AuthenticatedSocket } from '../auth';
import { prisma } from '../../config/database';
import { emitCharacterUpdated } from '../utils';
import { registerCharacterHandlers } from '../handlers/characters';

jest.mock('../../config/database', () => ({
  prisma: { character: { findUnique: jest.fn() }, $transaction: jest.fn() },
}));
jest.mock('../../utils/characterCampaign', () => ({ characterInCampaign: jest.fn().mockResolvedValue(true) }));
jest.mock('../shared', () => ({ withinCeiling: jest.fn().mockReturnValue(true) }));
jest.mock('../utils', () => ({ emitCharacterUpdated: jest.fn().mockResolvedValue(undefined) }));

describe('D&D 2024 character events', () => {
  let rulesetVersion: '2014' | '2024' | undefined;
  const sheet = {
    hp: { current: 5, maximum: 20, temporary: 3 },
    spellcasting: { slots: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [String(i + 1), { total: 3, expended: 2 }])) },
    hitDice: [{ class: 'wizard', total: '4d6', die: 'd6', maximum: 4, remaining: 1 }],
  };
  let handlers: Record<string, (data: unknown) => Promise<void>>;
  let socket: AuthenticatedSocket;
  let update: jest.Mock;
  let readLocked: jest.Mock;
  let members: jest.Mock;
  let to: jest.Mock;
  const character = { id: '79df1b01-734f-4b38-8ec7-c5bbd443015a', userId: 'owner', campaignId: 'campaign', gameSystem: 'FIFTH_EDITION' };

  beforeEach(() => {
    jest.clearAllMocks();
    rulesetVersion = '2024';
    handlers = {};
    socket = {
      campaignId: 'campaign', userId: 'owner', role: 'PLAYER',
      on: (event: string, handler: (data: unknown) => Promise<void>) => { handlers[event] = handler; },
      emit: jest.fn(),
    } as unknown as AuthenticatedSocket;
    to = jest.fn(() => ({ emit: jest.fn() }));
    const io = { to } as unknown as Server;
    jest.mocked(prisma.character.findUnique).mockResolvedValue(character as never);
    update = jest.fn().mockImplementation(async ({ data }) => ({ ...character, data: data.data }));
    readLocked = jest.fn(async () => ({ ...character, data: { ...sheet, rulesetVersion } }));
    members = jest.fn().mockResolvedValue([{ userId: 'owner', role: 'PLAYER' }]);
    jest.mocked(prisma.$transaction).mockImplementation(async (work) => work({
      $queryRaw: jest.fn().mockResolvedValueOnce([]).mockImplementation(members),
      character: { findUnique: readLocked, update },
    } as never) as never);
    registerCharacterHandlers(io, socket);
  });

  const actions = [
    ['character.rest', { restType: 'long' }],
    ['character.spellslot.use', { level: 1, delta: 1 }],
    ['character.hitdice.spend', { index: 0 }],
    ['character.hp.update', { delta: -1 }],
    ['character.hp.temporary', { temporary: 5 }],
  ] as const;

  it.each(actions)('never sends %s to a newly joined campaign', async (event, payload) => {
    update.mockImplementationOnce(async ({ data }) => {
      socket.campaignId = 'other';
      socket.role = 'GM';
      return { ...character, data: data.data };
    });
    await handlers[event]({ characterId: character.id, ...payload });
    expect(update).toHaveBeenCalled();
    const rooms = [...jest.mocked(emitCharacterUpdated).mock.calls, ...to.mock.calls].map(([room]) => room);
    expect(rooms.length).toBeGreaterThan(0);
    expect(new Set(rooms)).toEqual(new Set(['campaign']));
  });

  it.each(actions)('rejects reassignment, departed owners and lost authority under the lock for %s', async (event, payload) => {
    for (const change of [{ campaignId: 'other' }, { userId: 'new-owner' }]) {
      readLocked.mockResolvedValueOnce({ ...character, ...change, data: sheet });
      await handlers[event]({ characterId: character.id, ...payload });
    }
    members.mockResolvedValueOnce([]).mockResolvedValueOnce([{ userId: 'owner', role: 'SPECTATOR' }]);
    await handlers[event]({ characterId: character.id, ...payload });
    await handlers[event]({ characterId: character.id, ...payload });
    expect(update).not.toHaveBeenCalled();
    expect(emitCharacterUpdated).not.toHaveBeenCalled();
    expect(to).not.toHaveBeenCalled();
  });

  it('restores hit points and spell slots after a long rest', async () => {
    await handlers['character.rest']({ characterId: character.id, restType: 'long' });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { data: expect.objectContaining({
      hp: { current: 20, maximum: 20, temporary: 0 },
      spellcasting: { slots: expect.objectContaining({ '1': { total: 3, expended: 0 } }) },
      hitDice: [expect.objectContaining({ remaining: 4 })],
    }) } }));
    expect(socket.emit).not.toHaveBeenCalledWith('error', expect.anything());
  });

  it.each(['2014', undefined] as const)('restores half the hit dice on a legacy sheet (%s)', async version => {
    rulesetVersion = version;
    await handlers['character.rest']({ characterId: character.id, restType: 'long' });
    expect(update.mock.calls[0][0].data.data.hitDice[0].remaining).toBe(3);
  });

  it('sends live HP only when it changes, using the roster format', async () => {
    const emit = jest.fn();
    to.mockReturnValue({ emit });
    for (const hp of [sheet.hp, undefined, { current: 20, maximum: 20 }]) {
      readLocked.mockResolvedValueOnce({ ...character, data: { ...sheet, hp } });
      await handlers['character.rest']({ characterId: character.id, restType: 'long' });
    }
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('character.hp.updated', {
      characterId: character.id, hp: { current: 20, max: 20, temp: 0 },
    });
  });

  it('uses a shared legacy recovery budget and preserves unknown pools', async () => {
    for (const [pools, expected] of [
      [[{ total: '5d10', remaining: 3 }], [5]],
      [[{ maximum: 1, remaining: 0 }, { maximum: 1, remaining: 0 }], [1, 0]],
      [[{ maximum: 0, remaining: 0 }, { total: '?', remaining: 4 }], [0, 4]],
    ] as const) {
      readLocked.mockResolvedValueOnce({ ...character, data: { hp: sheet.hp, hitDice: pools } });
      await handlers['character.rest']({ characterId: character.id, restType: 'long' });
      const result = update.mock.calls.at(-1)![0].data.data;
      expect(result.hitDice.map((die: { remaining: number }) => die.remaining)).toEqual(expected);
    }
  });

  it('keeps slots absent for a cantrip-only caster and refuses a nonexistent tier', async () => {
    const data = { ...sheet, spellcasting: { cantrips: ['Light'] } };
    readLocked.mockResolvedValue({ ...character, data });
    await handlers['character.rest']({ characterId: character.id, restType: 'long' });
    const saved = update.mock.calls[0][0].data.data;
    expect(saved.spellcasting).not.toHaveProperty('slots');
    expect(fifthEditionCharacterDataSchema.shape.spellcasting.safeParse(saved.spellcasting).success).toBe(true);
    await handlers['character.spellslot.use']({ characterId: character.id, level: 1, delta: 1 });
    expect(update).toHaveBeenCalledTimes(1);
    expect(socket.emit).toHaveBeenCalledWith('error', expect.anything());
  });

  it('refreshes only short-rest resources and avoids an empty short-rest write', async () => {
    await handlers['character.rest']({ characterId: character.id, restType: 'short' });
    expect(update).not.toHaveBeenCalled();
    expect(emitCharacterUpdated).not.toHaveBeenCalled();
    const inventory = ['short rest', 'long rest'].map(recharge => ({ name: 'Ring', charges: { current: 0, max: 2, recharge } }));
    readLocked.mockResolvedValueOnce({ ...character, data: { ...sheet, class: 'Warlock', inventory } });
    await handlers['character.rest']({ characterId: character.id, restType: 'short' });
    const saved = update.mock.calls[0][0].data.data;
    expect(saved.hp).toEqual(sheet.hp);
    expect(saved.hitDice).toEqual(sheet.hitDice);
    expect(saved.inventory[0].charges.current).toBe(2);
    expect(saved.inventory[1].charges.current).toBe(0);
    expect(saved.spellcasting.slots['1'].expended).toBe(0);
  });

  it('expends a spell slot', async () => {
    await handlers['character.spellslot.use']({ characterId: character.id, level: 1, delta: 1 });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { data: expect.objectContaining({
      spellcasting: { slots: expect.objectContaining({ '1': { total: 3, expended: 3 } }) },
    }) } }));
    expect(socket.emit).not.toHaveBeenCalledWith('error', expect.anything());
  });

  it('applies damage through temporary hit points', async () => {
    await handlers['character.hp.update']({ characterId: character.id, delta: -4 });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { data: expect.objectContaining({
      hp: { current: 4, maximum: 20, temporary: 0 },
    }) } }));
  });

  it('spends a hit die', async () => {
    await handlers['character.hitdice.spend']({ characterId: character.id, index: 0 });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { data: expect.objectContaining({
      hitDice: [expect.objectContaining({ remaining: 0 })],
    }) } }));
  });
});
