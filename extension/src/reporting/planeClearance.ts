import { rebuildPcbCopper } from "../mutation/pcbCopperKeepoutMutations.js";
import C from "clipper-lib";
import type { EasyEdaApi } from "../types.js";
import { normalizePcbTrack } from "../mutation/pcbTrackViaMutations.js";

const scale = 10000;
const tolerance = 0.001;
type Point = { x: number; y: number };
type Edge = { a: Point; b: Point };
type Track = NonNullable<ReturnType<typeof normalizePcbTrack>>;
const copper = (layer: number) =>
  Number.isInteger(layer) && (layer === 1 || layer === 2 || (layer >= 15 && layer <= 44));

function union(paths: C.Paths, rule: C.PolyFillType) {
  const clip = new C.Clipper();
  const result: C.Paths = [];
  if (!clip.AddPaths(paths, C.PolyType.ptSubject, true) || !clip.Execute(C.ClipType.ctUnion, result, rule, rule))
    throw new Error("Cannot resolve copper contours");
  return result;
}

type StackLayer = { layerId: number; kind: string; thickness: number };
async function stackup(api: EasyEdaApi): Promise<{ layers: StackLayer[]; unit: string }> {
  if (api.pcb_Layer.getStackup) return api.pcb_Layer.getStackup();
  const ids: number[] = (await api.pcb_Layer.getAllLayers()).map((l: any) => l.id).filter(copper);
  const order = (id: number) => (id === 2 ? Infinity : id);
  return {
    layers: ids.sort((a, b) => order(a) - order(b)).map((layerId) => ({ layerId, kind: "copper", thickness: 0 })),
    unit: ""
  };
}
function height(layers: StackLayer[], unit: string, a: number, b: number) {
  const i = layers.findIndex((l) => l.kind === "copper" && l.layerId === a),
    j = layers.findIndex((l) => l.kind === "copper" && l.layerId === b);
  const factor: Record<string, number> = { mil: 1, mm: 1 / 0.0254, um: 1 / 25.4, µm: 1 / 25.4, in: 1000 };
  return (
    layers
      .slice(Math.min(i, j) + 1, Math.max(i, j))
      .filter((l) => l.kind === "dielectric")
      .reduce((sum, l) => sum + l.thickness, 0) * factor[unit.toLowerCase()]
  );
}

async function readPlane(api: EasyEdaApi, regions: any[], drills: C.Paths) {
  const paths: C.Paths = [];
  for (const region of regions) {
    for (const fill of region.getState_PourFills()) {
      const rings: C.Paths = [];
      for (const source of fill.path.getSourceStrictComplex()) {
        const points: Point[] | null = await api.pcb_MathPolygon.discretize(source, { tolerance });
        if (!points || points.length < 3 || points.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y)))
          throw new Error("Invalid reference plane contour");
        rings.push(points.map(({ x, y }) => ({ X: Math.round(x * scale), Y: Math.round(y * scale) })));
      }
      // Even-odd applies within a complex fill. Across fills, overlapping copper stays solid.
      const solid = fill.fill ? union(rings, C.PolyFillType.pftEvenOdd) : rings;
      if (fill.lineWidth > 0) {
        const offset = new C.ClipperOffset(2, tolerance * scale);
        offset.AddPaths(solid, C.JoinType.jtRound, fill.fill ? C.EndType.etClosedPolygon : C.EndType.etClosedLine);
        const expanded: C.Paths = [];
        offset.Execute(expanded, (fill.lineWidth * scale) / 2);
        paths.push(...expanded);
      } else if (fill.fill) paths.push(...solid);
    }
  }
  if (!paths.length) throw new Error("No matching poured copper. Check layer/net and rebuild pours.");
  const edges: Edge[] = [];
  let merged = union(paths, C.PolyFillType.pftNonZero);
  if (drills.length) {
    const clip = new C.Clipper();
    clip.AddPaths(merged, C.PolyType.ptSubject, true);
    clip.AddPaths(drills, C.PolyType.ptClip, true);
    merged = [];
    if (!clip.Execute(C.ClipType.ctDifference, merged, C.PolyFillType.pftNonZero, C.PolyFillType.pftNonZero))
      throw new Error("Cannot subtract via drills");
  }
  for (const ring of merged) {
    const points = ring.map((p) => ({ x: p.X / scale, y: p.Y / scale }));
    points.forEach((a, i) => edges.push({ a, b: points[(i + 1) % points.length] }));
  }
  if (!edges.length) throw new Error("Empty copper geometry");
  return indexEdges(edges);
}

