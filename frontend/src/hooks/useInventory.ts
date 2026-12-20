/* eslint-disable @typescript-eslint/no-explicit-any -- API payloads vary by game system. */
// ============================================
// Inventory Hook (Phase 5/7)
// ============================================

import { useState, useCallback, useEffect, useRef } from 'react';
import { api } from '../services/api';

interface InventoryItem {
  id: string;
  name: string;
  type: string;
  quantity: number;
  weight: number;
  price?: any;
  value?: any;
  imageUrl?: string;
  [key: string]: any;
}

interface UseInventoryReturn {
  inventory: InventoryItem[];
  containers: any[];
  loading: boolean;
  error: string | null;
  fetchInventory: (characterId: string) => Promise<void>;
  getInventory: (characterId: string) => Promise<InventoryItem[]>;
  addItem: (characterId: string, item: InventoryItem) => Promise<void>;
  removeItem: (characterId: string, itemId: string, quantity: number) => Promise<void>;
  updateItem: (characterId: string, itemId: string, updates: Partial<InventoryItem>) => Promise<void>;
  moveItem: (characterId: string, itemId: string, toContainerId: string) => Promise<void>;
}

export const useInventory = (characterId?: string, campaignId?: string): UseInventoryReturn => {
  const [inventory, setInventory] = useState<InventoryItem[]>([]);
  const [containers, setContainers] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const lastRead = useRef<symbol | null>(null);

  const getInventory = useCallback(async (cid: string): Promise<InventoryItem[]> => {
    const request = Symbol();
    lastRead.current = request;
    setLoading(true);
    setError(null);
    try {
      if (!campaignId) throw new Error('Campaign is required');
      const response = await api.get<InventoryItem[]>(`/api/campaigns/${campaignId}/characters/${cid}/inventory`);
      if (lastRead.current === request) setInventory(response.data);
      return response.data;
    } catch (err: any) {
      if (lastRead.current === request) setError(err.response?.data?.message || 'Failed to fetch inventory');
      return [];
    } finally {
      if (lastRead.current === request) setLoading(false);
    }
  }, [campaignId]);

  const fetchInventory = useCallback(async (cid: string) => {
    await getInventory(cid);
  }, [getInventory]);

  const addItem = useCallback(async (cid: string, item: InventoryItem) => {
    if (!campaignId) throw new Error('Campaign is required');
    await api.post(`/api/campaigns/${campaignId}/characters/${cid}/inventory`, item);
    await fetchInventory(cid);
  }, [campaignId, fetchInventory]);

  const removeItem = useCallback(async (cid: string, itemId: string, quantity: number) => {
    if (!campaignId) throw new Error('Campaign is required');
    if (!Number.isInteger(quantity) || quantity <= 0) throw new Error('Quantity must be a positive integer');
    const items = await getInventory(cid);
    const item = items.find((entry) => entry.id === itemId);
    if (!item) throw new Error('Item not found');
    const path = `/api/campaigns/${campaignId}/characters/${cid}/inventory/${itemId}`;
    if (quantity > item.quantity) throw new Error('Not enough items in stack');
    if (quantity < item.quantity) await api.patch(path, { quantity: item.quantity - quantity });
    else await api.delete(path);
    await fetchInventory(cid);
  }, [campaignId, fetchInventory, getInventory]);

  const updateItem = useCallback(async (cid: string, itemId: string, updates: Partial<InventoryItem>) => {
    if (!campaignId) throw new Error('Campaign is required');
    await api.patch(`/api/campaigns/${campaignId}/characters/${cid}/inventory/${itemId}`, updates);
    await fetchInventory(cid);
  }, [campaignId, fetchInventory]);

  const moveItem = useCallback(async (cid: string, itemId: string, toContainerId: string) => {
    if (!campaignId) throw new Error('Campaign is required');
    const items = await getInventory(cid);
    const item = items.find((entry) => entry.id === itemId);
    if (!item) throw new Error('Item not found');
    await api.post(`/api/campaigns/${campaignId}/characters/${cid}/inventory/move`, {
      itemId, fromContainerId: item.containerId ?? null, toContainerId, newLocation: 'CONTAINER',
    });
    await fetchInventory(cid);
  }, [campaignId, fetchInventory, getInventory]);

  useEffect(() => {
    setInventory([]);
    setContainers([]);
    setLoading(false);
    if (characterId && campaignId) void fetchInventory(characterId);
    return () => { lastRead.current = null; };
  }, [characterId, campaignId, fetchInventory]);

  return {
    inventory,
    containers,
    loading,
    error,
    fetchInventory,
    getInventory,
    addItem,
    removeItem,
    updateItem,
    moveItem,
  };
};
