// This file holds material under the ORC License, beside CrazyVTT's own code under the AGPL-3.0.
// See GAME_CONTENT_NOTICES.md for the notice and credits.

// ============================================
// Character handlers: character.hp.update, character.hp.temporary,
// character.hitdice.spend
// Players act on their own characters; the GM may act on any of them.
// ============================================

import { Server } from 'socket.io';
import type { Character, Prisma } from '@prisma/client';
import { AuthenticatedSocket } from '../auth';
import { prisma } from '../../config/database';
import logger from '../../utils/logger';
import { extractCharacterHp, sameCharacterHp } from '../../utils/characterHp';
import { toJson } from '../../utils/prisma-json';
import { systemEntry } from '../../game-systems/registry';
import { PACKAGE_SHEET_NUMBER_MAX } from '../../utils/rules/packageSheet';
import { GAME_SYSTEM_NOT_AVAILABLE } from '../../game-systems';
import { sheetUnavailable } from '../../utils/gmNotes';
import type { FifthEditionCharacterData } from '../../validators/game-systems/fifthEdition.schema';
import { withinCeiling } from '../shared';
import { emitCharacterUpdated } from '../utils';
import { characterInCampaign } from '../../utils/characterCampaign';
import { applyHitPointChange, currentOrMaximum, grantTemporaryHitPoints } from '../../utils/rules/hitPoints';
import type { SystemRules } from '../../utils/rules/systemRules';
import { CharacterTemporaryHpSchema, TEMPORARY_HP_PAYLOAD_REFUSAL } from '../../validators/characters';
import { GAME_SYSTEM_CHANGED, GameSystemChanged, holdToLoadedPackage } from '../../services/gameSystemAccess';

/** The largest change of hit points one event may make, either way. */
const MAX_HP_DELTA = 100_000;

/** The hit point block of a character blob, the part these handlers touch. */
interface HpBlock {
  current?: unknown;
  temporary?: unknown;
}
/** One hit dice pool as it sits in the blob, read loosely: only `remaining` is touched. */
type HitDiceEntry = Partial<Record<keyof NonNullable<FifthEditionCharacterData['hitDice']>[number], unknown>>;
interface CharacterHitDiceData {
  hitDice?: unknown;
  [key: string]: unknown;
}
/** A sheet, of which only the block its system keeps hit points in is read. */
type CharacterHpData = Record<string, unknown>;

type Refusal = { error: string };

/** Whether a stored value is a sheet at all: an object, not a list. */
function isSheet(stored: unknown): stored is CharacterHpData {
  return typeof stored === 'object' && stored !== null && !Array.isArray(stored);
}

/** The hit point block a sheet keeps under `field`, read loosely; null when it keeps none there. */
function hpBlockOf(sheet: CharacterHpData, field: string): HpBlock | null {
  const block = sheet[field];
  return typeof block === 'object' && block !== null ? block : null;
}

/** What a grant is answered for a character whose game system has hit points and no temporary ones. */
const NO_TEMPORARY_HIT_POINTS = 'This game system keeps no temporary hit points';

/** A sheet with `hp` as the live table sends it: `{ current, max, temp }`. */
type HpChange = { data: CharacterHpData; hp: { current: number; max: number; temp: number } };

/**
 * The most hit points the sheet says its character has, by its system's
 * rules; null when it says none, or is no sheet. A system CrazyVTT ships
 * writes the maximum in the hit point block; a package gives its own number,
 * works it out by a formula or reads the one the sheet stores, and only the
 * last is in the block.
 */
function maximumOf(rules: SystemRules, stored: unknown): number | null {
  return isSheet(stored) ? rules.hitPointMaximum(stored) : null;
}

