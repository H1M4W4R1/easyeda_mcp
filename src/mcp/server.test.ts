import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { EasyEdaBridge } from "../bridge/EasyEdaBridge.js";
import { createMcpServer } from "./server.js";
import type { EditorClient } from "../editor/EditorClient.js";
import { createDisconnectedStatus } from "../protocol/messages.js";

const bridges: EasyEdaBridge[] = [];
const clients: Client[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(bridges.splice(0).map((bridge) => bridge.stop()));
});

describe("EasyEDA MCP server", () => {
  it("serves diagnostics and forwards calls through a transport-independent editor client", async () => {
    const calls: Array<{ method: string; params: unknown; timeoutMs?: number }> = [];
    const status = createDisconnectedStatus();
    const editor: EditorClient = {
      endpoint: "ws://editor-test:1234",
      getStatus: () => status,
      async call(method, params, timeoutMs) {
        calls.push({ method, params, timeoutMs });
        if (method === "getPcbPlaneClearance" && (params as { detail?: string }).detail === "violatingIds")
          return ["e1042"];
        return { documentName: "Test.Schematic", source: "test-editor" };
      }
    };
    const server = createMcpServer(editor);
    const client = new Client({ name: "interface-client", version: "0.0.0" });
    clients.push(client);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();
    expect(tools).toHaveLength(79);
    expect(client.getInstructions()).toMatch(/easyeda_get_pcb_plane_clearance.*violatingIds.*trackIds.*threeH/);
    expect(tools.find((tool) => tool.name === "easyeda_get_pcb_plane_clearance")?.description).toContain(
      '{"trackIds":["<id>"],"threeH":{},"detail":"compact"}'
    );
    const live = await client.callTool({ name: "easyeda_live_status", arguments: {} });
    expect(live.structuredContent).toEqual({ status, bridgeEndpoint: editor.endpoint });
    const doctor = await client.callTool({ name: "easyeda_doctor", arguments: {} });
    expect(doctor).toMatchObject({ structuredContent: { doctor: { bridge: { endpoint: editor.endpoint } } } });
    expect(calls).toHaveLength(0);

    const context = await client.callTool({ name: "easyeda_get_context", arguments: { timeoutMs: 1234 } });
    expect(context.structuredContent).toEqual({ result: { documentName: "Test.Schematic", source: "test-editor" } });
    expect(calls).toEqual([{ method: "getContext", params: {}, timeoutMs: 1234 }]);
    const clearance = await client.callTool({
      name: "easyeda_get_pcb_plane_clearance",
      arguments: { net: "CLK", threeH: {} }
    });
    expect(clearance.content).toEqual([{ type: "text", text: JSON.stringify(clearance.structuredContent) }]);
    expect(calls[1]).toEqual({
      method: "getPcbPlaneClearance",
      params: {
        net: "CLK",
        detail: "compact",
        limit: 10,
        rebuildCopper: true,
        stepMil: 1,
        selectedOnly: false,
        threeH: { relativeTolerance: 0.05 }
      },
      timeoutMs: 60000
    });
    const name = "easyeda_get_pcb_track_crossings";
    expect(tools.find((tool) => tool.name === name)?.description).toMatch(/Start with.*details.*offset/);
    const summary = await client.callTool({ name, arguments: {} });
    expect(summary.content).toEqual([{ type: "text", text: JSON.stringify(summary.structuredContent) }]);
    expect(calls[2]).toMatchObject({
      method: "getPcbTrackCrossings",
      params: { mode: "summary", minAngle: 0, maxAngle: 90, excludeSameNet: true, limit: 50, offset: 0 }
    });
    const params = {
      mode: "details",
      net: "CLK",
      layer: 2,
      minAngle: 5,
      maxAngle: 30,
      limit: 4,
      offset: 8,
      excludeSameNet: false
    };
    await client.callTool({ name, arguments: params });
    expect(calls[3].params).toEqual(params);
    for (const args of [
      { mode: "raw" },
      { limit: 0 },
      { offset: -1 },
      { maxAngle: 91 },
      { minAngle: -1 },
      { layer: 1.5 },
      { net: " " }
    ])
      expect((await client.callTool({ name, arguments: args })).isError).toBe(true);
    expect(calls).toHaveLength(4);
    const ids = await client.callTool({
      name: "easyeda_get_pcb_plane_clearance",
      arguments: { detail: "violatingIds" }
    });
    expect(ids.structuredContent).toEqual({ result: ["e1042"] });
    expect(ids.content).toEqual([{ type: "text", text: '{"result":["e1042"]}' }]);
  });

  it("lists EasyEDA tools and returns actionable disconnected status", async () => {
    const bridge = new EasyEdaBridge({
      port: 0,
      logger: {
        error: () => undefined,
        warn: () => undefined,
        info: () => undefined
      }
    });
    await bridge.start();
    bridges.push(bridge);

    const server = createMcpServer(bridge);
    const client = new Client({
      name: "test-client",
      version: "0.0.0"
    });
    clients.push(client);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const tools = await client.listTools();
    const toolNames = tools.tools.map((tool) => tool.name);
    expect(toolNames).toContain("easyeda_live_status");
    expect(toolNames).toContain("easyeda_doctor");
    expect(toolNames).toContain("easyeda_confirmed_action");
    expect(toolNames).toContain("easyeda_schematic_snapshot");
    expect(toolNames).toContain("easyeda_trace_component");
    expect(toolNames).toContain("easyeda_validate_schematic_area");
    expect(toolNames).toContain("easyeda_verify_connections");
    expect(toolNames).toContain("easyeda_export_cpl");
    expect(toolNames).toContain("easyeda_run_drc");
    expect(toolNames).toContain("easyeda_get_pcb_layers");
    expect(toolNames).toContain("easyeda_get_routing_status");
    expect(toolNames).toContain("easyeda_list_pcb_components");
    expect(toolNames).toContain("easyeda_highlight_net");
    expect(toolNames).toContain("easyeda_get_selection");
    expect(toolNames).toContain("easyeda_search_library");
    expect(toolNames).toContain("easyeda_get_schematic_ports_buses");
    expect(toolNames).toContain("easyeda_prepare_schematic_port");
    expect(toolNames).toContain("easyeda_prepare_schematic_bus");
    expect(toolNames).toContain("easyeda_compare_schematic_pcb");
    expect(toolNames).toContain("easyeda_prepare_schematic_pcb_sync");
    expect(toolNames).toContain("easyeda_export_image");
    expect(toolNames).toContain("easyeda_export_3d_model");
    expect(toolNames).toContain("easyeda_export_project_archive");
    expect(toolNames).toContain("easyeda_export_dxf");
    expect(toolNames).toContain("easyeda_evaluate_spice_support");
    expect(toolNames).toContain("easyeda_generate_spice_netlist");

    const result = await client.callTool({
      name: "easyeda_get_context",
      arguments: {}
    });

    expect(result.isError).toBe(true);
    expect(result).toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("EasyEDA Pro extension is not connected") }]
    });
    const doctor = await client.callTool({ name: "easyeda_doctor", arguments: {} });
    expect(doctor).toMatchObject({ structuredContent: { doctor: { server: client.getServerVersion() } } });
  });
});
