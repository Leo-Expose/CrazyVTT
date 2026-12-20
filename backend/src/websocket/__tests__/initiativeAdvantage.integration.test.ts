/**
 * A 5E character whose sheet has advantage on initiative rolls two d20s
 * and keeps the higher when the server rolls for its token.
 *
 * The server decides what initiative rolls, from the sheet of the character a
 * token is bound to, so the sheet's box has to reach the roll here and not
 * only the label the roll menu shows. Exhaustion cancels advantage in 2014.
 * On a 2024 sheet it reduces the modifier and preserves advantage.
 *
 * Requires PostgreSQL at DATABASE_URL.
 */

import { randomUUID } from 'crypto';
import { mockDice } from '../../__tests__/helpers/mockDice';
import { prisma } from '../../config/database';
import { createWsTestServer, waitForEvent, WsTestServer } from '../../__tests__/helpers/websocket-test-server';
import { getBlankTemplate } from '../../utils/character-templates';
import { GameSystem } from '../../game-systems';
import { toJson } from '../../utils/prisma-json';
import { clearState } from '../initiativeState';

jest.setTimeout(20000);

const runId = randomUUID().slice(0, 8);
const email = `init-advantage-dm-${runId}@test.cozyvtt.local`;

let server: WsTestServer;
let gmId: string;
let campaignId: string;
let mapId: string;
let gmCookie: string;

const WITH_ADVANTAGE = 'with-advantage';
const WITHOUT_FIELD = 'without-field';
const EXHAUSTED = 'exhausted';
const EXHAUSTED_2024 = 'exhausted-2024';

type Rolled = {
  expression: string;
  result: number;
  breakdown: { rolls: { type: string; results?: number[]; kept?: number[] }[] };
};

/** A 5e sheet whose Dexterity gives a +2 initiative modifier, with `extra` laid over it. */
function sheet(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const data = JSON.parse(JSON.stringify(getBlankTemplate(GameSystem.FIFTH_EDITION).data)) as Record<string, unknown> & {
    stats: { dexterity: { score: number; modifier: number } };
  };
  data.stats.dexterity = { score: 14, modifier: 2 };
  // As a character saved before the box existed: no key at all.
  delete data.initiativeAdvantage;
  return { ...data, ...extra };
}

beforeAll(async () => {
  const gm = await prisma.user.create({
    data: { email, passwordHash: 'not-used-by-socket-auth', displayName: 'Init advantage GM' },
  });
  gmId = gm.id;
  const campaign = await prisma.campaign.create({
    data: { name: `Init advantage ${runId}`, ownerId: gmId, vibeSettings: {} },
  });
  campaignId = campaign.id;
  await prisma.campaignMembership.create({ data: { userId: gmId, campaignId, role: 'GM', characterIds: [] } });

  const make = (name: string, data: Record<string, unknown>) =>
    prisma.character.create({ data: { userId: gmId, campaignId, gameSystem: 'FIFTH_EDITION', name, data: toJson(data) } });
  const [quick, plain, tired, revised] = await Promise.all([
    make('Wren Quickstep', sheet({ initiativeAdvantage: true })),
    make('Odo Plainfield', sheet()),
    make('Mags Weary', sheet({ rulesetVersion: '2014', initiativeAdvantage: true, exhaustionLevel: 1 })),
    make('Robin Weary', sheet({ rulesetVersion: '2024', initiativeAdvantage: true, exhaustionLevel: 1 })),
  ]);

  const base = { imageUrl: '', size: { width: 1, height: 1 }, layer: 'token', rotation: 0, conditions: [], metadata: {}, visible: true, controlledBy: null };
  const map = await prisma.map.create({
    data: {
      campaignId, name: 'Init Map', imageUrl: '/api/assets/maps/none', baseLayerUrl: '/api/assets/maps/none',
      width: 10, height: 10, gridSize: 50, annotations: [],
      tokens: [
        { ...base, id: WITH_ADVANTAGE, name: 'Wren', position: { x: 1, y: 1 }, characterId: quick.id },
        { ...base, id: WITHOUT_FIELD, name: 'Odo', position: { x: 2, y: 2 }, characterId: plain.id },
        { ...base, id: EXHAUSTED, name: 'Mags', position: { x: 3, y: 3 }, characterId: tired.id },
        { ...base, id: EXHAUSTED_2024, name: 'Robin', position: { x: 4, y: 4 }, characterId: revised.id },
      ],
    },
  });
  mapId = map.id;

  server = await createWsTestServer();
  gmCookie = await server.loginAs(gmId);
});

afterAll(async () => {
  await server?.close();
  await prisma.map.deleteMany({ where: { campaignId } });
  await prisma.character.deleteMany({ where: { userId: gmId } });
  await prisma.campaign.deleteMany({ where: { id: campaignId } });
  await prisma.user.deleteMany({ where: { id: gmId } });
  await prisma.$disconnect();
});

beforeEach(() => { clearState(campaignId); });
afterEach(() => { jest.restoreAllMocks(); });

/**
 * Roll initiative for a token as the GM, with d20s that come up 5, 17, 5, 17
 * and so on. The server rolls an expression once to check it before the roll
 * that counts, so a pair of dice comes up 5 and 17 either way.
 */
async function rollFor(tokenId: string): Promise<Rolled> {
  const gm = await server.connectAndAuth(gmCookie, campaignId);
  const added = waitForEvent(gm, 'initiative.state');
  gm.emit('initiative.add', { tokenId, mapId });
  await added;
  const rolled = waitForEvent<Rolled>(gm, 'dice.rolled');
  mockDice(20, 5, 17);
  gm.emit('initiative.roll', { tokenId, mapId });
  const roll = await rolled;
  gm.disconnect();
  return roll;
}

function expectOneD20PlusTwo(roll: Rolled): void {
  expect(roll.expression).toBe('1d20+2');
  const faces = roll.breakdown.rolls[0].results ?? [];
  expect(faces).toHaveLength(1);
  expect(roll.result).toBe(faces[0] + 2);
}

describe('initiative.roll and advantage on initiative', () => {
  it('rolls two d20s and keeps the higher for a sheet with the box ticked', async () => {
    const roll = await rollFor(WITH_ADVANTAGE);
    expect(roll.expression).toBe('2d20kh1+2');
    expect(roll.breakdown.rolls[0]).toMatchObject({ type: 'dice', results: [5, 17], kept: [17] });
    expect(roll.result).toBe(19);
  });

  it('rolls one d20 for a sheet stored without the box, as before', async () => {
    expectOneD20PlusTwo(await rollFor(WITHOUT_FIELD));
  });

  it('rolls one d20 when 2014 exhaustion cancels advantage', async () => {
    expectOneD20PlusTwo(await rollFor(EXHAUSTED));
  });

  it('keeps advantage and reduces the initiative modifier for 2024 exhaustion', async () => {
    const roll = await rollFor(EXHAUSTED_2024);
    expect(roll.expression).toBe('2d20kh1+0');
    expect(roll.breakdown.rolls[0]).toMatchObject({ type: 'dice', results: [5, 17], kept: [17] });
    expect(roll.result).toBe(17);
  });
});
