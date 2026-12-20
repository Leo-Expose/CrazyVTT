/**
 * Currency Service
 * Handles auto-conversion, container tracking, and transactions
 */

import { CurrencyContainer, TransactionType, GameSystem, Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../config/database';

// Currency conversion rates (D&D 5e standard)
const DND_CONVERSION_RATES = {
  CP: 1,
  SP: 10,
  EP: 50,
  GP: 100,
  PP: 1000,
};

const PF2E_CONVERSION_RATES = {
  CP: 1,
  SP: 10,
  GP: 100,
  PP: 1000,
};

const SHADOWRUN_RATES = {
  NUYEN: 1,
};

const COC_RATES = {
  CASH: 1,
};

// Validation schemas
const addCurrencySchema = z.object({
  characterId: z.string().uuid(),
  containerId: z.string().uuid().optional(),
  cp: z.number().int().min(0).default(0),
  sp: z.number().int().min(0).default(0),
  ep: z.number().int().min(0).default(0),
  gp: z.number().int().min(0).default(0),
  pp: z.number().int().min(0).default(0),
  nuyen: z.number().int().min(0).default(0),
  cash: z.number().min(0).default(0),
  custom: z.record(z.string(), z.number().min(0)).optional(),
  description: z.string(),
  sourceType: z.enum(['SHOP', 'LOOT', 'TRADE', 'MANUAL', 'CONVERSION']).default('MANUAL'),
  sourceId: z.string().optional(),
  createdById: z.string().uuid(),
});

const transferCurrencySchema = z.object({
  characterId: z.string().uuid(),
  fromContainerId: z.string().uuid(),
  toContainerId: z.string().uuid().optional(), // optional = main pool
  cp: z.number().int().min(0).default(0),
  sp: z.number().int().min(0).default(0),
  ep: z.number().int().min(0).default(0),
  gp: z.number().int().min(0).default(0),
  pp: z.number().int().min(0).default(0),
  nuyen: z.number().int().min(0).default(0),
  cash: z.number().min(0).default(0),
  custom: z.record(z.string(), z.number().min(0)).optional(),
  description: z.string(),
  createdById: z.string().uuid(),
});

const convertCurrencySchema = z.object({
  characterId: z.string().uuid(),
  containerId: z.string().uuid().optional(),
  fromCurrency: z.enum(['CP', 'SP', 'EP', 'GP', 'PP', 'NUYEN', 'CASH']),
  toCurrency: z.enum(['CP', 'SP', 'EP', 'GP', 'PP', 'NUYEN', 'CASH']),
  amount: z.number().int().min(1),
  createdById: z.string().uuid(),
});

export interface CurrencyAmount {
  cp: number;
  sp: number;
  ep: number;
  gp: number;
  pp: number;
  nuyen: number;
  cash: number;
  custom?: Record<string, number>;
}

export interface FormattedCurrency {
  display: string;
  shortDisplay: string;
  breakdown: CurrencyAmount;
  totalInLowest: number; // Total in cp/nuyen/cash
}

/**
 * Get all currency containers for a character
 */
export async function getCurrencyContainers(characterId: string): Promise<CurrencyContainer[]> {
  return prisma.currencyContainer.findMany({
    where: { characterId },
    orderBy: [{ isDefault: 'desc' }, { sortOrder: 'asc' }],
  });
}

/**
 * Get total currency across all containers
 */
export async function getTotalCurrency(characterId: string): Promise<CurrencyAmount> {
  const containers = await getCurrencyContainers(characterId);
  
  return containers.reduce(
    (total, container) => ({
      cp: total.cp + container.cp,
      sp: total.sp + container.sp,
      ep: total.ep + container.ep,
      gp: total.gp + container.gp,
      pp: total.pp + container.pp,
      nuyen: total.nuyen + container.nuyen,
      cash: total.cash + container.cash,
      custom: mergeCustom(total.custom, container.custom as Record<string, number> | undefined),
    }),
    { cp: 0, sp: 0, ep: 0, gp: 0, pp: 0, nuyen: 0, cash: 0, custom: {} }
  );
}

/**
 * Get currency in a specific container
 */
export async function getContainerCurrency(containerId: string): Promise<CurrencyAmount | null> {
  const container = await prisma.currencyContainer.findUnique({
    where: { id: containerId },
  });

  if (!container) return null;

  return {
    cp: container.cp,
    sp: container.sp,
    ep: container.ep,
    gp: container.gp,
    pp: container.pp,
    nuyen: container.nuyen,
    cash: container.cash,
    custom: container.custom as Record<string, number> | undefined,
  };
}

// All purse changes use the same lock order as party pool transfers. Lock
// the character first so creating a first purse is serialized as well.
async function lockPurses(tx: Prisma.TransactionClient, characterId: string) {
  await tx.$queryRaw`SELECT "id" FROM "Character" WHERE "id" = ${characterId} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "CurrencyContainer" WHERE "characterId" = ${characterId} ORDER BY "id" FOR UPDATE`;
}

export class CurrencyError extends Error {}

async function findPurse(tx: Prisma.TransactionClient, characterId: string, id?: string, createDefault = false) {
  const purse = await tx.currencyContainer.findFirst({
    where: { characterId, ...(id ? { id } : { isDefault: true }) },
  });
  if (purse) return purse;
  if (id || !createDefault) throw new CurrencyError('Container not found');
  return tx.currencyContainer.create({ data: { characterId, name: 'Main Purse', isDefault: true } });
}

const denominations = ['cp', 'sp', 'ep', 'gp', 'pp', 'nuyen', 'cash'] as const;

async function changeBalance(tx: Prisma.TransactionClient, purse: CurrencyContainer, amount: CurrencyAmount, direction: 1 | -1) {
  const data: Prisma.CurrencyContainerUpdateInput = {};
  for (const key of denominations) {
    const value = purse[key] + direction * amount[key];
    if (value < 0) throw new CurrencyError('Insufficient funds in container');
    if (amount[key]) data[key] = value;
  }
  if (amount.custom) {
    const custom = { ...(purse.custom as Record<string, number> | null) };
    for (const [key, value] of Object.entries(amount.custom)) {
      const next = (Object.hasOwn(custom, key) ? custom[key] : 0) + direction * value;
      if (next < 0) throw new CurrencyError('Insufficient funds in container');
      if (next === 0) delete custom[key];
      else custom[key] = next;
    }
    data.custom = custom;
  }
  return tx.currencyContainer.update({ where: { id: purse.id }, data });
}

type CurrencyChange = z.infer<typeof addCurrencySchema>;

async function changeCurrency(tx: Prisma.TransactionClient, data: CurrencyChange, direction: 1 | -1) {
  const change = addCurrencySchema.parse(data);
  const { characterId, containerId, createdById } = change;
  await lockPurses(tx, characterId);
  const purse = await findPurse(tx, characterId, containerId, direction === 1);
  const updated = await changeBalance(tx, purse, change, direction);
  await recordTransaction(tx, {
    ...change,
    ...(direction === 1 ? { type: TransactionType.ADD, toContainerId: purse.id }
      : { type: TransactionType.REMOVE, fromContainerId: purse.id }),
  });
  if (direction === -1) return updated;
  const system = await getCharacterGameSystem(characterId, tx);
  return (await autoConvertCurrency(purse.id, characterId, system, createdById, tx)) ?? updated;
}

export function addCurrency(data: CurrencyChange, tx?: Prisma.TransactionClient) {
  return tx ? changeCurrency(tx, data, 1) : prisma.$transaction(client => changeCurrency(client, data, 1));
}

export function removeCurrency(data: CurrencyChange, tx?: Prisma.TransactionClient) {
  return tx ? changeCurrency(tx, data, -1) : prisma.$transaction(client => changeCurrency(client, data, -1));
}

export async function transferCurrency(data: z.infer<typeof transferCurrencySchema>) {
  const change = transferCurrencySchema.parse(data);
  const { characterId, fromContainerId, toContainerId } = change;
  return prisma.$transaction(async tx => {
    await lockPurses(tx, characterId);
    const source = await findPurse(tx, characterId, fromContainerId);
    const target = await findPurse(tx, characterId, toContainerId, true);
    if (source.id === target.id) throw new CurrencyError('Choose a different destination container');
    const fromContainer = await changeBalance(tx, source, change, -1);
    const toContainer = await changeBalance(tx, target, change, 1);
    await recordTransaction(tx, {
      ...change, toContainerId: target.id, type: TransactionType.TRANSFER, sourceType: 'MANUAL',
    });
    return { fromContainer, toContainer };
  });
}

/**
 * Auto-convert currency (10 cp = 1 sp, etc.)
 */
export async function autoConvertCurrency(
  containerId: string,
  characterId: string,
  gameSystem: GameSystem = GameSystem.DND_5E,
  createdById?: string,
  tx: Prisma.TransactionClient = prisma
) {
  const container = await tx.currencyContainer.findUnique({
    where: { id: containerId, characterId },
  });

  if (!container) return;

  const rates = getConversionRates(gameSystem);
  let { cp, sp, ep, gp, pp } = container;
  let converted = false;

  // Convert CP to SP
  if (rates.SP && cp >= rates.SP) {
    const spGained = Math.floor(cp / rates.SP);
    cp -= spGained * rates.SP;
    sp += spGained;
    converted = true;
  }

  // Convert SP to EP (D&D only)
  if ((gameSystem === GameSystem.DND_5E || gameSystem === GameSystem.DND_5E_2024) && rates.EP && rates.SP && sp >= rates.EP / rates.SP) {
    const step = rates.EP / rates.SP;
    const epGained = Math.floor(sp / step);
    sp -= epGained * step;
    ep += epGained;
    converted = true;
  }

  // Convert SP/EP to GP
  if (rates.GP && rates.SP) {
    const step = rates.GP / rates.SP;
    const gpFromSp = Math.floor(sp / step);
    if (gpFromSp > 0) {
      sp -= gpFromSp * step;
      gp += gpFromSp;
      converted = true;
    }
  }

  if ((gameSystem === GameSystem.DND_5E || gameSystem === GameSystem.DND_5E_2024) && rates.GP && rates.EP) {
    const step = rates.GP / rates.EP;
    const gpFromEp = Math.floor(ep / step);
    if (gpFromEp > 0) {
      ep -= gpFromEp * step;
      gp += gpFromEp;
      converted = true;
    }
  }

  // Convert GP to PP
  if (rates.PP && rates.GP) {
    const step = rates.PP / rates.GP;
    const ppGained = Math.floor(gp / step);
    if (ppGained > 0) {
      gp -= ppGained * step;
      pp += ppGained;
      converted = true;
    }
  }

  if (!converted) return;

  const updated = await tx.currencyContainer.update({
    where: { id: containerId },
    data: { cp, sp, ep, gp, pp },
  });

  if (createdById) {
    await recordTransaction(tx, {
      characterId,
      toContainerId: containerId,
      type: TransactionType.CONVERT,
      description: 'Auto-converted currency to higher denominations',
      sourceType: 'CONVERSION',
      createdById,
    });
  }
  return updated;
}

/**
 * Convert currency between denominations
 */
export async function convertCurrency(data: z.infer<typeof convertCurrencySchema>) {
  const validated = convertCurrencySchema.parse(data);

  const { characterId, containerId, fromCurrency, toCurrency, amount, createdById } = validated;
  return prisma.$transaction(async tx => {
    await lockPurses(tx, characterId);
    const container = await findPurse(tx, characterId, containerId);
    const rates = getConversionRates(await getCharacterGameSystem(characterId, tx));
    const fromValue = rates[fromCurrency];
    const toValue = rates[toCurrency];
    if (!fromValue || !toValue || fromCurrency === toCurrency) throw new CurrencyError('Invalid currency conversion');
    if (getContainerCurrencyValue(container, fromCurrency, rates) < amount) {
      throw new CurrencyError(`Insufficient ${fromCurrency} to convert`);
    }
    const convertedAmount = Math.floor(amount * fromValue / toValue);
    const remainder = amount * fromValue % toValue;
    await decrementCurrency(tx, container.id, fromCurrency, amount - remainder / fromValue);
    await incrementCurrency(tx, container.id, toCurrency, convertedAmount);
    await recordTransaction(tx, {
      characterId, toContainerId: container.id, type: TransactionType.CONVERT,
      description: `Converted ${amount} ${fromCurrency} to ${convertedAmount} ${toCurrency}`,
      sourceType: 'CONVERSION', createdById,
    });
    return { convertedAmount, remainder };
  });
}

/**
 * Format currency for display
 */
export function formatCurrency(amount: CurrencyAmount, gameSystem: GameSystem = GameSystem.DND_5E): FormattedCurrency {
  const rates = getConversionRates(gameSystem);
  
  let totalInLowest = 0;
  const parts: string[] = [];
  const shortParts: string[] = [];

  if ((gameSystem === GameSystem.DND_5E || gameSystem === GameSystem.DND_5E_2024) || gameSystem === GameSystem.PATHFINDER_2E) {
    // D&D 5e / PF2e format
    if (amount.pp > 0) {
      parts.push(`${amount.pp.toLocaleString()} pp`);
      shortParts.push(`${amount.pp}pp`);
      totalInLowest += amount.pp * rates.PP;
    }
    if (amount.gp > 0) {
      parts.push(`${amount.gp.toLocaleString()} gp`);
      shortParts.push(`${amount.gp}gp`);
      totalInLowest += amount.gp * rates.GP;
    }
    if ((gameSystem === GameSystem.DND_5E || gameSystem === GameSystem.DND_5E_2024) && amount.ep > 0) {
      parts.push(`${amount.ep.toLocaleString()} ep`);
      shortParts.push(`${amount.ep}ep`);
      totalInLowest += amount.ep * rates.EP;
    }
    if (amount.sp > 0) {
      parts.push(`${amount.sp.toLocaleString()} sp`);
      shortParts.push(`${amount.sp}sp`);
      totalInLowest += amount.sp * rates.SP;
    }
    if (amount.cp > 0) {
      parts.push(`${amount.cp.toLocaleString()} cp`);
      shortParts.push(`${amount.cp}cp`);
      totalInLowest += amount.cp;
    }
  } else if (gameSystem === GameSystem.SHADOWRUN_6E) {
    // Shadowrun format
    if (amount.nuyen > 0) {
      parts.push(`¥${amount.nuyen.toLocaleString()}`);
      shortParts.push(`¥${amount.nuyen}`);
      totalInLowest += amount.nuyen;
    }
  } else if (gameSystem === GameSystem.CALL_OF_CTHULHU_7E) {
    // CoC format
    if (amount.cash > 0) {
      parts.push(`$${amount.cash.toLocaleString()}`);
      shortParts.push(`$${amount.cash}`);
      totalInLowest += amount.cash;
    }
  }

  // Add custom currencies
  if (amount.custom) {
    for (const [currency, value] of Object.entries(amount.custom)) {
      if (value > 0) {
        parts.push(`${value.toLocaleString()} ${currency}`);
        shortParts.push(`${value}${currency}`);
      }
    }
  }

  return {
    display: parts.length > 0 ? parts.join(', ') : '—',
    shortDisplay: shortParts.length > 0 ? shortParts.join(' ') : '—',
    breakdown: amount,
    totalInLowest,
  };
}

/**
 * Format currency with container info
 */
export function formatCurrencyWithContainer(
  amount: CurrencyAmount, 
  containerName: string,
  gameSystem: GameSystem = GameSystem.DND_5E
): string {
  const formatted = formatCurrency(amount, gameSystem);
  return `${formatted.display} (in ${containerName})`;
}

/**
 * Split currency evenly among party members
 */
export async function splitCurrencyEvenly(
  characterIds: string[],
  totalAmount: CurrencyAmount,
  gameSystem: GameSystem = GameSystem.DND_5E,
  createdById: string
): Promise<{ characterId: string; amount: CurrencyAmount; remainder: CurrencyAmount }[]> {
  const count = characterIds.length;
  if (count === 0) return [];

  const rates = getConversionRates(gameSystem);
  
  // Convert everything to lowest denomination
  let totalInLowest = 0;
  totalInLowest += totalAmount.cp * (rates.CP || 1);
  totalInLowest += totalAmount.sp * (rates.SP || 1);
  totalInLowest += totalAmount.ep * (rates.EP || 1);
  totalInLowest += totalAmount.gp * (rates.GP || 1);
  totalInLowest += totalAmount.pp * (rates.PP || 1);
  totalInLowest += totalAmount.nuyen;
  totalInLowest += totalAmount.cash;

  const shareInLowest = Math.floor(totalInLowest / count);
  const remainderInLowest = totalInLowest % count;

  const results = [];
  
  for (let i = 0; i < count; i++) {
    const characterId = characterIds[i];
    let share = shareInLowest;
    
    // Give remainder to first few characters (or DM)
    if (i < remainderInLowest) {
      share += 1;
    }

    // Convert back to denominations
    const shareAmount = convertFromLowest(share, rates, gameSystem);
    
    // Add to character's default container
    if (Object.values(shareAmount).some(v => v > 0)) {
      await addCurrency({
        characterId,
        ...shareAmount,
        description: `Split from party loot (${count} ways)`,
        sourceType: 'LOOT',
        createdById,
      });
    }

    results.push({
      characterId,
      amount: shareAmount,
      remainder: { cp: 0, sp: 0, ep: 0, gp: 0, pp: 0, nuyen: 0, cash: 0 },
    });
  }

  return results;
}

/**
 * Get transaction history for a character
 */
export async function getTransactionHistory(characterId: string, limit: number = 50) {
  return prisma.currencyTransaction.findMany({
    where: { characterId },
    orderBy: { createdAt: 'desc' },
    take: limit,
    include: {
      fromContainer: { select: { id: true, name: true } },
      toContainer: { select: { id: true, name: true } },
      createdBy: { select: { id: true, displayName: true } },
    },
  });
}

/**
 * Create a currency container linked to an inventory container
 */
export async function createCurrencyContainer(
  characterId: string,
  name: string,
  inventoryContainerId: string,
  sortOrder: number = 0
) {
  return prisma.currencyContainer.create({
    data: {
      characterId,
      containerId: inventoryContainerId,
      name,
      sortOrder,
    },
  });
}

/**
 * Get character's game system
 */
async function getCharacterGameSystem(characterId: string, tx: Prisma.TransactionClient): Promise<GameSystem> {
  const character = await tx.character.findUnique({
    where: { id: characterId },
    select: { gameSystem: true },
  });
  return character?.gameSystem || GameSystem.DND_5E;
}

/**
 * Get conversion rates for a game system
 */
export function getConversionRates(gameSystem: GameSystem): Record<string, number> {
  switch (gameSystem) {
    case GameSystem.DND_5E_2024:
    case GameSystem.DND_5E:
      return DND_CONVERSION_RATES;
    case GameSystem.PATHFINDER_2E:
      return PF2E_CONVERSION_RATES;
    case GameSystem.SHADOWRUN_6E:
      return SHADOWRUN_RATES;
    case GameSystem.CALL_OF_CTHULHU_7E:
      return COC_RATES;
    default:
      return DND_CONVERSION_RATES;
  }
}

/**
 * Convert from lowest denomination to structured currency
 */
export function convertFromLowest(
  totalInLowest: number, 
  rates: Record<string, number>, 
  gameSystem: GameSystem
): CurrencyAmount {
  let remaining = totalInLowest;
  const result: CurrencyAmount = { cp: 0, sp: 0, ep: 0, gp: 0, pp: 0, nuyen: 0, cash: 0 };

  if (gameSystem === GameSystem.DND_5E || gameSystem === GameSystem.DND_5E_2024) {
    result.pp = Math.floor(remaining / rates.PP);
    remaining %= rates.PP;
    result.gp = Math.floor(remaining / rates.GP);
    remaining %= rates.GP;
    result.ep = Math.floor(remaining / rates.EP);
    remaining %= rates.EP;
    result.sp = Math.floor(remaining / rates.SP);
    remaining %= rates.SP;
    result.cp = remaining;
  } else if (gameSystem === GameSystem.PATHFINDER_2E) {
    result.pp = Math.floor(remaining / rates.PP);
    remaining %= rates.PP;
    result.gp = Math.floor(remaining / rates.GP);
    remaining %= rates.GP;
    result.sp = Math.floor(remaining / rates.SP);
    remaining %= rates.SP;
    result.cp = remaining;
  } else if (gameSystem === GameSystem.SHADOWRUN_6E) {
    result.nuyen = remaining;
  } else if (gameSystem === GameSystem.CALL_OF_CTHULHU_7E) {
    result.cash = remaining;
  }

  return result;
}

/**
 * Get currency value from container in lowest denomination
 */
function getContainerCurrencyValue(
  container: CurrencyContainer, 
  currency: string, 
  _rates: Record<string, number>
): number {
  switch (currency) {
    case 'CP': return container.cp;
    case 'SP': return container.sp;
    case 'EP': return container.ep;
    case 'GP': return container.gp;
    case 'PP': return container.pp;
    case 'NUYEN': return container.nuyen;
    case 'CASH': return container.cash;
    default: return 0;
  }
}

/**
 * Decrement currency in transaction
 */
async function decrementCurrency(
  tx: Prisma.TransactionClient,
  containerId: string, 
  currency: z.infer<typeof convertCurrencySchema>['fromCurrency'],
  amount: number
) {
  const fieldMap: Record<z.infer<typeof convertCurrencySchema>['fromCurrency'], keyof CurrencyContainer> = {
    CP: 'cp',
    SP: 'sp',
    EP: 'ep',
    GP: 'gp',
    PP: 'pp',
    NUYEN: 'nuyen',
    CASH: 'cash',
  };
  
  const field = fieldMap[currency];
  if (!field) throw new Error(`Unknown currency: ${currency}`);
  
  await tx.currencyContainer.update({
    where: { id: containerId },
    data: { [field]: { decrement: amount } },
  });
}

/**
 * Increment currency in transaction
 */
async function incrementCurrency(
  tx: Prisma.TransactionClient,
  containerId: string, 
  currency: z.infer<typeof convertCurrencySchema>['fromCurrency'],
  amount: number
) {
  const fieldMap: Record<z.infer<typeof convertCurrencySchema>['fromCurrency'], keyof CurrencyContainer> = {
    CP: 'cp',
    SP: 'sp',
    EP: 'ep',
    GP: 'gp',
    PP: 'pp',
    NUYEN: 'nuyen',
    CASH: 'cash',
  };
  
  const field = fieldMap[currency];
  if (!field) throw new Error(`Unknown currency: ${currency}`);
  
  await tx.currencyContainer.update({
    where: { id: containerId },
    data: { [field]: { increment: amount } },
  });
}

/**
 * Record a currency transaction
 */
async function recordTransaction(tx: Prisma.TransactionClient, data: {
  characterId: string;
  fromContainerId?: string;
  toContainerId?: string;
  type: TransactionType;
  cp?: number;
  sp?: number;
  ep?: number;
  gp?: number;
  pp?: number;
  nuyen?: number;
  cash?: number;
  custom?: Record<string, number>;
  description: string;
  sourceType: string;
  sourceId?: string;
  createdById: string;
}) {
  await tx.currencyTransaction.create({
    data: {
      characterId: data.characterId,
      fromContainerId: data.fromContainerId,
      toContainerId: data.toContainerId,
      type: data.type,
      cp: data.cp || 0,
      sp: data.sp || 0,
      ep: data.ep || 0,
      gp: data.gp || 0,
      pp: data.pp || 0,
      nuyen: data.nuyen || 0,
      cash: data.cash || 0,
      custom: data.custom,
      description: data.description,
      sourceType: data.sourceType,
      sourceId: data.sourceId,
      createdById: data.createdById,
    },
  });
}

/**
 * Merge custom currency objects
 */
export function mergeCustom(a?: Record<string, number>, b?: Record<string, number>): Record<string, number> {
  const result = { ...a };
  if (b) {
    for (const [key, value] of Object.entries(b)) {
      result[key] = (result[key] || 0) + value;
    }
  }
  return result;
}

export default {
  getCurrencyContainers,
  getTotalCurrency,
  getContainerCurrency,
  addCurrency,
  removeCurrency,
  transferCurrency,
  autoConvertCurrency,
  convertCurrency,
  formatCurrency,
  formatCurrencyWithContainer,
  splitCurrencyEvenly,
  getTransactionHistory,
  createCurrencyContainer,
};
