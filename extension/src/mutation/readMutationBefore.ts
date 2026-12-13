import type { MutationRecord } from "../../../src/mutation/contracts.js";
import { apiError, ensureApi, isRecord, toArray } from "../helpers.js";
import type { EasyEdaApi } from "../types.js";
import { findComponentInPcb } from "./pcbComponentMutations.js";
import { fetchPcbTracks, fetchPcbVias } from "./pcbTrackViaMutations.js";
import { fetchPcbCopperZones, fetchPcbKeepouts } from "./pcbCopperKeepoutMutations.js";
import { fetchPcbNetClasses, fetchPcbDifferentialPairs, fetchPcbLengthGroups } from "./pcbNetConstraintMutations.js";
import { getBoardOutlineSummary } from "./pcbOutlineMutations.js";
import { fetchLayoutSummary, fetchRoutingSummary } from "./pcbRoutingMutations.js";
import { findComponentInSchematic } from "./schematicComponentMutations.js";
import { findWireById } from "./schematicWireMutations.js";
import { fetchSchematicPortsBusesReport } from "./schematicPortBusMutations.js";
import { compareSchematicPcb } from "./schematicPcbSyncMutations.js";

/** Read the same fields shown in the preview, never the saved baseline itself. */
export async function readMutationBefore(record: MutationRecord, api: () => EasyEdaApi): Promise<unknown> {
  const eda = api();
  const op = record.operation as Record<string, any>;
  const before = record.before;
  const project = (current: any): unknown => {
    if (!current) throw apiError("stale_mutation", "The previewed object no longer exists.");
    return Object.fromEntries(Object.keys(isRecord(before) ? before : {}).map((key) => [key, current[key]]));
  };

  if (record.domain === "pcb") {
    if (["move", "rotate", "flip", "delete"].includes(record.action)) {
      const comp = await findComponentInPcb(api, op.primitiveId);
      return project({ ...comp, exists: true });
    }
    if (op.entity === "track" || op.entity === "via") {
      if (op.action === "create") return { exists: false }; // No existing object is overwritten.
      const current =
        op.entity === "track"
          ? (await fetchPcbTracks(eda, { primitiveId: op.trackId, limit: 1 })).tracks[0]
          : (await fetchPcbVias(eda, { primitiveId: op.viaId, limit: 1 })).vias[0];
      return project(current);
    }
    if (op.entity === "copperZone" || op.entity === "keepout") {
      if (op.action === "create") return { exists: false };
      if (op.entity === "copperZone") {
        const { zones } = await fetchPcbCopperZones(eda, {
          primitiveId: op.action === "rebuild" ? undefined : op.zoneId,
          limit: op.action === "rebuild" ? 100 : 1
        });
        if (op.action === "rebuild")
          return { totalZones: zones.length, zones: zones.map((z) => ({ id: z.primitiveId, net: z.net })) };
        return project(zones[0]);
      }
      return project((await fetchPcbKeepouts(eda, { primitiveId: op.keepoutId, limit: 1 })).keepouts[0]);
    }
    if (["netClass", "differentialPair", "lengthGroup"].includes(op.entity)) {
      const items =
        op.entity === "netClass"
          ? (await fetchPcbNetClasses(eda, { name: op.name })).classes
          : op.entity === "differentialPair"
            ? (await fetchPcbDifferentialPairs(eda, { name: op.name })).pairs
            : (await fetchPcbLengthGroups(eda, { name: op.name })).groups;
      const current = items.find((item) => item.name === op.name);
      if (op.action === "create") return { exists: Boolean(current) };
      return project(current);
    }
    if (["setBoardOutline", "clearBoardOutline", "modifyBoardOutline"].includes(record.action)) {
      const outline = await getBoardOutlineSummary(api, { units: "mm" });
      return project(
        record.action === "modifyBoardOutline"
          ? outline.segments.find((seg) => seg.primitiveId === op.primitiveId)
          : outline
      );
    }
    if (["autoroute", "unroute"].includes(record.action)) return project(await fetchRoutingSummary(api));
    if (record.action === "autolayout") return project(await fetchLayoutSummary(api));
    if (record.action === "import_external") {
      const count = async (name: string, fallback?: string) => {
        const object = eda[name]?.getAll ? name : fallback;
        if (!object || !eda[object]?.getAll) return 0;
        return toArray(await eda[object].getAll()).length;
      };
      return {
        totalTracks: await count("pcb_PrimitiveTrack", "pcb_PrimitiveLine"),
        totalVias: await count("pcb_PrimitiveVia"),
        totalComponents: await count("pcb_PrimitiveComponent")
      };
    }
  }
  if (record.domain === "schematic") {
    if (
      ["createComponent", "createWire", "addNetLabel", "createPort", "createBus", "createBusEntry"].includes(
        record.action
      )
    )
      return before;
    if (["moveComponent", "updateComponent", "deleteComponent"].includes(record.action)) {
      const comp = await findComponentInSchematic(api, op.primitiveId);
      return project({ ...comp.raw, ...comp });
    }
    if (["modifyWire", "deleteWire"].includes(record.action)) {
      return project({ ...(await findWireById(api, op.wireId)), wireId: op.wireId });
    }
    if (["modifyPort", "deletePort", "modifyBus", "deleteBus", "deleteBusEntry"].includes(record.action)) {
      const kind = record.action.endsWith("Port") ? "port" : record.action.endsWith("BusEntry") ? "entry" : "bus";
      if (kind === "bus") ensureApi("sch_PrimitiveBus", "getAll", eda);
      if (kind === "entry") ensureApi("sch_PrimitiveBusEntry", "getAll", eda);
      const report = await fetchSchematicPortsBusesReport(api, {
        includePorts: kind === "port",
        includeBuses: kind === "bus",
        includeBusEntries: kind === "entry"
      });
      const items = kind === "port" ? report.ports : kind === "bus" ? report.buses : report.busEntries;
      return project(items.find((item) => item.primitiveId === (op.portId ?? op.busId ?? op.entryId)));
    }
  }
  if (record.domain === "sync") {
    const comparison = await compareSchematicPcb(api);
    return project(comparison);
  }
  throw apiError("unsupported_action", `No baseline reader for ${record.domain}:${record.action}.`);
}