/**
 * The sheet with `delta` applied to its current hit points, or why it cannot
 * be. Where the sheet keeps hit points, and how they change, its system's
 * rules say: utils/rules/systemRules.ts for a system CrazyVTT ships, and for
 * an installed package the resource its table names (packageEntry.ts). In
 * 5E and Fantasy d20, and for a package, damage takes temporary hit points
 * first and only the rest comes off current hit points, which stay between 0
 * and the maximum; healing does not restore temporary ones (both rulebooks
 * say so). A Horror d100 character's hit points, and a package's that say
 * belowZero, stop at the maximum alone: damage takes them below 0, a
 * package's no further than `lowest`, the most its sheet may hold.
 *
 * Only the HP-bearing corner of the sheet is written, and in it only current
 * hit points and, where the system has them, temporary ones: a maximum the
 * system gives or works out is not stored. The values stay `unknown` until
 * the checks below establish they are numbers.
 */
function applyHpDelta(rules: SystemRules, stored: unknown, delta: number, lowest: number): HpChange | Refusal {
  const rule = rules.hitPoints;
  if (!rule) return { error: 'HP tracking not supported for this game system' };
  const max = maximumOf(rules, stored);
  if (!isSheet(stored) || max === null) return { error: 'Character does not have HP tracking' };
  // A package's resource may not be written yet: its maximum is the
  // package's, and its current value reads as full until a change is made.
  const block = hpBlockOf(stored, rule.field) ?? {};
  const held = currentOrMaximum(block.current, max);
  // A sheet with no temporary hit points has none to take damage first,
  // whatever its block holds under that name.
  const heldTemp = rule.temporary && typeof block.temporary === 'number' ? Math.max(0, block.temporary) : 0;
  const changed = applyHitPointChange({ current: held, max, temp: heldTemp }, delta);
  const temp = changed.temp;
  // Where hit points do not stop at 0, a character can lose more than they
  // have and the number below 0 is kept track of (open d100 rules, p. 14,
  // Hit Points). Healing stops at the maximum everywhere.
  const current = rule.stopsAtZero ? changed.current : Math.max(lowest, Math.min(max, held + delta + (heldTemp - temp)));
  const hp = temp !== heldTemp ? { ...block, current, temporary: temp } : { ...block, current };
  return { data: { ...stored, [rule.field]: hp }, hp: { current, max, temp } };
}

/** The sheet with one die spent from the pool at `index`, or why it cannot be. */
function spendHitDie(stored: unknown, index: number): { data: CharacterHitDiceData } | Refusal {
  const charData = stored as CharacterHitDiceData;
  const pools = Array.isArray(charData?.hitDice) ? (charData.hitDice as HitDiceEntry[]) : null;
  if (!pools || !pools[index]) return { error: 'No hit dice pool at that position' };
  const remaining = typeof pools[index].remaining === 'number' ? (pools[index].remaining as number) : 0;
  if (remaining <= 0) return { error: 'No hit dice remaining to spend' };
  const hitDice = pools.map((entry, at) => (at === index ? { ...entry, remaining: remaining - 1 } : entry));
  return { data: { ...charData, hitDice } };
}

/**
 * The sheet with `temporary` temporary hit points in place of any it had, or
 * why it cannot be. They never add together (grantTemporaryHitPoints): the
 * character keeps the ones it has, which changes nothing, or takes these.
 * Only the temporary part of the block is written.
 */
function takeTemporaryHp(rules: SystemRules, stored: unknown, temporary: number): HpChange | Refusal {
  const rule = rules.hitPoints;
  // A sheet with hit points and no temporary ones: the Horror d100 sheet,
  // and a package's whose resource has no temporary part.
  if (rule && !rule.temporary) return { error: NO_TEMPORARY_HIT_POINTS };
  const block = rule && isSheet(stored) ? hpBlockOf(stored, rule.field) : null;
  const heldTemp = typeof block?.temporary === 'number' ? block.temporary : 0;
  const grant = grantTemporaryHitPoints(heldTemp, temporary, rules);
  if (!rule || !grant) return { error: 'Temporary hit points are not tracked for this game system' };
  const max = maximumOf(rules, stored);
  if (!isSheet(stored) || max === null) return { error: 'Character does not have HP tracking' };
  const current = currentOrMaximum(block?.current, max);
  return { data: { ...stored, [rule.field]: { ...block, temporary: grant.take } }, hp: { current, max, temp: grant.take } };
}

