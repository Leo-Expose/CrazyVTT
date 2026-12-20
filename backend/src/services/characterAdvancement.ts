/**
 * Character Advancement Service
 * Handles XP tracking, milestone levels, and level-up workflows for all game systems.
 */

import { CharacterAdvancement, GameSystem, Prisma } from '@prisma/client';
import { prisma } from '../config/database';

type HitDice = { total: number; used: number; sides: number }
  | Array<{ class: string; die: string; maximum: number; remaining: number }>;

interface CharacterData {
  class?: string;
  level?: number;
  experiencePoints?: number;
  stats?: { constitution?: { score?: number } };
  hp?: { current: number; maximum: number };
  classLevels?: Record<string, number>;
  abilities?: Record<string, number>;
  hitDice?: HitDice;
  advancement?: { proficiencyBonus?: number };
  [key: string]: unknown;
}

// D&D 5e XP thresholds by level (PHB p.15)
const DND5E_XP_THRESHOLDS = [
  0, 300, 900, 2700, 6500, 14000, 23000, 34000, 48000, 64000,
  85000, 100000, 120000, 140000, 165000, 195000, 225000, 265000, 305000, 355000
];

// PF2e XP per level (always 1000)
const PF2E_XP_PER_LEVEL = 1000;

// Hit die sizes by class (D&D 5e)
const HIT_DICE_BY_CLASS: Record<string, number> = {
  barbarian: 12,
  fighter: 10,
  paladin: 10,
  ranger: 10,
  bard: 8,
  cleric: 8,
  druid: 8,
  monk: 8,
  rogue: 8,
  warlock: 8,
  sorcerer: 6,
  wizard: 6,
};

// Proficiency bonus by level (D&D 5e)
const PROFICIENCY_BONUS_BY_LEVEL = [
  0, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 6, 6, 6
];

export interface CharacterAdvancementData {
  currentXp: number;
  lifetimeXp: number;
  level: number;
  xpToNextLevel: number;
  progressPercent: number;
  classLevels?: Record<string, number>;
  hitDice?: HitDice;
  proficiencyBonus: number;
  pendingLevelUp: boolean;
  pendingChoices?: {
    newLevel: number;
  };
  advancementLog: Array<{
    level: number;
    xpAtLevel: number;
    date: string;
    choices?: Record<string, unknown>;
  }>;
}

export interface LevelUpPreview {
  newLevel: number;
  hpOptions: { roll: string; average: number; conMod: number };
  classFeatures: Array<{ name: string; description: string }>;
  featOptions: string[];
  asiOptions: string[];
  spellOptions: string[];
  proficiencyBonus: number;
}

export interface HPOptions {
  roll: string;
  average: number;
  conMod: number;
}

function sheetProgress(data: CharacterData) {
  const level = data.level && Number.isInteger(data.level) && data.level >= 1 && data.level <= 20 ? data.level : 1;
  const xp = data.experiencePoints && Number.isSafeInteger(data.experiencePoints) && data.experiencePoints > 0 ? data.experiencePoints : 0;
  return { level, currentXp: BigInt(xp), lifetimeXp: BigInt(xp) };
}

function classInfo(data: CharacterData) {
  const name = Object.entries(data.classLevels ?? {}).sort((a, b) => b[1] - a[1])[0]?.[0] || data.class || 'fighter';
  const primaryClass = name.toLowerCase();
  const constitution = data.stats?.constitution?.score ?? data.abilities?.con ?? 10;
  return { name, primaryClass, hitDie: HIT_DICE_BY_CLASS[primaryClass] ?? 8, conMod: Math.floor((constitution - 10) / 2) };
}

/**
 * Get advancement data for a character
 */
