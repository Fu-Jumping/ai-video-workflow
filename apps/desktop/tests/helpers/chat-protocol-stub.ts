import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { vi, expect } from "vitest";
export interface CapturedRequest { url: string; headers: IncomingMessage["headers"]; body: Record<string, any> }
export type StubReply = { text: string } | { tool: string; input: unknown } | { status: number; body?: string; location?: string } | { hang: true };
export async function protocolStub(format: "openai" | "anthropic", reply: (request: CapturedRequest, index: number) => StubReply | Promise<StubReply>) {
  const requests: CapturedRequest[] = [];
  let aborted = 0;
  const server = createServer(async (req, res) => {
    let text = ""; for await (const chunk of req) text += chunk;
    const request: CapturedRequest = { url: req.url!, headers: req.headers, body: JSON.parse(text || "{}") };
    requests.push(request);
    const result = await reply(request, requests.length - 1);
    if ("hang" in result) { res.on("close", () => aborted++); return; }
    if ("status" in result) { res.writeHead(result.status, result.location ? { location: result.location } : {}); res.end(result.body ?? "fake-provider-sensitive-response"); return; }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const event = (data: unknown, name?: string) => res.write(`${name ? "event: " + name + "\n" : ""}data: ${JSON.stringify(data)}\n\n`);
    if (format === "openai") {
      const tool = "tool" in result;
      event({ id: "stub", object: "chat.completion.chunk", created: 1, model: request.body.model, choices: [{ index: 0, delta: tool ? { role: "assistant", tool_calls: [{ index: 0, id: "tool-stub", type: "function", function: { name: result.tool, arguments: JSON.stringify(result.input) } }] } : { role: "assistant", content: result.text }, finish_reason: null }] });
      event({ id: "stub", choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
      res.end("data: [DONE]\n\n");
    } else {
      const tool = "tool" in result;
      event({ type: "message_start", message: { id: "msg-stub", type: "message", role: "assistant", model: request.body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } }, "message_start");
      event({ type: "content_block_start", index: 0, content_block: tool ? { type: "tool_use", id: "tool-stub", name: result.tool, input: {} } : { type: "text", text: "" } }, "content_block_start");
      event({ type: "content_block_delta", index: 0, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(result.input) } : { type: "text_delta", text: result.text } }, "content_block_delta");
      event({ type: "content_block_stop", index: 0 }, "content_block_stop");
      event({ type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }, "message_delta");
      event({ type: "message_stop" }, "message_stop"); res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  return { baseUrl, requests, aborted: () => aborted, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}
/** fetch 零外呼探针：任何非回环目的地在发请求之前拒绝。 */
export function zeroExternalProbe() {
  const original = globalThis.fetch;
  const blocked: string[] = [];
  const calls: string[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString()); calls.push(url.origin);
    if (url.hostname !== "127.0.0.1") { blocked.push(url.origin); throw new Error("test-external-refused"); }
    return original(input, init);
  });
  return { calls, assertClean: () => expect(blocked).toEqual([]), restore: () => spy.mockRestore() };
}
