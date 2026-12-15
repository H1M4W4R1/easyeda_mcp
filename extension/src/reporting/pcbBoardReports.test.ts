import { describe, expect, it, vi } from "vitest";
import {
  countPcbRatlineCrossings,
  generatePcbAirwiresReport,
  generatePcbNetReport,
  generatePcbPlacementReport
} from "./pcbBoardReports.js";

describe("pcbBoardReports", () => {
  describe("ratline crossings", () => {
    const horizontal = { net: "GND", x1: 0, y1: 5, x2: 10, y2: 5 };
    const vertical = { net: "DATA", x1: 5, y1: 0, x2: 5, y2: 10 };
    function count(lines: unknown[], params = {}) {
      const api = createMockApi({ pcb_PrimitiveRatsnest: { getAll: async () => lines } });
      return countPcbRatlineCrossings(() => api as any, params);
    }

    it("counts pairs at a common crossing and excludes only exact net names", async () => {
      const lines = [horizontal, vertical, { net: "GNDA", x1: 0, y1: 0, x2: 10, y2: 10 }];
      expect(await count(lines)).toMatchObject({ totalCrossings: 3, crossingsByNet: { GND: 2, DATA: 2, GNDA: 2 } });
      expect(await count(lines, { excludeNets: ["gnd"] })).toMatchObject({
        ratlineCount: 2,
        totalCrossings: 1,
        crossingsByNet: { DATA: 1, GNDA: 1 }
      });
    });
    it("ignores touches, overlaps and zero-length segments", async () => {
      expect(
        (await count([horizontal, { ...horizontal, x1: 2 }, { ...vertical, y2: 5 }, { ...vertical, y1: 5, y2: 5 }]))
          .totalCrossings
      ).toBe(0);
    });
    it("uses the full ratsnest even beyond the report limit", async () => {
      const lines = Array.from({ length: 1001 }, (_, i) => ({ ...vertical, x1: i, x2: i }));
      expect((await count([...lines, { ...horizontal, x1: -1, x2: 1001 }])).totalCrossings).toBe(1001);
    });
    it("respects an empty native ratsnest", async () => {
      expect(await count([])).toMatchObject({ method: "native_ratsnest", ratlineCount: 0, totalCrossings: 0 });
    });
    it.each([
      ["shared endpoint", { ...vertical, x1: 10, y1: 5 }, 0],
      ["just outside the endpoint", { ...vertical, x1: -0.00001, x2: -0.00001 }, 0],
      ["just inside the endpoint", { ...vertical, x1: 0.00001, x2: 0.00001 }, 1],
      ["parallel", { ...horizontal, y1: 6, y2: 6 }, 0],
      ["nearly parallel", { ...horizontal, y1: 4.999999, y2: 5.000001 }, 1],
      ["opposite direction overlap", { ...horizontal, x1: 10, x2: 0 }, 0],
      ["intersection beyond the second segment", { ...vertical, y2: 4 }, 0]
    ] as const)("handles %s in either input order", async (_, other, expected) => {
      for (const lines of [
        [horizontal, other],
        [other, horizontal]
      ]) {
        expect((await count(lines)).totalCrossings).toBe(expected);
      }
    });

    it("counts a same-net pair only once in the net breakdown", async () => {
      const report = await count([
        { net: "A", x1: 3.5, y1: 3.5, x2: -3.5, y2: -3.5 },
        { net: "A", x1: -3.5, y1: 3.5, x2: 3.5, y2: -3.5 }
      ]);
      expect(report.totalCrossings).toBe(1);
      expect(report.crossingsByNet).toEqual({ A: 1 });
    });

    it("handles duplicates, whitespace and unknown exclusions without switching to inference", async () => {
      const lines = [vertical, horizontal];
      const excludeNets = [" gnd ", "GND", "unused"];
      expect(await count(lines, { excludeNets })).toMatchObject({ ratlineCount: 1, totalCrossings: 0 });
      const empty = await count(lines, { excludeNets: [...excludeNets, "data"] });
      expect(empty).toMatchObject({ method: "native_ratsnest", ratlineCount: 0, totalCrossings: 0 });
      expect(empty.crossingsByNet).toEqual({});
    });

    it("rejects a stale document target before reading the ratsnest", async () => {
      const getAll = vi.fn(async () => []);
      const api = createMockApi({ pcb_PrimitiveRatsnest: { getAll } });
      await expect(countPcbRatlineCrossings(() => api as any, { target: { documentId: "other" } })).rejects.toThrow();
      expect(getAll).not.toHaveBeenCalled();
    });

    it("applies exclusions when native ratsnest access fails", async () => {
      const api = createMockApi({
        pcb_PrimitiveRatsnest: { getAll: vi.fn().mockRejectedValue(new Error("unsupported")) },
        pcb_PrimitiveComponent: { getAll: async () => [] },
        pcb_PrimitiveTrack: { getAll: async () => [] },
        pcb_PrimitivePad: {
          getAll: async () => [
            { net: "GND", x: 0, y: 0 },
            { net: "GND", x: 10, y: 10 },
            { net: "A", x: 0, y: 10 },
            { net: "A", x: 10, y: 0 }
          ]
        }
      });
      const read = () => api as any;
      expect(await countPcbRatlineCrossings(read)).toMatchObject({
        method: "inferred_topology",
        warning: expect.any(String),
        totalCrossings: 1
      });
      expect(await countPcbRatlineCrossings(read, { excludeNets: ["gnd"] })).toMatchObject({
        ratlineCount: 1,
        totalCrossings: 0
      });
    });

    it("infers crossings from asynchronous component pins", async () => {
      const pins = [horizontal, vertical].flatMap((l) => [
        { net: l.net, x: l.x1, y: l.y1 },
        { net: l.net, x: l.x2, y: l.y2 }
      ]);
      const api = createMockApi({
        pcb_PrimitiveComponent: { getAll: async () => [{ getAllPins: async () => pins }] },
        pcb_PrimitiveTrack: { getAll: async () => [] }
      });
      expect(await countPcbRatlineCrossings(() => api as any)).toMatchObject({
        method: "inferred_topology",
        totalCrossings: 1
      });
    });
  });

  const pcbDocInfo = {
    uuid: "pcb-doc-1",
    documentType: 3,
    parentProjectUuid: "proj-1",
    name: "Board.PcbDoc"
  };

  const compU1 = {
    getState_PrimitiveId: () => "comp-u1",
    getState_Designator: () => "U1",
    getState_Footprint: () => "SOIC-8",
    getState_X: () => 20 / 0.0254,
    getState_Y: () => 20 / 0.0254,
    getState_Width: () => 6 / 0.0254,
    getState_Height: () => 5 / 0.0254,
    layer: 1,
    getState_Pins: () => [
      {
        getState_PrimitiveId: () => "pad-u1-1",
        getState_PadNumber: () => "1",
        getState_Net: () => "GND",
        getState_X: () => 18 / 0.0254,
        getState_Y: () => 18 / 0.0254
      },
      {
        getState_PrimitiveId: () => "pad-u1-2",
        getState_PadNumber: () => "2",
        getState_Net: () => "VCC_3V3",
        getState_X: () => 18 / 0.0254,
        getState_Y: () => 22 / 0.0254
      },
      {
        getState_PrimitiveId: () => "pad-u1-3",
        getState_PadNumber: () => "3",
        getState_Net: () => "RESET",
        getState_X: () => 22 / 0.0254,
        getState_Y: () => 18 / 0.0254
      }
    ]
  };

  const compR1 = {
    getState_PrimitiveId: () => "comp-r1",
    getState_Designator: () => "R1",
    getState_Footprint: () => "R0805",
    getState_X: () => 40 / 0.0254,
    getState_Y: () => 20 / 0.0254,
    getState_Width: () => 2 / 0.0254,
    getState_Height: () => 1.25 / 0.0254,
    layer: 1,
    getState_Pins: () => [
      {
        getState_PrimitiveId: () => "pad-r1-1",
        getState_PadNumber: () => "1",
        getState_Net: () => "VCC_3V3",
        getState_X: () => 39 / 0.0254,
        getState_Y: () => 20 / 0.0254
      },
      {
        getState_PrimitiveId: () => "pad-r1-2",
        getState_PadNumber: () => "2",
        getState_Net: () => "RESET",
        getState_X: () => 41 / 0.0254,
        getState_Y: () => 20 / 0.0254
      }
    ]
  };

  const compR2 = {
    getState_PrimitiveId: () => "comp-r2",
    getState_Designator: () => "R2",
    getState_Footprint: () => "R0805",
    getState_X: () => 40.5 / 0.0254, // Intentionally close to R1 (0.5mm center dist, bounding boxes overlap!)
    getState_Y: () => 20 / 0.0254,
    getState_Width: () => 2 / 0.0254,
    getState_Height: () => 1.25 / 0.0254,
    layer: 1,
    getState_Pins: () => []
  };

  const compUnplaced = {
    getState_PrimitiveId: () => "comp-unplaced",
    getState_Designator: () => "C1",
    getState_Footprint: () => "C0603",
    getState_X: () => 500 / 0.0254, // Outside 100x100 board outline
    getState_Y: () => 500 / 0.0254,
    getState_Width: () => 1.6 / 0.0254,
    getState_Height: () => 0.8 / 0.0254,
    layer: 1,
    getState_Pins: () => []
  };

  const mockTrack1 = {
    getState_PrimitiveId: () => "trk-1",
    getState_Net: () => "GND",
    getState_Layer: () => 1,
    getState_LineWidth: () => 0.254 / 0.0254,
    getState_StartX: () => 18 / 0.0254,
    getState_StartY: () => 18 / 0.0254,
    getState_EndX: () => 30 / 0.0254,
    getState_EndY: () => 18 / 0.0254
  };

  const mockVia1 = {
    getState_PrimitiveId: () => "via-1",
    getState_Net: () => "GND",
    getState_X: () => 30 / 0.0254,
    getState_Y: () => 18 / 0.0254
  };

  const mockZone1 = {
    getState_PrimitiveId: () => "zone-gnd",
    getState_Net: () => "GND",
    getState_Layer: () => 1,
    getState_Points: () => [
      { x: 0 / 0.0254, y: 0 / 0.0254 },
      { x: 100 / 0.0254, y: 0 / 0.0254 },
      { x: 100 / 0.0254, y: 100 / 0.0254 },
      { x: 0 / 0.0254, y: 100 / 0.0254 }
    ]
  };

  function createMockApi(overrides: Record<string, any> = {}) {
    return {
      dmt_SelectControl: {
        getCurrentDocumentInfo: vi.fn(async () => pcbDocInfo)
      },
      pcb_PrimitiveComponent: {
        getAll: vi.fn(async () => [compU1, compR1, compR2, compUnplaced])
      },
      pcb_PrimitivePad: {
        getAll: vi.fn(async () => [])
      },
      pcb_PrimitiveTrack: {
        getAll: vi.fn(async () => [mockTrack1])
      },
      pcb_PrimitiveVia: {
        getAll: vi.fn(async () => [mockVia1])
      },
      pcb_PrimitiveCopperArea: {
        getAll: vi.fn(async () => [mockZone1])
      },
      pcb_Net: {
        getAllNetsName: vi.fn(async () => ["GND", "VCC_3V3", "RESET"]),
        getAllNets: vi.fn(async () => [
          { name: "GND", isRouted: true },
          { name: "VCC_3V3", isRouted: false, unroutedCount: 1 },
          { name: "RESET", isRouted: false, unroutedCount: 1 }
        ])
      },
      pcb_PrimitiveLine: {
        getAll: vi.fn(async () => [
          // Board outline rectangle 0,0 to 100,100
          {
            layer: 11,
            getState_Layer: () => 11,
            startX: 0 / 0.0254,
            startY: 0 / 0.0254,
            endX: 100 / 0.0254,
            endY: 0 / 0.0254
          },
          {
            layer: 11,
            getState_Layer: () => 11,
            startX: 100 / 0.0254,
            startY: 0 / 0.0254,
            endX: 100 / 0.0254,
            endY: 100 / 0.0254
          },
          {
            layer: 11,
            getState_Layer: () => 11,
            startX: 100 / 0.0254,
            startY: 100 / 0.0254,
            endX: 0 / 0.0254,
            endY: 100 / 0.0254
          },
          {
            layer: 11,
            getState_Layer: () => 11,
            startX: 0 / 0.0254,
            startY: 100 / 0.0254,
            endX: 0 / 0.0254,
            endY: 0 / 0.0254
          }
        ])
      },
      ...overrides
    };
  }

  describe("generatePcbAirwiresReport", () => {
    it("generates inferred airwires with MST for unrouted nets", async () => {
      const api = createMockApi();
      const report = await generatePcbAirwiresReport(() => api as any);

      expect(report.method).toBe("inferred_topology");
      expect(report.tolerances.unit).toBe("mm");
      expect(report.inferenceLimits).toContain("Minimum Spanning Tree");
      expect(report.totalAirwires).toBeGreaterThan(0);
      expect(report.unroutedNetsCount).toBeGreaterThan(0);

      // RESET net connects U1 pin 3 to R1 pin 2
      expect(report.airwiresByNet["RESET"]).toBe(1);
      const resetAirwire = report.airwires.find((a) => a.net === "RESET");
      expect(resetAirwire).toBeDefined();
      expect(resetAirwire?.from.componentDesignator).toBe("U1");
      expect(resetAirwire?.to.componentDesignator).toBe("R1");
      expect(resetAirwire?.length).toBeGreaterThan(15);
    });

    it("uses native ratsnest primitives when available in API", async () => {
      const nativeRatsnest = [
        {
          getState_PrimitiveId: () => "ratsnest-1",
          getState_Net: () => "RESET",
          getState_StartX: () => 22 / 0.0254,
          getState_StartY: () => 18 / 0.0254,
          getState_EndX: () => 41 / 0.0254,
          getState_EndY: () => 20 / 0.0254
        }
      ];

      const api = createMockApi({
        pcb_PrimitiveRatsnest: {
          getAll: vi.fn(async () => nativeRatsnest)
        }
      });

      const report = await generatePcbAirwiresReport(() => api as any);
      expect(report.method).toBe("native_ratsnest");
      expect(report.totalAirwires).toBe(1);
      expect(report.airwires[0].net).toBe("RESET");
      expect(report.airwires[0].id).toBe("ratsnest-1");
    });

    it("filters airwires by specific net", async () => {
      const api = createMockApi();
      const report = await generatePcbAirwiresReport(() => api as any, { net: "RESET" });
      expect(report.unroutedNetsCount).toBe(1);
      expect(report.airwires.every((a) => a.net === "RESET")).toBe(true);
    });

    it("throws error if document is not PCB", async () => {
      const api = createMockApi({
        dmt_SelectControl: {
          getCurrentDocumentInfo: vi.fn(async () => ({ documentType: 1, name: "Sheet.SchDoc" }))
        }
      });

      await expect(generatePcbAirwiresReport(() => api as any)).rejects.toThrow("requires an active PCB document");
    });
  });

  describe("generatePcbPlacementReport", () => {
    it("detects component bounding boxes, collisions, and out-of-boundary components", async () => {
      const api = createMockApi();
      const report = await generatePcbPlacementReport(() => api as any, { collisionTolerance: 0.2 });

      expect(report.method).toBe("geometry_bounding_box");
      expect(report.tolerances.unit).toBe("mm");
      expect(report.totalComponents).toBe(4);
      expect(report.placedComponentsCount).toBe(3);
      expect(report.unplacedComponentsCount).toBe(1);
      expect(report.unplacedComponents[0].designator).toBe("C1");
      expect(report.unplacedComponents[0].reason).toContain("outside board outline");

      // Collision between R1 and R2
      expect(report.collisionWarningsCount).toBeGreaterThan(0);
      const collision = report.collisions.find(
        (c) => (c.componentA === "R1" && c.componentB === "R2") || (c.componentA === "R2" && c.componentB === "R1")
      );
      expect(collision).toBeDefined();
      expect(collision?.isOverlap).toBe(true);

      // Layer distribution
      expect(report.layerDistribution.top).toBe(3);
      expect(report.layerDistribution.bottom).toBe(0);

      // Density calculation against 100x100mm board (10000mm²)
      expect(report.boardAreaMm2).toBe(10000);
      expect(report.densityPercent).toBeGreaterThan(0);
    });
  });

  describe("generatePcbNetReport", () => {
    it("reports net metrics, categories, track lengths, and completion status", async () => {
      const api = createMockApi();
      const report = await generatePcbNetReport(() => api as any);

      expect(report.method).toBe("physical_extraction");
      expect(report.totalNets).toBe(3);
      expect(report.categoryCounts.ground).toBe(1);
      expect(report.categoryCounts.power).toBe(1);
      expect(report.categoryCounts.signal).toBe(1);

      // Native connectivity confirms that GND is routed
      const gnd = report.nets.find((n) => n.net === "GND");
      expect(gnd).toBeDefined();
      expect(gnd?.category).toBe("ground");
      expect(gnd?.routingStatus).toBe("routed");
      expect(gnd?.completionPercent).toBe(100);
      expect(gnd?.viaCount).toBe(1);
      expect(gnd?.copperZoneCount).toBe(1);

      // RESET is unrouted (no tracks)
      const reset = report.nets.find((n) => n.net === "RESET");
      expect(reset).toBeDefined();
      expect(reset?.category).toBe("signal");
      expect(reset?.routingStatus).toBe("unrouted");
      expect(reset?.airwireCount).toBe(1);

      // Summary
      expect(report.totalViasCount).toBe(1);
      expect(report.totalCopperZonesCount).toBe(1);
      expect(report.totalTrackLengthMm).toBeGreaterThan(10);
    });

    it("filters nets by category and status", async () => {
      const api = createMockApi();
      const report = await generatePcbNetReport(() => api as any, { category: "ground" });
      expect(report.nets).toHaveLength(1);
      expect(report.nets[0].net).toBe("GND");

      const unroutedReport = await generatePcbNetReport(() => api as any, { status: "unrouted" });
      expect(unroutedReport.nets.every((n) => n.routingStatus === "unrouted")).toBe(true);
    });
  });
});