// Bounding boxes prune both nearest-segment and horizontal ray queries.
function indexEdges(edges: Edge[]): (x: number, y: number, limit?: number) => number {
  let left = Infinity,
    right = -Infinity,
    bottom = Infinity,
    top = -Infinity;
  for (const { a, b } of edges) {
    left = Math.min(left, a.x, b.x);
    right = Math.max(right, a.x, b.x);
    bottom = Math.min(bottom, a.y, b.y);
    top = Math.max(top, a.y, b.y);
  }
  const axis = right - left > top - bottom ? "x" : "y";
  const mid = edges.length >> 1;
  if (edges.length > 12) edges.sort((u, v) => u.a[axis] + u.b[axis] - v.a[axis] - v.b[axis]);
  const children = edges.length > 12 ? [indexEdges(edges.slice(0, mid)), indexEdges(edges.slice(mid))] : null;
  return (x, y, limit = Infinity) => {
    const crosses = y >= bottom && y < top && x < right;
    if (!crosses && (x <= left - limit || x >= right + limit || y <= bottom - limit || y >= top + limit)) return limit;
    let distance = limit,
      inside = false;
    if (children) {
      const first = (axis === "x" ? x > (left + right) / 2 : y > (bottom + top) / 2) ? 1 : 0;
      for (let j = 0; j < 2; j++) {
        const d = children[first ^ j](x, y, distance);
        if (d < 0) inside = !inside;
        distance = Math.min(distance, Math.abs(d));
      }
    } else {
      for (const { a, b } of edges) {
        const dx = b.x - a.x,
          dy = b.y - a.y;
        if (a.y > y !== b.y > y && x < a.x + ((y - a.y) * dx) / dy) inside = !inside;
        const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy)));
        distance = Math.min(distance, Math.hypot(x - a.x - t * dx, y - a.y - t * dy));
      }
    }
    return inside ? -distance : distance;
  };
}

function route(track: Track, degrees: number) {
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
    length: radius * Math.abs(sweep),
    point: (t: number) => ({
      x: cx + radius * Math.cos(start + t * sweep),
      y: cy + radius * Math.sin(start + t * sweep)
    })
  };
}

function stats(values: number[]) {
  values.sort((a, b) => a - b);
  const n = values.length,
    m = n >> 1;
  return n
    ? {
        samples: n,
        min: values[0],
        max: values[n - 1],
        mean: values.reduce((a, b) => a + b, 0) / n,
        median: n % 2 ? values[m] : (values[m - 1] + values[m]) / 2
      }
    : null;
}

