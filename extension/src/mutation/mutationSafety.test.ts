import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActionHandlers } from "../handlers/actionHandlers.js";
import { preparePcbComponentMutation, executePcbComponentMutation } from "./pcbComponentMutations.js";
import { executePcbTrackViaMutation, preparePcbTrackViaMutation } from "./pcbTrackViaMutations.js";
import { executePcbCopperKeepoutMutation } from "./pcbCopperKeepoutMutations.js";
import { executePcbExternalImportMutation, parseEasyEdaRouterJson } from "./pcbExternalImportMutations.js";
import { extensionMutations } from "./mutationManager.js";

const doc = { uuid: "pcb", parentProjectUuid: "project", documentType: 3 };
const via = { primitiveId: "via", net: "GND", x: 1, y: 1, diameter: 24, holeDiameter: 12 };
const track = { primitiveId: "track", net: "GND", layer: 1, startX: 0, startY: 0, endX: 100, endY: 0, lineWidth: 10 };

describe("mutation safety regressions", () => {
  beforeEach(() => extensionMutations.invalidateAll());

  it("blocks a manual component change after preview before dispatching any write", async () => {
    const component = { primitiveId: "u1", designator: "U1", x: 10, y: 20, layer: 1 };
    const modify = vi.fn(async (_id: string, props: object) => Object.assign(component, props));
    const api = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => doc },
      pcb_PrimitiveComponent: { getAll: async () => [component], modify }
    };
    const preview = await preparePcbComponentMutation(() => api, { action: "move", component: "U1", dx: 5 });
    component.x = 100;
    await expect(
      createActionHandlers(() => api, {} as any).confirmedAction({
        action: "mutation",
        params: { mutationId: preview.mutationId },
        confirmation: preview.confirmation
      })
    ).rejects.toMatchObject({ code: "stale_mutation" });
    expect(modify).not.toHaveBeenCalled();
    expect(component.x).toBe(100);
  });

  it("applies an unchanged preview once and blocks a replay", async () => {
    const component = { primitiveId: "u1", designator: "U1", x: 10, y: 20, layer: 1 };
    const modify = vi.fn(async (_id: string, props: object) => Object.assign(component, props));
    const api = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => doc },
      pcb_PrimitiveComponent: { getAll: async () => [component], modify }
    };
    const preview = await preparePcbComponentMutation(() => api, { action: "move", component: "U1", dx: 5 });
    const handlers = createActionHandlers(() => api, {} as any);
    const params = {
      action: "mutation",
      params: { mutationId: preview.mutationId },
      confirmation: preview.confirmation
    };
    expect(await handlers.confirmedAction(params)).toMatchObject({ status: "applied", after: { x: 15 } });
    await expect(handlers.confirmedAction(params)).rejects.toMatchObject({ code: "mutation_already_applied" });
    expect(modify).toHaveBeenCalledOnce();
  });

  it("marks an outcome unknown when the active document changes during the SDK write", async () => {
    let active = doc;
    const component = { primitiveId: "u1", designator: "U1", x: 10, y: 20, layer: 1 };
    const api = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => active },
      pcb_PrimitiveComponent: {
        getAll: async () => [component],
        modify: async (_id: string, props: object) => {
          Object.assign(component, props);
          active = { ...doc, uuid: "other" };
        }
      }
    };
    const preview = await preparePcbComponentMutation(() => api, { action: "move", component: "U1", dx: 5 });
    expect(
      await createActionHandlers(() => api, {} as any).confirmedAction({
        action: "mutation",
        params: { mutationId: preview.mutationId },
        confirmation: preview.confirmation
      })
    ).toMatchObject({ status: "unknown" });
  });

  it("cannot verify a create returning undefined using an old via or track", async () => {
    const api = {
      pcb_PrimitiveVia: { create: async () => undefined, getAll: async () => [via] },
      pcb_PrimitiveTrack: { create: async () => undefined, getAll: async () => [track] }
    };
    await expect(
      executePcbTrackViaMutation(() => api, { entity: "via", action: "create", net: "GND", x: 900, y: 900 })
    ).rejects.toMatchObject({ code: "write_readback_unknown" });
    await expect(
      executePcbTrackViaMutation(() => api, { entity: "track", action: "create", ...track })
    ).rejects.toMatchObject({ code: "write_readback_unknown" });
  });

  it("checks fresh modified values and creation geometry, not only object existence", async () => {
    const api = {
      pcb_PrimitiveVia: { create: async () => via, modify: async () => undefined, getAll: async () => [via] },
      pcb_PrimitiveTrack: { modify: async () => undefined, getAll: async () => [track] }
    };
    await expect(
      executePcbTrackViaMutation(() => api, { entity: "via", action: "modify", viaId: "via", properties: { x: 900 } })
    ).rejects.toMatchObject({ code: "write_readback_unknown" });
    await expect(
      executePcbTrackViaMutation(() => api, {
        entity: "track",
        action: "modify",
        trackId: "track",
        properties: { lineWidth: 20 }
      })
    ).rejects.toMatchObject({ code: "write_readback_unknown" });
    await expect(
      executePcbTrackViaMutation(() => api, { entity: "via", action: "create", net: "GND", x: 900, y: 900 })
    ).rejects.toMatchObject({ code: "write_readback_unknown" });
  });

  it("exposes a failed readback as unknown and prevents replay through confirmedAction", async () => {
    const modify = vi.fn(async () => undefined);
    const api = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => doc },
      pcb_PrimitiveVia: { getAll: async () => [via], modify }
    };
    const preview = await preparePcbTrackViaMutation(() => api, {
      entity: "via",
      action: "modify",
      viaId: "via",
      properties: { x: 900 }
    });
    const handlers = createActionHandlers(() => api, {} as any);
    const params = {
      action: "mutation",
      params: { mutationId: preview.mutationId },
      confirmation: preview.confirmation
    };
    expect(await handlers.confirmedAction(params)).toMatchObject({ status: "unknown" });
    await expect(handlers.confirmedAction(params)).rejects.toMatchObject({ code: "mutation_invalid_state" });
    expect(modify).toHaveBeenCalledOnce();
  });

  it.each([{ startLayer: 1 }, { endLayer: 2 }])(
    "rejects unsupported via layers before preview and execution: %o",
    async (layers) => {
      const create = vi.fn();
      const api = {
        dmt_SelectControl: { getCurrentDocumentInfo: async () => doc },
        pcb_PrimitiveVia: { create, getAll: async () => [] }
      };
      await expect(
        preparePcbTrackViaMutation(() => api, { entity: "via", action: "create", net: "GND", x: 1, y: 1, ...layers })
      ).rejects.toMatchObject({ code: "capability_unavailable" });
      await expect(
        executePcbTrackViaMutation(() => api, { entity: "via", action: "create", net: "GND", x: 1, y: 1, ...layers })
      ).rejects.toMatchObject({ code: "capability_unavailable" });
      expect(create).not.toHaveBeenCalled();
    }
  );

  it.each([{ diameter: -1 }, { diameter: 10, holeDiameter: 12 }])(
    "rejects invalid via dimensions: %o",
    async (dimensions) => {
      const api = { dmt_SelectControl: { getCurrentDocumentInfo: async () => doc } };
      await expect(
        preparePcbTrackViaMutation(() => api, {
          entity: "via",
          action: "create",
          net: "GND",
          x: 1,
          y: 1,
          ...dimensions
        })
      ).rejects.toMatchObject({ code: "invalid_parameters" });
    }
  );

  it("does not claim component deletion if the SDK read failed", async () => {
    const api = {
      pcb_PrimitiveComponent: {
        delete: async () => true,
        getAll: async () => {
          throw new Error("offline");
        }
      }
    };
    await expect(executePcbComponentMutation(() => api, { action: "delete", primitiveId: "u1" })).rejects.toThrow(
      "offline"
    );
  });

  it.each(["copperZone", "keepout"] as const)(
    "does not reuse an old %s when create returns undefined",
    async (entity) => {
      const primitive = { primitiveId: "old", net: "GND", layer: 1 };
      const api = {
        pcb_PrimitiveCopperArea: { create: async () => undefined, getAll: async () => [primitive] },
        pcb_PrimitiveKeepout: { create: async () => undefined, getAll: async () => [primitive] }
      };
      await expect(
        executePcbCopperKeepoutMutation(() => api, { entity, action: "create", net: "GND", layer: 1, points: [] })
      ).rejects.toMatchObject({ code: "write_readback_unknown" });
    }
  );

  it("does not accept an external import's returned IDs when they are absent from editor readback", async () => {
    const parsedData = parseEasyEdaRouterJson({ routes: [{ net: "GND", startX: 0, startY: 0, endX: 10, endY: 0 }] });
    const api = { pcb_PrimitiveTrack: { create: async () => "missing", getAll: async () => [] } };
    await expect(executePcbExternalImportMutation(() => api, { parsedData })).rejects.toMatchObject({
      code: "write_readback_unknown"
    });
  });
});
