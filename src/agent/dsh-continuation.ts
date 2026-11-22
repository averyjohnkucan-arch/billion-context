// DSH's empty retry input wakes the agent. Only local message identities mark
// the request. The provider receives the established history and its own output.
import { randomUUID } from "node:crypto";

type Block = { type: string; text?: string };
export type ContinuationMessage = {
    role: string;
    id?: string;
    source?: { kind?: string; rpcId?: string; biliAnchor?: string; model?: unknown; provider?: unknown };
    content: Block[];
};
export type ContinuationAgent = {
    status?: string;
    inbox?: { hasPending?: boolean };
    session?: {
        deriveMessages?: () => ContinuationMessage[];
        seq?: number;
        requestContext?: () => { provider?: string } | undefined;
        eventAt?: (seq: number) => { type: string; data?: { reason?: Reason; error?: { code?: string } } } | undefined;
    };
    followup?: (message: ContinuationMessage) => void;
};
type Reason = {
    kind?: string;
    error?: { code?: string };
    failure?: { code?: string; message?: string };
};

type Options = {
    messages?: unknown;
    purpose?: unknown;
    sessionId?: unknown;
    signal?: AbortSignal;
};
const recoverable = new Set(["TIMEOUT", "TRANSPORT", "STREAM_CLOSED", "EMPTY_RESPONSE", "SERVER"]);
const MAX_STALLED = 2;
const WAKE_PREFIX = "b171c017-";
function wakeMarker(m: ContinuationMessage) {
    return (
        m.role === "user" &&
        m.content.length === 0 &&
        m.source?.kind === "retry" &&
        m.id?.startsWith(WAKE_PREFIX) &&
        m.source.rpcId === m.id
    );
}

const atWake = new WeakMap<ContinuationAgent, { id: string; history: ContinuationMessage[] }>();

export function manualWake(agent: ContinuationAgent | undefined) {
    if (!agent?.followup || !agent.session?.deriveMessages) return "This DSH session cannot resume.";
    if (agent.inbox?.hasPending || agent.status !== "idle") return "The session already has work in progress.";
    const history = agent.session.deriveMessages();
    const tail = history.findLast(
        (m) =>
            !wakeMarker(m) &&
            m.source?.kind !== "runtime-context" &&
            m.content.length > 0 &&
            ["user", "tool", "assistant"].includes(m.role),
    );
    if (!tail) return "Send a first message before continuing.";
    if (tail.role === "assistant" && tail.content.some((b) => b.type === "tool-call"))
        return "Waiting for the existing tool results.";
    const id = WAKE_PREFIX + randomUUID().slice(WAKE_PREFIX.length);
    atWake.set(agent, { id, history: [...history] });
    agent.followup({ role: "user", id, source: { kind: "retry", rpcId: id, biliAnchor: history.at(-1)?.id }, content: [] });
    return undefined;
}

// On reopening a crashed host DSH has already repaired its open turn. Wake
// only that last interrupted turn, and only when all tool outcomes are known.
export function resumeRecoveredTurn(agent: ContinuationAgent) {
    const session = agent.session;
    if (!session?.eventAt || !session.seq || session.requestContext?.()?.provider !== "deepseek-official") return;
    let interrupted = false;
    for (let n = session.seq - 1; n >= 0; n--) {
        const event = session.eventAt(n);
        if (event?.type === "turn/end") {
            if (interrupted || event.data?.reason?.kind !== "interrupted") return;
            interrupted = true;
        } else if (event?.type === "tool/result" && event.data?.error?.code === "TOOL_OUTCOME_UNKNOWN") return;
        else if (event?.type === "turn/start") {
            if (interrupted) manualWake(agent);
            return;
        }
    }
}

// Ignore runtime snapshots generated *by the empty wake turn*. DSH can emit one
// immediately after admitting the marker. A subsequent real input stays intact.
export function continuationHistory(
    options: Options,
    resolveAgent?: () => ContinuationAgent | undefined,
): { messages: ContinuationMessage[]; prefix: boolean } | undefined {
    if (!Array.isArray(options.messages)) return;
    const messages = options.messages as ContinuationMessage[];
    if (!messages.some((m) => m && Array.isArray(m.content) && wakeMarker(m))) return;
    let waking = false;
    let markerId: string | undefined;
    const clean: ContinuationMessage[] = [];
    const projection = (m: ContinuationMessage) =>
        m.role === "developer" || m.role === "system" || (m.role === "user" && !!m.source && m.source.kind !== "user");
    for (const m of messages) {
        if (wakeMarker(m)) {
            waking = true;
            markerId = m.id;
            // The host can append a system update BEFORE admitting its wake. The
            // durable boundary identifies just the projections added by that wake.
            const anchor = m.source?.biliAnchor;
            if (anchor && clean.some((row) => row.id === anchor))
                while (clean.length && clean.at(-1)?.id !== anchor && projection(clean.at(-1)!)) clean.pop();
            continue;
        }
        if (waking && projection(m)) continue;
        waking = false;
        clean.push(m);
    }
    // A resumed host can project a new system prompt *before* it admits the
    // empty wake, then append catalogs and the time afterward. Only the exact
    // surface captured at the click/reopen represents what the user resumed.
    const agent = waking ? resolveAgent?.() : undefined;
    const snapshot = agent && atWake.get(agent);
    if (waking && snapshot && snapshot.id === markerId) {
        const base = continuationHistory({ messages: snapshot.history })?.messages ?? snapshot.history;
        return { messages: base, prefix: base.at(-1)?.role === "assistant" };
    }
    return { messages: clean, prefix: waking && clean.at(-1)?.role === "assistant" };
}

