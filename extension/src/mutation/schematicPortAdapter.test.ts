import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActionHandlers } from "../handlers/actionHandlers.js";
import { extensionMutations } from "./mutationManager.js";
import { prepareSchematicComponentMutation } from "./schematicComponentMutations.js";
import { fetchSchematicPortsBusesReport, prepareSchematicPortMutation } from "./schematicPortBusMutations.js";

describe("component-backed net ports (#56)", () => {
  beforeEach(() => extensionMutations.invalidateAll());

  function fixture(supported = true, persist = true) {
    let net = "ETH_SCSN";
    // Native instances expose state through prototype getters, not enumerable fields.
    class NetPort {
      getState_PrimitiveId() {
        return "port-1";
      }
      getState_PrimitiveType() {
        return "Component";
      }
      getState_ComponentType() {
        return "netport";
      }
      getState_Net() {
        return net;
      }
      getState_Name() {
        return "Netport-BI";
      }
      getState_X() {
        return 100;
      }
      getState_Y() {
        return 200;
      }
      getState_Rotation() {
        return 90;
      }
      toAsync() {
        return this;
      }
      setState_Net(value: string) {
        if (persist) net = value;
        return this;
      }
      async done() {
        return this;
      }
    }
    const raw = supported
      ? new NetPort()
      : {
          primitiveId: "port-1",
          primitiveType: "Component",
          componentType: "netport",
          net,
          name: net,
          x: 100,
          y: 200,
          rotation: 90
        };
    const genericModify = vi.fn(async () => {
      throw new Error("Only regular components can be modified");
    });
    const api = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: "sch-1", documentType: 1 }) },
      sch_PrimitiveComponent: { getAll: vi.fn(async () => [raw]), get: vi.fn(async () => raw), modify: genericModify }
    };
    return { api, genericModify };
  }

  it.each([true, false])("discovers componentType netport (SDK instance: %s)", async (supported) => {
    const { api } = fixture(supported);
    const report = await fetchSchematicPortsBusesReport(() => api);
    expect(report.ports).toEqual([
      expect.objectContaining({ primitiveId: "port-1", name: "ETH_SCSN", x: 100, y: 200, rotation: 90 })
    ]);
    expect(api.sch_PrimitiveComponent.getAll).toHaveBeenCalledWith(undefined, false);
  });

  it.each(["port", "component"])("renames through the %s tool and verifies the native net", async (tool) => {
    const { api, genericModify } = fixture();
    const prepare =
      tool === "port"
        ? await prepareSchematicPortMutation(() => api, { action: "modifyPort", portId: "port-1", name: "ETH_SCS_N" })
        : await prepareSchematicComponentMutation(() => api, {
            action: "update",
            component: "port-1",
            properties: { net: "ETH_SCS_N", name: "ETH_SCS_N" }
          });
    // Preparation must not write to the editor.
    expect((await fetchSchematicPortsBusesReport(() => api)).ports[0].name).toBe("ETH_SCSN");
    const handlers = createActionHandlers(() => api, {} as any, extensionMutations);
    const result = (await handlers.confirmedAction({
      action: "mutation",
      params: { mutationId: prepare.mutationId },
      confirmation: prepare.confirmation
    })) as any;
    expect(result.status).toBe("applied");
    expect(result.after.port).toMatchObject({ primitiveId: "port-1", name: "ETH_SCS_N", x: 100, y: 200, rotation: 90 });
    expect(genericModify).not.toHaveBeenCalled();
  });

  it.each(["port", "component"])("rejects unsupported SDKs during %s preparation", async (tool) => {
    const { api, genericModify } = fixture(false);
    const preparation =
      tool === "port"
        ? prepareSchematicPortMutation(() => api, { action: "modifyPort", portId: "port-1", name: "ETH_SCS_N" })
        : prepareSchematicComponentMutation(() => api, {
            action: "update",
            component: "port-1",
            properties: { net: "ETH_SCS_N", name: "ETH_SCS_N" }
          });
    await expect(preparation).rejects.toMatchObject({ code: "capability_unavailable" });
    expect(genericModify).not.toHaveBeenCalled();
  });

  it("fails readback if the native net setter did not persist the new net", async () => {
    const { api } = fixture(true, false);
    const prep = await prepareSchematicPortMutation(() => api, {
      action: "modifyPort",
      portId: "port-1",
      name: "ETH_SCS_N"
    });
    const handlers = createActionHandlers(() => api, {} as any, extensionMutations);
    await expect(
      handlers.confirmedAction({
        action: "mutation",
        params: { mutationId: prep.mutationId },
        confirmation: prep.confirmation
      })
    ).rejects.toMatchObject({ code: "readback_verification_failed" });
  });
});
