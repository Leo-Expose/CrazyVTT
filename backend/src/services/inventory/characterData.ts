import { Prisma } from '@prisma/client';

export interface InventoryEntry {
  [key: string]: unknown;
  id?: string;
  name?: string;
  quantity?: number;
  weight?: number;
  notes?: string;
  requiresAttunement?: boolean;
  attuned?: boolean;
  attunementNotes?: string;
  slotNumber?: number;
  magical?: boolean;
  equipped?: boolean;
  containerId?: string | null;
  location?: string;
}

export function readCharacterInventory(value: Prisma.JsonValue): {
  data: Record<string, unknown>;
  inventory: InventoryEntry[];
} {
  const data = isJsonObject(value) ? value : {};
  const inventory = Array.isArray(data.inventory)
    ? data.inventory.filter(isJsonObject).map((item) => item as InventoryEntry)
    : [];
  return { data, inventory };
}

export function toPrismaJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function isJsonObject(value: Prisma.JsonValue): value is Prisma.JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Keep the character and both memberships stable until inventory and currency commit. */
export async function lockInventoryAccess(
  tx: Prisma.TransactionClient, campaignId: string, characterId: string, actorId: string, gmOnly = false
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT c.id FROM "Character" c
    JOIN "CampaignMembership" owner ON owner."campaignId" = c."campaignId" AND owner."userId" = c."userId"
    JOIN "CampaignMembership" actor ON actor."campaignId" = c."campaignId" AND actor."userId" = ${actorId}
    WHERE c.id = ${characterId} AND c."campaignId" = ${campaignId}
      AND (actor.role = 'GM' OR (${!gmOnly} AND actor.role = 'PLAYER' AND actor."userId" = c."userId"))
    FOR UPDATE OF c FOR SHARE OF owner, actor
  `;
  return rows.length === 1;
}
