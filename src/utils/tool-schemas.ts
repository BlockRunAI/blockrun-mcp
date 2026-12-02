// src/utils/tool-schemas.ts
//
// The input shape every tool was REGISTERED with, by tool name, per server.
//
// blockrun_quote has to validate a caller's `args` exactly as the target tool
// would receive them — same zod shape, same defaults, same refusals — or the
// estimate it returns is for a call that would never run. Copying each shape
// into the quote tool would drift the first time a field is added; exporting
// each shape from its file would mean restructuring every registerTool call.
// So the shapes are recorded where they already pass through one place: the
// server's registerTool. What blockrun_quote parses with is, by construction,
// the object the MCP SDK parses that tool's tools/call arguments with.
//
// Install with captureToolSchemas(server) BEFORE the first tool registers
// (initializeMcpServer does). Idempotent. A server that never had it installed
// simply has no shapes, and blockrun_quote says the tool is not available.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/** A zod raw shape, as passed to registerTool's `inputSchema`. */
export type InputShape = Record<string, unknown>;

const shapes = new WeakMap<object, Map<string, InputShape>>();

export function captureToolSchemas(server: McpServer): void {
  if (shapes.has(server)) return;
  const byName = new Map<string, InputShape>();
  shapes.set(server, byName);
  const original = (server.registerTool as (...args: unknown[]) => unknown).bind(server);
  (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (...args: unknown[]) => {
    const [name, config] = args as [unknown, { inputSchema?: unknown } | undefined];
    const shape = config?.inputSchema;
    if (typeof name === "string" && shape && typeof shape === "object") byName.set(name, shape as InputShape);
    return original(...args);
  };
}

/** The input shape `toolName` was registered with on `server`, or undefined. */
export function registeredInputShape(server: McpServer, toolName: string): InputShape | undefined {
  return shapes.get(server)?.get(toolName);
}
