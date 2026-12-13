import { apiError, isRecord, toArray } from "../helpers.js";
import type { EasyEdaApi } from "../types.js";

/** Read SDK state without losing methods on native class instances. */
export function portState(raw: unknown): Record<string, any> {
  if (!isRecord(raw)) return {};
  const state: Record<string, any> = { ...raw };
  for (const key of [
    "primitiveId",
    "primitiveType",
    "componentType",
    "net",
    "name",
    "designator",
    "x",
    "y",
    "rotation",
    "mirror",
    "value",
    "footprint"
  ]) {
    const getter = raw[`getState_${key[0].toUpperCase()}${key.slice(1)}`];
    if (typeof getter === "function") state[key] = getter.call(raw);
  }
  return state;
}

export function isComponentPort(raw: unknown): boolean {
  const state = portState(raw);
  return [state.componentType, state.type, state.itemType, state.primitiveType].some((value) =>
    ["netport", "net_port", "port"].includes(String(value ?? "").toLowerCase())
  );
}

export async function getComponentPort(eda: EasyEdaApi, id: string): Promise<any> {
  if (eda.sch_PrimitiveComponent?.get) {
    const records = toArray(await eda.sch_PrimitiveComponent.get(id));
    const port = records.find((raw) => isComponentPort(raw) && portState(raw).primitiveId === id);
    if (port) return port;
  }
  const records = toArray(await eda.sch_PrimitiveComponent?.getAll?.(undefined, false));
  return records.find((raw) => isComponentPort(raw) && portState(raw).primitiveId === id);
}

const setters: Record<string, string> = {
  name: "setState_Net",
  x: "setState_X",
  y: "setState_Y",
  rotation: "setState_Rotation"
};

export async function componentPortEditor(eda: EasyEdaApi, id: string, properties: Record<string, unknown>) {
  const port = await getComponentPort(eda, id);
  if (
    !port ||
    typeof port.toAsync !== "function" ||
    typeof port.done !== "function" ||
    Object.keys(properties).some((key) => !setters[key] || typeof port[setters[key]] !== "function")
  ) {
    throw apiError(
      "capability_unavailable",
      "This EasyEDA version cannot edit the requested net-port properties. Component-backed ports require native state setters, toAsync() and done(); generic component.modify cannot edit net ports."
    );
  }
  return async () => {
    const editable = port.toAsync();
    for (const [key, value] of Object.entries(properties)) editable[setters[key]](value);
    await editable.done();
  };
}
