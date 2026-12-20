/* eslint-disable @typescript-eslint/no-explicit-any -- legacy character hook compatibility surface. */
// ============================================
// Character Hook (Phase 5/7)
// ============================================

import { useState, useCallback, useEffect, useRef } from 'react';
import { api } from '../services/api';
import { errorSummary } from '@/utils/errors';
import type { Currency } from '../types/shop';

interface UseCharacterReturn {
  character: any;
  currency: Currency | null;
  containers: any[];
  loading: boolean;
  error: string | null;
  fetchCharacter: (characterId: string) => Promise<void>;
  refetch: () => Promise<void>;
  getCurrencySummary: (characterId: string) => Promise<Currency>;
  addCurrency: (characterId: string, amount: Currency, description: string) => Promise<void>;
  spendCurrency: (characterId: string, amount: Currency, description: string) => Promise<void>;
  transferCurrency: (characterId: string, fromContainerId: string, toContainerId: string, amount: Currency) => Promise<void>;
}

export const useCharacter = (characterId?: string, campaignId?: string): UseCharacterReturn => {
  const [character, setCharacter] = useState<any>(null);
  const [currency, setCurrency] = useState<Currency | null>(null);
  const [containers, setContainers] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const lastSheet = useRef<symbol | null>(null);
  const lastBalance = useRef<symbol | null>(null);

  const fetchCharacter = useCallback(async (cid: string) => {
    const request = Symbol();
    lastSheet.current = request;
    setLoading(true);
    setError(null);
    try {
      const response = await api.get<{ character: { data?: { currency?: Currency }; currencyContainers?: any[] } }>(`/api/characters/${cid}`);
      if (request !== lastSheet.current) return;
      const loaded = response.data.character;
      setCharacter(loaded);
      // Campaign currency is stored in purses. The sheet may still contain
      // an older balance, and its response can arrive after the purse totals.
      if (!campaignId) setCurrency(loaded.data?.currency ?? null);
      setContainers(loaded.currencyContainers ?? []);
    } catch (err: any) {
      if (request === lastSheet.current) setError(err.response?.data?.message || 'Failed to fetch character');
    } finally {
      if (request === lastSheet.current) setLoading(false);
    }
  }, [campaignId]);

  const getCurrencySummary = useCallback(async (cid: string): Promise<Currency> => {
    const request = Symbol();
    lastBalance.current = request;
    try {
      if (!campaignId) throw new Error('Campaign is required');
      const response = await api.get<Currency>(`/api/campaigns/${campaignId}/characters/${cid}/currency/total`);
      if (request === lastBalance.current) setCurrency(response.data);
      return response.data;
    } catch (err) {
      console.error('Failed to fetch currency summary:', errorSummary(err));
      return { cp: 0, sp: 0, ep: 0, gp: 0, pp: 0, nuyen: 0, cash: 0 };
    }
  }, [campaignId]);

  const addCurrency = useCallback(async (cid: string, amount: Currency, description: string) => {
    if (!campaignId) throw new Error('Campaign is required');
    await api.post(`/api/campaigns/${campaignId}/characters/${cid}/currency/add`, { ...amount, description });
    // Refresh currency
    await getCurrencySummary(cid);
  }, [campaignId, getCurrencySummary]);

  const spendCurrency = useCallback(async (cid: string, amount: Currency, description: string) => {
    if (!campaignId) throw new Error('Campaign is required');
    await api.post(`/api/campaigns/${campaignId}/characters/${cid}/currency/remove`, { ...amount, description });
    await getCurrencySummary(cid);
  }, [campaignId, getCurrencySummary]);

  const transferCurrency = useCallback(async (cid: string, fromContainerId: string, toContainerId: string, amount: Currency) => {
    if (!campaignId) throw new Error('Campaign is required');
    await api.post(`/api/campaigns/${campaignId}/characters/${cid}/currency/transfer`, { fromContainerId, toContainerId, ...amount, description: 'Transfer between containers' });
    await getCurrencySummary(cid);
  }, [campaignId, getCurrencySummary]);

  useEffect(() => {
    setCharacter(null);
    setContainers([]);
    setCurrency(null);
    setLoading(false);
    if (characterId) void fetchCharacter(characterId);
    return () => { lastSheet.current = null; };
  }, [characterId, fetchCharacter]);

  useEffect(() => {
    if (characterId && campaignId) void getCurrencySummary(characterId);
    return () => { lastBalance.current = null; };
  }, [characterId, campaignId, getCurrencySummary]);

  const refetch = useCallback(async () => {
    if (characterId) {
      await Promise.all([fetchCharacter(characterId), campaignId && getCurrencySummary(characterId)]);
    }
  }, [characterId, campaignId, fetchCharacter, getCurrencySummary]);

  return {
    character,
    currency,
    containers,
    loading,
    error,
    fetchCharacter,
    refetch,
    getCurrencySummary,
    addCurrency,
    spendCurrency,
    transferCurrency,
  };
};
