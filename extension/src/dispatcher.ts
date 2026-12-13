import type { BridgeCallMessage, BridgeErrorMessage, BridgeResultMessage } from "../../src/protocol/messages.js";
import { apiError, log, normalizeError } from "./helpers.js";
import type { RpcHandler } from "./types.js";

export function createDispatcher(
  handlers: Record<string, RpcHandler>,
  send: (message: Record<string, unknown>) => void
): (raw: string) => Promise<void> {
  return async function handleMessage(raw: string): Promise<void> {
    let message: BridgeCallMessage;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      message = parsed as BridgeCallMessage;
    } catch (error) {
      log("warn", "Ignored malformed MCP bridge message", error);
      return;
    }

    if (
      message.kind !== "call" ||
      typeof message.requestId !== "string" ||
      !message.requestId ||
      typeof message.method !== "string" ||
      !message.method
    ) {
      return;
    }

    try {
      const handler = Object.prototype.hasOwnProperty.call(handlers, message.method)
        ? handlers[message.method]
        : undefined;
      if (typeof handler !== "function") {
        throw apiError("unknown_method", `Unsupported MCP bridge method: ${message.method}`);
      }
      if (message.params != null && (typeof message.params !== "object" || Array.isArray(message.params)))
        throw apiError("invalid_parameters", "RPC params must be an object.");
      const result = await handler((message.params ?? {}) as Record<string, unknown>);
      send({
        kind: "result",
        requestId: message.requestId,
        result
      } satisfies BridgeResultMessage);
    } catch (error) {
      send({
        kind: "error",
        requestId: message.requestId,
        error: normalizeError(error)
      } satisfies BridgeErrorMessage);
    }
  };
}
