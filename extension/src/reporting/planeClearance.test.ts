import { describe, it, expect } from "vitest";
import { getPcbPlaneClearance } from "./planeClearance.js";

const rect = (x: number, y: number, w: number, h: number) => [
  { x, y },
  { x: x + w, y },
  { x: x + w, y: y + h },
  { x, y: y + h }
];
const outer = rect(0, 0, 20, 20);
const fill = (...rings: (typeof outer)[]) => ({
  path: { getSourceStrictComplex: () => rings },
  lineWidth: 0,
  fill: true
});
const line = { primitiveId: "a", net: "CLK", layer: 1, lineWidth: 2, startX: 2, endX: 6, startY: 10, endY: 10 };
function board(lines = [line], fills = [fill(outer)]) {
  return {
    pcb_Layer: { getAllLayers: () => [{ id: 2 }, { id: 3 }, { id: 1 }] },
    pcb_PrimitivePoured: {
      getAll: () => [{ getState_Layer: () => 2, getState_PourPrimitiveId: () => "p", getState_PourFills: () => fills }]
    },
    pcb_PrimitivePour: {
      rebuildAllCopperRegions: async () => [],
      getAll: (net: string) => (net === "GND" ? [{ getState_PrimitiveId: () => "p" }] : [])
    },
    pcb_MathPolygon: { discretize: (p: unknown) => p },
    pcb_PrimitiveLine: { getAll: () => lines },
    pcb_SelectControl: { getAllSelectedPrimitives_PrimitiveId: () => ["a"] }
  };
}
async function report(api: Record<string, unknown>, params: Record<string, unknown>) {
  const result = await getPcbPlaneClearance(api, params);
  if (Array.isArray(result)) throw new Error("Expected a clearance report");
  return result;
}
const run = (api: Record<string, unknown>, params = {}) =>
  report(api, { referenceLayer: 2, detail: "full", ...params });