/**
 * The character `characterId` names, when this socket may change it: one of
 * its campaign's, as the REST routes judge it, and the socket's own unless
 * it is the GM's; a spectator changes none. Otherwise the refusal is sent,
 * `notYours` to a player on someone else's character, and the answer is null.
 */
async function characterToChange(socket: AuthenticatedSocket, campaignId: string, characterId: string, notYours: string): Promise<Character | null> {
  const { role, userId } = socket;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character) {
    socket.emit('error', { message: 'Character not found' });
    return null;
  }
  if (!(await characterInCampaign(character, campaignId))) {
    socket.emit('error', { message: 'Character is not in this campaign' });
    return null;
  }
  // A spectator is watching, not playing: not even a character they own,
  // since a token bound to it follows the sheet on every screen. The GM
  // can still cover for them.
  if (role === 'SPECTATOR') {
    socket.emit('error', { message: 'Spectators cannot change a character' });
    return null;
  }
  if (character.userId !== userId && role !== 'GM') {
    socket.emit('error', { message: notYours });
    return null;
  }
  // A sheet of an installed game system the server cannot read is not changed.
  if (sheetUnavailable(character.gameSystem)) {
    socket.emit('error', { message: GAME_SYSTEM_NOT_AVAILABLE });
    return null;
  }
  return character;
}

/**
 * Inside a change's transaction: takes the character's row lock and reads
 * its sheet afresh, for a change made by the game system `character` was
 * read on before the lock. Throws GameSystemChanged, which undoes the
 * transaction, when the character is on another system now: the removal of
 * its package converted it to a Flexible sheet, which the change would
 * otherwise write a package's key into. Null when the character is gone.
 */
async function lockedOnSystem(tx: Prisma.TransactionClient, character: Character, actorId: string): Promise<{ data: Prisma.JsonValue } | null> {
  await tx.$queryRaw`SELECT id FROM "Character" WHERE id = ${character.id} FOR UPDATE`;
  const fresh = await tx.character.findUnique({ where: { id: character.id }, select: { data: true, gameSystem: true, userId: true, campaignId: true } });
  if (!fresh || !fresh.campaignId || fresh.campaignId !== character.campaignId || fresh.userId !== character.userId) return null;
  // A GM transfer, removal or reassignment can occur while the row lock is
  // pending. Keep both memberships stable until this write commits.
  const members = await tx.$queryRaw<{ userId: string; role: string }[]>`
    SELECT "userId", "role" FROM "CampaignMembership"
    WHERE "campaignId" = ${fresh.campaignId} AND "userId" IN (${actorId}, ${fresh.userId})
    ORDER BY "userId" FOR SHARE
  `;
  const actor = members.find(member => member.userId === actorId);
  if (!actor || !members.some(member => member.userId === fresh.userId)) return null;
  if (actor.role !== 'GM' && (actor.role !== 'PLAYER' || actorId !== fresh.userId)) return null;
  if (fresh.gameSystem !== character.gameSystem) throw new GameSystemChanged();
  return fresh;
}

// Older sheets store the pool size inside "5d10". An unknown or
// contradictory size must never cost the character dice they already have.
function poolMaximum(pool: HitDiceEntry): number | null {
  const packed = typeof pool?.total === 'string' ? /^\s*(\d+)\s*d\s*\d+\s*$/i.exec(pool.total) : null;
  const max = pool?.maximum ?? (packed ? Number(packed[1]) : null);
  const left = pool?.remaining ?? 0;
  return typeof max === 'number' && Number.isSafeInteger(max) && typeof left === 'number' && max >= left && left >= 0
    ? max : null;
}

