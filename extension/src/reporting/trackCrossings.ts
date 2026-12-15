import type { EasyEdaApi } from "../types.js";
import { normalizePcbTrack, type NormalizedPcbTrack } from "../mutation/pcbTrackViaMutations.js";
import { route, stackup } from "./trackGeometry.js";

type Point = { x: number; y: number };
const eps = 1e-8; // mil
const cross = (a: Point, b: Point) => a.x * b.y - a.y * b.x;
const dot = (a: Point, b: Point) => a.x * b.x + a.y * b.y;
const offset = (a: Point, b: Point, t: number) => ({ x: a.x + t * b.x, y: a.y + t * b.y });
const normal = (a: Point) => ({ x: -a.y, y: a.x });

function shape(track: NormalizedPcbTrack, degrees: number) {
  const { primitiveId, net, layer, startX: x, startY: y, endX, endY } = track;
  const length = Math.hypot(endX - x, endY - y);
  if (
    !Number.isFinite(length) ||
    !length ||
    !Number.isFinite(degrees) ||
    Math.abs(degrees) >= 360 ||
    track.lineWidth <= 0
  )
    return;
  const circle = route(track, degrees).circle;
  return {
    ref: { primitiveId, net, layer: Number(layer) },
    circle,
    origin: { x, y },
    direction: { x: (endX - x) / length, y: (endY - y) / length },
    length,
    left: circle ? circle.cx - circle.radius : Math.min(x, endX),
    right: circle ? circle.cx + circle.radius : Math.max(x, endX),
    bottom: circle ? circle.cy - circle.radius : Math.min(y, endY),
    top: circle ? circle.cy + circle.radius : Math.max(y, endY)
  };
}
type Shape = NonNullable<ReturnType<typeof shape>>;
type Circle = NonNullable<Shape["circle"]>;
const center = (c: Circle) => ({ x: c.cx, y: c.cy });

// Solve on infinite lines and circles, then clip to the actual sweeps and segments.
function secant(base: Point, axis: Point, radius: number, distance: number) {
  const h2 = (radius - distance) * (radius + distance);
  if (h2 <= 0) return [];
  const h = Math.sqrt(h2);
  return [offset(base, axis, h), offset(base, axis, -h)];
}
function candidates(a: Shape, b: Shape): Point[] {
  const c = a.circle,
    d = b.circle;
  if (c && d) {
    const delta = offset(center(d), center(c), -1);
    const length = Math.hypot(delta.x, delta.y);
    if (!length || length >= c.radius + d.radius || length <= Math.abs(c.radius - d.radius)) return [];
    const u = { x: delta.x / length, y: delta.y / length };
    const along = (length * length + (c.radius - d.radius) * (c.radius + d.radius)) / (2 * length);
    return secant(offset(center(c), u, along), normal(u), c.radius, along);
  }
  if (c) return candidates(b, a);
  if (d) {
    const delta = offset(center(d), a.origin, -1);
    return secant(
      offset(a.origin, a.direction, dot(delta, a.direction)),
      a.direction,
      d.radius,
      cross(delta, a.direction)
    );
  }
  const det = cross(a.direction, b.direction);
  if (Math.abs(det) < 1e-12) return [];
  return [offset(a.origin, a.direction, cross(offset(b.origin, a.origin, -1), b.direction) / det)];
}
function tangent(s: Shape, p: Point) {
  const c = s.circle;
  if (!c) {
    const t = dot(offset(p, s.origin, -1), s.direction);
    return t >= -eps && t <= s.length + eps ? s.direction : undefined;
  }
  const r = offset(p, center(c), -1);
  const turn = 2 * Math.PI;
  const angle = ((Math.atan2(r.y, r.x) - c.start) * Math.sign(c.sweep) + turn) % turn;
  if (angle > Math.abs(c.sweep) + eps / c.radius && turn - angle > eps / c.radius) return;
  return normal(r);
}

