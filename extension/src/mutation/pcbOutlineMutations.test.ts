import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  executeBoardOutlineMutation,
  getBoardOutlineSummary,
  prepareBoardOutlineMutation,
  resolveBoardOutlineLayer
} from "./pcbOutlineMutations.js";
import { extensionMutations } from "./mutationManager.js";
import { createActionHandlers } from "../handlers/actionHandlers.js";
import { DrcRules } from "../drcRules.js";

describe("PCB Board Outline Mutations & Inspection", () => {
  beforeEach(() => {
    extensionMutations.invalidateAll();
  });

  describe("millimetre API boundary", () => {
    it.each([
      ["set_rectangle", false],
      ["set_rectangle", true],
      ["set_polygon", false],
      ["set_polygon", true]
    ] as const)("converts %s to native mil (polyline: %s)", async (action, usePolyline) => {
      const lines: any[] = [];
      let polyline: any;
      const createLine = vi.fn(async (_net, layer, startX, startY, endX, endY, lineWidth) => {
        lines.push({ primitiveId: `line-${lines.length}`, layer, startX, startY, endX, endY, lineWidth });
      });
      const createPolyline = vi.fn(async (_net, layer, polygon, lineWidth) => {
        polyline = { primitiveId: "outline", layer, polygon, lineWidth };
      });
      const api = () => ({
        dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: "pcb-1", documentType: 3 }) },
        pcb_PrimitiveLine: { getAll: async () => lines, create: createLine },
        ...(usePolyline
          ? {
              pcb_MathPolygon: { createPolygon: (source: unknown[]) => ({ getSource: () => source }) },
              pcb_PrimitivePolyline: { getAll: async () => (polyline ? [polyline] : []), create: createPolyline }
            }
          : {})
      });
      const result = await executeBoardOutlineMutation(api, {
        action,
        x: -10,
        y: 5,
        width: 50,
        height: 50,
        lineWidth: 0.2,
        points: [
          { x: -10, y: 5 },
          { x: 40, y: 5 },
          { x: 40, y: 55 },
          { x: -10, y: 55 }
        ]
      });
      // Assert native API values independently of our readback conversion.
      if (usePolyline) {
        const source = polyline.polygon.getSource();
        expect(source[0]).toBeCloseTo(-393.7007874);
        expect(source[3]).toBeCloseTo(1574.8031496);
        expect(polyline.lineWidth).toBeCloseTo(7.87401575);
      } else {
        expect(lines[0].startX).toBeCloseTo(-393.7007874);
        expect(lines[0].endX - lines[0].startX).toBeCloseTo(1968.503937);
        expect(lines[0].lineWidth).toBeCloseTo(7.87401575);
      }
      expect(result.readback).toMatchObject({
        units: "mm",
        bounds: { minX: -10, minY: 5, width: 50, height: 50 },
        perimeter: 200
      });
      const summary = await getBoardOutlineSummary(api, { units: "mm" });
      expect(summary.estimatedArea).toBe(2500);
      expect(summary.segments[0].lineWidth).toBeCloseTo(0.2);
      const nativeSummary = await getBoardOutlineSummary(api);
      expect(nativeSummary.units).toBe("mil");
      expect(nativeSummary.bounds.width).toBeCloseTo(1968.503937, 3);
      const prepared = await prepareBoardOutlineMutation(api, { action: "set_rectangle", width: 50, height: 50 });
      expect(prepared.preview).toMatchObject({
        before: { bounds: { width: 50, height: 50 } },
        requestedAfter: { bounds: { width: 50, height: 50 } }
      });
    });

    it("converts partial segment edits and line width to mil, preserving untouched coordinates", async () => {
      const line = { primitiveId: "line", layer: 11, startX: 100, startY: 200, endX: 300, endY: 400, lineWidth: 5 };
      const modify = vi.fn(async (_id, updates) => Object.assign(line, updates));
      const result = await executeBoardOutlineMutation(
        () => ({
          dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: "pcb-1", documentType: 3 }) },
          pcb_PrimitiveLine: { getAll: async () => [line], modify }
        }),
        { action: "modify_segment", primitiveId: "line", updates: { endX: 50, endY: -25.4, lineWidth: 0.2 } }
      );
      expect(modify.mock.calls[0][1].endX).toBeCloseTo(1968.503937);
      expect(modify.mock.calls[0][1].endY).toBeCloseTo(-1000);
      expect(modify.mock.calls[0][1].lineWidth).toBeCloseTo(7.87401575);
      expect(line.startX).toBe(100);
      expect(result.readback).toMatchObject({ units: "mm", updatedSegment: { endX: 50, endY: -25.4 } });
    });
  });

  describe("resolveBoardOutlineLayer", () => {
    it("does not select Bottom Assembly Layer 10 before Board Outline Layer 11", async () => {
      const layer = await resolveBoardOutlineLayer({
        pcb_Layer: {
          getAllLayers: async () => [
            { id: 10, name: "Bottom Assembly Layer" },
            { id: 11, name: "Board Outline Layer" }
          ]
        }
      });
      expect(layer.id).toBe(11);
    });
    it("finds board outline layer dynamically from getAllLayers", async () => {
      const eda = {
        pcb_Layer: {
          getAllLayers: vi.fn(async () => [
            { id: 1, name: "TopLayer", type: "signal" },
            { id: 11, name: "BoardOutline", type: "boardoutline" }
          ])
        }
      };

      const layer = await resolveBoardOutlineLayer(eda);
      expect(layer).toEqual({ id: 11, name: "BoardOutline" });
    });

    it("falls back to default layer 11 if layers are absent", async () => {
      const layer = await resolveBoardOutlineLayer({});
      expect(layer).toEqual({ id: 11, name: "BoardOutline" });
    });
  });

  describe("getBoardOutlineSummary", () => {
    it("creates, reads and clears a native closed board-outline polyline", async () => {
      let polyline: any;
      const create = vi.fn(async (_net, layer, polygon, lineWidth) => {
        polyline = { primitiveId: "outline-1", layer, polygon, lineWidth };
      });
      const remove = vi.fn(async () => {
        polyline = undefined;
      });
      const api = {
        dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: "pcb-1", documentType: 3 }) },
        pcb_MathPolygon: { createPolygon: (source: unknown[]) => ({ getSource: () => source }) },
        pcb_PrimitivePolyline: { create, getAll: async () => (polyline ? [polyline] : []), delete: remove }
      };
      const result = await executeBoardOutlineMutation(() => api, {
        action: "set_rectangle",
        x: 0,
        y: 0,
        width: 100,
        height: 50
      });
      expect(create).toHaveBeenCalledWith("", 11, expect.anything(), 0.2 / 0.0254, false);
      expect(result.readback).toMatchObject({ segmentCount: 4, isClosed: true, verified: true });
      await executeBoardOutlineMutation(() => api, { action: "clear" });
      expect(remove).toHaveBeenCalledWith(["outline-1"]);
    });
    it("computes bounds, closure, perimeter, and area for rectangular lines", async () => {
      const lines = [
        { primitiveId: "l1", layer: 11, startX: 0, startY: 0, endX: 100, endY: 0 },
        { primitiveId: "l2", layer: 11, startX: 100, startY: 0, endX: 100, endY: 50 },
        { primitiveId: "l3", layer: 11, startX: 100, startY: 50, endX: 0, endY: 50 },
        { primitiveId: "l4", layer: 11, startX: 0, startY: 50, endX: 0, endY: 0 }
      ];

      const api = () => ({
        dmt_SelectControl: {
          getCurrentDocumentInfo: vi.fn(async () => ({
            uuid: "pcb-doc-1",
            name: "Board.PcbDoc",
            documentType: 3
          }))
        },
        pcb_Layer: {
          getAllLayers: vi.fn(async () => [{ id: 11, name: "BoardOutline" }])
        },
        pcb_PrimitiveLine: {
          getAll: vi.fn(async () => lines)
        }
      });

      const summary = await getBoardOutlineSummary(api);
      expect(summary.exists).toBe(true);
      expect(summary.segmentCount).toBe(4);
      expect(summary.isClosed).toBe(true);
      expect(summary.bounds).toEqual({
        minX: 0,
        minY: 0,
        maxX: 100,
        maxY: 50,
        width: 100,
        height: 50
      });
      expect(summary.estimatedArea).toBe(5000);
      expect(summary.perimeter).toBe(300);
      expect(summary.segments).toHaveLength(4);
    });

    it("detects unclosed open path outlines", async () => {
      const lines = [
        { primitiveId: "l1", layer: 11, startX: 0, startY: 0, endX: 100, endY: 0 },
        { primitiveId: "l2", layer: 11, startX: 100, startY: 0, endX: 100, endY: 50 }
      ];

      const api = () => ({
        dmt_SelectControl: {
          getCurrentDocumentInfo: vi.fn(async () => ({
            uuid: "pcb-doc-1",
            documentType: 3
          }))
        },
        pcb_PrimitiveLine: {
          getAll: vi.fn(async () => lines)
        }
      });

      const summary = await getBoardOutlineSummary(api);
      expect(summary.isClosed).toBe(false);
      expect(summary.segmentCount).toBe(2);
    });

    it("returns empty bounds when no outline primitives exist", async () => {
      const api = () => ({
        dmt_SelectControl: {
          getCurrentDocumentInfo: vi.fn(async () => ({
            uuid: "pcb-doc-1",
            documentType: 3
          }))
        },
        pcb_PrimitiveLine: {
          getAll: vi.fn(async () => [])
        }
      });

      const summary = await getBoardOutlineSummary(api);
      expect(summary.exists).toBe(false);
      expect(summary.segmentCount).toBe(0);
      expect(summary.bounds.width).toBe(0);
      expect(summary.bounds.height).toBe(0);
    });

    it("rejects non-PCB active documents", async () => {
      const api = () => ({
        dmt_SelectControl: {
          getCurrentDocumentInfo: vi.fn(async () => ({
            uuid: "sch-1",
            documentType: 1
          }))
        }
      });

      await expect(getBoardOutlineSummary(api)).rejects.toThrow(/requires an active PCB document/);
    });
  });

  describe("prepareBoardOutlineMutation", () => {
    const mockPcbApi = (lines: any[] = []) => {
      return () => ({
        dmt_SelectControl: {
          getCurrentDocumentInfo: vi.fn(async () => ({
            uuid: "pcb-doc-1",
            name: "Board.PcbDoc",
            documentType: 3
          }))
        },
        pcb_PrimitiveLine: {
          getAll: vi.fn(async () => lines)
        }
      });
    };

    it("prepares set_rectangle with valid dimensions and confirmation token", async () => {
      const api = mockPcbApi();
      const prepared = (await prepareBoardOutlineMutation(api, {
        action: "set_rectangle",
        x: 0,
        y: 0,
        width: 80,
        height: 60
      })) as Record<string, any>;

      expect(prepared.mutationId).toBeDefined();
      expect(prepared.confirmation).toBe(`CONFIRM pcb:setBoardOutline ${prepared.mutationId}`);
      expect(prepared.action).toBe("setBoardOutline");
      expect(prepared.preview).toMatchObject({
        before: { exists: false },
        requestedAfter: {
          exists: true,
          bounds: { width: 80, height: 60 },
          segmentCount: 4,
          isClosed: true
        },
        changedKeys: ["bounds", "width", "height", "segmentCount", "isClosed"]
      });
    });

    it("prepares set_polygon with vertex points", async () => {
      const api = mockPcbApi();
      const points = [
        { x: 0, y: 0 },
        { x: 50, y: 0 },
        { x: 60, y: 40 },
        { x: 0, y: 30 }
      ];

      const prepared = (await prepareBoardOutlineMutation(api, {
        action: "set_polygon",
        points
      })) as Record<string, any>;

      expect(prepared.action).toBe("setBoardOutline");
      expect(prepared.preview).toMatchObject({
        requestedAfter: {
          bounds: { width: 60, height: 40 },
          segmentCount: 4,
          isClosed: true
        }
      });
    });

    it("prepares clear action when outline exists", async () => {
      const existingLines = [
        { primitiveId: "l1", layer: 11, startX: 0, startY: 0, endX: 50, endY: 0 },
        { primitiveId: "l2", layer: 11, startX: 50, startY: 0, endX: 50, endY: 50 },
        { primitiveId: "l3", layer: 11, startX: 50, startY: 50, endX: 0, endY: 50 },
        { primitiveId: "l4", layer: 11, startX: 0, startY: 50, endX: 0, endY: 0 }
      ];

      const api = mockPcbApi(existingLines);
      const prepared = (await prepareBoardOutlineMutation(api, {
        action: "clear"
      })) as Record<string, any>;

      expect(prepared.confirmation).toBe(`CONFIRM pcb:clearBoardOutline ${prepared.mutationId}`);
      expect(prepared.preview).toMatchObject({
        before: { exists: true, segmentCount: 4 },
        requestedAfter: { exists: false, segmentCount: 0 }
      });
    });

    it("rejects clear action when outline does not exist", async () => {
      const api = mockPcbApi([]);
      await expect(prepareBoardOutlineMutation(api, { action: "clear" })).rejects.toThrow(
        /already has no board outline/
      );
    });

    it("prepares modify_segment for an existing segment", async () => {
      const existingLines = [{ primitiveId: "l1", layer: 11, startX: 0, startY: 0, endX: 50, endY: 0 }];

      const api = mockPcbApi(existingLines);
      const prepared = (await prepareBoardOutlineMutation(api, {
        action: "modify_segment",
        primitiveId: "l1",
        endX: 60
      })) as Record<string, any>;

      expect(prepared.confirmation).toBe(`CONFIRM pcb:modifyBoardOutline ${prepared.mutationId}`);
      expect(prepared.preview).toMatchObject({
        before: { primitiveId: "l1", endX: 1.27 },
        requestedAfter: { primitiveId: "l1", endX: 60 },
        changedKeys: ["endX"]
      });
    });
  });

  describe("executeBoardOutlineMutation & actionHandlers confirmation", () => {
    it("executes set_rectangle, creates 4 lines and verifies readback", async () => {
      let linesState: any[] = [];
      const createMock = vi.fn(
        async (_net: string, layer: any, startX: number, startY: number, endX: number, endY: number) => {
          const newLine = {
            primitiveId: `line_${linesState.length + 1}`,
            layer,
            startX,
            startY,
            endX,
            endY
          };
          linesState.push(newLine);
          return newLine;
        }
      );

      const zoomMock = vi.fn(async () => true);

      const api = () => ({
        dmt_SelectControl: {
          getCurrentDocumentInfo: vi.fn(async () => ({
            uuid: "pcb-doc-1",
            documentType: 3
          }))
        },
        pcb_Layer: {
          getAllLayers: vi.fn(async () => [{ id: 11, name: "BoardOutline" }])
        },
        pcb_PrimitiveLine: {
          getAll: vi.fn(async () => linesState),
          create: createMock,
          delete: vi.fn(async (ids: string[]) => {
            linesState = linesState.filter((l) => !ids.includes(l.primitiveId));
          })
        },
        pcb_Document: {
          zoomToBoardOutline: zoomMock
        }
      });

      const result = await executeBoardOutlineMutation(api, {
        action: "set_rectangle",
        x: 10,
        y: 20,
        width: 100,
        height: 80,
        clearExisting: true
      });

      expect(result.executed).toBe(true);
      expect(createMock).toHaveBeenCalledTimes(4);
      expect(zoomMock).toHaveBeenCalled();
      expect(result.readback).toMatchObject({
        segmentCount: 4,
        isClosed: true,
        bounds: {
          minX: 10,
          minY: 20,
          maxX: 110,
          maxY: 100,
          width: 100,
          height: 80
        },
        verified: true
      });
    });

    it("clears board outline and verifies via confirmed_action integration", async () => {
      let linesState = [
        { primitiveId: "l1", layer: 11, startX: 0, startY: 0, endX: 50, endY: 0 },
        { primitiveId: "l2", layer: 11, startX: 50, startY: 0, endX: 50, endY: 50 },
        { primitiveId: "l3", layer: 11, startX: 50, startY: 50, endX: 0, endY: 50 },
        { primitiveId: "l4", layer: 11, startX: 0, startY: 50, endX: 0, endY: 0 }
      ];

      const api = () => ({
        dmt_SelectControl: {
          getCurrentDocumentInfo: vi.fn(async () => ({
            uuid: "pcb-doc-1",
            name: "Board.PcbDoc",
            documentType: 3
          }))
        },
        pcb_Layer: {
          getAllLayers: vi.fn(async () => [{ id: 11, name: "BoardOutline" }])
        },
        pcb_PrimitiveLine: {
          getAll: vi.fn(async () => linesState),
          delete: vi.fn(async (ids: string[]) => {
            linesState = linesState.filter((l) => !ids.includes(l.primitiveId));
          })
        }
      });

      const prepared = (await prepareBoardOutlineMutation(api, {
        action: "clear"
      })) as Record<string, any>;

      const actionHandlers = createActionHandlers(api, new DrcRules(api));
      const confirmed = (await actionHandlers.confirmedAction({
        action: "mutation",
        confirmation: prepared.confirmation as string,
        params: {
          mutationId: prepared.mutationId as string
        }
      })) as Record<string, any>;

      expect(confirmed.status).toBe("applied");
      expect(confirmed.domain).toBe("pcb");
      expect(confirmed.action).toBe("clearBoardOutline");
      expect(confirmed.after).toMatchObject({
        cleared: true,
        segmentCount: 0,
        verified: true
      });
      expect(linesState).toHaveLength(0);
    });
  });
});
