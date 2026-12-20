/* eslint-disable @typescript-eslint/no-explicit-any -- legacy context compatibility surface. */
// ============================================
// Campaign Hook (Phase 1/7)
// ============================================

import { useState, useCallback, useEffect } from 'react';
import { api } from '../services/api';

interface UseCampaignReturn {
  rulebookItems: any[];
  customItems: any[];
  characterTemplates: any[];
  maps: any[];
  loading: boolean;
  error: string | null;
  fetchCampaignData: (campaignId: string) => Promise<void>;
}

export const useCampaign = (campaignId?: string): UseCampaignReturn => {
  const [rulebookItems, setRulebookItems] = useState<any[]>([]);
  const [customItems, setCustomItems] = useState<any[]>([]);
  const [characterTemplates, setCharacterTemplates] = useState<any[]>([]);
  const [maps, setMaps] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchCampaignData = useCallback(async (cid: string) => {
    setLoading(true);
    setError(null);
    try {
      const [templates, maps, shops, books] = await Promise.all([
        api.listCharacterTemplates(),
        api.listMaps(cid),
        api.get<{ shops: Array<{ items: Array<{ itemType: string; itemRef: string; itemName: string; itemData: Record<string, unknown> }> }> }>(
          `/api/campaigns/${cid}/shops`
        ),
        api.listRulebooks({ campaignId: cid, limit: 100 }),
      ]);
      setCharacterTemplates(templates.templates);
      setMaps(maps.maps);
      const items = shops.data.shops.flatMap(shop => shop.items).filter(item => item.itemType === 'CUSTOM_ITEM');
      setCustomItems([...new Map(items.map(item => [
        item.itemRef, { ...item.itemData, id: item.itemRef, name: item.itemName },
      ])).values()]);

      const chunks = await Promise.all(books.data.map(book =>
        api.getRulebookChunks({ rulebookId: book.id, contentType: 'ITEM', limit: 100 })
      ));
      setRulebookItems(chunks.flatMap(page => page.data).flatMap(chunk => {
        const item = chunk.structured;
        if (!item || typeof item !== 'object' || !('name' in item) || typeof item.name !== 'string') return [];
        return [{ ...item, id: chunk.id, rulebookId: chunk.rulebookId }];
      }));
    } catch (err: any) {
      setError(err.response?.data?.message || 'Failed to fetch campaign data');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (campaignId) {
      fetchCampaignData(campaignId);
    }
  }, [campaignId, fetchCampaignData]);

  return {
    rulebookItems,
    customItems,
    characterTemplates,
    maps,
    loading,
    error,
    fetchCampaignData,
  };
};
