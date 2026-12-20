import express from 'express';
import request from 'supertest';
import inventoryRoutes from '../inventory';
import shopRoutes from '../shops';
import { prisma } from '../../config/database';

jest.mock('../../middleware/auth', () => ({ requireAuth: (_req: unknown, _res: unknown, next: () => void) => next() }));
jest.mock('../../middleware/compose', () => ({
  campaignMember: [(_req: unknown, _res: unknown, next: () => void) => next()],
  campaignGM: [(_req: unknown, _res: unknown, next: () => void) => next()],
}));
jest.mock('../../config/database', () => ({ prisma: {
  campaignMembership: { findUnique: jest.fn() },
  character: { findUnique: jest.fn(), update: jest.fn() },
  inventoryContainer: { findFirst: jest.fn() },
  currencyContainer: { findFirst: jest.fn(), findMany: jest.fn() },
  attunementSlot: { findFirst: jest.fn() },
  shop: { findFirst: jest.fn() },
  lootDistribution: { findFirst: jest.fn() },
  lootAssignment: { findFirst: jest.fn() },
} }));

function app(role = 'PLAYER') {
  const server = express();
  server.use(express.json());
  server.use((req, _res, next) => {
    Object.assign(req, { session: { userId: 'user-1' }, campaignMembership: { role, characterIds: ['char-1'], campaignId: 'campaign-1' } });
    next();
  });
  server.use('/api/campaigns', inventoryRoutes, shopRoutes);
  return server;
}