describe("reference plane", () => {
  it("keeps pooled statistics and exact counts across detail levels", async () => {
    const api = board(Array.from({ length: 100 }, (_, i) => ({ ...line, primitiveId: String(i) })));
    const options = { threeH: { heightMil: 4 } };
    const compact = await report(api, options);
    const full = await run(api, options);
    const summary = await run(api, { ...options, detail: "summary" });
    expect(full.threeH?.rows).toHaveLength(500);
    for (const result of [summary, compact]) {
      expect(result.statistics).toEqual(full.statistics);
      expect(result.trackPairs).toBe(100);
      expect(result.threeH).toMatchObject({ failingSamples: 500, failingGroups: 100 });
    }
    expect(compact.tracks).toHaveLength(10);
    expect(compact.threeH?.rows).toHaveLength(10);
    expect(compact.threeH?.rows[0][9]).toBe(5);
    expect(summary.tracks).toEqual([]);
    expect(summary.threeH?.rows).toEqual([]);
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(full).length / 10);
  });
  it("splits disjoint failures and keeps the worst point including the last endpoint", async () => {
    const api = board([{ ...line, endX: 19 }]);
    const params = { threeH: { heightMil: 1 }, detail: "compact" };
    const report = await run(api, params);
    expect(report.threeH?.rows.map((r) => [r[3], r[9]])).toEqual([
      [19, 3],
      [2, 2]
    ]);
    const limited = await run(api, { ...params, limit: 1 });
    expect(limited.threeH?.rows).toEqual(report.threeH?.rows.slice(0, 1));
    expect(limited.threeH?.failingGroups).toBe(2);
  });
  it("limits missing references separately from ranked track pairs", async () => {
    const api = board([
      line,
      { ...line, layer: 2 },
      { ...line, layer: 2 },
      { ...line, primitiveId: "worst", startX: 0 }
    ]);
    const r = await run(api, { detail: "compact", limit: 1 });
    expect(r.tracks.map((t) => t.primitiveId)).toEqual(["worst"]);
    expect(r.withoutReferenceCount).toBe(2);
    expect(r.withoutReference).toHaveLength(1);
  });
  it("captures selection and awaits one rebuild before fetching fresh fills", async () => {
    const api = board();
    const events: string[] = [];
    const regions = api.pcb_PrimitivePoured.getAll();
    api.pcb_SelectControl.getAllSelectedPrimitives_PrimitiveId = () => {
      events.push("select");
      return ["a"];
    };
    api.pcb_PrimitivePour.rebuildAllCopperRegions = async () => {
      await Promise.resolve();
      events.push("rebuilt");
      return [];
    };
    api.pcb_PrimitivePoured.getAll = () => {
      events.push("read");
      return regions;
    };
    const result = await run(api, { selectedOnly: true });
    expect(events).toEqual(["select", "rebuilt", "read"]);
    expect(result.copperRebuilt).toBe(true);
    expect(result.tracks).toHaveLength(1);
  });
  it("allows inspection without a rebuild API", async () => {
    const api = { ...board(), pcb_PrimitivePour: {} };
    expect((await run(api, { rebuildCopper: false })).copperRebuilt).toBe(false);
    await expect(run(api)).rejects.toThrow();
  });
  it("does not read stale geometry after a failed rebuild", async () => {
    const api = {
      ...board(),
      pcb_PrimitivePour: { rebuildAllCopperRegions: async () => false },
      pcb_PrimitivePoured: {
        getAll: () => {
          throw new Error("stale read");
        }
      }
    };
    await expect(run(api)).rejects.toThrow(/rebuild failed/);
  });
  it("supports legacy document rebuilds", async () => {
    const api = { ...board(), pcb_PrimitivePour: {}, pcb_Document: { rebuildAllCopperArea: async () => true } };
    expect((await run(api)).copperRebuilt).toBe(true);
  });
  it("uses physical neighbors and dielectric thickness for each side", async () => {
    const base = board([{ ...line, layer: 15 }, line]);
    const region = base.pcb_PrimitivePoured.getAll()[0];
    const api = {
      ...base,
      pcb_Layer: {
        getStackup: () => ({
          unit: "mm",
          layers: [
            { kind: "copper", layerId: 1 },
            { kind: "dielectric", thickness: 0.0254 },
            { kind: "copper", layerId: 15 },
            { kind: "dielectric", thickness: 0.0508 },
            { kind: "copper", layerId: 16 },
            { kind: "copper", layerId: 2 }
          ]
        })
      },
      pcb_PrimitivePoured: { getAll: () => [1, 16, 2].map((id) => ({ ...region, getState_Layer: () => id })) }
    };
    expect(await getPcbPlaneClearance(api, { detail: "violatingIds" })).toEqual(["a"]);
    const oneSide = await report(api, { threeH: { heightMil: 0.1 }, detail: "full" });
    expect(oneSide.tracks).toEqual([]);
    const result = await report(api, { threeH: {}, detail: "full" });
    expect(result.tracks.map((t) => [t.referenceLayer, t.heightMil])).toEqual([
      [1, 1],
      [16, 2]
    ]);
    expect(result.threeH?.rows).toHaveLength(7);
    expect(result.withoutReference).toEqual(["a"]);
    await expect(run(api, { trackLayer: 1 })).rejects.toThrow(/adjacent/);
  });
  it("requires H if stackup thickness is unavailable", async () => {
    await expect(getPcbPlaneClearance(board(), { detail: "violatingIds" })).rejects.toThrow(/heightMil/);
    await expect(run(board(), { threeH: {} })).rejects.toThrow(/heightMil/);
  });
  it("returns unique IDs without limiting or including passing tracks", async () => {
    const api = board([
      { ...line, endX: 19 },
      { ...line, primitiveId: "pass", startX: 7 },
      { ...line, primitiveId: "b" }
    ]);
    const params = { detail: "violatingIds", limit: 1, threeH: { heightMil: 1 } };
    expect(await getPcbPlaneClearance(api, params)).toEqual(["a", "b"]);
    expect(await getPcbPlaneClearance(api, { ...params, selectedOnly: true })).toEqual(["a"]);
    expect(await getPcbPlaneClearance(api, { ...params, trackIds: ["pass"] })).toEqual([]);
  });
  it.each(["full", "compact"])("excludes passing pairs only from the %s track list", async (detail) => {
    const api = board([line, { ...line, primitiveId: "pass", startX: 4 }]);
    const baseline = await run(api, { detail });
    const result = await run(api, { detail, threeH: { heightMil: 1, relativeTolerance: 0 } });
    expect(baseline.tracks).toHaveLength(2);
    expect(result.tracks.map((t) => t.primitiveId)).toEqual(["a"]);
    expect(result.statistics).toEqual(baseline.statistics);
    expect(result.trackPairs).toBe(2);
    expect(result.threeH?.failingPairs).toBe(1);
  });
  it("subtracts through drills even without a separate antipad", async () => {
    const api = {
      ...board(),
      pcb_PrimitiveVia: {
        getAll: () => [
          {
            getState_ViaType: () => 0,
            getState_X: () => 6,
            getState_Y: () => 10,
            getState_HoleDiameter: () => 2
          }
        ]
      }
    };
    expect((await run(api)).statistics?.min).toBe(0);
  });
  it("uses both endpoints, half width and odd median", async () => {
    const r = await run(board());
    expect(r.statistics).toEqual({ samples: 5, min: 1, max: 5, mean: 3, median: 3 });
    expect(r).not.toHaveProperty("threeH");
  });
  it("includes short tracks and pools samples", async () => {
    const r = await run(board([line, { ...line, primitiveId: "b", startX: 10, endX: 10 }]), { stepMil: 10 });
    expect(r.statistics).toEqual({ samples: 3, min: 1, max: 9, mean: 5, median: 5 });
    expect(r.tracks[0].statistics?.median).toBe(3);
  });
  it("clips gaps at zero outside the plane and on tangency", async () => {
    expect((await run(board([{ ...line, startX: -2, endX: 1 }]))).statistics?.max).toBe(0);
  });
  it("measures a foreign trace slot and round via antipad regardless of source selection", async () => {
    const circle = Array.from({ length: 64 }, (_, i) => ({
      x: 7 + Math.cos((i * Math.PI) / 32),
      y: 10 + Math.sin((i * Math.PI) / 32)
    }));
    const r = await run(board([line], [fill(outer, rect(3, 1, 1, 18), circle)]), {
      selectedOnly: true,
      threeH: { heightMil: 1 }
    });
    expect(r.statistics?.max).toBe(0);
    expect(r.threeH?.rows).toHaveLength(5);
  });
  it("finds closest diagonal segment", async () => {
    const r = await run(
      board(
        [{ ...line, startY: 2, endY: 2, endX: 2 }],
        [
          fill([
            { x: 0, y: 0 },
            { x: 5, y: 0 },
            { x: 0, y: 5 }
          ])
        ]
      )
    );
    expect(r.statistics?.max).toBe(0);
  });
  it("unions overlapping pours without spurious seams", async () => {
    expect((await run(board([line], [fill(rect(0, 0, 5, 20)), fill(rect(4, 0, 16, 20))]))).statistics?.max).toBe(5);
  });
  it("accounts for solid border width and hollow strokes", async () => {
    for (const solid of [true, false]) {
      const r = await run(board([line], [{ ...fill(outer), fill: solid, lineWidth: 6 }]));
      expect(r.statistics?.min).toBe(solid ? 4 : 0);
    }
  });
  it("resolves islands inside holes", async () => {
    const r = await run(board([line], [fill(outer, rect(1, 1, 18, 18), rect(3, 3, 10, 14))]));
    expect(r.statistics?.max).toBe(2);
  });
  it("returns all strict failures with positions and excludes equality", async () => {
    const r = await run(board(), { threeH: { heightMil: 1, relativeTolerance: 0 } });
    expect(r.threeH?.rows).toEqual([
      ["a", "CLK", 1, 2, 10, 1, 2, 1, 3],
      ["a", "CLK", 1, 3, 10, 2, 2, 1, 3]
    ]);
    expect((await run(board(), { threeH: { heightMil: 1.04 } })).threeH?.rows).toHaveLength(2);
  });
  it("intersects selection, net, layer and explicit IDs", async () => {
    const api = board([line, { ...line, primitiveId: "b", net: "D" }, { ...line, layer: 2 }, { ...line, layer: 3 }]);
    expect((await run(api)).tracks).toHaveLength(2);
    for (const filter of [
      { net: "CLK" },
      { selectedOnly: true },
      { trackIds: ["a"] },
      { referenceNet: "GND", trackLayer: 1, net: "CLK" }
    ])
      expect((await run(api, filter)).tracks.map((t) => t.primitiveId)).toEqual(["a"]);
    expect((await run(api, { selectedOnly: true, net: "D" })).statistics).toBeNull();
  });
  it("does not truncate large boards", async () => {
    expect(
      (await run(board(Array.from({ length: 501 }, (_, i) => ({ ...line, primitiveId: String(i) }))))).tracks
    ).toHaveLength(501);
  });
  it.each([180, -180])("samples arc by length %i", async (angle) => {
    const api = { ...board([]), pcb_PrimitiveArc: { getAll: () => [{ ...line, getState_ArcAngle: () => angle }] } };
    const r = await run(api, { stepMil: Math.PI, threeH: { heightMil: 10 } });
    expect(r.threeH?.rows).toHaveLength(3);
    expect(r.threeH?.rows[1][4]).toBeCloseTo(angle > 0 ? 8 : 12);
  });
  it.each([
    { stepMil: 0 },
    { stepMil: 1e-12 },
    { referenceLayer: 3 },
    { trackLayer: 2 },
    { threeH: { heightMil: -1 } },
    { threeH: { heightMil: 1, relativeTolerance: 1 } },
    { referenceNet: "missing" },
    { referenceLayer: 15 }
  ])("rejects unsafe inputs or missing copper %j", async (params) => {
    await expect(run(board(), params)).rejects.toThrow();
  });
  it("fails closed on unreadable polygons", async () => {
    await expect(run(board([line], [fill([])]))).rejects.toThrow(/contour/);
  });
});
