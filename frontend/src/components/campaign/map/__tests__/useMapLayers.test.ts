import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useMapLayers } from '../useMapLayers';

const { get, put, socket } = vi.hoisted(() => ({
  get: vi.fn(), put: vi.fn(), socket: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('@/services/api', () => ({ api: { get, put } }));
vi.mock('@/contexts/WebSocketContext', () => ({ useWebSocket: () => ({ socket, joinedEpoch: 1 }) }));

it('refreshes the same map after a layer event, ignores a stale load and sends only changed cells', async () => {
  let release!: () => void;
  const layer = { id: 'terrain', data: { tiles: [] } };
  get.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({ data: { layers: [] } });
  })).mockResolvedValue({ data: { layers: [layer] } });
  const { result, unmount } = renderHook(() => useMapLayers('campaign', 'map'));
  const added = socket.on.mock.calls.find(([name]) => name === 'layer:added')![1];
  act(() => {
    added({ mapId: 'other' });
    added({ mapId: 'map' });
    release();
  });
  await waitFor(() => expect(result.current.layers).toEqual([layer]));
  expect(get).toHaveBeenCalledTimes(2);
  const tile = { x: 1, y: 2, tileId: 'stone' };
  await act(async () => { await result.current.paintTiles('terrain', [tile]); });
  expect(put).toHaveBeenCalledWith('/api/campaigns/campaign/maps/map/layers/terrain', { tileChanges: [tile] });
  expect(get).toHaveBeenCalledTimes(3);
  unmount();
  expect(socket.off).toHaveBeenCalledWith('layer:added', added);
});