describe('inventory and shop campaign boundaries', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(prisma.campaignMembership.findUnique).mockResolvedValue({ userId: 'owner' } as never);
  });

  it('hides a departed owner’s inventory from remaining players and GMs', async () => {
    jest.mocked(prisma.character.findUnique).mockResolvedValue({ campaignId: 'campaign-1', userId: 'departed' } as never);
    jest.mocked(prisma.campaignMembership.findUnique).mockResolvedValue(null);
    const path = '/api/campaigns/campaign-1/characters/char-1/inventory';
    await request(app()).get(path).expect(404);
    await request(app('GM')).post(path).send({ name: 'Bow' }).expect(404);
    expect(prisma.character.update).not.toHaveBeenCalled();
  });

  it('passes bulk XP awards through to the advancement router', async () => {
    const server = app('GM');
    server.post('/api/campaigns/:campaignId/characters/advancement/xp/bulk', (_req, res) => res.sendStatus(204));
    await request(server).post('/api/campaigns/campaign-1/characters/advancement/xp/bulk').expect(204);
    expect(prisma.character.findUnique).not.toHaveBeenCalled();
  });

  it('rejects requests for a character from another campaign before reading currency', async () => {
    jest.mocked(prisma.character.findUnique).mockResolvedValue({ campaignId: 'other', userId: 'user-1' } as never);
    await request(app()).get('/api/campaigns/campaign-1/characters/char-1/currency/containers').expect(404);
  });

  it('lets a campaign member read a character’s currency containers', async () => {
    jest.mocked(prisma.character.findUnique).mockResolvedValue({ campaignId: 'campaign-1', userId: 'other' } as never);
    jest.mocked(prisma.currencyContainer.findMany).mockResolvedValue([]);
    await request(app()).get('/api/campaigns/campaign-1/characters/char-1/currency/containers').expect(200, []);
  });

  it('checks the currency container owner even on a mixed-case route', async () => {
    jest.mocked(prisma.character.findUnique).mockResolvedValue({ campaignId: 'campaign-1', userId: 'user-1' } as never);
    jest.mocked(prisma.currencyContainer.findFirst).mockResolvedValue(null);
    await request(app()).get('/api/campaigns/campaign-1/characters/char-1/currency/Containers/foreign').expect(404);
    expect(prisma.currencyContainer.findFirst).toHaveBeenCalledWith({
      where: { id: 'foreign', characterId: 'char-1' }, select: { id: true },
    });
  });

  it('scopes a slot deletion even if the supplied id is the name of a read route', async () => {
    jest.mocked(prisma.character.findUnique).mockResolvedValue({ campaignId: 'campaign-1', userId: 'user-1' } as never);
    jest.mocked(prisma.attunementSlot.findFirst).mockResolvedValue(null);
    await request(app()).delete('/api/campaigns/campaign-1/characters/char-1/attunement/slots').expect(404);
    expect(prisma.attunementSlot.findFirst).toHaveBeenCalledWith({
      where: { id: 'slots', characterId: 'char-1' }, select: { id: true },
    });
  });

  it('changes stack quantity without clearing the other item fields', async () => {
    const legacy = { name: 'Old rope', quantity: 1, notes: 'Stored before IDs' };
    const item = { id: 'item-1', name: 'Arrows', quantity: 9, weight: 1, magical: true, notes: 'Silver', location: 'STOWED' };
    jest.mocked(prisma.character.findUnique).mockResolvedValue({
      campaignId: 'campaign-1', userId: 'user-1', data: { inventory: [legacy, item] },
    } as never);
    await request(app()).patch('/api/campaigns/campaign-1/characters/char-1/inventory/item-1')
      .send({ quantity: 3 }).expect(200, { ...item, quantity: 3 });
    expect(prisma.character.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { data: { inventory: [legacy, { ...item, quantity: 3 }] } },
    }));
  });

  it('prevents a player modifying another player’s character', async () => {
    jest.mocked(prisma.character.findUnique).mockResolvedValue({ campaignId: 'campaign-1', userId: 'other' } as never);
    await request(app()).post('/api/campaigns/campaign-1/characters/char-1/currency/add').send({ description: 'x', gp: 2 }).expect(403);
  });

  it('rejects an inventory container belonging to another character', async () => {
    jest.mocked(prisma.character.findUnique).mockResolvedValue({ campaignId: 'campaign-1', userId: 'user-1' } as never);
    jest.mocked(prisma.inventoryContainer.findFirst).mockResolvedValue(null);
    await request(app()).delete('/api/campaigns/campaign-1/characters/char-1/containers/other-container').expect(404);
  });

  it('rejects a transfer using another character’s currency container', async () => {
    jest.mocked(prisma.character.findUnique).mockResolvedValue({ campaignId: 'campaign-1', userId: 'user-1' } as never);
    jest.mocked(prisma.currencyContainer.findFirst).mockResolvedValue(null);
    await request(app()).post('/api/campaigns/campaign-1/characters/char-1/currency/transfer')
      .send({ fromContainerId: 'foreign', gp: 1, description: 'transfer' }).expect(404);
  });

  it.each(['buy', 'sell'])('refuses a GM trade on a departed owner’s sheet (%s)', async operation => {
    jest.mocked(prisma.shop.findFirst).mockResolvedValue({ id: 'shop' } as never);
    jest.mocked(prisma.character.findUnique).mockResolvedValue({ campaignId: 'campaign-1', userId: 'departed' } as never);
    jest.mocked(prisma.campaignMembership.findUnique).mockResolvedValue(null);
    await request(app('GM')).post('/api/campaigns/campaign-1/shops/shop/' + operation)
      .send({ characterId: 'char-1', items: [] }).expect(404);
  });

  it('rejects a purchase from a shop in another campaign', async () => {
    jest.mocked(prisma.shop.findFirst).mockResolvedValue(null);
    await request(app()).post('/api/campaigns/campaign-1/shops/other-shop/buy').send({ items: [] }).expect(404);
  });

  it('rejects a loot distribution from another campaign', async () => {
    jest.mocked(prisma.lootDistribution.findFirst).mockResolvedValue(null);
    await request(app()).get('/api/campaigns/campaign-1/loot/other-distribution').expect(404);
  });

  it('prevents a player confirming another player’s assignment', async () => {
    jest.mocked(prisma.lootAssignment.findFirst).mockResolvedValue({ character: { userId: 'other' } } as never);
    await request(app()).post('/api/campaigns/campaign-1/loot/assignments/assignment-1/confirm').expect(403);
  });
});
