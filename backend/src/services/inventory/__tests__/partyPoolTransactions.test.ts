import { contributeToPool, depositLootToPool, withdrawFromPool } from '../partyPool';
import { prisma } from '../../../config/database';
import type { Prisma } from '@prisma/client';

jest.mock('../../../config/database', () => ({
  prisma: {
    partyResourcePool: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn() },
    lootDistribution: { findUnique: jest.fn() },
    currencyContainer: { findFirst: jest.fn() },
    currencyTransaction: { create: jest.fn() },
    $transaction: jest.fn(),
  },
}));

const amounts = { cp: 5, sp: 0, ep: 0, gp: 0, pp: 0, nuyen: 0, cash: 0 };
const pool = { id: 'pool', cp: 10, sp: 0, ep: 0, gp: 0, pp: 0, nuyen: 0, cash: 0, custom: null };
const container = { id: 'purse', cp: 10, sp: 0, ep: 0, gp: 0, pp: 0, nuyen: 0, cash: 0, custom: null };

describe('party pool transfers', () => {
  beforeEach(() => jest.clearAllMocks());

  it('rolls back a contribution if its pool transaction record fails', async () => {
    let characterBalance = 10;
    jest.mocked(prisma.partyResourcePool.findUnique).mockResolvedValue(pool as never);
    jest.mocked(prisma.$transaction).mockImplementation(async (run) => {
      let stagedBalance = characterBalance;
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        partyResourcePool: { findUnique: jest.fn().mockResolvedValue(pool), update: jest.fn() },
        currencyContainer: {
          findMany: jest.fn().mockResolvedValue([container]),
          update: jest.fn().mockImplementation(() => { stagedBalance -= amounts.cp; }),
        },
        currencyTransaction: { create: jest.fn() },
        partyResourceTransaction: { create: jest.fn().mockRejectedValue(new Error('record failed')) },
      };
      const result = await run(tx as unknown as Prisma.TransactionClient);
      characterBalance = stagedBalance;
      return result as never;
    });

    await expect(contributeToPool('pool', 'character', amounts, 'user', 'deposit')).rejects.toThrow('record failed');
    expect(characterBalance).toBe(10);
  });

  it('keeps a withdrawal on its transaction client when recording fails', async () => {
    jest.mocked(prisma.partyResourcePool.findUnique).mockResolvedValue(pool as never);
    jest.mocked(prisma.$transaction).mockImplementation(async (run) => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        partyResourcePool: { findUnique: jest.fn().mockResolvedValue(pool), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        currencyContainer: { findFirst: jest.fn().mockResolvedValue(container), update: jest.fn() },
        currencyTransaction: { create: jest.fn() },
        partyResourceTransaction: { create: jest.fn().mockRejectedValue(new Error('record failed')) },
      };
      return run(tx as unknown as Prisma.TransactionClient);
    });

    await expect(withdrawFromPool('pool', 'character', amounts, 'user', 'withdraw')).rejects.toThrow('record failed');
    expect(prisma.currencyContainer.findFirst).not.toHaveBeenCalled();
    expect(prisma.currencyTransaction.create).not.toHaveBeenCalled();
  });

  it('rejects a withdrawal when another transaction already spent the balance', async () => {
    jest.mocked(prisma.partyResourcePool.findUnique).mockResolvedValue(pool as never);
    const updateContainer = jest.fn();
    jest.mocked(prisma.$transaction).mockImplementation(async (run) => {
      const tx = {
        partyResourcePool: { updateMany: jest.fn().mockResolvedValue({ count: 0 }), update: jest.fn() },
        currencyContainer: { findFirst: jest.fn().mockResolvedValue(container), update: updateContainer },
        currencyTransaction: { create: jest.fn() },
        partyResourceTransaction: { create: jest.fn() },
      };
      return run(tx as unknown as Prisma.TransactionClient);
    });
    await expect(withdrawFromPool('pool', 'character', amounts, 'user', 'withdraw')).rejects.toThrow('Insufficient funds in pool');
    expect(updateContainer).not.toHaveBeenCalled();
  });

  it('adds custom balances rather than overwriting them during a contribution', async () => {
    const customAmounts = { ...amounts, cp: 0, custom: { gems: 2 } };
    const customPool = { ...pool, custom: { gems: 5 }, _count: { transactions: 0 } };
    const customContainer = { ...container, custom: { gems: 3 } };
    const updatePool = jest.fn();
    jest.mocked(prisma.partyResourcePool.findUnique).mockResolvedValue(customPool as never);
    jest.mocked(prisma.partyResourcePool.findUniqueOrThrow).mockResolvedValue(customPool as never);
    jest.mocked(prisma.$transaction).mockImplementation(async (run) => run({
      $queryRaw: jest.fn().mockResolvedValue([]),
      partyResourcePool: { findUnique: jest.fn().mockResolvedValue(customPool), update: updatePool },
      currencyContainer: { findMany: jest.fn().mockResolvedValue([customContainer]), update: jest.fn() },
      currencyTransaction: { create: jest.fn() }, partyResourceTransaction: { create: jest.fn() },
    } as unknown as Prisma.TransactionClient));
    await contributeToPool('pool', 'character', customAmounts, 'user', 'deposit');
    expect(updatePool).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ custom: { gems: 7 } }) }));
  });

  it('debits custom pool currency and adds it to the character on withdrawal', async () => {
    const customAmounts = { ...amounts, cp: 0, custom: { gems: 2 } };
    const customPool = { ...pool, custom: { gems: 5 }, _count: { transactions: 0 } };
    const customContainer = { ...container, custom: { gems: 4 } };
    const updatePool = jest.fn();
    const updateContainer = jest.fn();
    jest.mocked(prisma.partyResourcePool.findUnique).mockResolvedValue(customPool as never);
    jest.mocked(prisma.partyResourcePool.findUniqueOrThrow).mockResolvedValue(customPool as never);
    jest.mocked(prisma.$transaction).mockImplementation(async (run) => run({
      $queryRaw: jest.fn().mockResolvedValue([]),
      partyResourcePool: { findUnique: jest.fn().mockResolvedValue(customPool), update: updatePool, updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      currencyContainer: { findFirst: jest.fn().mockResolvedValue(customContainer), update: updateContainer },
      currencyTransaction: { create: jest.fn() }, partyResourceTransaction: { create: jest.fn() },
    } as unknown as Prisma.TransactionClient));
    await withdrawFromPool('pool', 'character', customAmounts, 'user', 'withdraw');
    expect(updatePool).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ custom: { gems: 3 } }) }));
    expect(updateContainer).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ custom: { gems: 6 } }) }));
  });

  it('rejects custom currency that the pool does not have', async () => {
    const customPool = { ...pool, custom: { gems: 1 } };
    const updateContainer = jest.fn();
    jest.mocked(prisma.partyResourcePool.findUnique).mockResolvedValue(customPool as never);
    jest.mocked(prisma.$transaction).mockImplementation(async (run) => run({
      $queryRaw: jest.fn().mockResolvedValue([]),
      partyResourcePool: { findUnique: jest.fn().mockResolvedValue(customPool), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      currencyContainer: { update: updateContainer },
    } as unknown as Prisma.TransactionClient));
    await expect(withdrawFromPool('pool', 'character', { ...amounts, cp: 0, custom: { gems: 2 } }, 'user', 'withdraw'))
      .rejects.toThrow('Insufficient funds in pool');
    expect(updateContainer).not.toHaveBeenCalled();
  });

  it('rejects custom currency that the character does not have', async () => {
    const updatePool = jest.fn();
    jest.mocked(prisma.partyResourcePool.findUnique).mockResolvedValue(pool as never);
    jest.mocked(prisma.$transaction).mockImplementation(async (run) => run({
      $queryRaw: jest.fn().mockResolvedValue([]),
      partyResourcePool: { update: updatePool },
      currencyContainer: { findMany: jest.fn().mockResolvedValue([{ ...container, custom: { gems: 1 } }]) },
    } as unknown as Prisma.TransactionClient));
    await expect(contributeToPool('pool', 'character', { ...amounts, cp: 0, custom: { gems: 2 } }, 'user', 'deposit'))
      .rejects.toThrow('Insufficient funds');
    expect(updatePool).not.toHaveBeenCalled();
  });

  it('does not deposit the same completed loot distribution twice', async () => {
    jest.mocked(prisma.partyResourcePool.findUnique).mockResolvedValue({ ...pool, _count: { transactions: 0 } } as never);
    jest.mocked(prisma.lootDistribution.findUnique).mockResolvedValue({ id: 'loot', status: 'COMPLETED', currency: { gp: 5 } } as never);
    const updatePool = jest.fn();
    jest.mocked(prisma.$transaction).mockImplementation(async (run) => run({
      $queryRaw: jest.fn().mockResolvedValue([]),
      partyResourcePool: { update: updatePool },
      partyResourceTransaction: { findFirst: jest.fn().mockResolvedValue({ id: 'previous' }), create: jest.fn() },
    } as unknown as Prisma.TransactionClient));
    await expect(depositLootToPool('loot', 'pool', 'user')).rejects.toThrow(/already deposited/);
    expect(updatePool).not.toHaveBeenCalled();
  });

  it('records the newly created purse as the withdrawal destination', async () => {
    jest.mocked(prisma.partyResourcePool.findUnique).mockResolvedValue({ ...pool, _count: { transactions: 0 } } as never);
    const record = jest.fn();
    jest.mocked(prisma.$transaction).mockImplementation(async (run) => run({
      $queryRaw: jest.fn().mockResolvedValue([]),
      partyResourcePool: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      currencyContainer: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'new-purse' }) },
      currencyTransaction: { create: record }, partyResourceTransaction: { create: jest.fn() },
    } as unknown as Prisma.TransactionClient));
    await withdrawFromPool('pool', 'character', amounts, 'user', 'withdraw');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ toContainerId: 'new-purse' }) }));
  });

  it('records the distribution when depositing loot for the first time', async () => {
    jest.mocked(prisma.partyResourcePool.findUnique).mockResolvedValue({ ...pool, _count: { transactions: 0 } } as never);
    jest.mocked(prisma.lootDistribution.findUnique).mockResolvedValue({ id: 'loot', status: 'COMPLETED', currency: { gp: 5 } } as never);
    const record = jest.fn();
    jest.mocked(prisma.$transaction).mockImplementation(async (run) => run({
      $queryRaw: jest.fn().mockResolvedValue([]),
      partyResourcePool: { update: jest.fn() },
      partyResourceTransaction: { findFirst: jest.fn().mockResolvedValue(null), create: record },
    } as unknown as Prisma.TransactionClient));
    await depositLootToPool('loot', 'pool', 'user');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ sourceType: 'LOOT', sourceId: 'loot', gp: 5 }) }));
  });
});
