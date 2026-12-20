import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/services/api';
import { useWebSocket } from '@/contexts/WebSocketContext';
import type { MapLayer } from '@/types';

const changes = [
  'layer:added', 'layer:updated', 'layer:removed', 'layers:reordered',
  'layer:data:updated', 'tiles:placed', 'tile:placed', 'tile:removed',
];

export type PaintTiles = (layerId: string, tileChanges: Array<{ tileId: string; x: number; y: number }>) => Promise<void>;

/** The panel and the editing tools always read the same list. Collapse
 * bursts of writes into one pending refresh and ignore superseded reads. */
export function useMapLayers(campaignId?: string, mapId?: string) {
  const { socket, joinedEpoch } = useWebSocket();
  const [layers, setLayers] = useState<MapLayer[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const refreshRef = useRef<() => void>(() => {});
  const refresh = useCallback(() => refreshRef.current(), []);

  useEffect(() => {
    if (!campaignId || !mapId) {
      setLayers([]);
      setFailed(false);
      setLoading(false);
      return;
    }
    let disposed = false;
    let reading = false;
    let pending = false;
    setLayers([]);
    setLoading(true);
    setFailed(false);
    async function load() {
      if (disposed) return;
      if (reading) {
        pending = true;
        return;
      }
      reading = true;
      do {
        pending = false;
        try {
          const response = await api.get<{ layers: MapLayer[] }>(`/api/campaigns/${campaignId}/maps/${mapId}/layers`);
          if (!disposed && !pending) {
            setLayers(response.data.layers);
            setFailed(false);
          }
        } catch {
          if (!disposed && !pending) setFailed(true);
        }
      } while (pending && !disposed);
      reading = false;
      if (!disposed) setLoading(false);
    }
    refreshRef.current = load;
    void load();
    return () => { disposed = true; };
  }, [campaignId, mapId, joinedEpoch]);

  useEffect(() => {
    if (!socket || !mapId) return;
    const changed = (data: { mapId: string }) => {
      if (data.mapId === mapId) refresh();
    };
    changes.forEach(event => socket.on(event, changed));
    return () => changes.forEach(event => socket.off(event, changed));
  }, [socket, mapId, refresh]);

  const paintTiles = useCallback<PaintTiles>(async (layerId, tileChanges) => {
    if (!campaignId || !mapId) throw new Error('No active map');
    if (!tileChanges.length) return;
    await api.put(`/api/campaigns/${campaignId}/maps/${mapId}/layers/${layerId}`, { tileChanges });
    refresh();
  }, [campaignId, mapId, refresh]);
  return { layers, loading, failed, refresh, paintTiles };
}