export async function getPcbPlaneClearance(api: EasyEdaApi, params: Record<string, any>) {
  const { referenceLayer, referenceNet, trackLayer, net, trackIds, selectedOnly, stepMil = 1, threeH } = params;
  const relativeTolerance = threeH?.relativeTolerance ?? 0.05;
  if (
    (referenceLayer !== undefined && !copper(referenceLayer)) ||
    (trackLayer !== undefined && !copper(trackLayer)) ||
    !Number.isFinite(stepMil) ||
    stepMil <= 0 ||
    !Number.isFinite(relativeTolerance) ||
    relativeTolerance < 0 ||
    relativeTolerance >= 1 ||
    (threeH?.heightMil !== undefined && (!Number.isFinite(threeH.heightMil) || threeH.heightMil <= 0))
  )
    throw new Error("Invalid copper layer, sampling step or 3H parameters");
  const { layers, unit } = await stackup(api);
  const order = layers.filter((l) => l.kind === "copper").map((l) => l.layerId);
  const adjacent = (a: number, b: number) =>
    order.includes(a) && order.includes(b) && Math.abs(order.indexOf(a) - order.indexOf(b)) === 1;
  if (trackLayer && referenceLayer && !adjacent(trackLayer, referenceLayer))
    throw new Error("Reference must be adjacent to track layer");
  const selected = selectedOnly ? new Set(await api.pcb_SelectControl.getAllSelectedPrimitives_PrimitiveId()) : null;
  const copperRebuilt = params.rebuildCopper !== false;
  if (copperRebuilt) await rebuildPcbCopper(api);
  const ids = referenceNet
    ? new Set(
        (await api.pcb_PrimitivePour.getAll(referenceNet, referenceLayer)).map((p: any) => p.getState_PrimitiveId())
      )
    : undefined;
  const planes = new Map<number, any[]>();
  for (const region of await api.pcb_PrimitivePoured.getAll()) {
    const layer = region.getState_Layer();
    if (
      !order.includes(layer) ||
      (referenceLayer && layer !== referenceLayer) ||
      (ids && !ids.has(region.getState_PourPrimitiveId()))
    )
      continue;
    if (!planes.has(layer)) planes.set(layer, []);
    planes.get(layer)!.push(region);
  }
  if (!planes.size) throw new Error("No matching poured copper. Check layer/net and rebuild pours.");
  // A through drill may be absent from the fill outline on its own net.
  const drills: C.Paths = [];
  for (const via of (await api.pcb_PrimitiveVia?.getAll()) ?? []) {
    if (via.getState_ViaType() === 1) continue;
    const r = via.getState_HoleDiameter() / 2,
      x = via.getState_X(),
      y = via.getState_Y();
    if (!(r > 0)) continue;
    const count = Math.max(12, Math.ceil(Math.PI / Math.acos(1 - Math.min(1, tolerance / r))));
    drills.push(
      Array.from({ length: count }, (_, i) => ({
        X: Math.round(scale * (x + r * Math.cos((i * 2 * Math.PI) / count))),
        Y: Math.round(scale * (y + r * Math.sin((i * 2 * Math.PI) / count)))
      }))
    );
  }
  const indexes = new Map<number, ReturnType<typeof indexEdges>>();
  const withoutReference: string[] = [];
  const all: number[] = [],
    tracks = [],
    rows = [];
  for (const [source, arc] of [
    [api.pcb_PrimitiveLine ?? api.pcb_PrimitiveTrack, false],
    [api.pcb_PrimitiveArc, true]
  ] as const) {
    if (!source && arc) continue;
    for (const raw of await source.getAll()) {
      const track = normalizePcbTrack(raw);
      if (!track) continue;
      const { primitiveId: id, layer, lineWidth } = track;
      if (
        !copper(Number(layer)) ||
        !order.includes(Number(layer)) ||
        (trackLayer && Number(layer) !== trackLayer) ||
        (net && track.net !== net) ||
        (trackIds && !trackIds.includes(id)) ||
        (selected && !selected.has(id))
      )
        continue;
      const neighbors = [...planes.keys()].filter((ref) => adjacent(Number(layer), ref));
      if (!neighbors.length) withoutReference.push(id);
      for (const ref of neighbors) {
        if (!indexes.has(ref)) indexes.set(ref, await readPlane(api, planes.get(ref)!, drills));
        const distance = indexes.get(ref)!;
        const h = threeH ? (threeH.heightMil ?? height(layers, unit, Number(layer), ref)) : 0;
        const threshold = 3 * h * (1 - relativeTolerance);
        if (threeH && (!Number.isFinite(threshold) || threshold <= 0))
          throw new Error("Missing dielectric thickness. Set threeH.heightMil.");
        const path = route(track, arc ? raw.getState_ArcAngle() : 0);
        const n = Math.ceil(path.length / stepMil);
        if (!Number.isSafeInteger(n) || all.length + n + 1 > 2000000)
          throw new Error("Too many samples. Increase stepMil or narrow the selection.");
        const values: number[] = [];
        for (let i = 0; i <= n; i++) {
          const { x, y } = path.point(n ? i / n : 0);
          const gap = Math.max(0, -distance(x, y) - lineWidth / 2);
          all.push(gap);
          values.push(gap);
          if (gap < threshold) rows.push([id, track.net, layer, x, y, gap, ref, h, threshold]);
        }
        tracks.push({
          primitiveId: id,
          net: track.net,
          layer,
          referenceLayer: ref,
          ...(threeH ? { heightMil: h, threshold } : {}),
          statistics: stats(values)
        });
      }
    }
  }
  return {
    unit: "mil",
    copperRebuilt,
    referenceLayer,
    referenceNet,
    stepMil,
    statistics: stats(all),
    tracks,
    withoutReference,
    ...(threeH
      ? {
          threeH: {
            heightMil: threeH.heightMil,
            relativeTolerance,
            columns: ["primitiveId", "net", "layer", "x", "y", "clearance", "referenceLayer", "heightMil", "threshold"],
            rows
          }
        }
      : {})
  };
}