function restedSheet(sheet: CharacterHpData, long: boolean): CharacterHpData {
  const result = { ...sheet };
  if (long) {
    if (isSheet(sheet.hp) && typeof sheet.hp.maximum === 'number') {
      result.hp = { ...sheet.hp, current: sheet.hp.maximum, temporary: 0 };
    }
    if (sheet.deathSaves) result.deathSaves = { successes: 0, failures: 0 };
    if (typeof sheet.exhaustionLevel === 'number' && sheet.exhaustionLevel > 0) result.exhaustionLevel = sheet.exhaustionLevel - 1;
    if (Array.isArray(sheet.hitDice)) {
      const pools: HitDiceEntry[] = sheet.hitDice;
      const maxima = pools.map(poolMaximum);
      const total = maxima.reduce<number>((sum, max) => sum + (max ?? 0), 0);
      // Classic recovery is one allowance for the character, in sheet order.
      let budget = sheet.rulesetVersion === '2024' ? total : Math.max(1, Math.floor(total / 2));
      result.hitDice = pools.map((pool, index) => {
        const max = maxima[index];
        if (max == null) return pool;
        const left = typeof pool.remaining === 'number' ? pool.remaining : 0;
        const gain = Math.min(budget, max - left);
        budget -= gain;
        return gain ? { ...pool, remaining: left + gain } : pool;
      });
    }
  }
  // Pact Magic recharges on either rest. Do not refill other casters'
  // slots on a short rest, or create slots on a cantrip-only sheet.
  const caster = sheet.spellcasting;
  if (isSheet(caster) && isSheet(caster.slots) &&
      (long || /^warlock$/i.test(String(caster.class || sheet.class || '').trim()))) {
    const slots = { ...caster.slots };
    for (const [level, slot] of Object.entries(slots)) {
      if (isSheet(slot) && typeof slot.total === 'number') slots[level] = { total: slot.total, expended: 0 };
    }
    result.spellcasting = { ...caster, slots };
  }
  if (Array.isArray(sheet.inventory)) {
    result.inventory = sheet.inventory.map((item: unknown) => {
      if (!isSheet(item) || !isSheet(item.charges)) return item;
      const { max, recharge } = item.charges;
      const when = typeof recharge === 'string' ? recharge.trim().toLowerCase() : '';
      if (typeof max !== 'number' || !(when === 'short rest' || (long && when === 'long rest'))) return item;
      return { ...item, charges: { ...item.charges, current: max } };
    });
  }
  return result;
}