type Chunk = {
    type: string;
    index?: number;
    blockType?: string;
    block?: Block;
    text?: string;
    reason?: Reason;
};
// One DSH step can span several provider requests. Stream each byte once,
// keeping the logical assistant message (and headless final.text) intact.
export async function* continueOutput(
    source: AsyncIterable<unknown>,
    resume: (parts: Block[]) => AsyncIterable<unknown>,
    canResume: () => boolean,
    signal?: AbortSignal,
    alreadyPrefilled = false,
) {
    const output = new Map<number, Block>();
    const lastByType = new Map<string, number>();
    const totals: Record<string, number> = {};
    let nextIndex = 0,
        attempts = 0,
        stalls = 0;
    for (;;) {
        const positions = new Map<number, { index: number; start: number }>();
        let tool = false,
            progressed = false;
        let usage: Record<string, number> | undefined, finish: Chunk | undefined;
        for await (const raw of source) {
            signal?.throwIfAborted();
            const c = raw as Chunk & { usage?: Record<string, number> };
            if (c.type === "finish") {
                finish = c;
                break;
            }
            if (c.type === "usage") {
                usage = c.usage;
                continue;
            }
            if (c.index === undefined) {
                yield raw;
                continue;
            }
            if (c.type === "block-start") {
                const type = c.blockType ?? "";
                const prose = type === "text" || type === "reasoning";
                const previous = prose && attempts > 0 ? lastByType.get(type) : undefined;
                const index = previous ?? nextIndex++;
                positions.set(c.index, { index, start: output.get(index)?.text?.length ?? 0 });
                if (previous !== undefined) continue;
                if (prose) {
                    output.set(index, { type, text: "" });
                    lastByType.set(type, index);
                } else tool = true;
            }
            const pos = positions.get(c.index);
            if (!pos) {
                yield raw;
                continue;
            }
            const block = output.get(pos.index);
            if (block) {
                if (c.text) {
                    block.text += c.text;
                    progressed = true;
                }
                if (c.type === "block-end" && c.block) {
                    // A provider may supply text only at block end. Keep that
                    // authoritative text while leaving prior segments intact.
                    block.text = (block.text ?? "").slice(0, pos.start) + (c.block.text ?? "");
                    if (c.block.text) progressed = true;
                    continue;
                }
            }
            yield pos.index === c.index ? c : { ...c, index: pos.index };
        }
        if (!finish) return;
        for (const [key, n] of Object.entries(usage ?? {})) totals[key] = (totals[key] ?? 0) + n;
        // After a prefix, an explicit empty completion is a legitimate EOS.
        // DSH reports that successful empty stop as EMPTY_RESPONSE.
        const reason =
            (alreadyPrefilled || (attempts > 0 && [...output.values()].some((b) => b.text))) &&
            finish.reason?.failure?.code === "EMPTY_RESPONSE"
                ? { kind: "stop" }
                : finish.reason;
        const limited = reason?.kind === "max-tokens";
        const interrupted = reason?.kind === "error" && recoverable.has(reason.failure?.code ?? "");
        stalls = progressed ? 0 : stalls + 1;
        if (!tool && (limited || interrupted) && stalls <= MAX_STALLED && canResume() && !signal?.aborted) {
            attempts++;
            // Never hand the provider buffers that the next delta will mutate.
            source = resume([...output.values()].filter((b) => b.text).map((b) => ({ ...b })));
            continue;
        }
        for (const [index, block] of output) yield { type: "block-end", index, block };
        if (Object.keys(totals).length) yield { type: "usage", usage: totals };
        if (limited && tool) {
            // The host discards an incomplete attempt and re-issues the
            // tool-enabled request. Partial tool calls never reach execution.
            yield {
                type: "finish",
                reason: { kind: "error", failure: { code: "STREAM_CLOSED", message: "Output limit interrupted a tool call." } },
            };
        } else if (interrupted && !tool && [...output.values()].some((b) => b.text)) {
            yield { type: "finish", reason: { kind: "max-tokens" } };
        } else yield attempts > 0 || reason !== finish.reason ? { type: "finish", reason } : finish;
        return;
    }
}

export function retryableFailure(code?: string) {
    return recoverable.has(code ?? "");
}