export async function getAdvancement(characterId: string): Promise<CharacterAdvancementData | null> {
  const character = await prisma.character.findUnique({
    where: { id: characterId },
    select: { gameSystem: true, data: true, advancement: true },
  });
  if (!character) return null;

  const charData = (character.data as CharacterData | null) ?? {};
  const advancement = character.advancement ?? {
    ...sheetProgress(charData), pendingLevelUp: false, pendingChoices: null, advancementLog: [],
  };
  const gameSystem = character.gameSystem || GameSystem.DND_5E;
  const currentXp = Number(advancement.currentXp);
  const level = advancement.level;
  const { xpToNextLevel, progressPercent } = calculateXpProgress(currentXp, level, gameSystem);

  const { classLevels = {}, hitDice } = charData;

  return {
    currentXp,
    lifetimeXp: Number(advancement.lifetimeXp),
    level,
    xpToNextLevel,
    progressPercent,
    classLevels,
    hitDice,
    proficiencyBonus: calculateProficiencyBonus(level, gameSystem),
    pendingLevelUp: advancement.pendingLevelUp,
    pendingChoices: advancement.pendingChoices as CharacterAdvancementData['pendingChoices'] || undefined,
    advancementLog: (advancement.advancementLog as CharacterAdvancementData['advancementLog']) || [],
  };
}

/**
 * Calculate XP progress to next level
 */
function calculateXpProgress(currentXp: number, level: number, gameSystem: GameSystem): { xpToNextLevel: number; progressPercent: number } {
  if (level >= 20) return { xpToNextLevel: 0, progressPercent: 100 };
  let xpForCurrentLevel: number;
  let xpForNextLevel: number;

  switch (gameSystem) {
    case GameSystem.DND_5E: {
      xpForCurrentLevel = DND5E_XP_THRESHOLDS[level - 1] || 0;
      xpForNextLevel = DND5E_XP_THRESHOLDS[level] || DND5E_XP_THRESHOLDS[DND5E_XP_THRESHOLDS.length - 1];
      break;
    }
    case GameSystem.PATHFINDER_2E: {
      xpForCurrentLevel = (level - 1) * PF2E_XP_PER_LEVEL;
      xpForNextLevel = level * PF2E_XP_PER_LEVEL;
      break;
    }
    default: {
      xpForCurrentLevel = DND5E_XP_THRESHOLDS[level - 1] || 0;
      xpForNextLevel = DND5E_XP_THRESHOLDS[level] || DND5E_XP_THRESHOLDS[DND5E_XP_THRESHOLDS.length - 1];
    }
  }

  const xpInCurrentLevel = currentXp - xpForCurrentLevel;
  const xpNeededForNext = xpForNextLevel - xpForCurrentLevel;
  const progressPercent = Math.min(100, Math.max(0, (xpInCurrentLevel / xpNeededForNext) * 100));

  return {
    xpToNextLevel: Math.max(0, xpForNextLevel - currentXp),
    progressPercent,
  };
}

/**
 * Calculate proficiency bonus for level
 */
function calculateProficiencyBonus(level: number, gameSystem: GameSystem): number {
  if (gameSystem === GameSystem.PATHFINDER_2E) {
    return level; // PF2e uses level as proficiency
  }
  // D&D 5e
  if (level >= 1 && level <= 20) {
    return PROFICIENCY_BONUS_BY_LEVEL[level] || 2;
  }
  return 2;
}

export class AdvancementError extends Error {}

function serialize(row: CharacterAdvancement) {
  return { ...row, currentXp: Number(row.currentXp), lifetimeXp: Number(row.lifetimeXp) };
}

function append(history: Prisma.JsonValue, entry: Prisma.JsonObject) {
  return [...(Array.isArray(history) ? history : []), entry];
}

function targetLevel(row: CharacterAdvancement): number {
  const choices = row.pendingChoices as { newLevel?: number } | null;
  return Math.max(row.level, choices?.newLevel ?? row.level);
}

// The character row exists even before the first award. Lock it before
// reading either JSON document so two awards cannot overwrite each other.
async function lockCharacter(tx: Prisma.TransactionClient, characterId: string) {
  await tx.$queryRaw`SELECT id FROM "Character" WHERE id = ${characterId} FOR UPDATE`;
  return tx.character.findUniqueOrThrow({
    where: { id: characterId }, select: { gameSystem: true, data: true },
  });
}

