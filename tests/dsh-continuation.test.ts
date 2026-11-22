import { test } from "node:test";
import assert from "node:assert/strict";
import {
    continueOutput,
    manualWake,
    continuationHistory,
    resumeRecoveredTurn,
    type ContinuationMessage,
} from "../src/agent/dsh-continuation.js";
import { capturePrefix, prefixDispatch, prefixFetch } from "../src/deepseek-prefix.js";
async function collect(rows: AsyncIterable<unknown>) {
    const out = [];
    for await (const row of rows) out.push(row);
    return out;
}
async function* stream(rows: unknown[]) {
    yield* rows;
}
const stop = (kind: string) => ({ type: "finish", reason: { kind } });
const prose = (text: string) => [
    { type: "block-start", blockType: "text", index: 0 },
    { type: "text-delta", index: 0, text },
];
const failed = { type: "finish", reason: { kind: "error", failure: { code: "STREAM_CLOSED" } } };
const blocksOf = (rows: unknown[]) => rows.filter((r) => (r as { type: string }).type === "block-end");
test("stream cutoffs and disconnects produce a single verbatim durable block", async () => {
    const seen: string[] = [];
    const rows = await collect(
        continueOutput(
            stream([...prose("ab"), failed]),
            (parts) => {
                seen.push(parts.map((b) => b.text).join(""));
                return seen.length === 1
                    ? stream([...prose("c"), stop("max-tokens")])
                    : stream([...prose("d"), { type: "block-end", index: 0, block: { type: "text", text: "d" } }, stop("stop")]);
            },
            () => true,
        ),
    );
    assert.deepEqual(seen, ["ab", "abc"]);
    assert.deepEqual(blocksOf(rows), [{ type: "block-end", index: 0, block: { type: "text", text: "abcd" } }]);
    assert.deepEqual(rows.at(-1), stop("stop"));
});
test("no-progress retries are bounded, explicit aborts and queued human input win", async () => {
    let attempts = 0;
    await collect(
        continueOutput(
            stream([failed]),
            () => {
                attempts++;
                return stream([failed]);
            },
            () => true,
        ),
    );
    assert.equal(attempts, 2);
    const unused = () => {
        throw Error("should not resume");
    };
    const rows = await collect(continueOutput(stream([...prose("x"), stop("max-tokens")]), unused, () => false));
    assert.deepEqual(rows.at(-1), stop("max-tokens"));
    await assert.rejects(collect(continueOutput(stream(prose("x")), unused, () => true, AbortSignal.abort())), {
        name: "AbortError",
    });
});
test("unfinished tool arguments are discarded by DSH's failed-attempt path", async () => {
    const chunks = [
        { type: "block-start", blockType: "tool-call", index: 0 },
        { type: "tool-call-delta", index: 0, id: "id", argumentsDelta: '{"x"' },
        stop("max-tokens"),
    ];
    const rows = await collect(
        continueOutput(
            stream(chunks),
            () => {
                throw Error("text prefill cannot run the tool");
            },
            () => true,
        ),
    );
    assert.equal((rows.at(-1) as { reason: { failure: { code: string } } }).reason.failure.code, "STREAM_CLOSED");
});
test("usage sums across requests and reasoning-only prefixes remain exact", async () => {
    const rows = await collect(
        continueOutput(
            stream([
                { type: "block-start", index: 0, blockType: "reasoning" },
                { type: "reasoning-delta", index: 0, text: " step " },
                { type: "usage", usage: { inputTokens: 6, outputTokens: 2 } },
                stop("max-tokens"),
            ]),
            (parts) => {
                assert.deepEqual(parts, [{ type: "reasoning", text: " step " }]);
                return stream([...prose("yes"), { type: "usage", usage: { inputTokens: 9, outputTokens: 1 } }, stop("stop")]);
            },
            () => true,
        ),
    );
    assert.deepEqual(rows.at(-2), { type: "usage", usage: { inputTokens: 15, outputTokens: 3 } });
    assert.equal(blocksOf(rows).length, 2);
});
test("manual wake never creates a model-visible user turn and filters only its own runtime snapshot", () => {
    const user = { role: "user", content: [{ type: "text", text: "original" }] },
        answer = { role: "assistant", content: [{ type: "text", text: "partial" }] };
    const history: ContinuationMessage[] = [user, answer];
    const agent = {
        status: "idle",
        inbox: { hasPending: false },
        session: { deriveMessages: () => history },
        followup: (m: ContinuationMessage) => history.push(m),
    };
    assert.equal(manualWake(agent), undefined);
    assert.equal(history.at(-1)?.source?.kind, "retry");
    history.push({ role: "user", source: { kind: "runtime-context" }, content: [{ type: "text", text: "new snapshot" }] });
    assert.deepEqual(continuationHistory({ messages: Object.freeze([...history]) }), { messages: [user, answer], prefix: true });
    assert.deepEqual(continuationHistory({ messages: [...history, user] }), { messages: [user, answer, user], prefix: false });
    assert.ok(manualWake({ ...agent, status: "running" }));
    assert.ok(manualWake({ ...agent, session: { deriveMessages: () => [] } }));
});
test("reopen wakes only a repaired interrupted turn with known tool outcomes", () => {
    for (const [kind, code, count] of [
        ["interrupted", "", 1],
        ["aborted", "", 0],
        ["completed", "", 0],
        ["forked", "", 0],
        ["interrupted", "TOOL_OUTCOME_UNKNOWN", 0],
    ] as const) {
        const events = [
            { type: "turn/start" },
            { type: "tool/result", data: { error: { code } } },
            { type: "turn/end", data: { reason: { kind } } },
        ];
        let n = 0;
        resumeRecoveredTurn({
            status: "idle",
            session: {
                seq: events.length,
                eventAt: (i) => events[i],
                requestContext: () => ({ provider: "deepseek-official" }),
                deriveMessages: () => [{ role: "user", content: [{ type: "text", text: "task" }] }],
            },
            followup: () => n++,
        });
        assert.equal(n, count);
    }
});
test("prefix egress preserves the exact assistant bytes, tool history and current origin", async () => {
    const url = "https://api.deepseek.com/anthropic/v1/messages";
    const original = {
        role: "assistant",
        content: [
            { type: "thinking", thinking: " x " },
            { type: "text", text: "  half " },
        ],
    };
    const msgs = [
        { role: "user", content: "task" },
        { role: "assistant", content: [{ type: "tool_use", name: "read", id: "r", input: { file: "x" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "r", content: "ok" }] },
        original,
    ];
    const req = {
        stream: true,
        model: "deepseek-flash",
        max_tokens: 20,
        messages: msgs,
        tools: [{ name: "read", input_schema: {} }],
    };
    await prefixDispatch.run({}, async () => {
        capturePrefix(req);
        const rendered = { ...req, messages: [...msgs.slice(0, -1), { role: "assistant", content: "injected tag" }] };
        const res = await prefixFetch(
            url,
            { method: "POST", body: JSON.stringify(rendered), headers: { "x-api-key": "fixture" } },
            async (target, init) => {
                assert.equal(target, url);
                assert.equal(new Headers(init.headers).get("x-api-key"), "fixture");
                const out = JSON.parse(String(init.body));
                assert.deepEqual(out.messages, msgs);
                assert.deepEqual(out.tools, req.tools);
                assert.deepEqual(out.safety_check, { level: "high" });
                return new Response("message_stop");
            },
        );
        assert.equal(await res.text(), "message_stop");
    });
    await prefixFetch(url, { method: "POST", body: JSON.stringify(req) }, async (target) => {
        assert.equal(target, url);
        return new Response();
    });
});

test("a clean empty completion after a manual prefix stops immediately", async () => {
    const terminal = { type: "finish", reason: { kind: "error", failure: { code: "EMPTY_RESPONSE" } } };
    const rows = await collect(
        continueOutput(
            stream([terminal]),
            () => {
                throw Error("unexpected retry");
            },
            () => true,
            undefined,
            true,
        ),
    );
    assert.deepEqual(rows, [stop("stop")]);
});

test("a marked wake drops catalogs, time, and system projections introduced on that wake", () => {
    const original: ContinuationMessage = { id: "tail", role: "assistant", content: [{ type: "text", text: "saved" }] };
    const wake: ContinuationMessage = {
        role: "user",
        id: "b171c017-fixture",
        content: [],
        source: { kind: "retry", rpcId: "b171c017-fixture", biliAnchor: "tail" },
    };
    const data = [
        original,
        { role: "system", content: [{ type: "text", text: "new system" }] },
        wake,
        { role: "user", source: { kind: "skill-catalog" }, content: [{ type: "text", text: "new catalog" }] },
        { role: "developer", content: [{ type: "text", text: "new registry update" }] },
    ];
    assert.deepEqual(continuationHistory({ messages: data }), { messages: [original], prefix: true });
});

test("an unexpected trailing user message on prefix egress is stopped locally", async () => {
    const res = await prefixDispatch.run({}, () =>
        prefixFetch(
            "https://api.deepseek.com/anthropic/v1/messages",
            {
                method: "POST",
                body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "unexpected extra turn" }] }),
            },
            async () => {
                throw Error("unexpected dispatch");
            },
        ),
    );
    assert.equal(res.status, 400);
});
