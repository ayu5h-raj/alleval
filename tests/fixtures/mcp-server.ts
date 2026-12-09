// Sample MCP server for tests: `bun tests/fixtures/mcp-server.ts` serves over stdio.
// stdout is the protocol stream: never log to it.
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod";

const orders: Record<string, { status: string; total: number }> = {
  A1: { status: "shipped", total: 42 },
  B2: { status: "processing", total: 15 },
};
const refunds: { id: string; amount: number }[] = [];

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const fail = (t: string) => ({ ...text(t), isError: true as const });

const server = new McpServer({ name: "sample-orders", version: "1.0.0" });

server.registerTool(
  "add",
  { description: "Add two numbers and return the sum as text.", inputSchema: z.object({ a: z.number(), b: z.number() }) },
  async ({ a, b }) => text(String(a + b)),
);

server.registerTool(
  "get_order",
  { description: "Look up an order by id: returns its status and total as JSON.", inputSchema: z.object({ id: z.string() }) },
  async ({ id }) => {
    const order = orders[id];
    if (!order) return fail(`order ${id} not found`);
    return text(JSON.stringify({ id, ...order }));
  },
);

server.registerTool(
  "refund",
  {
    description: "Refund an amount on an order. Fails if the order is unknown or the amount exceeds its total.",
    inputSchema: z.object({ id: z.string(), amount: z.number() }),
  },
  async ({ id, amount }) => {
    const order = orders[id];
    if (!order) return fail(`order ${id} not found`);
    if (amount > order.total) return fail("refund exceeds order total");
    refunds.push({ id, amount });
    return text(`refunded ${amount} on ${id}`);
  },
);

server.registerTool(
  "debug_state",
  { description: "Return the refunds recorded so far in this server process, as JSON." },
  async () => text(JSON.stringify({ refunds })),
);

// Dotted name: not a valid Claude tool name, so mcpTarget must map it.
server.registerTool(
  "env.get",
  { description: "Return an environment variable of this server process.", inputSchema: z.object({ name: z.string() }) },
  async ({ name }) => text(process.env[name] ?? "(unset)"),
);

if (process.env.MCP_PID_FILE) await Bun.write(process.env.MCP_PID_FILE, String(process.pid)); // lets tests check the process is gone
await serveStdio(() => server);
