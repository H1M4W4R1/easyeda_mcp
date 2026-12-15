import { McpServer } from "@modelcontextprotocol/server";
import { registerEasyEdaTools } from "./registerTools.js";
import type { EditorClient } from "../editor/EditorClient.js";
import { PROTOCOL_VERSION } from "../protocol/messages.js";

import { MCP_SERVER_NAME, MCP_SERVER_VERSION } from "../version.js";
export { MCP_SERVER_NAME, MCP_SERVER_VERSION } from "../version.js";
export const MCP_BRIDGE_PROTOCOL_VERSION = PROTOCOL_VERSION;

export function createMcpServer(bridge: EditorClient): McpServer {
  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    {
      instructions:
        'For PCB 3H checks, start with easyeda_get_pcb_plane_clearance detail="violatingIds". Request details only as needed, one returned ID at a time via trackIds and threeH. For easyeda_get_pcb_track_crossings, start with summary, then request filtered details with maxAngle, net or layer and page with offset only as needed.'
    }
  );

  registerEasyEdaTools(server, bridge);

  return server;
}