export function registerCharacterHandlers(io: Server, socket: AuthenticatedSocket): void {
  // A socket may authenticate to another table while a transaction waits.
  // Capture the sender and destination before the first await in each handler.
  socket.on('character.hp.update', async (data: { characterId: string; delta: number }) => {
    try {
      const { campaignId, userId } = socket;
      if (!campaignId || !userId) {
        socket.emit('error', { message: 'Not authenticated to a campaign' });
        return;
      }

      // Each change holds the character's row for a transaction, so a burst
      // of them would hold every database connection the instance has.
      if (!withinCeiling(socket, 'character.hp.update')) return;

      const { characterId, delta } = data;

      if (typeof characterId !== 'string' || !characterId || typeof delta !== 'number' || !Number.isFinite(delta)) {
        socket.emit('error', { message: 'characterId (string) and delta (number) are required' });
        return;
      }
      // Sheets store whole hit points: half a point was stored as 7.5, which
      // the sheet's schema then refused on every save.
      if (!Number.isInteger(delta) || Math.abs(delta) > MAX_HP_DELTA) {
        socket.emit('error', { message: `delta must be a whole number of hit points from -${MAX_HP_DELTA} to ${MAX_HP_DELTA}` });
        return;
      }

      // The character's owner, or the GM.
      const character = await characterToChange(socket, campaignId, characterId, 'You do not have permission to update this character\'s HP');
      if (!character) return;

      // Read and written under the row's lock, afresh. Reading before the
      // lock and writing the whole sheet back undid any save that landed in
      // between; a save arriving now waits for this one instead.
      const outcome = await prisma.$transaction(async (tx) => {
        const fresh = await lockedOnSystem(tx, character, userId);
        if (!fresh) return { error: 'Character not found' } as const;
        // A Horror d100 sheet still in the shape before 1.7.0 is converted,
        // and stored converted with its hit points changed.
        const entry = systemEntry(character.gameSystem);
        const read = entry.sheetConversion?.asRead(fresh.data) ?? fresh.data;
        // A package's sheet holds no number further below zero than its limit; a Horror d100 sheet's hit points have no lowest.
        const applied = applyHpDelta(entry.rules, read, delta, entry.kind === 'package' ? -PACKAGE_SHEET_NUMBER_MAX : -Infinity);
        if ('error' in applied) return applied;
        await tx.character.update({ where: { id: characterId }, data: { data: toJson(applied.data) } });
        // Written by the package as the registry holds it: one an update has just replaced is not stored.
        await holdToLoadedPackage(tx, entry);
        return applied;
      });
      if ('error' in outcome) {
        socket.emit('error', { message: outcome.error });
        return;
      }
      const { current, max, temp } = outcome.hp;

      // Broadcast updated HP to all campaign members
      io.to(campaignId).emit('character.hp.updated', {
        characterId,
        hp: { current, max, temp },
      });

    } catch (error) {
      if (error instanceof GameSystemChanged) {
        socket.emit('error', { message: GAME_SYSTEM_CHANGED.message });
        return;
      }
      logger.error('character.hp.update failed', { err: error });
      socket.emit('error', { message: 'Failed to update character HP' });
    }
  });

  /**
   * CHARACTER.HP.TEMPORARY: the character takes `temporary` temporary hit
   * points in place of any it has. Temporary hit points never add together,
   * and a character that has some chooses between keeping those, which
   * changes nothing, and taking the new ones, which is this. Same permission
   * rule as HP.
   */
  socket.on('character.hp.temporary', async (data: unknown) => {
    try {
      const { campaignId, userId } = socket;
      if (!campaignId || !userId) {
        socket.emit('error', { message: 'Not authenticated to a campaign' });
        return;
      }

      if (!withinCeiling(socket, 'character.hp.temporary')) return;

      const parsed = CharacterTemporaryHpSchema.safeParse(data);
      if (!parsed.success) {
        socket.emit('error', { message: parsed.error.issues[0]?.message ?? TEMPORARY_HP_PAYLOAD_REFUSAL });
        return;
      }
      const { characterId, temporary } = parsed.data;

      const character = await characterToChange(socket, campaignId, characterId, 'You do not have permission to update this character\'s HP');
      if (!character) return;

      // Under the row's lock and read afresh, for the reason given for hit
      // points above.
      const outcome = await prisma.$transaction(async (tx) => {
        const fresh = await lockedOnSystem(tx, character, userId);
        if (!fresh) return { error: 'Character not found' } as const;
        const entry = systemEntry(character.gameSystem);
        const taken = takeTemporaryHp(entry.rules, fresh.data, temporary);
        if ('error' in taken) return taken;
        await tx.character.update({ where: { id: characterId }, data: { data: toJson(taken.data) } });
        await holdToLoadedPackage(tx, entry);
        return taken;
      });
      if ('error' in outcome) {
        socket.emit('error', { message: outcome.error });
        return;
      }

      io.to(campaignId).emit('character.hp.updated', { characterId, hp: outcome.hp });
    } catch (error) {
      if (error instanceof GameSystemChanged) {
        socket.emit('error', { message: GAME_SYSTEM_CHANGED.message });
        return;
      }
      logger.error('character.hp.temporary failed', { err: error });
      socket.emit('error', { message: 'Failed to update character HP' });
    }
  });

  /**
   * CHARACTER.HITDICE.SPEND — spend one 5E hit die.
   *
   * The roll itself goes through `dice.roll` like every other roll; this only
   * decrements the pool, so the count cannot be inflated by a client that
   * simply declines to send it. Same permission rule as HP: the character's
   * owner, or the GM covering for an absent player.
   */
  socket.on('character.hitdice.spend', async (data: { characterId: string; index: number }) => {
    try {
      const { campaignId, userId } = socket;
      if (!campaignId || !userId) {
        socket.emit('error', { message: 'Not authenticated to a campaign' });
        return;
      }

      if (!withinCeiling(socket, 'character.hitdice.spend')) return;

      const { characterId, index } = data ?? {};

      if (typeof characterId !== 'string' || !characterId || typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
        socket.emit('error', { message: 'characterId (string) and index (integer) are required' });
        return;
      }

      // As for hit points: the character's owner, or the GM.
      const character = await characterToChange(socket, campaignId, characterId, 'You do not have permission to spend this character\'s hit dice');
      if (!character) return;

      if (!systemEntry(character.gameSystem).rules.hitDice) {
        socket.emit('error', { message: 'Hit dice are not tracked for this game system' });
        return;
      }

      // Under the row's lock and read afresh, for the reason given for hit
      // points above.
      const outcome = await prisma.$transaction(async (tx) => {
        const fresh = await lockedOnSystem(tx, character, userId);
        if (!fresh) return { error: 'Character not found' } as const;
        const spent = spendHitDie(fresh.data, index);
        if ('error' in spent) return spent;
        return { updated: await tx.character.update({ where: { id: characterId }, data: { data: toJson(spent.data) } }) };
      });
      if ('error' in outcome) {
        socket.emit('error', { message: outcome.error });
        return;
      }
      const updated = outcome.updated;

      // The sheet blob changed, so this goes out as `character.updated` — the
      // event an open character sheet already refreshes on — rather than a
      // narrow one of its own that nothing would listen to. No token art or
      // name changed, so nothing needs to repaint the map.
      // The sheet as each member may read it: the GM's Notes to the GM alone.
      await emitCharacterUpdated(campaignId, updated, {
        characterId,
        userId,
        tokensChanged: false,
      });

    } catch (error) {
      if (error instanceof GameSystemChanged) {
        socket.emit('error', { message: GAME_SYSTEM_CHANGED.message });
        return;
      }
      logger.error('character.hitdice.spend failed', { err: error });
      socket.emit('error', { message: 'Failed to spend hit die' });
    }
  });

  /**
   * CHARACTER.REST — Long Rest / Short Rest automated recovery engine (PRD §5, §10.3)
   * Automatically recovers hit points, refreshes expended spell slots, resets death saves,
   * and replenishes hit dice per 5e rules.
   */
  socket.on('character.rest', async (data: { characterId: string; restType: 'short' | 'long' }) => {
    try {
      const { campaignId, userId } = socket;
      if (!campaignId || !userId) {
        socket.emit('error', { message: 'Not authenticated to a campaign' });
        return;
      }

      if (!withinCeiling(socket, 'character.rest')) return;

      const { characterId, restType } = data && typeof data === 'object' && !Array.isArray(data) ? data : { characterId: '', restType: undefined };
      if (typeof characterId !== 'string' || !characterId || (restType !== 'short' && restType !== 'long')) {
        socket.emit('error', { message: 'characterId and valid restType ("short" | "long") are required' });
        return;
      }

      const character = await characterToChange(
        socket,
        campaignId,
        characterId,
        'You do not have permission to rest this character',
      );
      if (!character) return;

      if (character.gameSystem !== 'FIFTH_EDITION') {
        socket.emit('error', { message: 'Automated rest recovery is only supported for D&D 5e characters' });
        return;
      }

      const outcome = await prisma.$transaction(async (tx) => {
        const fresh = await lockedOnSystem(tx, character, userId);
        if (!fresh) return { error: 'Character not found' } as const;

        if (!isSheet(fresh.data)) return { error: 'Invalid character sheet' } as const;
        const sheetData = restedSheet(fresh.data, restType === 'long');
        if (JSON.stringify(sheetData) === JSON.stringify(fresh.data)) return null;
        const { rules } = systemEntry(character.gameSystem);
        const before = extractCharacterHp(rules, fresh.data);
        const hp = extractCharacterHp(rules, sheetData);
        const updated = await tx.character.update({ where: { id: characterId }, data: { data: toJson(sheetData) } });
        return { updated, hp: sameCharacterHp(before, hp) ? null : hp };
      });
      if (!outcome) return;

      if ('error' in outcome) {
        socket.emit('error', { message: outcome.error });
        return;
      }

      // Broadcast character updated to table
      await emitCharacterUpdated(campaignId, outcome.updated, {
        characterId,
        userId,
        tokensChanged: false,
      });

      if (outcome.hp) io.to(campaignId).emit('character.hp.updated', { characterId, hp: outcome.hp });
      logger.info('character.rest applied', { characterId, restType, userId });
    } catch (error) {
      logger.error('character.rest failed', { err: error });
      socket.emit('error', { message: 'Failed to process character rest' });
    }
  });

  /**
   * CHARACTER.SPELLSLOT.USE — Deduct or refund a spell slot on cast (PRD §5, §10.3)
   */
  socket.on('character.spellslot.use', async (data: { characterId: string; level: number; delta: number }) => {
    try {
      const { campaignId, userId } = socket;
      if (!campaignId || !userId) {
        socket.emit('error', { message: 'Not authenticated to a campaign' });
        return;
      }

      if (!withinCeiling(socket, 'character.spellslot.use')) return;

      const { characterId, level, delta } = data && typeof data === 'object' && !Array.isArray(data)
        ? data
        : { characterId: '', level: NaN, delta: NaN };
      if (
        typeof characterId !== 'string' || !characterId ||
        typeof level !== 'number' || !Number.isInteger(level) || level < 1 || level > 9 ||
        typeof delta !== 'number' || !Number.isInteger(delta) || Math.abs(delta) > 100
      ) {
        socket.emit('error', { message: 'characterId, integer level (1-9), and integer delta are required' });
        return;
      }

      const character = await characterToChange(
        socket,
        campaignId,
        characterId,
        'You do not have permission to modify this character\'s spell slots',
      );
      if (!character) return;

      if (character.gameSystem !== 'FIFTH_EDITION') {
        socket.emit('error', { message: 'Spell slot tracking is only supported for D&D 5e characters' });
        return;
      }

      const outcome = await prisma.$transaction(async (tx) => {
        const fresh = await lockedOnSystem(tx, character, userId);
        if (!fresh) return { error: 'Character not found' } as const;

        const sheetData = { ...(fresh.data as Record<string, unknown>) };
        if (!sheetData.spellcasting || typeof sheetData.spellcasting !== 'object') {
          return { error: 'Character has no spellcasting slots' } as const;
        }

        const spellcasting = { ...(sheetData.spellcasting as Record<string, unknown>) };
        const slots = { ...(spellcasting.slots as Record<string, { total?: unknown; expended?: unknown; used?: unknown }>) };
        const lvlKey = String(level);
        const slot = slots[lvlKey];
        if (!slot || typeof slot.total !== 'number' || slot.total <= 0) {
          return { error: 'No spell slots at this level' } as const;
        }
        const total = slot.total;
        const currentExpended = typeof slot?.expended === 'number' && Number.isFinite(slot.expended)
          ? slot.expended
          : (typeof slot?.used === 'number' && Number.isFinite(slot.used) ? slot.used : 0);

        const newExpended = Math.max(0, Math.min(total, currentExpended + delta));
        slots[lvlKey] = { total, expended: newExpended };
        spellcasting.slots = slots;
        sheetData.spellcasting = spellcasting;

        const updated = await tx.character.update({
          where: { id: characterId },
          data: { data: toJson(sheetData) },
        });

        return { updated, newExpended, total };
      });

      if ('error' in outcome) {
        socket.emit('error', { message: outcome.error });
        return;
      }

      await emitCharacterUpdated(campaignId, outcome.updated, {
        characterId,
        userId,
        tokensChanged: false,
      });

      logger.info('character.spellslot.use applied', { characterId, level, delta, newExpended: outcome.newExpended });
    } catch (error) {
      logger.error('character.spellslot.use failed', { err: error });
      socket.emit('error', { message: 'Failed to update spell slots' });
    }
  });
}