async function grant(
  tx: Prisma.TransactionClient, characterId: string, award: { amount: number } | { newLevel: number },
  reason: string, userId: string
) {
  const character = await lockCharacter(tx, characterId);
  const sheet = (character.data as CharacterData | null) ?? {};
  const row = await tx.characterAdvancement.upsert({
    where: { characterId }, create: { characterId, ...sheetProgress(sheet) }, update: {},
  });
  const date = new Date().toISOString();
  let newLevel = targetLevel(row);
  const data: Prisma.CharacterAdvancementUpdateInput = {};
  let entry: Prisma.JsonObject;
  if ('amount' in award) {
    const xpAfter = Number(row.currentXp) + award.amount;
    data.currentXp = xpAfter;
    data.lifetimeXp = row.lifetimeXp + BigInt(award.amount);
    const system = character.gameSystem ?? GameSystem.DND_5E;
    if (system === GameSystem.PATHFINDER_2E) {
      newLevel = Math.max(newLevel, Math.min(20, 1 + Math.floor(xpAfter / PF2E_XP_PER_LEVEL)));
    } else if (system === GameSystem.DND_5E || system === GameSystem.DND_5E_2024) {
      while (newLevel < DND5E_XP_THRESHOLDS.length && xpAfter >= DND5E_XP_THRESHOLDS[newLevel]) newLevel++;
    }
    if (system === GameSystem.DND_5E || system === GameSystem.DND_5E_2024 || system === GameSystem.PATHFINDER_2E) {
      await tx.character.update({ where: { id: characterId }, data: {
        data: { ...sheet, experiencePoints: xpAfter } as Prisma.InputJsonValue,
      } });
    }
    entry = { type: 'xp_award', amount: award.amount, xpAfter, levelAfter: row.level, reason, date, userId };
  } else {
    if (award.newLevel <= newLevel) throw new AdvancementError('New level must exceed the current or pending level');
    newLevel = award.newLevel;
    data.milestones = append(row.milestones, { name: `Level ${newLevel}`, description: reason, date, xpAwarded: 0 });
    entry = { type: 'milestone', newLevel, reason, date, userId };
  }

  // Only confirmation applies a level and its choices to the sheet.
  const pendingLevelUp = newLevel > row.level;
  return serialize(await tx.characterAdvancement.update({
    where: { characterId },
    data: {
      ...data, pendingLevelUp, pendingChoices: pendingLevelUp ? { newLevel } : Prisma.DbNull,
      advancementLog: append(row.advancementLog, entry),
    },
  }));
}

export function awardXp(characterId: string, amount: number, reason: string, userId: string) {
  return prisma.$transaction(tx => grant(tx, characterId, { amount }, reason, userId));
}

