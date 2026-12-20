/**
 * Every campaign route turns away the people its guard says it must.
 *
 * Which routes are the GM's alone, and which any member's, is written down
 * below and compared with the guard each route runs, read from the routers.
 * A route whose guard is loosened, or a new route, fails that comparison
 * until the list is changed on purpose. Then, for each route the GM alone may
 * use: a player, a spectator, a member of another campaign (403 each) and a
 * caller who is not signed in (401). For each route any member may use: the
 * member of another campaign and the caller who is not signed in. The guard
 * answers before the route does anything, so the ids after the campaign's
 * need not exist.
 *
 * Requires PostgreSQL at DATABASE_URL.
 */

import { randomUUID } from 'crypto';
import request from 'supertest';
import { createTestApp } from '../../__tests__/helpers/test-app';
import { mountedRoutes, routeKey, runs, type MountedRoute } from '../../__tests__/helpers/routeInventory';
import { prisma, createTestUser, createTestCampaign, cleanupUsers, cleanupCampaigns, TEST_PASSWORD } from '../../__tests__/helpers/db';
import { requireGM, requireCampaignMember, requireGMOrPlayer } from '../../middleware/rbac';

/** Routes only the campaign's GM may use. */
import { GM_ONLY, ANY_MEMBER } from '../../__tests__/helpers/campaignRouteRoles';

const app = createTestApp();
const routes = mountedRoutes(app);
const gmOnly = routes.filter((r) => runs(r, requireGM));
const anyMember = routes.filter((r) => runs(r, requireCampaignMember));

const users: string[] = [];
const campaigns: string[] = [];
let campaignId: string;
let player: request.Agent;
let spectator: request.Agent;
let stranger: request.Agent;

async function member(role: 'GM' | 'PLAYER' | 'SPECTATOR', campaign: string): Promise<request.Agent> {
  const user = await createTestUser({ displayName: `Guard ${role}` });
  users.push(user.id);
  await prisma.campaignMembership.create({ data: { userId: user.id, campaignId: campaign, role, characterIds: [] } });
  const agent = request.agent(app);
  expect((await agent.post('/api/auth/login').send({ email: user.email, password: TEST_PASSWORD })).status).toBe(200);
  return agent;
}

beforeAll(async () => {
  const owner = await createTestUser({ displayName: 'Guard owner' });
  users.push(owner.id);
  const campaign = await createTestCampaign(owner.id);
  campaigns.push(campaign.id);
  campaignId = campaign.id;
  await prisma.campaignMembership.create({ data: { userId: owner.id, campaignId, role: 'GM', characterIds: [] } });

  player = await member('PLAYER', campaignId);
  spectator = await member('SPECTATOR', campaignId);

  const elsewhereOwner = await createTestUser({ displayName: 'Other GM' });
  users.push(elsewhereOwner.id);
  const elsewhere = await createTestCampaign(elsewhereOwner.id);
  campaigns.push(elsewhere.id);
  stranger = await member('GM', elsewhere.id);
});

afterAll(async () => {
  await cleanupCampaigns(campaigns);
  await cleanupUsers(users);
  await prisma.$disconnect();
});

/** The route's path with this campaign's id and made-up ids for the rest. */
const concrete = (route: MountedRoute): string =>
  route.path.replace(/:(\w+)/g, (_m, name: string) => (name === 'campaignId' ? campaignId : randomUUID()));

function send(agent: request.Agent | null, route: MountedRoute): request.Test {
  const client = agent ?? request(app);
  const url = concrete(route);
  switch (route.method) {
    case 'GET':
      return client.get(url);
    case 'POST':
      return client.post(url).send({});
    case 'PUT':
      return client.put(url).send({});
    case 'PATCH':
      return client.patch(url).send({});
    case 'DELETE':
      return client.delete(url);
    default:
      throw new Error(`No case for ${route.method}`);
  }
}

it('has the guards written down here', () => {
  // A difference is a route whose guard changed, or a new one. Make sure the
  // change is meant, then move or add the route in the lists above.
  expect(gmOnly.map(routeKey).sort()).toEqual([...GM_ONLY].sort());
  expect(anyMember.map(routeKey).sort()).toEqual([...ANY_MEMBER].sort());
  // Not used by any route today. When one is, give it a case below.
  expect(routes.filter((r) => runs(r, requireGMOrPlayer)).map(routeKey)).toEqual([]);
});

