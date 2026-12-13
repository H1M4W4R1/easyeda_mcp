import { describe, expect, it, vi } from "vitest";
import { executePcbCopperKeepoutMutation } from "./pcbCopperKeepoutMutations.js";
import {
  executePcbNetConstraintMutation,
  fetchPcbDifferentialPairs,
  fetchPcbLengthGroups,
  preparePcbNetConstraintMutation
} from "./pcbNetConstraintMutations.js";
import {
  executePcbExternalImportMutation,
  parseDxf,
  parseEasyEdaLayoutJson,
  parseEasyEdaRouterJson,
  parseSpecctraSes
} from "./pcbExternalImportMutations.js";
import {
  generatePcbAirwiresReport,
  generatePcbPlacementReport,
  generatePcbNetReport
} from "../reporting/pcbBoardReports.js";
import { createPcbHandlers } from "../handlers/pcbHandlers.js";
import { inspectPcb3d } from "../reporting/pcb3dInspection.js";

const documentApi = {
  dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: "pcb-units", documentType: 3 }) }
};

describe("PCB measurement units at API boundaries", () => {
  it.each([
    ["copperZone", false],
    ["keepout", false],
    ["copperZone", true],
    ["keepout", true]
  ] as const)("creates and edits %s in native mil (region fallback: %s)", async (entity, fallback) => {
    let primitive: any;
    const create = vi.fn(async (properties) => {
      primitive = { primitiveId: "area", ...properties };
      return primitive;
    });
    const modify = vi.fn(async (_id, properties) => Object.assign(primitive, properties));
    const areaApi = { create, modify, getAll: async () => (primitive ? [primitive] : []) };
    const api = () => ({
      ...documentApi,
      ...(fallback
        ? { pcb_PrimitiveRegion: areaApi }
        : { pcb_PrimitiveCopperArea: areaApi, pcb_PrimitiveKeepout: areaApi })
    });
    const points = [
      { x: -25.4, y: 0 },
      { x: 25.4, y: 0 },
      { x: 25.4, y: 25.4 }
    ];
    const result = await executePcbCopperKeepoutMutation(
      api,
      entity === "copperZone"
        ? { entity, action: "create", net: "GND", layer: 1, points, clearance: 0.254 }
        : { entity, action: "create", layer: 1, points }
    );
    expect(create.mock.calls[0][0].path).toEqual([
      { x: -1000, y: 0 },
      { x: 1000, y: 0 },
      { x: 1000, y: 1000 }
    ]);
    if (entity === "copperZone") expect(create.mock.calls[0][0].clearance).toBe(10);
    const area: any = result.readback[entity === "copperZone" ? "zone" : "keepout"];
    expect(area.bounds.width).toBe(50.8);
    await executePcbCopperKeepoutMutation(
      api,
      entity === "copperZone"
        ? { entity, action: "modify", zoneId: "area", properties: { points, clearance: 0.508, net: "VCC" } }
        : { entity, action: "modify", keepoutId: "area", properties: { points, layer: 2 } }
    );
    expect(modify.mock.calls[0][1].path[0].x).toBe(-1000);
    expect(points[0].x).toBe(-25.4);
    if (entity === "copperZone") {
      expect(modify.mock.calls[0][1].clearance).toBe(20);
      expect(modify.mock.calls[0][1].net).toBe("VCC");
    } else expect(modify.mock.calls[0][1].layer).toBe(2);
  });

  it("converts net-class create/modify lengths once and preserves MCP preview values", async () => {
    let netClass: any;
    const create = vi.fn(async (properties) => {
      netClass = properties;
    });
    const modify = vi.fn(async (_name, properties) => Object.assign(netClass, properties));
    const api = () => ({
      ...documentApi,
      pcb_NetClass: { create, modify, getAll: async () => (netClass ? [netClass] : []) }
    });
    const prepared: any = await preparePcbNetConstraintMutation(api, {
      entity: "netClass",
      action: "create",
      name: "POWER",
      nets: ["VCC"],
      traceWidth: 0.254,
      clearance: 0.508
    });
    expect(prepared.preview.requestedAfter).toMatchObject({ routingWidth: 0.254, clearance: 0.508 });
    const result: any = await executePcbNetConstraintMutation(api, {
      entity: "netClass",
      action: "create",
      name: "POWER",
      nets: ["VCC"],
      routingWidth: 0.254,
      clearance: 0.508,
      viaDiameter: 1.016,
      viaHoleDiameter: 0.508
    });
    expect(create.mock.calls[0][0]).toMatchObject({
      routingWidth: 10,
      clearance: 20,
      viaDiameter: 40,
      viaHoleDiameter: 20
    });
    expect(result.readback.netClass).toMatchObject({ routingWidth: 0.254, clearance: 0.508 });
    await executePcbNetConstraintMutation(api, {
      entity: "netClass",
      action: "modify",
      name: "POWER",
      properties: { routingWidth: 0.508, nets: ["VCC", "GND"] }
    });
    expect(modify.mock.calls[0][1]).toEqual({ routingWidth: 20, nets: ["VCC", "GND"] });
  });

  it("converts only the new DRC fallback rule, leaving existing native rules intact", async () => {
    let rules = [{ name: "existing", nets: ["GND"], trackWidth: 12 }];
    const overwriteNetRules = vi.fn(async (next) => {
      rules = next;
    });
    await executePcbNetConstraintMutation(() => ({ pcb_Drc: { getNetRules: async () => rules, overwriteNetRules } }), {
      entity: "netClass",
      action: "create",
      name: "new",
      nets: ["VCC"],
      routingWidth: 0.254
    });
    expect(rules[0].trackWidth).toBe(12);
    expect(rules[1].trackWidth).toBe(10);
  });

  it.each([true, false])("measures native and track-derived net lengths in mm (native: %s)", async (native) => {
    const api = {
      pcb_Net: native ? { getNetLength: async (net: string) => (net === "DP" ? 1000 : 1010) } : undefined,
      pcb_PrimitiveLine: {
        getAll: async () => [
          { primitiveId: "p", net: "DP", layer: 1, startX: 0, startY: 0, endX: 1000, endY: 0 },
          { primitiveId: "n", net: "DM", layer: 1, startX: 0, startY: 100, endX: 1010, endY: 100 }
        ]
      },
      pcb_DifferentialPair: {
        getAll: async () => [{ name: "pair", positiveNet: "DP", negativeNet: "DM", tolerance: 5 }]
      },
      pcb_LengthGroup: { getAll: async () => [{ name: "group", nets: ["DP", "DM"], tolerance: 5, targetLength: 1000 }] }
    };
    const pair = (await fetchPcbDifferentialPairs(api)).pairs[0];
    expect(pair).toMatchObject({
      positiveLengthMm: 25.4,
      negativeLengthMm: 25.654,
      skewMm: 0.254,
      toleranceMm: 0.127,
      matched: false
    });
    const group = (await fetchPcbLengthGroups(api)).groups[0];
    expect(group.targetLengthMm).toBe(25.4);
    expect(group.compliant).toBe(false);
  });

  it("converts differential geometry but keeps impedance and explicit mm compatibility fields", async () => {
    let pair: any;
    const create = vi.fn(async (properties) => {
      pair = properties;
    });
    const modify = vi.fn(async (_name, properties) => Object.assign(pair, properties));
    const api = () => ({ pcb_DifferentialPair: { create, modify, getAll: async () => [pair] } });
    await executePcbNetConstraintMutation(api, {
      entity: "differentialPair",
      action: "create",
      name: "USB",
      positiveNet: "DP",
      negativeNet: "DM",
      traceWidth: 0.254,
      differentialGap: 0.508,
      targetImpedance: 90,
      toleranceMm: 0.15
    });
    expect(create.mock.calls[0][0]).toMatchObject({
      traceWidth: 10,
      differentialGap: 20,
      targetImpedance: 90,
      toleranceMm: 0.15
    });
    await executePcbNetConstraintMutation(api, {
      entity: "differentialPair",
      action: "modify",
      name: "USB",
      properties: { traceWidth: 0.508, targetImpedance: 100, toleranceMm: 0.1 }
    });
    expect(modify.mock.calls[0][1]).toEqual({ traceWidth: 20, targetImpedance: 100, toleranceMm: 0.1 });
  });

  it.each(["mm", "mil", "inch", "um"])("normalizes JSON import unit %s to mm", (unit) => {
    const x = { mm: 25.4, mil: 1000, inch: 1, um: 25400 }[unit]!;
    const layout = parseEasyEdaLayoutJson({ unit, placements: [{ designator: "R1", x, y: -x, rotation: 90 }] });
    expect(layout.placements[0].x).toBeCloseTo(25.4);
    expect(layout.placements[0].rotation).toBe(90);
    const router = parseEasyEdaRouterJson({
      unit,
      routes: [{ net: "GND", startX: 0, startY: 0, endX: x, endY: 0 }],
      vias: [{ x, y: 0 }]
    });
    expect(router.tracks[0].endX).toBeCloseTo(25.4);
    expect(router.tracks[0].width).toBeCloseTo(0.25);
    expect(router.vias[0].diameter).toBeCloseTo(0.6);
  });

  it("uses DXF INSUNITS and converts lines to native mil", async () => {
    const parsed = parseDxf(
      "0\nSECTION\n2\nHEADER\n9\n$INSUNITS\n70\n1\n0\nENDSEC\n0\nSECTION\n2\nENTITIES\n0\nLINE\n10\n0\n20\n0\n11\n1\n21\n-1\n0\nENDSEC\n0\nEOF\n",
      11
    );
    expect(parsed.lines[0]).toMatchObject({ endX: 25.4, endY: -25.4 });
    const lines: any[] = [];
    const create = vi.fn(async (...args) => {
      const [net, layer, startX, startY, endX, endY, lineWidth] = args;
      lines.push({ primitiveId: "line", net, layer, startX, startY, endX, endY, lineWidth });
      return "line";
    });
    await executePcbExternalImportMutation(
      () => ({ pcb_PrimitiveLine: { create, getAll: async () => lines } }),
      { parsedData: parsed },
      { totalTracks: 0 }
    );
    expect(create.mock.calls[0].slice(0, 6)).toEqual(["", 11, 0, 0, 1000, -1000]);
    expect(create.mock.calls[0][6]).toBeCloseTo(7.874015748);
  });

  it("imports layout mm as mil with the native component.modify signature", async () => {
    const component = { primitiveId: "r1", designator: "R1" };
    const modify = vi.fn(async (_id, props) => Object.assign(component, props));
    const parsedData = parseEasyEdaLayoutJson({ placements: [{ designator: "R1", x: 25.4, y: -50.8, rotation: 90 }] });
    await executePcbExternalImportMutation(
      () => ({ pcb_PrimitiveComponent: { getAll: async () => [component], modify } }),
      { parsedData }
    );
    expect(modify).toHaveBeenCalledWith("r1", { x: 1000, y: -2000, rotation: 90, layer: 1 });
  });

  it.each(["mm", "mil", "inch", "um"])("SES resolution %s yields the same physical track", (unit) => {
    const coordinate = { mm: 25.4, mil: 1000, inch: 1, um: 25400 }[unit]!;
    const parsed = parseSpecctraSes(
      `(session test (routes (resolution ${unit} 1000) (network (net GND (wire (path TopLayer 1000 0 0 ${coordinate * 1000} 0))))))`
    );
    expect(parsed.tracks[0].endX).toBeCloseTo(25.4);
  });

  it("rejects unsupported declared import units", () => {
    expect(() => parseEasyEdaLayoutJson({ unit: "px", placements: [] })).toThrow(/Unsupported import unit/);
    expect(() => parseEasyEdaLayoutJson({ unit: "__proto__", placements: [] })).toThrow(/Unsupported import unit/);
    expect(() => parseDxf("0\nSECTION\n2\nHEADER\n9\n$INSUNITS\n70\n999\n0\nENDSEC\n")).toThrow(
      /Unsupported DXF INSUNITS/
    );
  });

  it("returns routing-status lengths in mm", async () => {
    const handlers = createPcbHandlers(() => ({
      ...documentApi,
      pcb_Net: {
        getAllNetsName: async () => ["GND"],
        getNetLength: async () => 1000
      }
    }));
    const result = await handlers.getRoutingStatus({ includeNetLengths: true });
    expect(result).toMatchObject({ netLengths: { GND: 25.4 }, netLengthUnit: "mm" });
  });

  it("reports native and inferred airwires and track length in mm", async () => {
    const components = [
      {
        primitiveId: "r1",
        designator: "R1",
        x: 0,
        y: 0,
        pins: [
          { net: "GND", x: 0, y: 0 },
          { net: "GND", x: 1000, y: 0 }
        ]
      }
    ];
    const base = { ...documentApi, pcb_PrimitiveComponent: { getAll: async () => components } };
    const inferred = await generatePcbAirwiresReport(() => base);
    expect(inferred.totalAirwireLengthMm).toBe(25.4);
    const ratsnest = await generatePcbAirwiresReport(() => ({
      ...base,
      pcb_PrimitiveRatsnest: { getAll: async () => [{ net: "GND", startX: 0, startY: 0, endX: 1000, endY: 0 }] }
    }));
    expect(ratsnest.totalAirwireLengthMm).toBe(25.4);
    const netReport = await generatePcbNetReport(() => ({
      ...base,
      pcb_PrimitiveLine: {
        getAll: async () => [{ primitiveId: "track", net: "GND", layer: 1, startX: 0, startY: 0, endX: 1000, endY: 0 }]
      }
    }));
    expect(netReport.totalTrackLengthMm).toBe(25.4);
  });

  it("applies placement margin in mm and converts footprint bounds for 3D inspection", async () => {
    const components = [
      {
        primitiveId: "r1",
        designator: "R1",
        x: 1010,
        y: 500,
        width: 100,
        height: 100,
        layer: 1,
        "3dModel": { height: 2 }
      }
    ];
    const api = () => ({
      ...documentApi,
      pcb_PrimitiveComponent: { getAll: async () => components },
      pcb_PrimitiveLine: {
        getAll: async () => [
          { primitiveId: "a", layer: 11, startX: 0, startY: 0, endX: 1000, endY: 0 },
          { primitiveId: "b", layer: 11, startX: 1000, startY: 0, endX: 1000, endY: 1000 },
          { primitiveId: "c", layer: 11, startX: 1000, startY: 1000, endX: 0, endY: 1000 },
          { primitiveId: "d", layer: 11, startX: 0, startY: 1000, endX: 0, endY: 0 }
        ]
      }
    });
    const report = await generatePcbPlacementReport(api, { boardMarginTolerance: 0.2 });
    expect(report.boardAreaMm2).toBe(645.16);
    expect(report.unplacedComponentsCount).toBe(1); // 10 mil = 0.254 mm beyond edge.
    const relaxed = await generatePcbPlacementReport(api, { boardMarginTolerance: 0.3 });
    expect(relaxed.placedComponentsCount).toBe(1);
    const inspection: any = await inspectPcb3d(api);
    expect(inspection.components[0]).toMatchObject({ x: 25.654, y: 12.7, heightMm: 2 });
  });
});
