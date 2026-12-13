import { describe, expect, it, vi } from "vitest";
import { createPcbHandlers, getPcbNetNames } from "./pcbHandlers.js";
import { createSchematicHandlers } from "./schematicHandlers.js";
import { createActionHandlers } from "./actionHandlers.js";
import { saveApiFile } from "./exportHandlers.js";
import { fetchRoutingSummary } from "../mutation/pcbRoutingMutations.js";
import { generatePcbNetReport } from "../reporting/pcbBoardReports.js";
import { createNavigationHandlers, zoomToRegion } from "./navigationHandlers.js";

describe("EasyEDA API contract regressions", () => {
  it("navigates schematics through the active document API even when PCB APIs exist", async () => {
    const pcbNavigate = vi.fn();
    const schNavigate = vi.fn(async () => true);
    const api = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 1 }) },
      pcb_Document: { navigateToRegion: pcbNavigate, navigateToCoordinates: pcbNavigate },
      sch_Document: { navigateToRegion: schNavigate, navigateToCoordinates: schNavigate }
    };
    await zoomToRegion(() => api, 0, 100, 100, 0);
    await createNavigationHandlers(
      () => api,
      async () => ({})
    ).navigateRegion({ x: 10, y: 20 });
    expect(schNavigate).toHaveBeenCalledTimes(2);
    expect(pcbNavigate).not.toHaveBeenCalled();
  });

  it("does not report successful navigation when the SDK returns false", async () => {
    await expect(
      zoomToRegion(() => ({ dmt_EditorControl: { zoomToRegion: async () => false } }), 0, 100, 100, 0)
    ).rejects.toMatchObject({ code: "navigation_failed" });
  });
  it("reads SDK prototype getters, filters by side, and preserves pad access", async () => {
    class Component {
      getState_PrimitiveId() {
        return "u1";
      }
      getState_Designator() {
        return "U1";
      }
      getState_X() {
        return 100;
      }
      getState_Y() {
        return 200;
      }
      getState_Layer() {
        return 2;
      }
      getState_Rotation() {
        return 90;
      }
      getState_OtherProperty() {
        return { Manufacturer: "Example" };
      }
      async getAllPins() {
        return [{ primitiveId: "pad", net: "GND" }];
      }
    }
    const api = {
      pcb_PrimitiveComponent: { getAll: async () => [new Component()] },
      sch_PrimitiveComponent: { getAll: async () => [] }
    };
    const result = await createPcbHandlers(() => api).listPcbComponents({
      query: "U1",
      layer: "bottom",
      includePads: true,
      includeProperties: true
    });
    expect(result).toMatchObject({
      count: 1,
      components: [
        {
          primitiveId: "u1",
          designator: "U1",
          x: 100,
          y: 200,
          rotation: 90,
          side: "bottom",
          padCount: 1,
          properties: { Manufacturer: "Example" }
        }
      ]
    });
    expect(await createSchematicHandlers(() => api).findComponent({ query: "U1" })).toMatchObject({ count: 1 });
  });

  it("supports the legacy net-name API", async () => {
    expect(await getPcbNetNames(() => ({ pcb_Net: { getAllNetName: async () => ["GND"] } }))).toEqual(["GND"]);
  });

  it("reports unknown routing with only lengths, partial details, or failed name retrieval", async () => {
    const api = {
      pcb_Net: {
        getAllNetsName: async () => ["GND", "VCC"],
        getNetLength: async () => 100,
        getAllNets: async () => [{ name: "GND", isRouted: true }]
      }
    };
    expect(await createPcbHandlers(() => api).getRoutingStatus({ includeNetLengths: true })).toMatchObject({
      countsKnown: false,
      completionPercent: null,
      unknownNetNames: ["VCC"]
    });
    expect(await fetchRoutingSummary(() => api)).toMatchObject({ completionPercent: null });
    expect(await fetchRoutingSummary(() => ({ pcb_Net: { getAllNetsName: async () => undefined } }))).toMatchObject({
      countsKnown: false,
      completionPercent: null
    });
  });

  it("uses native connectivity, never positive length or duplicate detail records, to count routed nets", async () => {
    const api = {
      pcb_Net: {
        getAllNetsName: async () => ["GND", "GND", "VCC"],
        getNetLength: async () => 500,
        getAllNets: async () => [
          { name: "GND", isRouted: true },
          { name: "GND", isRouted: true },
          { name: "VCC", unroutedCount: 2, trackCount: 10 }
        ]
      }
    };
    expect(await createPcbHandlers(() => api).getRoutingStatus({ includeNetLengths: true })).toMatchObject({
      totalNets: 2,
      countsKnown: true,
      routedNets: 1,
      unroutedNets: 1,
      completionPercent: 50
    });
  });

  it("does not infer full connectivity from a copper zone or track count", async () => {
    const api = {
      pcb_Net: { getAllNetsName: async () => ["GND"] },
      pcb_PrimitiveCopperArea: { getAll: async () => [{ primitiveId: "zone", net: "GND", layer: 1 }] }
    };
    expect(await generatePcbNetReport(() => api)).toMatchObject({
      unknownNetsCount: 1,
      overallRoutingCompletionPercent: null,
      nets: [{ routingStatus: "unknown", completionPercent: null, airwireCount: null }]
    });
  });

  it.each([1, 3])("saves the active document type %s using the documented zero-argument API", async (documentType) => {
    const pcbSave = vi.fn(async () => true);
    const schSave = vi.fn(async () => true);
    const api = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: "doc", documentType }) },
      pcb_Document: { save: pcbSave },
      sch_Document: { save: schSave }
    };
    expect(await createActionHandlers(() => api, {} as any).confirmedAction({ action: "save" })).toMatchObject({
      saved: true
    });
    expect(documentType === 1 ? schSave : pcbSave).toHaveBeenCalledWith();
    expect(documentType === 1 ? pcbSave : schSave).not.toHaveBeenCalled();
  });

  it("does not report saved when the native save returns false", async () => {
    const api = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: "doc", documentType: 3 }) },
      pcb_Document: { save: async () => false }
    };
    await expect(createActionHandlers(() => api, {} as any).confirmedAction({ action: "save" })).rejects.toMatchObject({
      code: "save_failed"
    });
  });

  it("only sends real File/Blob values to saveFile", async () => {
    const saveFile = vi.fn();
    const api = { sys_FileSystem: { saveFile } };
    expect(await saveApiFile(() => api, { name: "invalid.csv" }, "fallback.csv", false)).toMatchObject({
      saved: false
    });
    expect(saveFile).not.toHaveBeenCalled();
    const blob = new Blob(["a,b"]);
    expect(await saveApiFile(() => api, blob, "fallback.csv", false)).toMatchObject({ saved: true });
    expect(saveFile).toHaveBeenCalledWith(blob, "fallback.csv");
  });
});
