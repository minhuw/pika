#!/usr/bin/env node
/**
 * Deterministic fake `pi --mode rpc` binary for `services/pika-node` tests.
 * Speaks LF-delimited NDJSON on stdin/stdout without calling any live LLM provider.
 */
import { writeFileSync } from "node:fs";

if (process.env.FAKE_PI_PID_FILE) {
    writeFileSync(process.env.FAKE_PI_PID_FILE, String(process.pid));
}

const args = process.argv.slice(2);
const flag = name => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
};

if (process.env.FAKE_PI_IGNORE_SIGTERM === "1") {
    process.on("SIGTERM", () => {});
}

if (process.env.FAKE_PI_FAIL_STARTUP === "1") {
    process.stderr.write("fake-pi-rpc: simulated startup failure\n");
    process.exit(1);
}

if (process.env.FAKE_PI_HANG_STARTUP === "1") {
    setInterval(() => {}, 60_000);
}

const provider = flag("--provider") ?? "fake";
const model = flag("--model");
const thinking = flag("--thinking") ?? "off";
const name = flag("--name");

const send = obj => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
};

const pendingUi = new Map();
let sleepTimer;

function handleCommand(cmd) {
    if (cmd.type === "get_state") {
        const respondGetState = () => {
            if (process.env.FAKE_PI_STARTUP_SAME_CHUNK === "1") {
                const payload = [
                    JSON.stringify({
                        id: cmd.id,
                        type: "response",
                        command: "get_state",
                        success: true,
                        data: {
                            thinkingLevel: thinking,
                            isStreaming: false,
                            sessionId: `fake-sess-${process.pid}`,
                            sessionFile: `/tmp/fake-sess-${process.pid}.jsonl`,
                            ...(name ? { sessionName: name } : {}),
                        },
                    }),
                    JSON.stringify({ type: "agent_start" }),
                    JSON.stringify({
                        type: "extension_ui_request",
                        id: "early-req-1",
                        method: "confirm",
                        title: "Early startup approval",
                        message: "Allow startup action?",
                    }),
                ].join("\n") + "\n";
                pendingUi.set("early-req-1", resp => {
                    send({
                        type: "message_end",
                        message: { role: "assistant", content: [{ type: "text", text: `early=${JSON.stringify(resp)}` }] },
                    });
                    send({ type: "agent_settled", aborted: false });
                });
                process.stdout.write(payload);
                return;
            }
            if (process.env.FAKE_PI_DIRTY_METADATA === "1") {
                send({
                    id: cmd.id,
                    type: "response",
                    command: "get_state",
                    success: true,
                    data: {
                        model: {
                            provider: "prov\n\x1b[31mider",
                            id: `mod\nel-${"x".repeat(300)}`,
                        },
                        thinkingLevel: "high\x07\x9f",
                        isStreaming: false,
                        sessionId: `sess\n-${"y".repeat(300)}`,
                        sessionFile: `/tmp/dirty\n-${process.pid}.jsonl`,
                        sessionName: `Dirty\nName\x1b[31m-${"z".repeat(200)}`,
                    },
                });
                return;
            }
            send({
                id: cmd.id,
                type: "response",
                command: "get_state",
                success: true,
                data: {
                    ...(model ? { model: { provider, id: model } } : {}),
                    thinkingLevel: thinking,
                    isStreaming: false,
                    isCompacting: false,
                    steeringMode: "one-at-a-time",
                    followUpMode: "one-at-a-time",
                    sessionId: `fake-sess-${process.pid}`,
                    sessionFile: `/tmp/fake-sess-${process.pid}.jsonl`,
                    ...(name ? { sessionName: name } : {}),
                    autoCompactionEnabled: false,
                    messageCount: 0,
                    pendingMessageCount: 0,
                },
            });
        };
        const delayMs = Number(process.env.FAKE_PI_SLOW_STARTUP_MS ?? "0");
        if (delayMs > 0) {
            setTimeout(respondGetState, delayMs);
            return;
        }
        respondGetState();
        return;
    }

    if (cmd.type === "extension_ui_response") {
        const resolver = pendingUi.get(cmd.id);
        if (resolver) {
            pendingUi.delete(cmd.id);
            resolver(cmd);
        }
        return;
    }

    if (cmd.type === "abort") {
        if (sleepTimer) {
            clearTimeout(sleepTimer);
            sleepTimer = undefined;
            send({ id: cmd.id, type: "response", command: "abort", success: true });
            send({ type: "agent_settled", aborted: true });
            return;
        }
        send({ id: cmd.id, type: "response", command: "abort", success: true });
        return;
    }

    if (cmd.type === "prompt" || cmd.type === "steer" || cmd.type === "follow_up") {
        send({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "started" } });
        void runPrompt(String(cmd.message ?? ""));
        return;
    }

    send({ id: cmd.id, type: "response", command: String(cmd.type ?? "unknown"), success: false, error: `Unknown command: ${cmd.type}` });
}

