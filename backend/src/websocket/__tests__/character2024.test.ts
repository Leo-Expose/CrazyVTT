import type { Server } from 'socket.io';
import type { AuthenticatedSocket } from '../auth';
import { prisma } from '../../config/database';
import { registerCharacterHandlers } from '../handlers/characters';

jest.mock('../../config/database', () => ({
  prisma: { character: { findUnique: jest.fn() }, $transaction: jest.fn() },
}));
jest.mock('../../utils/characterCampaign', () => ({ characterInCampaign: jest.fn().mockResolvedValue(true) }));
jest.mock('../shared', () => ({ withinCeiling: jest.fn().mockReturnValue(true) }));
jest.mock('../utils', () => ({ emitCharacterUpdated: jest.fn().mockResolvedValue(undefined) }));

describe('D&D 2024 character events', () => {
  const sheet = {
    hp: { current: 5, maximum: 20, temporary: 3 },
    spellcasting: { slots: { '1': { total: 3, expended: 2 } } },
    hitDice: [{ class: 'wizard', total: '4d6', die: 'd6', maximum: 4, remaining: 1 }],
  };
  let handlers: Record<string, (data: unknown) => Promise<void>>;
  let socket: AuthenticatedSocket;
  let update: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    handlers = {};
    socket = {
      campaignId: 'campaign', userId: 'owner', role: 'PLAYER',
      on: (event: string, handler: (data: unknown) => Promise<void>) => { handlers[event] = handler; },
      emit: jest.fn(),
    } as unknown as AuthenticatedSocket;
    const io = { to: () => ({ emit: jest.fn() }) } as unknown as Server;
    jest.mocked(prisma.character.findUnique).mockResolvedValue({
      id: 'character', userId: 'owner', campaignId: 'campaign', gameSystem: 'DND_5E_2024',
    } as never);
    update = jest.fn().mockImplementation(async ({ data }) => ({ id: 'character', data: data.data }));
    jest.mocked(prisma.$transaction).mockImplementation(async (work) => work({
      $queryRaw: jest.fn().mockResolvedValue([]),
      character: { findUnique: jest.fn().mockResolvedValue({ data: sheet }), update },
    } as never) as never);
    registerCharacterHandlers(io, socket);
  });

  it('restores hit points and spell slots after a long rest', async () => {
    await handlers['character.rest']({ characterId: 'character', restType: 'long' });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { data: expect.objectContaining({
      hp: { current: 20, maximum: 20, temporary: 0 },
      spellcasting: { slots: { '1': { total: 3, expended: 0 } } },
      hitDice: [expect.objectContaining({ remaining: 4 })],
    }) } }));
    expect(socket.emit).not.toHaveBeenCalledWith('error', expect.anything());
  });

  it('expends a spell slot', async () => {
    await handlers['character.spellslot.use']({ characterId: 'character', level: 1, delta: 1 });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { data: expect.objectContaining({
      spellcasting: { slots: { '1': { total: 3, expended: 3 } } },
    }) } }));
    expect(socket.emit).not.toHaveBeenCalledWith('error', expect.anything());
  });

  it('applies damage through temporary hit points', async () => {
    await handlers['character.hp.update']({ characterId: 'character', delta: -4 });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { data: expect.objectContaining({
      hp: { current: 4, maximum: 20, temporary: 0 },
    }) } }));
  });

  it('spends a hit die', async () => {
    await handlers['character.hitdice.spend']({ characterId: 'character', index: 0 });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { data: expect.objectContaining({
      hitDice: [expect.objectContaining({ remaining: 0 })],
    }) } }));
  });
});