type Options = {
  mode?: "summary" | "details";
  minAngle?: number;
  maxAngle?: number;
  net?: string;
  layer?: number;
  excludeSameNet?: boolean;
  limit?: number;
  offset?: number;
};
type Crossing = { angleDeg: number; position: Point; a: Shape["ref"]; b: Shape["ref"] };
const compareId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export async function getPcbTrackCrossings(api: EasyEdaApi, options: Options = {}) {
  const {
    mode = "summary",
    minAngle = 0,
    maxAngle = 90,
    net,
    layer,
    excludeSameNet = true,
    limit = 50,
    offset = 0
  } = options;
  if (minAngle > maxAngle) throw new Error("minAngle must not exceed maxAngle");
  const { layers } = await stackup(api);
  const byLayer = new Map<number, Shape[]>();
  for (const l of layers) if (l.kind === "copper") byLayer.set(l.layerId, []);
  let skippedInvalid = 0,
    total = 0;
  for (const [source, arc] of [
    [api.pcb_PrimitiveLine ?? api.pcb_PrimitiveTrack, false],
    [api.pcb_PrimitiveArc, true]
  ] as const) {
    if (arc && !source) continue;
    for (const raw of await source.getAll()) {
      const track = normalizePcbTrack(raw, false, true);
      if (!track || !Number.isFinite(Number(track.layer))) {
        skippedInvalid++;
        continue;
      }
      const list = byLayer.get(Number(track.layer));
      if (!list) continue;
      const s = shape(track, arc ? (raw.getState_ArcAngle?.() ?? raw.arcAngle) : 0);
      if (s) list.push(s);
      else skippedInvalid++;
    }
  }
  const angles: Record<number, number> = {};
  const hits: Crossing[] = [];
  let matched = 0;
  const stack = [...byLayer.values()];
  for (let i = 1; i < stack.length; i++) {
    // Sweep x, retaining only overlapping bounds on the opposite layer.
    const active = [new Set<Shape>(), new Set<Shape>()];
    const events = [stack[i - 1], stack[i]]
      .flatMap((list, side) => list.map((s) => ({ s, side })))
      .sort((a, b) => a.s.left - b.s.left);
    for (const { s, side } of events) {
      active[side].add(s);
      for (const other of active[1 - side]) {
        if (other.right < s.left - eps) {
          active[1 - side].delete(other);
          continue;
        }
        if (other.top < s.bottom - eps || other.bottom > s.top + eps) continue;
        const [a, b] = side ? [other, s] : [s, other];
        if (excludeSameNet && a.ref.net && a.ref.net === b.ref.net) continue;
        const matchesPair =
          (!net || a.ref.net === net || b.ref.net === net) &&
          (layer === undefined || a.ref.layer === layer || b.ref.layer === layer);
        for (const position of candidates(a, b)) {
          const u = tangent(a, position),
            v = tangent(b, position);
          if (!u || !v) continue;
          const angleDeg = (Math.atan2(Math.abs(cross(u, v)), Math.abs(dot(u, v))) * 180) / Math.PI;
          if (!(angleDeg > 1e-10)) continue;
          total++;
          if (!matchesPair || angleDeg < minAngle - 1e-12 || angleDeg > maxAngle + 1e-12) continue;
          matched++;
          if (mode === "details") hits.push({ angleDeg, position, a: a.ref, b: b.ref });
          else {
            const key = Math.max(5, Math.round(angleDeg / 5 + 1e-12) * 5);
            angles[key] = (angles[key] ?? 0) + 1;
          }
        }
      }
    }
  }
  const counts = { total, matched, skippedInvalid };
  if (mode === "summary") return { ...counts, angles };
  // Break ties independently of the editor's primitive enumeration order.
  hits.sort(
    (x, y) =>
      x.angleDeg - y.angleDeg ||
      compareId(x.a.primitiveId, y.a.primitiveId) ||
      compareId(x.b.primitiveId, y.b.primitiveId) ||
      x.position.x - y.position.x ||
      x.position.y - y.position.y
  );
  const rows = hits
    .slice(offset, offset + limit)
    .map(({ angleDeg, position, a, b }) => [
      Number(angleDeg.toFixed(2)),
      Number(position.x.toFixed(3)),
      Number(position.y.toFixed(3)),
      a.primitiveId,
      a.net ?? null,
      a.layer,
      b.primitiveId,
      b.net ?? null,
      b.layer
    ]);
  return {
    ...counts,
    columns: ["angle", "x", "y", "idA", "netA", "layerA", "idB", "netB", "layerB"],
    rows,
    hasMore: offset + rows.length < matched
  };
}
