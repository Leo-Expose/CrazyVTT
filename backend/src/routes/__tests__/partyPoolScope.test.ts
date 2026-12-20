import express, { type Request } from 'express';
import request from 'supertest';
import { prisma } from '../../config/database';
import * as pools from '../../services/inventory/partyPool';
import router from '../partyPool';

jest.mock('../../config/database', () => ({
  prisma: {
    partyResourcePool: { findUnique: jest.fn(), findFirst: jest.fn() },
    character: { findUnique: jest.fn() },
    lootDistribution: { findUnique: jest.fn() },
  },
}));
jest.mock('../../middleware/auth', () => ({
  requireAuth: (req: Request, _res: unknown, next: () => void) => { Object.assign(req, { session: { userId: 'user' } }); next(); },
}));
jest.mock('../../middleware/compose', () => ({
  campaignMember: (req: Request, _res: unknown, next: () => void) => { Object.assign(req, { campaignMembership: { role: 'GM' } }); next(); },
  campaignGM: (req: Request, _res: unknown, next: () => void) => { Object.assign(req, { campaignMembership: { role: 'GM' } }); next(); },
}));
jest.mock('../../websocket/utils', () => ({ broadcastToCampaign: jest.fn() }));
jest.mock('../../services/inventory/partyPool', () => ({
  getPool: jest.fn(), updatePool: jest.fn(), deletePool: jest.fn(),
  contributeToPool: jest.fn(), withdrawFromPool: jest.fn(), adjustPool: jest.fn(),
  spendFromPool: jest.fn(), depositLootToPool: jest.fn(),
}));

const app = express();
app.use(express.json());
app.use(router);
const characterId = '123e4567-e89b-42d3-a456-426614174000';
const poolId = '123e4567-e89b-42d3-a456-426614174001';
const amounts = { gp: 1 };

describe('party pool campaign isolation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(prisma.partyResourcePool.findUnique).mockResolvedValue({ id: poolId, campaignId: 'other', allowPlayerWithdraw: true } as never);
    jest.mocked(prisma.character.findUnique).mockResolvedValue({ campaignId: 'mine', userId: 'user' } as never);
    jest.mocked(prisma.lootDistribution.findUnique).mockResolvedValue({ campaignId: 'mine', status: 'COMPLETED' } as never);
  });

  it.each([
    ['patch', `/mine/pool/${poolId}`, { name: 'Changed' }, 'updatePool'],
    ['delete', `/mine/pool/${poolId}`, undefined, 'deletePool'],
    ['post', `/mine/pool/${poolId}/contribute`, { characterId, amounts, description: 'test' }, 'contributeToPool'],
    ['post', `/mine/pool/${poolId}/withdraw`, { characterId, amounts, description: 'test' }, 'withdrawFromPool'],
    ['post', `/mine/pool/${poolId}/adjust`, { amounts, description: 'test' }, 'adjustPool'],
    ['post', `/mine/pool/${poolId}/spend`, { amounts, description: 'test', sourceType: 'MANUAL' }, 'spendFromPool'],
    ['post', '/mine/pool/loot-deposit', { poolId, distributionId: characterId }, 'depositLootToPool'],
  ] as const)('rejects cross-campaign %s %s', async (method, path, body, service) => {
    const response = await request(app)[method](path).send(body);
    expect(response.status).toBe(404);
    expect(pools[service]).not.toHaveBeenCalled();
  });

  it('allows the GM to update a pool in the requested campaign', async () => {
    jest.mocked(prisma.partyResourcePool.findUnique).mockResolvedValue({ id: poolId, campaignId: 'mine' } as never);
    jest.mocked(pools.updatePool).mockResolvedValue({ id: poolId, name: 'Changed' } as never);
    const response = await request(app).patch(`/mine/pool/${poolId}`).send({ name: 'Changed' });
    expect(response.status).toBe(200);
    expect(pools.updatePool).toHaveBeenCalledWith(poolId, { name: 'Changed' });
  });

  it('rejects negative custom currency in a contribution', async () => {
    jest.mocked(prisma.partyResourcePool.findUnique).mockResolvedValue({ id: poolId, campaignId: 'mine' } as never);
    const response = await request(app).post(`/mine/pool/${poolId}/contribute`)
      .send({ characterId, amounts: { custom: { gems: -1 } }, description: 'test' });
    expect(response.status).toBe(400);
    expect(pools.contributeToPool).not.toHaveBeenCalled();
  });

  it('accepts signed GM adjustments without allowing signed transfers', async () => {
    jest.mocked(prisma.partyResourcePool.findUnique).mockResolvedValue({ id: poolId, campaignId: 'mine' } as never);
    jest.mocked(pools.adjustPool).mockResolvedValue({ id: poolId } as never);
    const change = { gp: -1, custom: { gems: -3 } };
    await request(app).post(`/mine/pool/${poolId}/adjust`).send({ amounts: change, description: 'Correction' }).expect(200);
    expect(pools.adjustPool).toHaveBeenCalledWith(poolId, expect.objectContaining(change), 'user', 'Correction', undefined, undefined);
  });
});
