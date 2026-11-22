// DeepSeek's documented Messages continuation uses its safety-check route.
// Without it, Messages may regenerate the answer. The beta Chat Completions
// route rejects histories with function calls. Keep DSH's actual wire format.
import { AsyncLocalStorage } from "node:async_hooks";

type WireMessage = { role: string; content: unknown };
export const prefixDispatch = new AsyncLocalStorage<{ tail?: WireMessage }>();
const MESSAGES = "https://api.deepseek.com/anthropic/v1/messages";

// Capture only the original assistant tail. Historical tool calls, results
// and summaries still go through the ordinary Billion Context pipeline.
export function capturePrefix(parsed: unknown) {
    const scope = prefixDispatch.getStore();
    if (!scope || !parsed || typeof parsed !== "object" || !("messages" in parsed) || !Array.isArray(parsed.messages)) return;
    const tail = parsed.messages.at(-1);
    if (tail?.role === "assistant") scope.tail = structuredClone(tail);
}

export async function prefixFetch(url: string, init: RequestInit, send: (url: string, init: RequestInit) => Promise<Response>) {
    const scope = prefixDispatch.getStore();
    if (!scope || !/\/messages(?:\?|$)/.test(url)) return send(url, init);
    const invalid = (message: string) =>
        Response.json({ type: "error", error: { type: "invalid_request_error", message } }, { status: 400 });
    if (url !== MESSAGES) return invalid("Promptless continuation requires the official DeepSeek Messages endpoint.");
    const raw = typeof init.body === "string" ? init.body : Buffer.isBuffer(init.body) ? init.body.toString("utf8") : undefined;
    if (!raw) return invalid("Expected a JSON body for DeepSeek prefix completion.");
    const body = JSON.parse(raw);
    if (!body.stream) return send(url, init);
    if (body.messages?.at(-1)?.role !== "assistant") return invalid("The prepared request lost its assistant prefix.");
    if (scope.tail) body.messages[body.messages.length - 1] = scope.tail;
    body.safety_check ??= { level: "high" };
    const headers = new Headers(init.headers);
    headers.delete("content-length");
    headers.delete("x-bili-dsh-prefix");
    headers.delete("x-bili-host-recovery-owner");
    return send(url, { ...init, headers, body: JSON.stringify(body) });
}