async function runPrompt(message) {
    if (message === "ENV_REPORT") {
        send({ type: "agent_start" });
        send({
            type: "message_end",
            message: {
                role: "assistant",
                provider,
                model: model ?? "fake-model",
                argv: args,
                cwd: process.cwd(),
                env: { ...process.env },
            },
        });
        send({ type: "agent_settled", aborted: false });
        return;
    }

    if (message === "U2028_TEXT") {
        send({ type: "agent_start" });
        send({
            type: "message_update",
            assistantMessageEvent: { type: "text_delta", delta: "before\u2028middle\u2029after" },
        });
        send({ type: "agent_settled", aborted: false });
        return;
    }

    if (message.startsWith("TRIGGER_CONFIRM")) {
        const reqId = message.split(/\s+/)[1] || "req-confirm-1";
        send({ type: "agent_start" });
        send({
            type: "extension_ui_request",
            id: reqId,
            method: "confirm",
            title: "Approve tool",
            message: "Allow running dangerous action?",
        });
        const resp = await new Promise(resolve => pendingUi.set(reqId, resolve));
        send({
            type: "message_end",
            message: { role: "assistant", content: [{ type: "text", text: `confirm=${JSON.stringify(resp)}` }] },
        });
        send({ type: "agent_settled", aborted: false });
        return;
    }

    if (message.startsWith("TRIGGER_SELECT")) {
        const reqId = message.split(/\s+/)[1] || "req-select-1";
        send({ type: "agent_start" });
        send({
            type: "extension_ui_request",
            id: reqId,
            method: "select",
            title: "Pick mode",
            options: ["allow", "deny"],
        });
        const resp = await new Promise(resolve => pendingUi.set(reqId, resolve));
        send({
            type: "message_end",
            message: { role: "assistant", content: [{ type: "text", text: `select=${JSON.stringify(resp)}` }] },
        });
        send({ type: "agent_settled", aborted: false });
        return;
    }

    if (message.startsWith("TRIGGER_INPUT")) {
        const reqId = message.split(/\s+/)[1] || "req-input-1";
        send({ type: "agent_start" });
        send({
            type: "extension_ui_request",
            id: reqId,
            method: "input",
            title: "Enter value",
            placeholder: "value",
        });
        const resp = await new Promise(resolve => pendingUi.set(reqId, resolve));
        send({
            type: "message_end",
            message: { role: "assistant", content: [{ type: "text", text: `input=${JSON.stringify(resp)}` }] },
        });
        send({ type: "agent_settled", aborted: false });
        return;
    }

    if (message.startsWith("TRIGGER_EDITOR")) {
        const reqId = message.split(/\s+/)[1] || "req-editor-1";
        send({ type: "agent_start" });
        send({
            type: "extension_ui_request",
            id: reqId,
            method: "editor",
            title: "Edit text",
            prefill: "initial",
        });
        const resp = await new Promise(resolve => pendingUi.set(reqId, resolve));
        send({
            type: "message_end",
            message: { role: "assistant", content: [{ type: "text", text: `editor=${JSON.stringify(resp)}` }] },
        });
        send({ type: "agent_settled", aborted: false });
        return;
    }

    if (message === "TRIGGER_NOTIFY") {
        send({ type: "agent_start" });
        send({ type: "extension_ui_request", id: "notify-1", method: "notify", message: "FYI", notifyType: "info" });
        send({ type: "extension_ui_request", id: "status-1", method: "setStatus", statusKey: "ext", statusText: "working" });
        send({ type: "extension_ui_request", id: "widget-1", method: "setWidget", widgetKey: "w", widgetLines: ["line1"] });
        send({ type: "extension_ui_request", id: "title-1", method: "setTitle", title: "My Title" });
        send({ type: "extension_ui_request", id: "editor-1", method: "set_editor_text", text: "draft" });
        send({ type: "turn_end", message: { role: "assistant" }, toolResults: [] });
        send({ type: "agent_settled", aborted: false });
        return;
    }

    if (message.startsWith("FLOOD_EVENTS")) {
        const parts = message.split(/\s+/);
        const count = Number(parts[1] ?? "550");
        const size = Number(parts[2] ?? "32");
        const payload = "x".repeat(size);
        send({ type: "agent_start" });
        for (let i = 0; i < count; i++) {
            send({ type: "message_update", seqIndex: i, payload });
        }
        send({ type: "agent_settled", aborted: false });
        return;
    }

    if (message === "BIG_EVENT") {
        send({ type: "agent_start" });
        send({
            type: "tool_execution_end",
            toolCallId: "tc-1",
            toolName: "read",
            result: { content: [{ type: "text", text: "A".repeat(1_500_000) }] },
            isError: false,
        });
        send({
            type: "agent_end",
            messages: [{ role: "assistant", content: "B".repeat(1_500_000) }],
            willRetry: false,
        });
        send({ type: "agent_settled", aborted: false });
        return;
    }

    if (message === "RETRY_THEN_SETTLE") {
        send({ type: "agent_start" });
        send({ type: "agent_end", messages: [], willRetry: true });
        await new Promise(resolve => setTimeout(resolve, 40));
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "retried" } });
        send({ type: "agent_end", messages: [], willRetry: false });
        send({ type: "agent_settled", aborted: false });
        return;
    }

    if (message === "IGNORE_SIGTERM") {
        process.on("SIGTERM", () => {});
        send({ type: "agent_start" });
        send({ type: "agent_settled", aborted: false });
        return;
    }

    if (message === "CRASH_NOW") {
        send({ type: "agent_start" });
        process.exit(2);
    }

    if (message.startsWith("MANY_CONFIRM")) {
        const count = Number(message.split(/\s+/)[1] ?? "130");
        send({ type: "agent_start" });
        const waiters = [];
        for (let i = 0; i < count; i++) {
            const reqId = `mc-${i}`;
            waiters.push(new Promise(resolve => pendingUi.set(reqId, resolve)));
            send({
                type: "extension_ui_request",
                id: reqId,
                method: "confirm",
                title: `Confirm #${i}`,
                message: `Approve step ${i}?`,
            });
        }
        await Promise.all(waiters);
        send({ type: "agent_settled", aborted: false });
        return;
    }

    if (message.startsWith("HUGE_EDITORS")) {
        const parts = message.split(/\s+/);
        const count = Number(parts[1] ?? "5");
        const size = Number(parts[2] ?? String(256 * 1024));
        const prefill = "E".repeat(size);
        send({ type: "agent_start" });
        const waiters = [];
        for (let i = 0; i < count; i++) {
            const reqId = `he-${i}`;
            waiters.push(new Promise(resolve => pendingUi.set(reqId, resolve)));
            send({
                type: "extension_ui_request",
                id: reqId,
                method: "editor",
                title: `Editor #${i}`,
                prefill,
            });
        }
        await Promise.all(waiters);
        send({ type: "agent_settled", aborted: false });
        return;
    }

    if (message.startsWith("HUGE_SELECT")) {
        const parts = message.split(/\s+/);
        const count = Number(parts[1] ?? "300");
        const size = Number(parts[2] ?? String(4 * 1024));
        const options = Array.from({ length: count }, (_, i) => `opt-${i}-${"S".repeat(Math.max(0, size - 16))}`);
        send({ type: "agent_start" });
        send({
            type: "extension_ui_request",
            id: "hs-1",
            method: "select",
            title: "Huge select",
            options,
        });
        const resp = await new Promise(resolve => pendingUi.set("hs-1", resolve));
        send({
            type: "message_end",
            message: { role: "assistant", content: [{ type: "text", text: `select-ok=${Boolean(resp.value)}` }] },
        });
        send({ type: "agent_settled", aborted: false });
        return;
    }

    if (message === "OVERSIZED_LINE_SAME_CHUNK") {
        send({ type: "agent_start" });
        const oversized = "A".repeat(33 * 1024 * 1024);
        process.stdout.write(`${oversized}\n${JSON.stringify({ type: "agent_settled", aborted: false })}\n`);
        return;
    }

    if (message === "OVERSIZED_LINE_MULTI_CHUNK") {
        send({ type: "agent_start" });
        process.stdout.write("A".repeat(33 * 1024 * 1024));
        await new Promise(resolve => setTimeout(resolve, 20));
        process.stdout.write("B".repeat(1024));
        await new Promise(resolve => setTimeout(resolve, 20));
        process.stdout.write(`${"C".repeat(1024)}\n${JSON.stringify({ type: "agent_settled", aborted: false })}\n`);
        return;
    }

    if (message === "DIRTY_EVENTS") {
        send({ type: "agent_start" });
        send({ type: "" });
        send({ type: "   \n\t  " });
        send({ type: `dirty\ntype\x1b[31m-${"q".repeat(200)}` });
        send({ type: "session_info_changed", name: `renamed\n\x07-${"r".repeat(200)}` });
        send({ type: "thinking_level_changed", level: "xhigh\n\x1b[31m" });
        send({
            type: "message_end",
            message: {
                role: "assistant",
                provider: "dirty\nprov\x1b[31m",
                model: `dirty\nmod-${"m".repeat(300)}`,
            },
        });
        send({ type: "agent_settled", aborted: false });
        return;
    }

    if (message === "SLEEP") {
        send({ type: "agent_start" });
        sleepTimer = setTimeout(() => {
            sleepTimer = undefined;
            send({ type: "agent_settled", aborted: false });
        }, 30_000);
        return;
    }

    send({ type: "agent_start" });
    send({ type: "message_start", message: { role: "assistant" } });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `echo:${message}` } });
    send({ type: "message_end", message: { role: "assistant", provider, model: model ?? "fake-model", content: [{ type: "text", text: `echo:${message}` }] } });
    send({ type: "turn_end", message: { role: "assistant" }, toolResults: [] });
    send({ type: "agent_end", messages: [], willRetry: false });
    send({ type: "agent_settled", aborted: false });
}

let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
    const parts = (pending + chunk).split("\n");
    pending = parts.pop() ?? "";
    for (const line of parts) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
            handleCommand(JSON.parse(trimmed));
        } catch (error) {
            send({ type: "response", command: "parse", success: false, error: error.message });
        }
    }
});
