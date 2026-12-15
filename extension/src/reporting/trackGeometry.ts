import type { EasyEdaApi } from "../types.js";
import { normalizePcbTrack } from "../mutation/pcbTrackViaMutations.js";

type Track = NonNullable<ReturnType<typeof normalizePcbTrack>>;
export const copper = (layer: number) =>
  Number.isInteger(layer) && (layer === 1 || layer === 2 || (layer >= 15 && layer <= 44));

type StackLayer = { layerId: number; kind: string; thickness: number };
export async function stackup(api: EasyEdaApi): Promise<{ layers: StackLayer[]; unit: string }> {
  if (api.pcb_Layer.getStackup) return api.pcb_Layer.getStackup();
  const ids: number[] = (await api.pcb_Layer.getAllLayers()).map((l: any) => l.id).filter(copper);
  const order = (id: number) => (id === 2 ? Infinity : id);
  return {
    layers: ids.sort((a, b) => order(a) - order(b)).map((layerId) => ({ layerId, kind: "copper", thickness: 0 })),
    unit: ""
  };
}

export function route(track: Track, degrees: number) {
  const { startX: x, startY: y, endX, endY } = track;
  const dx = endX - x,
    dy = endY - y;
  const chord = Math.hypot(dx, dy);
  if (!Number.isFinite(chord) || !Number.isFinite(degrees) || Math.abs(degrees) >= 360 || track.lineWidth <= 0)
    throw new Error("Invalid track geometry");
  if (degrees === 0) return { length: chord, point: (t: number) => ({ x: x + t * dx, y: y + t * dy }) };
  if (!chord) throw new Error("Invalid arc endpoints");
  const sweep = (degrees * Math.PI) / 180;
  const k = 0.5 / Math.tan(sweep / 2);
  const cx = x + dx / 2 - dy * k,
    cy = y + dy / 2 + dx * k;
  const radius = Math.hypot(x - cx, y - cy),
    start = Math.atan2(y - cy, x - cx);
  return {
    circle: { cx, cy, radius, start, sweep },
    length: radius * Math.abs(sweep),
    point: (t: number) => ({
      x: cx + radius * Math.cos(start + t * sweep),
      y: cy + radius * Math.sin(start + t * sweep)
    })
  };
}