export function awardXpBatch(awards: Array<{ characterId: string; amount: number }>, reason: string, userId: string) {
  return prisma.$transaction(async tx => {
    // Use a consistent lock order across overlapping batches.
    const ids = awards.map(award => award.characterId).sort();
    await tx.$queryRaw`SELECT id FROM "Character" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
    const results = [];
    for (const { characterId, amount } of awards) {
      results.push(await grant(tx, characterId, { amount }, reason, userId));
    }
    return results;
  });
}

export function awardMilestone(characterId: string, newLevel: number, reason: string, userId: string) {
  return prisma.$transaction(tx => grant(tx, characterId, { newLevel }, reason, userId));
}

/**
 * Get level-up preview with all choices
 */
export async function getLevelUpPreview(characterId: string): Promise<LevelUpPreview | null> {
  const advancement = await prisma.characterAdvancement.findUnique({
    where: { characterId },
  });

  if (!advancement || !advancement.pendingLevelUp) return null;

  const character = await prisma.character.findUnique({
    where: { id: characterId },
    select: { gameSystem: true, data: true },
  });

  if (!character) return null;

  const gameSystem = character.gameSystem || GameSystem.DND_5E;
  const newLevel = advancement.level + 1;

  const charData = (character.data as CharacterData) || {};
  const { primaryClass, hitDie, conMod } = classInfo(charData);
  const hpOptions: HPOptions = {
    roll: `1d${hitDie}`,
    average: Math.ceil(hitDie / 2) + 1,
    conMod,
  };

  // Get class features for new level
  const classFeatures = getClassFeaturesForLevel(primaryClass, newLevel, gameSystem);

  // Get feat options (if ASI level)
  const featOptions = newLevel % 4 === 0 ? getFeatOptions(gameSystem) : [];

  // Get ASI options
  const asiOptions = newLevel % 4 === 0 ? getAbilityScoreOptions() : [];

  // Get spell options
  const spellOptions = getSpellOptionsForLevel(primaryClass, newLevel, gameSystem);

  return {
    newLevel,
    hpOptions,
    classFeatures,
    featOptions,
    asiOptions,
    spellOptions,
    proficiencyBonus: calculateProficiencyBonus(newLevel, gameSystem),
  };
}

/**
 * Confirm level-up choices and apply them
 */
export async function confirmLevelUp(
  characterId: string,
  choices: {
    hpRoll?: number;
    classFeatures?: string[];
    feats?: string[];
    asi?: { ability1?: string; ability2?: string; feat?: string };
    spells?: string[];
  },
  userId: string
) {
  return prisma.$transaction(async tx => {
    const character = await lockCharacter(tx, characterId);
    const advancement = await tx.characterAdvancement.findUnique({ where: { characterId } });
    if (!advancement?.pendingLevelUp) throw new AdvancementError('No pending level up');

    const gameSystem = character.gameSystem || GameSystem.DND_5E;
    const newLevel = advancement.level + 1;
    const charData = character.data as Record<string, unknown> | null;

    const { name, primaryClass, hitDie, conMod } = classInfo(charData ?? {});
    const dnd = gameSystem === GameSystem.DND_5E || gameSystem === GameSystem.DND_5E_2024;
    if (dnd && choices.hpRoll && choices.hpRoll > hitDie) {
      throw new AdvancementError('Roll exceeds the hit die for this class');
    }
    const hpGain = dnd ? Math.max(1, (choices.hpRoll ?? hitDie / 2 + 1) + conMod) : (choices.hpRoll ?? 0);

    // Build advancement log entry
    const logEntry = {
      type: 'level_up',
      userId,
      xpAtLevel: Number(advancement.currentXp),
      level: newLevel,
      date: new Date().toISOString(),
      choices: {
        hpGain,
        classFeatures: choices.classFeatures || [],
        feats: choices.feats || [],
        asi: choices.asi || {},
        spells: choices.spells || [],
      },
    } as Prisma.JsonObject;

    // Update character data with new level info
    const updatedCharData: CharacterData = { ...charData, level: newLevel };
    if (updatedCharData.classLevels) {
      updatedCharData.classLevels[name] = (updatedCharData.classLevels[name] || 1) + 1;
    }
    if (dnd) {
      updatedCharData.proficiencyBonus = calculateProficiencyBonus(newLevel, gameSystem);
      const hp = updatedCharData.hp;
      if (hp && typeof hp.current === 'number' && typeof hp.maximum === 'number') {
        updatedCharData.hp = { ...hp, current: hp.current + hpGain, maximum: hp.maximum + hpGain };
      }
      const dice = updatedCharData.hitDice;
      if (Array.isArray(dice)) {
        const pool = dice.find(die => die.class?.toLowerCase() === primaryClass);
        if (pool) {
          pool.maximum = (pool.maximum ?? 0) + 1;
          pool.remaining += 1;
        }
      } else if (dice) {
        dice.total += 1;
        dice.sides = hitDie;
      }
    }

    // Update proficiency bonus
    if (updatedCharData.advancement) {
      updatedCharData.advancement.proficiencyBonus = calculateProficiencyBonus(newLevel, gameSystem);
    }

    const pendingLevelUp = targetLevel(advancement) > newLevel;
    const updatedAdvancement = await tx.characterAdvancement.update({
      where: { characterId },
      data: {
        level: newLevel,
        pendingLevelUp,
        pendingChoices: pendingLevelUp ? undefined : Prisma.DbNull,
        advancementLog: append(advancement.advancementLog, logEntry),
      },
    });

    // Update character data
    await tx.character.update({
      where: { id: characterId },
      data: {
        data: updatedCharData as Prisma.InputJsonValue,
      },
    });

    return serialize(updatedAdvancement);
  });
}

/**
 * Roll hit points for level up
 */
export async function rollHitPoints(_characterId: string, className: string): Promise<{ roll: number; average: number; sides: number }> {
  const sides = HIT_DICE_BY_CLASS[className.toLowerCase()] || 8;
  const roll = Math.floor(Math.random() * sides) + 1;
  const average = Math.ceil(sides / 2) + 1;

  return { roll, average, sides };
}

/**
 * Get advancement log
 */
export async function getAdvancementLog(characterId: string): Promise<Array<{
  type: string;
  level?: number;
  amount?: number;
  reason?: string;
  date: string;
  xpAfter?: number;
  levelAfter?: number;
  choices?: Record<string, unknown>;
}>> {
  const advancement = await prisma.characterAdvancement.findUnique({
    where: { characterId },
    select: { advancementLog: true },
  });

  return (advancement?.advancementLog as Array<{
    type: string;
    level?: number;
    amount?: number;
    reason?: string;
    date: string;
    xpAfter?: number;
    levelAfter?: number;
    choices?: Record<string, unknown>;
  }>) || [];
}

// Helper functions for level-up options
function getClassFeaturesForLevel(className: string, level: number, _gameSystem: GameSystem): Array<{ name: string; description: string }> {
  // This would ideally query the compendium. For now, return common D&D 5e features.
  const features: Record<string, Record<number, Array<{ name: string; description: string }>>> = {
    fighter: {
      1: [{ name: 'Fighting Style', description: 'Choose a fighting style' }, { name: 'Second Wind', description: 'Regain 1d10+level HP as bonus action' }],
      2: [{ name: 'Action Surge', description: 'Take an additional action on your turn' }],
      3: [{ name: 'Martial Archetype', description: 'Choose a subclass' }],
      4: [{ name: 'ASI/Feat', description: 'Ability Score Improvement or Feat' }],
      5: [{ name: 'Extra Attack', description: 'Attack twice when you take the Attack action' }],
      6: [{ name: 'ASI/Feat', description: 'Ability Score Improvement or Feat' }],
      7: [{ name: 'Martial Archetype Feature', description: 'Subclass feature' }],
      8: [{ name: 'ASI/Feat', description: 'Ability Score Improvement or Feat' }],
      9: [{ name: 'Indomitable', description: 'Reroll a failed saving throw' }],
      10: [{ name: 'Martial Archetype Feature', description: 'Subclass feature' }],
      11: [{ name: 'Extra Attack (2)', description: 'Attack three times' }],
      12: [{ name: 'ASI/Feat', description: 'Ability Score Improvement or Feat' }],
      13: [{ name: 'Indomitable (2)', description: 'Reroll two failed saving throws' }],
      14: [{ name: 'Martial Archetype Feature', description: 'Subclass feature' }],
      15: [{ name: 'Extra Attack (3)', description: 'Attack four times' }],
      16: [{ name: 'ASI/Feat', description: 'Ability Score Improvement or Feat' }],
      17: [{ name: 'Action Surge (2)', description: 'Use Action Surge twice' }, { name: 'Indomitable (3)', description: 'Reroll three failed saving throws' }],
      18: [{ name: 'Martial Archetype Feature', description: 'Subclass feature' }],
      19: [{ name: 'ASI/Feat', description: 'Ability Score Improvement or Feat' }],
      20: [{ name: 'Extra Attack (3)', description: 'Attack four times (already)' }, { name: 'Martial Archetype Feature', description: 'Subclass capstone' }],
    },
    wizard: {
      1: [{ name: 'Spellcasting', description: 'Learn and cast wizard spells' }, { name: 'Arcane Recovery', description: 'Recover spell slots on short rest' }],
      2: [{ name: 'Arcane Tradition', description: 'Choose a subclass' }],
      3: [],
      4: [{ name: 'ASI/Feat', description: 'Ability Score Improvement or Feat' }],
      5: [],
      6: [{ name: 'Arcane Tradition Feature', description: 'Subclass feature' }],
      7: [],
      8: [{ name: 'ASI/Feat', description: 'Ability Score Improvement or Feat' }],
      9: [],
      10: [{ name: 'Arcane Tradition Feature', description: 'Subclass feature' }],
      11: [],
      12: [{ name: 'ASI/Feat', description: 'Ability Score Improvement or Feat' }],
      13: [],
      14: [{ name: 'Arcane Tradition Feature', description: 'Subclass feature' }],
      15: [],
      16: [{ name: 'ASI/Feat', description: 'Ability Score Improvement or Feat' }],
      17: [],
      18: [{ name: 'Spell Mastery', description: 'Cast two spells at will' }],
      19: [{ name: 'ASI/Feat', description: 'Ability Score Improvement or Feat' }],
      20: [{ name: 'Signature Spells', description: 'Two 3rd-level spells at will' }],
    },
    // Add more classes as needed
  };

  return features[className.toLowerCase()]?.[level] || [];
}

function getFeatOptions(gameSystem: GameSystem): string[] {
  if (gameSystem === GameSystem.PATHFINDER_2E) {
    return ['Ancestry Feat', 'Skill Feat', 'General Feat', 'Class Feat'];
  }
  return [
    'Actor', 'Alert', 'Athlete', 'Charger', 'Crossbow Expert', 'Defensive Duelist',
    'Dual Wielder', 'Dungeon Delver', 'Durable', 'Elemental Adept', 'Grappler',
    'Great Weapon Master', 'Heavily Armored', 'Heavy Armor Master', 'Inspiring Leader',
    'Keen Mind', 'Lightly Armored', 'Linguist', 'Lucky', 'Mage Slayer', 'Magic Initiate',
    'Martial Adept', 'Medium Armor Master', 'Mobile', 'Moderately Armored', 'Mounted Combatant',
    'Observant', 'Polearm Master', 'Resilient', 'Ritual Caster', 'Savage Attacker',
    'Sentinel', 'Sharpshooter', 'Shield Master', 'Skilled', 'Skulker', 'Spell Sniper',
    'Tavern Brawler', 'Tough', 'War Caster', 'Weapon Master'
  ];
}

function getAbilityScoreOptions(): string[] {
  return ['Strength', 'Dexterity', 'Constitution', 'Intelligence', 'Wisdom', 'Charisma'];
}

function getSpellOptionsForLevel(_className: string, level: number, gameSystem: GameSystem): string[] {
  // This would query the spell compendium for spells of appropriate level
  const spellLevels = new Set<number>();
  if (gameSystem === GameSystem.DND_5E || gameSystem === GameSystem.DND_5E_2024) {
    // Spell slot progression
    if (level >= 1) spellLevels.add(1);
    if (level >= 3) spellLevels.add(2);
    if (level >= 5) spellLevels.add(3);
    if (level >= 7) spellLevels.add(4);
    if (level >= 9) spellLevels.add(5);
    if (level >= 11) spellLevels.add(6);
    if (level >= 13) spellLevels.add(7);
    if (level >= 15) spellLevels.add(8);
    if (level >= 17) spellLevels.add(9);
  }
  return Array.from(spellLevels).map(l => `Level ${l} spell`);
}
