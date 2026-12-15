import { describe, it, expect } from "vitest";
import { getPcbTrackCrossings } from "./trackCrossings.js";

const line = (id: string, layer: number, x1 = -5, y1 = 0, x2 = 5, y2 = 0) => ({
  id,
  layer,
  x1,
  y1,
  x2,
  y2,
  net: layer === 1 ? "CLK" : "DATA"
});
const base = line("a", 1);
const vertical = line("b", 2, 1, -2, 1, 2);
const run = (
  lines: unknown[],
  arcs: unknown[] = [],
  ids = [1, 2],
  options: Parameters<typeof getPcbTrackCrossings>[1] = {}
) =>
  getPcbTrackCrossings(
    {
      pcb_Layer: {
        getStackup: () => ({ layers: ids.flatMap((layerId) => [{ kind: "copper", layerId }, { kind: "core" }]) })
      },
      pcb_PrimitiveLine: { getAll: () => lines },
      pcb_PrimitiveArc: { getAll: () => arcs }
    },
    options
  );

describe("track crossings", () => {
  it("summarizes by default and excludes only known shared nets", async () => {
    const same = { ...vertical, net: "CLK" };
    expect(await run([base, same])).toEqual({ total: 0, matched: 0, skippedInvalid: 0, angles: {} });
    expect(
      await run([
        { ...base, net: undefined },
        { ...same, net: undefined }
      ])
    ).toMatchObject({ total: 1, angles: { 90: 1 } });
    expect(await run([same, base], [], [1, 2], { mode: "details", excludeSameNet: false })).toEqual({
      total: 1,
      matched: 1,
      skippedInvalid: 0,
      hasMore: false,
      columns: ["angle", "x", "y", "idA", "netA", "layerA", "idB", "netB", "layerB"],
      rows: [[90, 1, 0, "a", "CLK", 1, "b", "CLK", 2]]
    });
  });
  it("filters both modes on actual angles before rounding and matches either side", async () => {
    const lines = [base, vertical, line("d", 2, 0, 0, 1, 1), line("e", 2, 0, 0, 1, 1.001)];
    const filters = { net: "DATA", layer: 1, minAngle: 45, maxAngle: 45 };
    expect(await run(lines, [], [1, 2], filters)).toEqual({
      total: 3,
      matched: 1,
      skippedInvalid: 0,
      angles: { 45: 1 }
    });
    expect(await run(lines, [], [1, 2], { ...filters, mode: "details", net: "CLK", layer: 2 })).toMatchObject({
      total: 3,
      matched: 1,
      rows: [[45, 0, 0, "a", "CLK", 1, "d", "DATA", 2]]
    });
    for (const filter of [{ net: "clk" }, { layer: 15 }, { minAngle: 46, maxAngle: 89 }])
      expect(await run(lines, [], [1, 2], filter)).toMatchObject({ matched: 0, angles: {} });
    await expect(run([], [], [1, 2], { minAngle: 60, maxAngle: 30 })).rejects.toThrow("minAngle");
  });
  it("sorts before paging with stable ties, rounds coordinates and handles exhausted pages", async () => {
    const lines = [base, vertical, { ...vertical, id: "c" }, line("d", 2, 0.12345, 0, 1.12345, 1.001)];
    const page = (offset: number) =>
      run(offset ? lines.slice().reverse() : lines, [], [1, 2], { mode: "details", limit: 1, offset });
    expect(await page(0)).toMatchObject({
      matched: 3,
      hasMore: true,
      rows: [[45.03, 0.123, 0, "a", "CLK", 1, "d", "DATA", 2]]
    });
    expect(await page(1)).toMatchObject({ hasMore: true, rows: [[90, 1, 0, "a", "CLK", 1, "b", "DATA", 2]] });
    expect(await page(2)).toMatchObject({ hasMore: false, rows: [[90, 1, 0, "a", "CLK", 1, "c", "DATA", 2]] });
    expect(await page(4)).toMatchObject({ matched: 3, hasMore: false, rows: [] });
  });
  it("limits details to 50 rows by default", async () => {
    const lines = [base, ...Array.from({ length: 51 }, (_, i) => ({ ...vertical, id: String(i) }))];
    const result = await run(lines, [], [1, 2], { mode: "details" });
    if (!("rows" in result)) throw new Error("Expected details");
    expect(result.rows).toHaveLength(50);
    expect(result.hasMore).toBe(true);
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
    expect(await run([base, ...lines])).toMatchObject({ angles: { 5: 1, 45: 2, 50: 1, 90: 1 } });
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
    ).toEqual({ total: 0, skippedInvalid: 3, matched: 0, angles: {} });
  });
  const arc = { ...base, getState_ArcAngle: () => 180 };
  it("keeps both hits on the swept half and excludes tangency", async () => {
    const result = await run(
      [line("secant", 2, -6, -3, 6, -3), line("other", 2, -6, 3, 6, 3), line("touch", 2, -6, -5, 6, -5)],
      [arc],
      [1, 2],
      { mode: "details" }
    );
    expect(result.total).toBe(2);
    if (!("rows" in result)) throw new Error("Expected details");
    expect(result.rows.map((row) => [row[0], row[1]])).toEqual([
      [53.13, -4],
      [53.13, 4]
    ]);
  });
  it("clips circle intersections to both arcs", async () => {
    const result = await run([], [arc, { ...line("c", 2, 11, 0, 1, 0), arcAngle: -180 }], [1, 2], { mode: "details" });
    expect(result.total).toBe(1);
    if (!("rows" in result)) throw new Error("Expected details");
    expect(result.rows[0].slice(0, 3)).toEqual([73.74, 3, -4]);
  });
  it("orders fallback layers top, inner, bottom", async () => {
    const result = await getPcbTrackCrossings({
      pcb_Layer: { getAllLayers: () => [2, 1, 15].map((id) => ({ id })) },
      pcb_PrimitiveTrack: { getAll: () => [base, vertical] }
    });
    expect(result).toMatchObject({ angles: {}, total: 0 });
  });
});