it('has every campaign route guarded, or listed as deciding in its own handler', () => {
  // These answer for themselves, and their refusals are tested where named.
  const ownChecks: Record<string, string> = {
    'DELETE /api/campaigns/:campaignId': 'this file, below',
    // The owner or an admin, as the deletion it lists the files for.
    'GET /api/campaigns/:campaignId/deletion-files': 'campaignDeleteFiles.e2e.test.ts',
    'PUT /api/campaigns/:campaignId/gm': 'gmTransfer.e2e.test.ts',
    // The same hand-over at the path older versions gave it.
    'PUT /api/campaigns/:campaignId/dm': 'legacy/__tests__/oldValuesAccepted.e2e.test.ts',
    // A removed member reading their own notes and macros: no membership by
    // design, and every query is scoped to the caller and to a campaign they
    // are not a member of.
    'GET /api/campaigns/left/:campaignId': 'leftCampaignNotes.e2e.test.ts',
    'GET /api/campaigns/left/:campaignId/notes': 'leftCampaignNotes.e2e.test.ts',
    'GET /api/campaigns/left/:campaignId/notes/:noteId': 'leftCampaignNotes.e2e.test.ts',
    // The SRD import is a platform admin's: it fills the library every
    // campaign shares, so the campaign in the address plays no part.
    'POST /api/campaigns/:campaignId/creatures/seed': 'srdSeedRoute.e2e.test.ts',
  };
  const unguarded = routes
    .filter((r) => r.path.includes(':campaignId') && !runs(r, requireGM) && !runs(r, requireCampaignMember))
    .map(routeKey)
    .filter((key) => !(key in ownChecks));
  expect(unguarded).toEqual([]);
});

describe('DELETE /api/campaigns/:campaignId, the owner\'s or an admin\'s alone,', () => {
  it('refuses a player, a spectator, a member of another campaign and a caller who is not signed in', async () => {
    for (const agent of [player, spectator, stranger]) {
      const res = await agent.delete(`/api/campaigns/${campaignId}`);
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('Only the campaign owner or admin can delete this campaign');
    }
    expect((await request(app).delete(`/api/campaigns/${campaignId}`)).status).toBe(401);
    expect(await prisma.campaign.findUnique({ where: { id: campaignId } })).not.toBeNull();
  });
});

describe.each(gmOnly.map((r) => [routeKey(r), r] as const))('%s, the GM\'s alone,', (_key, route) => {
  it('refuses a player and a spectator', async () => {
    for (const agent of [player, spectator]) {
      const res = await send(agent, route);
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('This action requires the GM role');
    }
  });

  it('refuses a member of another campaign and a caller who is not signed in', async () => {
    const outsider = await send(stranger, route);
    expect(outsider.status).toBe(403);
    expect(outsider.body.message).toBe('You are not a member of this campaign');
    expect((await send(null, route)).status).toBe(401);
  });
});

describe.each(anyMember.map((r) => [routeKey(r), r] as const))('%s, for members,', (_key, route) => {
  it('refuses a member of another campaign and a caller who is not signed in', async () => {
    const outsider = await send(stranger, route);
    expect(outsider.status).toBe(403);
    expect(outsider.body.message).toBe('You are not a member of this campaign');
    expect((await send(null, route)).status).toBe(401);
  });
});

it('merges layer contents in draw order and leaves locked layers unchanged', async () => {
  const dm = await member('GM', campaignId);
  const map = await prisma.map.create({ data: {
    campaignId, name: 'Layers', imageUrl: '', baseLayerUrl: '', width: 10, height: 10, tokens: [], annotations: [],
  } });
  const lower = await prisma.mapLayer.create({ data: {
    mapId: map.id, name: 'Base', type: 'TERRAIN', order: 0, data: { tiles: ['base'] },
  } });
  const upper = await prisma.mapLayer.create({ data: {
    mapId: map.id, name: 'Top', type: 'TERRAIN', order: 1, locked: true, data: { tiles: ['top'] },
  } });
  const route = `/api/campaigns/${campaignId}/maps/${map.id}/layers/${upper.id}/merge-down`;
  await dm.post(route).expect(400);
  expect(await prisma.mapLayer.count({ where: { mapId: map.id } })).toBe(2);
  await prisma.mapLayer.update({ where: { id: upper.id }, data: { locked: false } });
  const result = await dm.post(route).expect(200);
  expect(result.body.layer).toMatchObject({ id: lower.id, data: { tiles: ['base', 'top'] } });
  expect(await prisma.mapLayer.count({ where: { mapId: map.id } })).toBe(1);
});

it('merges simultaneous stamps on separate cells without overwriting other layer data', async () => {
  const gm = await member('GM', campaignId);
  const map = await prisma.map.create({ data: {
    campaignId, name: 'Stamp test', imageUrl: '', baseLayerUrl: '', width: 10, height: 10, tokens: [], annotations: [],
  } });
  const layer = await prisma.mapLayer.create({ data: {
    mapId: map.id, name: 'Floor', type: 'TERRAIN', order: 0, data: { terrain: 'ice', tiles: [] },
  } });
  const route = `/api/campaigns/${campaignId}/maps/${map.id}/layers/${layer.id}`;
  const stamp = (x: number, tileId: string) => gm.put(route).send({ tileChanges: [{ x, y: 0, tileId }] });
  await Promise.all([stamp(1, 'a').expect(200), stamp(2, 'b').expect(200)]);
  const result = await stamp(1, 'c').expect(200);
  expect(result.body.layer.data).toEqual({ terrain: 'ice', tiles: expect.arrayContaining([
    { x: 1, y: 0, tileId: 'c' }, { x: 2, y: 0, tileId: 'b' },
  ]) });
  expect(result.body.layer.data.tiles).toHaveLength(2);
  await gm.put(route).send({ tileChanges: [{ x: 'wrong' }] }).expect(400);
  await prisma.mapLayer.update({ where: { id: layer.id }, data: { locked: true } });
  await stamp(2, 'd').expect(409);
});
