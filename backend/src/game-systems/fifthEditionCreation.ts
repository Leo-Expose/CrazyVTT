import { fifthEditionBlankTemplate } from '../utils/character-templates/fifthEdition-templates';
import { LEGACY_FIFTH_2024 } from '../legacy/gameSystemAliases';

/** New fifth-edition sheets use 5.5e. An unversioned legacy sheet keeps
 * 2014 rules, unless the exporting client encoded 2024 in the system ID. */
export function initialSheetData(system: string | null | undefined, requested: unknown, data: unknown): unknown {
  if (system !== 'FIFTH_EDITION') return data;
  if (data !== undefined && (typeof data !== 'object' || data === null || Array.isArray(data))) return data;

  if (Object.keys(data ?? {}).length === 0 && (requested == null || requested === system || requested === LEGACY_FIFTH_2024)) {
    return structuredClone(fifthEditionBlankTemplate.data);
  }
  if (requested !== LEGACY_FIFTH_2024) return data;
  return { ...data, rulesetVersion: '2024' };
}
