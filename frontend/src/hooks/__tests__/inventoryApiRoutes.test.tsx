import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCharacter } from '../useCharacter';
import { useInventory } from '../useInventory';

const { get, post, patch, del } = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn(),
}));
vi.mock('../../services/api', () => ({ api: { get, post, patch, delete: del } }));

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('campaign character API routes', () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it('loads the inventory array from the campaign character route', async () => {
    get.mockResolvedValue({ data: [{ id: 'item-1', name: 'Rope' }] });
    const { result } = renderHook(() => useInventory('character-1', 'campaign-1'));
    await waitFor(() => expect(result.current.inventory).toHaveLength(1));
    expect(get).toHaveBeenCalledWith('/api/campaigns/campaign-1/characters/character-1/inventory');
  });

  it('unwraps a character response and reads campaign currency totals', async () => {
    get.mockImplementation((path: string) => Promise.resolve(path === '/api/characters/character-1'
      ? { data: { character: { id: 'character-1', data: {} } } }
      : { data: { cp: 0, sp: 0, ep: 0, gp: 7, pp: 0, nuyen: 0, cash: 0 } }));
    const { result } = renderHook(() => useCharacter('character-1', 'campaign-1'));
    await waitFor(() => expect(result.current.character?.id).toBe('character-1'));
    await act(async () => { await result.current.getCurrencySummary('character-1'); });
    expect(result.current.currency?.gp).toBe(7);
    expect(get).toHaveBeenCalledWith('/api/campaigns/campaign-1/characters/character-1/currency/total');
  });

  it('reduces the quantity when removing only part of a stack', async () => {
    get.mockResolvedValue({ data: [{ id: 'item-1', name: 'Rope', quantity: 4 }] });
    patch.mockResolvedValue({ data: {} });
    const { result } = renderHook(() => useInventory('character-1', 'campaign-1'));
    await waitFor(() => expect(result.current.inventory).toHaveLength(1));
    await act(async () => { await result.current.removeItem('character-1', 'item-1', 2); });
    expect(patch).toHaveBeenCalledWith('/api/campaigns/campaign-1/characters/character-1/inventory/item-1', { quantity: 2 });
    expect(del).not.toHaveBeenCalled();
  });

  it('rejects a nonpositive removal quantity', async () => {
    get.mockResolvedValue({ data: [{ id: 'item-1', name: 'Rope', quantity: 4 }] });
    const { result } = renderHook(() => useInventory('character-1', 'campaign-1'));
    await waitFor(() => expect(result.current.inventory).toHaveLength(1));
    await expect(result.current.removeItem('character-1', 'item-1', -1)).rejects.toThrow('Quantity must be a positive integer');
    expect(patch).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('sends currency values in the shape accepted by the server', async () => {
    get.mockImplementation((path: string) => Promise.resolve(path === '/api/characters/character-1'
      ? { data: { character: { id: 'character-1', data: {} } } }
      : { data: { cp: 0, sp: 0, ep: 0, gp: 7, pp: 0, nuyen: 0, cash: 0 } }));
    post.mockResolvedValue({ data: {} });
    const { result } = renderHook(() => useCharacter('character-1', 'campaign-1'));
    const amount = { cp: 0, sp: 0, ep: 0, gp: 2, pp: 0, nuyen: 0, cash: 0 };
    await act(async () => { await result.current.spendCurrency('character-1', amount, 'Purchase'); });
    expect(post).toHaveBeenCalledWith('/api/campaigns/campaign-1/characters/character-1/currency/remove', { ...amount, description: 'Purchase' });
  });
  it('keeps the latest purse total if an earlier request finishes after a trade', async () => {
    const old = pending<{ data: { gp: number } }>();
    get.mockImplementationOnce(() => Promise.resolve({ data: { character: { id: 'character-1' } } }))
      .mockImplementationOnce(() => old.promise)
      .mockResolvedValueOnce({ data: { gp: 3 } });
    const { result } = renderHook(() => useCharacter('character-1', 'campaign-1'));
    await act(async () => { await result.current.getCurrencySummary('character-1'); });
    await act(async () => { old.resolve({ data: { gp: 5 } }); });
    expect(result.current.currency?.gp).toBe(3);
  });

  it('ignores inventory from a previous character after switching sheets', async () => {
    const old = pending<{ data: Array<{ id: string; quantity: number }> }>();
    get.mockImplementationOnce(() => old.promise).mockResolvedValue({ data: [{ id: 'new', quantity: 1 }] });
    const { result, rerender } = renderHook(id => useInventory(id, 'campaign-1'), { initialProps: 'first' });
    rerender('second');
    await waitFor(() => expect(result.current.inventory[0]?.id).toBe('new'));
    await act(async () => { old.resolve({ data: [{ id: 'old', quantity: 4 }] }); });
    expect(result.current.inventory[0]?.id).toBe('new');
    await act(async () => {
      await expect(result.current.removeItem('second', 'new', 2)).rejects.toThrow('Not enough items');
    });
    expect(del).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

});
