/** PostgreSQL-backed checks for transfers that must remain atomic under concurrent requests. */
import { randomUUID } from 'crypto';
import { fifthEditionCharacterDataSchema } from '../../../validators/game-systems/fifthEdition.schema';
import { fifthEditionBlankTemplate } from '../../../utils/character-templates/fifthEdition-templates';
import { toJson } from '../../../utils/prisma-json';
import { ShopTransactionEngine } from '../../shop/transactionEngine';
import { completeDistribution } from '../loot';
import { readCharacterInventory } from '../characterData';
import { transferCurrency } from '../currency';
import { getJournalEntries, updateJournalEntry } from '../../journal';
import { getAdvancement, awardXp, awardMilestone, confirmLevelUp, getLevelUpPreview } from '../../characterAdvancement';
import { prisma } from '../../../config/database';
import { buildActionRegistry } from '../../actionRegistry';
import { adjustPool, contributeToPool, depositLootToPool, updatePool, withdrawFromPool } from '../partyPool';

const amount = { cp: 8, sp: 0, ep: 0, gp: 0, pp: 0, nuyen: 0, cash: 0, custom: { gems: 4 } };
let userId: string;
let campaignId: string;
let characterId: string;
let poolId: string;
let purseId: string;

beforeEach(async () => {
  const user = await prisma.user.create({ data: {
    email: `pool-concurrency-${randomUUID()}@test.crazyvtt.local`, displayName: 'Pool test',
    passwordHash: 'test-only', mfaBackupCodes: [],
  } });
  userId = user.id;
  const campaign = await prisma.campaign.create({ data: { ownerId: userId, name: 'Pool test', vibeSettings: {} } });
  campaignId = campaign.id;
  const character = await prisma.character.create({ data: { userId, campaignId, name: 'Pool test', data: {} } });
  characterId = character.id;
  const pool = await prisma.partyResourcePool.create({ data: { campaignId, name: 'Pool test', createdById: userId } });
  poolId = pool.id;
  const purse = await prisma.currencyContainer.create({ data: { characterId, name: 'Purse', isDefault: true } });
  purseId = purse.id;
});

afterEach(async () => {
  if (poolId) await prisma.partyResourceTransaction.deleteMany({ where: { poolId } });
  if (characterId) await prisma.currencyTransaction.deleteMany({ where: { characterId } });
  if (characterId) await prisma.currencyContainer.deleteMany({ where: { characterId } });
  if (campaignId) await prisma.lootDistribution.deleteMany({ where: { campaignId } });
  if (poolId) await prisma.partyResourcePool.deleteMany({ where: { id: poolId } });
  if (characterId) await prisma.character.deleteMany({ where: { id: characterId } });
  if (campaignId) await prisma.campaign.deleteMany({ where: { id: campaignId } });
  if (userId) await prisma.user.deleteMany({ where: { id: userId } });
});

