import { apiError, ensureApi, inferDocumentType, isNumber, normalizeBBox, optionalCall } from "../helpers.js";
import type { EasyEdaApi, RpcHandler } from "../types.js";

export async function zoomToRegion(
  api: () => EasyEdaApi,
  left: number,
  right: number,
  top: number,
  bottom: number
): Promise<void> {
  const eda = api();
  if (eda.dmt_EditorControl?.zoomToRegion) {
    if ((await eda.dmt_EditorControl.zoomToRegion(left, right, top, bottom)) === false)
      throw apiError("navigation_failed", "EasyEDA could not zoom to the region.");
    return;
  }
  const documentType = inferDocumentType(await eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
  const documentApi = documentType === "pcb" || documentType === "footprint" ? "pcb_Document" : "sch_Document";
  ensureApi(documentApi, "navigateToRegion", eda);
  if ((await eda[documentApi].navigateToRegion(left, right, top, bottom)) === false)
    throw apiError("navigation_failed", "EasyEDA could not navigate to the region.");
}

export function createNavigationHandlers(
  api: () => EasyEdaApi,
  findComponentFn: (params: Record<string, any>) => Promise<Record<string, unknown>>
): Record<string, RpcHandler> {
  async function navigateComponent(params: Record<string, any>): Promise<Record<string, unknown>> {
    const eda = api();
    const type = inferDocumentType(await eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
    const source =
      type === "pcb" || type === "footprint"
        ? "pcb"
        : type === "schematic" || type === "symbol"
          ? "schematic"
          : undefined;
    const result = await findComponentFn({ query: params.query });
    const first = (result.matches as any[])?.find((match) => !source || match.source === source);
    if (!first) {
      throw apiError("component_not_found", `No component matched "${params.query}".`);
    }

    const primitiveId = first.component.primitiveId ?? first.component.id ?? first.component.uuid;
    if (!primitiveId) {
      return {
        navigated: false,
        reason: "Matched component did not expose a primitive id.",
        match: first,
        betaApi: true
      };
    }

    const primitiveApi = first.source === "pcb" ? eda.pcb_Primitive : eda.sch_Primitive;
    const bbox = await optionalCall(() =>
      primitiveApi?.getPrimitivesBBox ? primitiveApi.getPrimitivesBBox([primitiveId]) : undefined
    );
    const region = normalizeBBox(bbox);
    if (region) {
      await zoomToRegion(api, region.left, region.right, region.top, region.bottom);
    }

    return {
      navigated: Boolean(region),
      primitiveId,
      region,
      match: first,
      betaApi: true
    };
  }

  async function navigateRegion(params: Record<string, any>): Promise<Record<string, unknown>> {
    const eda = api();
    if (isNumber(params.x) && isNumber(params.y)) {
      if (eda.dmt_EditorControl?.zoomTo) {
        if ((await eda.dmt_EditorControl.zoomTo(params.x, params.y, params.scaleRatio ?? 1)) === false)
          throw apiError("navigation_failed", "EasyEDA could not navigate to the coordinates.");
        return { navigated: true, mode: "zoomTo", x: params.x, y: params.y, betaApi: true };
      }
      const type = inferDocumentType(await eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
      const documentApi = type === "pcb" || type === "footprint" ? "pcb_Document" : "sch_Document";
      if (eda[documentApi]?.navigateToCoordinates) {
        if ((await eda[documentApi].navigateToCoordinates(params.x, params.y)) === false)
          throw apiError("navigation_failed", "EasyEDA could not navigate to the coordinates.");
        return { navigated: true, mode: "coordinates", x: params.x, y: params.y };
      }
    }

    for (const key of ["left", "right", "top", "bottom"]) {
      if (!isNumber(params[key])) {
        throw apiError("invalid_region", "Provide either x/y coordinates or left/right/top/bottom region values.");
      }
    }

    await zoomToRegion(api, params.left, params.right, params.top, params.bottom);
    return {
      navigated: true,
      mode: "region",
      region: {
        left: params.left,
        right: params.right,
        top: params.top,
        bottom: params.bottom
      },
      betaApi: true
    };
  }

  async function zoomBoard(): Promise<Record<string, unknown>> {
    const eda = api();
    ensureApi("pcb_Document", "zoomToBoardOutline", eda);
    await eda.pcb_Document.zoomToBoardOutline();
    return {
      zoomed: true,
      betaApi: true
    };
  }

  return {
    navigateComponent,
    navigateRegion,
    zoomBoard
  };
}
