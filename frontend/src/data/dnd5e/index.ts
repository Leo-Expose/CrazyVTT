/**
 * D&D 5e Game Data Index
 * Exports all races, classes, and utility functions
 */

export * from './races';
export * from './classes';
export * from './backgrounds';
export * from './armorLogistics';

// Re-export types
export type {
  RaceData,
  RaceFeature,
} from './races';

export type {
  ClassData,
  ClassFeature,
  SubclassData,
  SavingThrowProficiency,
  SkillProficiencyOption,
  ClassSpellcasting,
} from './classes';

export type { ClassData as FifthEditionClassData, SubclassData as FifthEditionSubclassData } from './classes';
export type { RaceData as FifthEditionRaceData } from './races';