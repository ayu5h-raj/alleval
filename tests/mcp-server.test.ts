import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const repo = resolve(import.meta.dir, "..");

test("sample orders server: tools, errors and recorded refunds", async () => {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [join(repo, "tests/fixtures/mcp-server.ts")], cwd: repo }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: r.isError ?? false, text: r.content[0]!.text };
  };

  try {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["add", "debug_state", "env.get", "get_order", "refund"]);

    expect(await call("add", { a: 2, b: 3 })).toEqual({ isError: false, text: "5" });

    expect(await call("get_order", { id: "A1" })).toEqual({
      isError: false,
      text: `{"id":"A1","status":"shipped","total":42}`,
    });
    expect(await call("get_order", { id: "nope" })).toEqual({ isError: true, text: "order nope not found" });

    expect(await call("refund", { id: "A1", amount: 10 })).toEqual({ isError: false, text: "refunded 10 on A1" });
    expect(await call("refund", { id: "B2", amount: 16 })).toEqual({ isError: true, text: "refund exceeds order total" });

    const state = await call("debug_state");
    expect(JSON.parse(state.text)).toEqual({ refunds: [{ id: "A1", amount: 10 }] });
  } finally {
    await client.close();
  }
});
