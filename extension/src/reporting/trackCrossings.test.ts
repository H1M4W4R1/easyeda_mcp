import { describe, it, expect } from "vitest";
import { getPcbTrackCrossings } from "./trackCrossings.js";

const line = (id: string, layer: number, x1 = -5, y1 = 0, x2 = 5, y2 = 0) => ({
  id,
  layer,
  x1,
  y1,
  x2,
  y2,
  net: "CLK"
});
const base = line("a", 1);
const vertical = line("b", 2, 1, -2, 1, 2);
const run = (lines: unknown[], arcs: unknown[] = [], ids = [1, 2]) =>
  getPcbTrackCrossings({
    pcb_Layer: {
      getStackup: () => ({ layers: ids.flatMap((layerId) => [{ kind: "copper", layerId }, { kind: "core" }]) })
    },
    pcb_PrimitiveLine: { getAll: () => lines },
    pcb_PrimitiveArc: { getAll: () => arcs }
  });

describe("track crossings", () => {
  it("reports same-net pairs once, with coordinates and stack order", async () => {
    expect(await run([vertical, base])).toEqual({
      total: 1,
      skippedInvalid: 0,
      groups: [
        {
          angleDeg: 90,
          crossings: [
            {
              angleDeg: 90,
              position: { x: 1, y: 0 },
              tracks: [
                { primitiveId: "a", layer: 1, net: "CLK" },
                { primitiveId: "b", layer: 2, net: "CLK" }
              ]
            }
          ]
        }
      ]
    });
  });
  it("respects empty intermediate copper and nonnumeric stack order", async () => {
    expect((await run([base, vertical], [], [1, 16, 15, 2])).total).toBe(0);
    expect((await run([base, { ...vertical, layer: 16 }], [], [1, 16, 15, 2])).total).toBe(1);
    expect((await run([base, { ...vertical, layer: 1 }])).total).toBe(0);
  });
  it("rounds ties up, folds obtuse angles and sorts nonempty bins", async () => {
    const lines = [135, 47.5, 47.49, 1, 89].map((deg) => {
      const rad = (deg * Math.PI) / 180;
      return line(String(deg), 2, Math.cos(rad), Math.sin(rad), 0, 0);
    });
    const { groups } = await run([base, ...lines]);
    expect(groups.map((g) => [g.angleDeg, g.crossings.length])).toEqual([
      [5, 1],
      [45, 2],
      [50, 1],
      [90, 1]
    ]);
    expect(groups[0].crossings[0].angleDeg).toBeCloseTo(1);
  });
  it("rejects extensions, overlaps, parallel lines and invalid geometry", async () => {
    expect(
      await run([
        base,
        line("overlap", 2),
        line("parallel", 2, -1, 1, 1, 1),
        line("outside", 2, 1, 1, 1, 3),
        line("zero", 2, 0, 0, 0, 0),
        { ...vertical, x1: NaN },
        { ...vertical, y1: undefined }
      ])
    ).toEqual({ total: 0, skippedInvalid: 3, groups: [] });
  });
  const arc = { ...base, getState_ArcAngle: () => 180 };
  it("keeps both hits on the swept half and excludes tangency", async () => {
    const result = await run(
      [line("secant", 2, -6, -3, 6, -3), line("other", 2, -6, 3, 6, 3), line("touch", 2, -6, -5, 6, -5)],
      [arc]
    );
    expect(result.total).toBe(2);
    expect(result.groups[0].angleDeg).toBe(55);
    expect(result.groups[0].crossings.map((c) => Math.round(c.position.x)).sort()).toEqual([-4, 4]);
  });
  it("clips circle intersections to both arcs", async () => {
    const result = await run([], [arc, { ...line("c", 2, 11, 0, 1, 0), arcAngle: -180 }]);
    expect(result.total).toBe(1);
    expect(result.groups[0].crossings[0].position.y).toBeCloseTo(-4);
    expect(result.groups[0].angleDeg).toBe(75);
  });
  it("orders fallback layers top, inner, bottom", async () => {
    const result = await getPcbTrackCrossings({
      pcb_Layer: { getAllLayers: () => [2, 1, 15].map((id) => ({ id })) },
      pcb_PrimitiveTrack: { getAll: () => [base, vertical] }
    });
    expect(result.groups).toEqual([]);
  });
});