describe('party pool transfers against PostgreSQL', () => {
  it('preserves balances and omitted settings when renaming a pool', async () => {
    const existing = { cp: 8, gp: 2, custom: { gems: 4 }, isDefault: true, allowPlayerWithdraw: false };
    await prisma.partyResourcePool.update({ where: { id: poolId }, data: existing });
    await expect(updatePool(poolId, { name: 'Renamed' })).resolves.toMatchObject({ ...existing, name: 'Renamed' });
  });

  it('prevents simultaneous negative adjustments from overdrawing the pool', async () => {
    await prisma.partyResourcePool.update({ where: { id: poolId }, data: { cp: 10 } });
    const deduction = { ...amount, cp: -8, custom: undefined };
    const results = await Promise.allSettled([
      adjustPool(poolId, deduction, userId, 'first'),
      adjustPool(poolId, deduction, userId, 'second'),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.partyResourcePool.findUniqueOrThrow({ where: { id: poolId } })).toMatchObject({ cp: 2 });
    expect(await prisma.partyResourceTransaction.count({ where: { poolId } })).toBe(1);
  });

  it('serializes simultaneous contributions and preserves both normal and custom currency', async () => {
    await prisma.currencyContainer.update({ where: { id: purseId }, data: { cp: 10, custom: { gems: 5 } } });
    const results = await Promise.allSettled([
      contributeToPool(poolId, characterId, amount, userId, 'first'),
      contributeToPool(poolId, characterId, amount, userId, 'second'),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    const purse = await prisma.currencyContainer.findUniqueOrThrow({ where: { id: purseId } });
    const pool = await prisma.partyResourcePool.findUniqueOrThrow({ where: { id: poolId } });
    expect(purse.cp).toBe(2);
    expect(purse.custom).toEqual({ gems: 1 });
    expect(pool.cp).toBe(8);
    expect(pool.custom).toEqual({ gems: 4 });
    expect(await prisma.partyResourceTransaction.count({ where: { poolId } })).toBe(1);
  });

  it('serializes simultaneous withdrawals and does not overdraw the pool', async () => {
    await prisma.partyResourcePool.update({ where: { id: poolId }, data: { cp: 10, custom: { gems: 5 } } });
    const results = await Promise.allSettled([
      withdrawFromPool(poolId, characterId, amount, userId, 'first'),
      withdrawFromPool(poolId, characterId, amount, userId, 'second'),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    const purse = await prisma.currencyContainer.findUniqueOrThrow({ where: { id: purseId } });
    const pool = await prisma.partyResourcePool.findUniqueOrThrow({ where: { id: poolId } });
    expect(purse.cp).toBe(8);
    expect(purse.custom).toEqual({ gems: 4 });
    expect(pool.cp).toBe(2);
    expect(pool.custom).toEqual({ gems: 1 });
    expect(await prisma.partyResourceTransaction.count({ where: { poolId } })).toBe(1);
  });

  it('rolls back the debit if an audit record cannot be created', async () => {
    await prisma.currencyContainer.update({ where: { id: purseId }, data: { cp: 10, custom: { gems: 5 } } });
    await expect(contributeToPool(poolId, characterId, amount, randomUUID(), 'invalid user')).rejects.toThrow();
    const purse = await prisma.currencyContainer.findUniqueOrThrow({ where: { id: purseId } });
    const pool = await prisma.partyResourcePool.findUniqueOrThrow({ where: { id: poolId } });
    expect(purse.cp).toBe(10);
    expect(purse.custom).toEqual({ gems: 5 });
    expect(pool.cp).toBe(0);
    expect(pool.custom).toBeNull();
    expect(await prisma.partyResourceTransaction.count({ where: { poolId } })).toBe(0);
  });

  it('deposits one completed loot distribution only once under simultaneous requests', async () => {
    const loot = await prisma.lootDistribution.create({ data: {
      campaignId, createdById: userId, name: 'Loot', sourceType: 'MANUAL',
      status: 'COMPLETED', items: [], currency: { cp: 8, custom: { gems: 4 } },
    } });
    const results = await Promise.allSettled([
      depositLootToPool(loot.id, poolId, userId),
      depositLootToPool(loot.id, poolId, userId),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    const pool = await prisma.partyResourcePool.findUniqueOrThrow({ where: { id: poolId } });
    expect(pool.cp).toBe(8);
    expect(pool.custom).toEqual({ gems: 4 });
    expect(await prisma.partyResourceTransaction.count({ where: { poolId, sourceId: loot.id } })).toBe(1);
  });
});

describe('Campaign transactions', () => {
  it('moves custom balances once and rejects an overdraw without a partial debit', async () => {
    await prisma.currencyContainer.update({ where: { id: purseId }, data: { cp: 20, custom: { gems: 5 } } });
    const target = await prisma.currencyContainer.create({ data: { characterId, name: 'Vault' } });
    const move = () => transferCurrency({
      ...amount, characterId, fromContainerId: purseId, toContainerId: target.id,
      description: 'Deposit', createdById: userId,
    });
    const results = await Promise.allSettled([move(), move()]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.currencyContainer.findUniqueOrThrow({ where: { id: purseId } })).toMatchObject({ cp: 12, custom: { gems: 1 } });
    expect(await prisma.currencyContainer.findUniqueOrThrow({ where: { id: target.id } })).toMatchObject({ cp: 8, custom: { gems: 4 } });
  });

  it('rechecks confirmed loot recipients and commits their purse and items exactly once', async () => {
    const distribution = await prisma.lootDistribution.create({ data: {
      campaignId, createdById: userId, name: 'Loot', sourceType: 'MANUAL', items: [], currency: {},
      assignments: { create: {
        assignedById: userId, confirmedAt: new Date(), characterId,
        assignedItems: [{ name: 'Rope', quantity: 1 }], assignedCurrency: { gp: 3 },
      } },
    } });
    const finish = () => completeDistribution({ distributionId: distribution.id, completedById: userId });
    await expect(finish()).rejects.toThrow('no longer eligible');
    await prisma.campaignMembership.create({ data: { userId, campaignId, role: 'GM' } });
    await prisma.character.update({ where: { id: characterId }, data: { campaignId: null } });
    await expect(finish()).rejects.toThrow('no longer eligible');
    expect((await prisma.character.findUniqueOrThrow({ where: { id: characterId } })).data).toEqual({});
    await prisma.character.update({ where: { id: characterId }, data: { campaignId } });
    const results = await Promise.allSettled([finish(), finish()]);
    for (const result of results) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ message: 'Distribution already completed' });
    }
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect((await prisma.character.findUniqueOrThrow({ where: { id: characterId } })).data)
      .toMatchObject({ inventory: [{ name: 'Rope', quantity: 1 }] });
    expect(await prisma.currencyContainer.findUniqueOrThrow({ where: { id: purseId } })).toMatchObject({ gp: 3 });
  });

  it('sells the last item once, rolls back an invalid payout, and accepts its new inventory ID', async () => {
    const shop = await prisma.shop.create({
      data: {
        campaignId, name: 'Market', type: 'GENERAL', createdById: userId, currency: {},
        items: { create: {
          itemType: 'CUSTOM_ITEM', itemName: 'Rope', itemRef: 'rope', itemData: { price: { gp: 2 } },
          stock: 1, currentStock: 1,
        } },
      }, include: { items: true },
    });
    await prisma.currencyContainer.update({ where: { id: purseId }, data: { gp: 5 } });
    const market = new ShopTransactionEngine(prisma);
    const inventory = async () => readCharacterInventory((await prisma.character.findUniqueOrThrow({ where: { id: characterId } })).data).inventory;
    const buy = () => market.buyItems(shop.id, userId, characterId, [{ itemId: shop.items[0].id, quantity: 1 }]);
    expect((await buy()).success).toBe(false); // missing membership
    await prisma.campaignMembership.create({ data: { campaignId, userId, role: 'GM' } });
    expect((await Promise.all([buy(), buy()])).filter(result => result.success)).toHaveLength(1);
    const bought = await inventory();
    expect(bought).toHaveLength(1);
    expect(await prisma.currencyContainer.findUniqueOrThrow({ where: { id: purseId } })).toMatchObject({ gp: 3 });
    // Exercise the same validation round trip as a normal sheet save
    // between buying the rope and selling it.
    const saved = fifthEditionCharacterDataSchema.parse({
      ...fifthEditionBlankTemplate.data, characterName: 'Renamed', inventory: bought,
    });
    await prisma.character.update({ where: { id: characterId }, data: { data: toJson(saved) } });
    const afterSave = await inventory();
    expect(afterSave[0]).toMatchObject({ id: bought[0].id, price: { gp: 2 } });
    const itemId = bought[0].id;
    if (!itemId) throw new Error('Missing inventory ID');
    const sale = [{ itemId, quantity: 1 }];
    await prisma.character.update({ where: { id: characterId }, data: { campaignId: null } });
    expect((await market.sellItems(shop.id, userId, characterId, sale)).success).toBe(false);
    await prisma.character.update({ where: { id: characterId }, data: { campaignId } });
    expect((await market.sellItems(shop.id, userId, characterId, sale, randomUUID())).success).toBe(false);
    expect(await inventory()).toEqual(afterSave);
    expect((await market.sellItems(shop.id, userId, characterId, sale)).success).toBe(true);
    expect(await inventory()).toEqual([]);
    expect(await prisma.currencyContainer.findUniqueOrThrow({ where: { id: purseId } })).toMatchObject({ gp: 4 });
  });

  it('keeps GM-only entries private after a rename and an explicit visibility filter', async () => {
    const entry = await prisma.journalEntry.create({ data: {
      campaignId, createdById: userId, title: 'Secret', content: '<p>Hidden</p>',
      visibility: 'DM_ONLY', tags: ['clue'], allowedPlayerIds: [],
    } });
    expect(await updateJournalEntry(entry.id, { title: 'New' }, userId, 'GM')).toMatchObject({
      title: 'New', content: '<p>Hidden</p>', tags: ['clue'], visibility: 'DM_ONLY',
    });
    expect(await getJournalEntries(campaignId, { userId: randomUUID(), userRole: 'PLAYER', visibility: 'DM_ONLY' })).toEqual([]);
  });

  it('reads prepared spells from revised and legacy character sheets', async () => {
    const spells = [{ name: 'Fire Bolt', prepared: true, level: 0 }, { name: 'Shield', prepared: false, level: 1 }];
    for (const sheet of [
      { rulesetVersion: '2024', spellcasting: { spells, spellAttackBonus: 7, spellSaveDC: 15 } },
      { spells, proficiencyBonus: 3, stats: { intelligence: { modifier: 4 } } },
    ]) {
      await prisma.character.update({ where: { id: characterId }, data: { gameSystem: 'FIFTH_EDITION', data: sheet } });
      const actions = (await buildActionRegistry(characterId)).filter(action => action.source === 'SPELL');
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({ name: 'Fire Bolt', data: { spellAttackBonus: 7, spellSaveDC: 15 } });
    }
  });

  it('awards XP on first use, logs each event, and confirms each earned level once', async () => {
    await prisma.character.update({ where: { id: characterId }, data: { gameSystem: 'FIFTH_EDITION', data: { rulesetVersion: '2024' } } });
    const award = await awardXp(characterId, 300, 'Exploration', userId);
    expect(() => JSON.stringify(award)).not.toThrow();
    expect(award).toMatchObject({ currentXp: 300, level: 1, pendingLevelUp: true });
    expect(await getLevelUpPreview(characterId)).toMatchObject({ newLevel: 2 });
    const leveled = await confirmLevelUp(characterId, {}, userId);
    expect(leveled).toMatchObject({ level: 2, pendingLevelUp: false });
    expect(leveled.advancementLog).toHaveLength(2);
    await expect(confirmLevelUp(characterId, {}, userId)).rejects.toThrow('No pending level up');
    await awardMilestone(characterId, 4, 'Victory', userId);
    expect(await confirmLevelUp(characterId, {}, userId)).toMatchObject({ level: 3, pendingLevelUp: true });
    expect(await confirmLevelUp(characterId, {}, userId)).toMatchObject({ level: 4, pendingLevelUp: false });
  });
  it('starts from the saved sheet and applies XP, hit dice and HP to that sheet', async () => {
    await prisma.character.update({ where: { id: characterId }, data: {
      gameSystem: 'FIFTH_EDITION', data: {
        class: 'Wizard', level: 4, experiencePoints: 6400, proficiencyBonus: 2,
        hp: { current: 10, maximum: 18 }, stats: { constitution: { score: 12 } },
        hitDice: [{ class: 'Wizard', die: 'd6', maximum: 4, remaining: 1 }],
      },
    } });
    expect(await getAdvancement(characterId)).toMatchObject({ level: 4, currentXp: 6400 });
    await awardXp(characterId, 100, 'Quest', userId);
    expect(await getLevelUpPreview(characterId)).toMatchObject({ newLevel: 5, hpOptions: { roll: '1d6', conMod: 1 } });
    await expect(confirmLevelUp(characterId, { hpRoll: 7 }, userId)).rejects.toThrow('hit die');
    await confirmLevelUp(characterId, { hpRoll: 4 }, userId);
    expect((await prisma.character.findUniqueOrThrow({ where: { id: characterId } })).data).toMatchObject({
      level: 5, experiencePoints: 6500, proficiencyBonus: 3,
      hp: { current: 15, maximum: 23 }, hitDice: [{ maximum: 5, remaining: 2 }],
    });
  });
});
