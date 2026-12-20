import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FifthEditionCharacterEditor } from '../FifthEditionCharacterEditor';
import { fifthEditionCharacter } from './fifthEditionFixture';
import { applyClassLevelFeatures, applyClassToSheet, applyRaceToSheet, getClassById, getRaceById, getSubclassById } from '@/data/dnd5e';
import { fifthEditionCharacterRolls } from '@/utils/characterRolls';
import type { FifthEditionCharacterData } from '@/types/game-systems';

vi.mock('@/hooks/queries', () => ({ useServerConfigQuery: () => ({ data: undefined }) }));

function open(overrides: Record<string, unknown>) {
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(<FifthEditionCharacterEditor character={fifthEditionCharacter(overrides)} onSave={onSave} onCancel={vi.fn()} />);
  return async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    return onSave.mock.calls[0][0] as FifthEditionCharacterData;
  };
}

describe('edition compatibility in the editor', () => {
  it.each(['Bard', 'Cleric'])('keeps a custom caster intact when switching to %s', name => {
    const hp = { maximum: 32, current: 0, temporary: 3 };
    const spellcasting = {
      ability: 'intelligence', cantrips: ['Spark'], spells: [{ name: 'Light' }],
      slots: { '1': { total: 5, expended: 2 } }, spellAttackOtherBonus: 3,
    };
    const sheet = fifthEditionCharacter({ class: 'Wizard', level: 4, hp, spellcasting }).data as FifthEditionCharacterData;
    const result = { ...sheet, ...applyClassToSheet(sheet, getClassById(name)!) };
    expect(result).toMatchObject({ hp, spellcasting });
  });

  it('fills an empty caster and replaces only the unspent starter die', () => {
    const druid = getClassById('Druid')!;
    const sheet = fifthEditionCharacter({
      spellcasting: { ability: '', slots: { '1': { total: 0, expended: 0 } } },
    }).data as FifthEditionCharacterData;
    expect(applyClassToSheet(sheet, druid)).toMatchObject({
      hitDice: [{ class: 'Druid', die: 'd8', maximum: 1, remaining: 1 }],
      spellcasting: { ability: 'wisdom', slots: { '1': { total: 2, expended: 0 } } },
    });
    const fighter = { class: 'Fighter', die: 'd10', remaining: 0, maximum: 1 };
    const spent = { ...sheet, hitDice: [fighter] };
    expect(applyClassToSheet(spent, druid).hitDice).toBeUndefined();
    expect(applyClassLevelFeatures(spent, druid, 2).hitDice).toMatchObject([
      fighter, { class: 'Druid', maximum: 1, remaining: 1 },
    ]);
  });

  it('typing past a suggested background does not award equipment', async () => {
    const save = open({ background: '', inventory: [], featuresAndTraits: [] });
    const field = screen.getByLabelText('Background');
    fireEvent.change(field, { target: { value: 'Acolyte' } });
    fireEvent.change(field, { target: { value: 'Acolyte of the Moon' } });
    expect(await save()).toMatchObject({ background: 'Acolyte of the Moon', inventory: [], featuresAndTraits: [] });
  });

  it('preserves saved names, subclass, spent dice, spells and ability scores on reselection', async () => {
    const hitDice = [{ class: 'Bard', maximum: 5, remaining: 2, die: 'd8' }];
    const slots = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [i + 1, { total: 3, expended: 1 }]));
    const save = open({
      class: 'Bard', level: 5, race: 'Human', subclass: 'Lore', hitDice,
      spellcasting: { ability: 'charisma', cantrips: ['Light'], spells: [], slots, spellAttackOtherBonus: 1 },
    });
    for (const name of ['Bard', 'Human']) {
      fireEvent.click(screen.getByRole('button', { name }));
      fireEvent.click(screen.getAllByText(name).find(node => node.closest('button')?.getAttribute('aria-expanded') === null)!);
    }
    expect(await save()).toMatchObject({
      subclass: 'Lore', hitDice, stats: { strength: { score: 10 } },
      spellcasting: { cantrips: ['Light'], slots, spellAttackOtherBonus: 1 },
    });
  });

  it('offers a named subclass and keeps custom identity fields visible and editable', async () => {
    const save = open({ class: 'Fighter', subclass: 'Champion' });
    expect(getSubclassById('Fighter', 'Champion')?.id).toBe('champion');
    expect(screen.getByRole('button', { name: 'Champion' })).toBeVisible();
    for (const name of ['Race', 'Class', 'Alignment', 'Background']) {
      const input = screen.getByLabelText(name);
      expect(input).toBeVisible();
      expect(input).not.toHaveClass('sr-only');
      fireEvent.change(input, { target: { value: 'Custom ' + name } });
    }
    expect(await save()).toMatchObject({
      race: 'Custom Race', class: 'Custom Class', alignment: 'Custom Alignment', background: 'Custom Background',
    });
  });

  it('applies each level once and respects 0 HP and already spent dice', async () => {
    const save = open({ hp: { maximum: 10, current: 0, temporary: 0 }, hitDice: [{ class: 'Fighter', maximum: 1, remaining: 0 }] });
    fireEvent.change(screen.getByLabelText('Level'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm & Level Up' }));
    expect(await save()).toMatchObject({
      level: 3, hp: { maximum: 22, current: 12 },
      hitDice: [{ maximum: 3, remaining: 2 }],
      featuresAndTraits: expect.arrayContaining([expect.objectContaining({ name: 'Action Surge' })]),
    });
  });

  it('persists grants to both the editable groups and the legacy list', async () => {
    const sheet = fifthEditionCharacter({ race: '', class: '', rulesetVersion: '2024' }).data as FifthEditionCharacterData;
    const dwarf = applyRaceToSheet(sheet, getRaceById('dwarf')!);
    expect(dwarf.stats).toBeUndefined();
    const fighter = applyClassToSheet({ ...sheet, ...dwarf }, getClassById('Fighter')!);
    const save = open({ ...dwarf, ...fighter, race: 'Dwarf', class: 'Fighter', background: '' });
    fireEvent.change(screen.getByLabelText('Background'), { target: { value: 'Criminal' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply background benefits' }));
    const saved = await save();
    expect(saved.proficiencies).toMatchObject({
      languages: expect.stringMatching(/Common.*Dwarvish/), armor: expect.stringMatching(/armor/i),
      tools: expect.stringMatching(/tools/i), weapons: expect.stringMatching(/martial/i),
    });
    expect(saved.proficienciesAndLanguages).toEqual(expect.arrayContaining(['Common', 'Dwarvish']));
  });

  it('reduces the 2024 picker D20 roll without reducing damage or 2014 rolls', () => {
    const sheet = fifthEditionCharacter({
      exhaustionLevel: 2, rulesetVersion: '2024', attacks: [{ name: 'Bow', attackBonus: 5, damageRoll: '1d8' }],
    }).data;
    const rolls = fifthEditionCharacterRolls(sheet);
    expect(rolls.combat.map(roll => roll.expression)).toEqual(['1d20+1', '1d8']);
    expect(fifthEditionCharacterRolls({ ...sheet, rulesetVersion: '2014' }).combat[0].expression).toBe('1d20+5');
  });
});
