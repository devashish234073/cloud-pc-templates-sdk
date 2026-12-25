import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Orchestrator } from "../orchestrator.mjs";
import { createMockFetch, createMockLoginMode, makeJsonResponse, makeTextResponse } from "./helpers.mjs";

let mockFetch;
afterEach(() => {
    if (mockFetch) {
        mockFetch.restore();
        mockFetch = null;
    }
});

function makeSdkStub({
    agents = [{ id: "file-explorer", name: "File Explorer", description: "Explore files" }],
    isFiltered = false,
    callAgentFn = null,
    vectorSuggestions = ["endpoint doc"],
    host = "http://localhost"
} = {}) {
    return {
        host,
        selectedModel: "mock-model",
        getSelectedModel() {
            return this.selectedModel;
        },
        getAllAgents() {
            return {
                isFiltered,
                list: () => agents
            };
        },
        async getVectorDbApiDocSuggestion() {
            if (vectorSuggestions instanceof Error) throw vectorSuggestions;
            return vectorSuggestions;
        },
        async callAgent(agentId, taskPrompt, history, apiCallFrequency) {
            if (!callAgentFn) throw new Error("unexpected callAgent");
            return callAgentFn(agentId, taskPrompt, history, apiCallFrequency);
        }
    };
}

function mockMcpDown() {
    return createMockFetch(() => {
        throw new Error("MCP down");
    });
}

function mockMcpServer({
    agents = [
        {
            id: "sql-connector",
            name: "SQL MCP",
            description: "Run MySQL",
            enabled: true,
            tools: [
                {
                    name: "mysql_query",
                    description: "Run SQL",
                    inputSchema: {
                        type: "object",
                        required: ["query"],
                        properties: { query: { type: "string" } }
                    }
                }
            ]
        }
    ],
    toolHandler = () => ({ content: [{ type: "text", text: '{"rows":[{"n":1}]}' }] })
} = {}) {
    let deleteCalled = false;
    const toolCalls = [];

    const mock = createMockFetch((req) => {
        if (req.url === "http://localhost:3029/health") {
            return makeJsonResponse({ status: "UP", mcp: true });
        }
        if (req.url === "http://localhost:3029/mcp/agents") {
            return makeJsonResponse({ agents });
        }
        if (req.url === "http://localhost:3029/mcp" && req.method === "DELETE") {
            deleteCalled = true;
            return makeTextResponse("", { status: 204 });
        }
        if (req.url === "http://localhost:3029/mcp" && req.method === "POST") {
            const rpc = JSON.parse(req.body);
            if (rpc.method === "initialize") {
                return makeJsonResponse(
                    { jsonrpc: "2.0", id: rpc.id, result: {} },
                    { headers: { "mcp-session-id": "orch-sess-1" } }
                );
            }
            if (rpc.method === "notifications/initialized") {
                return makeTextResponse("", { status: 202 });
            }
            if (rpc.method === "tools/call") {
                toolCalls.push(rpc.params);
                return makeJsonResponse({
                    jsonrpc: "2.0",
                    id: rpc.id,
                    result: toolHandler(rpc.params, toolCalls.length)
                });
            }
        }
        return makeTextResponse("unexpected", { status: 500 });
    });

    return {
        mock,
        toolCalls,
        get deleteCalled() {
            return deleteCalled;
        }
    };
}

describe("Orchestrator helpers", () => {
    it("formatConversationHistory excludes current last request and non user/assistant roles", () => {
        const orch = new Orchestrator(makeSdkStub(), createMockLoginMode());
        assert.equal(orch.formatConversationHistory([{ role: "user", content: "only" }]), "(none)");

        const formatted = orch.formatConversationHistory([
            { role: "system", content: "sys" },
            { role: "user", content: "hi" },
            { role: "assistant", content: "hello" },
            { role: "user", content: "current request" }
        ]);
        assert.equal(formatted, "USER: hi\nASSISTANT: hello");
    });

    it("formatStepsForPrompt renders newest-first within budget and truncates head/tail", () => {
        const orch = new Orchestrator(makeSdkStub(), createMockLoginMode());
        assert.equal(orch.formatStepsForPrompt([]), "(none yet)");

        const big = "HEAD_" + "m".repeat(5000) + "_TAIL";
        const rendered = orch.formatStepsForPrompt(
            [
                { ok: true, source: "mcp", agentId: "sql-connector", toolName: "mysql_query", toolArgs: { query: "SELECT 1" }, durationMs: 12, rawResult: big },
                { ok: false, source: "rest", agentId: "file-explorer", taskPrompt: "read", errorMessage: "missing file" }
            ],
            { totalBudget: 2000, stepCap: 1000, recentStepCap: 1500 }
        );
        assert.match(rendered, /Step 1 \[OK\]:.*"source":"mcp"/);
        assert.match(rendered, /\[truncated \d+ chars — middle omitted\]/);
        assert.match(rendered, /Step 2 \[FAILED\]:.*"agentId":"file-explorer"/);
        assert.match(rendered, /Error: missing file/);
    });

    it("parseDecision handles JSON actions, wrapped markers, bare markers with nested brackets, and errors", () => {
        const orch = new Orchestrator(makeSdkStub(), createMockLoginMode());
        assert.equal(orch.parseDecision("   "), null);

        assert.deepEqual(
            orch.parseDecision('{"action":"done","whatIsBeingDone":"Finished","finalNotes":"Summary"}'),
            { kind: "done", whatIsBeingDone: "Finished", content: "Summary" }
        );

        assert.deepEqual(
            orch.parseDecision('{"action":"error","whatIsBeingDone":"[ERROR:no permission]"}'),
            { kind: "error", whatIsBeingDone: "[ERROR:no permission]", content: "no permission" }
        );

        // Bare marker with nested brackets inside non-JSON text
        const bare = orch.parseDecision("Result follows [DONE:Items: [a, b]] trailing");
        assert.deepEqual(bare, {
            kind: "done",
            whatIsBeingDone: "[DONE:Items: [a, b]]",
            content: "Items: [a, b]"
        });

        assert.deepEqual(
            orch.parseDecision('{"action":"mcp","whatIsBeingDone":"Querying","agentId":"sql-connector","source":"mcp","toolName":"mysql_query","toolArgs":{"query":"SELECT 1"},"taskPrompt":"run query"}'),
            {
                kind: "call",
                action: "mcp",
                whatIsBeingDone: "Querying",
                agentId: "sql-connector",
                source: "mcp",
                toolName: "mysql_query",
                toolArgs: { query: "SELECT 1" },
                taskPrompt: "run query"
            }
        );

        assert.equal(orch.parseDecision("totally invalid prose"), null);
    });
});

describe("Orchestrator.orchestrate flows", () => {
    it("returns direct [DONE:...] without synthesis when 0 steps were executed", async () => {
        mockFetch = mockMcpDown();
        const loginMode = createMockLoginMode([
            '{"action":"done","whatIsBeingDone":"Answering directly","finalNotes":"Hello there!"}'
        ]);
        const orch = new Orchestrator(makeSdkStub(), loginMode);
        const streamed = [];

        const out = await orch.orchestrate("say hi", [{ role: "user", content: "say hi" }], (s, h) => streamed.push({ s, h }));
        assert.equal(out.msg, "[DONE:Hello there!]");
        assert.deepEqual(out.history, []);
        assert.equal(loginMode.inferCalls.length, 1); // no synthesis call
        assert.deepEqual(streamed, [{ s: "[DONE:Hello there!]", h: [] }]);
    });

    it("executes REST flow with vector DB context and runs final synthesis", async () => {
        mockFetch = mockMcpDown();
        const loginMode = createMockLoginMode([
            '{"action":"rest","whatIsBeingDone":"Searching files","agentId":"file-explorer","taskPrompt":"List JS files"}',
            '{"action":"done","whatIsBeingDone":"Completed","finalNotes":"Found files"}',
            "Here are the JS files: index.js"
        ]);
        const sdk = makeSdkStub({
            callAgentFn: async (agentId, taskPrompt) => {
                assert.equal(agentId, "file-explorer");
                assert.equal(taskPrompt, "List JS files");
                return "index.js";
            }
        });
        const orch = new Orchestrator(sdk, loginMode);
        const streamed = [];

        const out = await orch.orchestrate("list js files", [{ role: "user", content: "list js files" }], (s) => streamed.push(s));
        assert.equal(out.msg, "[DONE:Here are the JS files: index.js]");
        assert.equal(out.history.length, 1);
        assert.equal(out.history[0].result, "index.js");
        assert.deepEqual(streamed, [
            "Searching files",
            "Preparing final response...",
            "[DONE:Here are the JS files: index.js]"
        ]);
        // REST system prompt includes vector context
        assert.match(loginMode.inferCalls[0].messages[0].content, /RELEVANT CONTEXT:\nendpoint doc/);
    });

    it("recovers from invalid JSON via 1 self-repair attempt", async () => {
        mockFetch = mockMcpDown();
        const loginMode = createMockLoginMode([
            "not valid json",
            '{"action":"done","whatIsBeingDone":"Recovered","finalNotes":"Fixed"}'
        ]);
        const orch = new Orchestrator(makeSdkStub({ vectorSuggestions: new Error("vdb down") }), loginMode);

        const out = await orch.orchestrate("test", [{ role: "user", content: "test" }]);
        assert.equal(out.msg, "[DONE:Fixed]");
        assert.equal(loginMode.inferCalls.length, 2);
        assert.match(loginMode.inferCalls[1].messages[1].content, /Response was empty or not a valid JSON object\./);
    });

    it("emits [ERROR:...] when invalid decisions exhaust repair attempts", async () => {
        mockFetch = mockMcpDown();
        const loginMode = createMockLoginMode([
            "bad 1",
            '{"action":"rest","whatIsBeingDone":"missing agentId"}',
            "Friendly error summary"
        ]);
        const orch = new Orchestrator(makeSdkStub(), loginMode);

        const out = await orch.orchestrate("test", [{ role: "user", content: "test" }]);
        assert.equal(out.msg, "[ERROR:Friendly error summary]");
    });

    it("executes MCP flow end-to-end, skips vector DB, skips intermediate LLM summary, and closes session", async () => {
        const mcp = mockMcpServer();
        mockFetch = mcp.mock;

        const loginMode = createMockLoginMode([
            '{"action":"mcp","whatIsBeingDone":"Running SQL","agentId":"sql-connector","source":"mcp","toolName":"mysql_query","toolArgs":{"query":"SELECT 1"},"taskPrompt":"check db"}',
            '{"action":"done","whatIsBeingDone":"Done","finalNotes":"All good"}',
            "[DONE:Row returned: n=1]" // intentional wrapper to verify stripping
        ]);

        let vectorCalled = false;
        const sdk = makeSdkStub({
            agents: [{ id: "mysql connector", name: "MySQL REST", description: "sql" }],
            callAgentFn: () => {
                throw new Error("should not call REST");
            }
        });
        sdk.getVectorDbApiDocSuggestion = async () => {
            vectorCalled = true;
            return ["should not happen"];
        };

        const orch = new Orchestrator(sdk, loginMode);
        const out = await orch.orchestrate("run select 1", [{ role: "user", content: "run select 1" }]);

        assert.equal(vectorCalled, false);
        assert.equal(mcp.toolCalls.length, 1);
        assert.equal(mcp.deleteCalled, true);
        assert.equal(out.msg, "[DONE:Row returned: n=1]");
        assert.equal(out.history[0].source, "mcp");
        assert.equal(out.history[0].toolName, "mysql_query");
        assert.match(out.history[0].result, /"n": 1/);
        assert.match(loginMode.inferCalls[0].messages[0].content, /MCP TOOL RULES:/);
    });

    it("blocks invalid MCP toolArgs client-side without calling MCP server", async () => {
        const mcp = mockMcpServer();
        mockFetch = mcp.mock;
        const loginMode = createMockLoginMode([
            '{"action":"mcp","whatIsBeingDone":"Bad args","agentId":"sql-connector","source":"mcp","toolName":"mysql_query","toolArgs":{}}',
            '{"action":"done","whatIsBeingDone":"Done","finalNotes":"Could not run"}',
            "Missing required parameter."
        ]);
        const orch = new Orchestrator(makeSdkStub({ agents: [] }), loginMode);
        const out = await orch.orchestrate("bad call", [{ role: "user", content: "bad call" }]);

        assert.equal(mcp.toolCalls.length, 0);
        assert.match(out.history[0].error, /Invalid arguments for tool "mysql_query".*Expected signature:/);
        // No session was ever opened because validation stopped the call client-side
        assert.equal(mcp.deleteCalled, false);
    });

    it("enforces MCP duplicate call guard (3) and duplicate failing call guard (2)", async () => {
        const mcp = mockMcpServer({
            toolHandler: (params) => {
                if (params.arguments.query === "FAIL") {
                    return { isError: true, content: [{ type: "text", text: '{"error":"boom"}' }] };
                }
                return { content: [{ type: "text", text: '{"ok":true}' }] };
            }
        });
        mockFetch = mcp.mock;

        const sameOk = '{"action":"mcp","whatIsBeingDone":"ok","agentId":"sql-connector","source":"mcp","toolName":"mysql_query","toolArgs":{"query":"OK"}}';
        const sameFail = '{"action":"mcp","whatIsBeingDone":"fail","agentId":"sql-connector","source":"mcp","toolName":"mysql_query","toolArgs":{"query":"FAIL"}}';

        const loginMode = createMockLoginMode([
            sameOk, sameOk, sameOk, sameOk, // 4th should be blocked
            sameFail, sameFail, sameFail,   // 3rd should be blocked
            '{"action":"done","whatIsBeingDone":"done"}',
            "Summary"
        ]);
        const orch = new Orchestrator(makeSdkStub({ agents: [] }), loginMode);
        const out = await orch.orchestrate("loop guards", [{ role: "user", content: "loop guards" }]);

        assert.equal(mcp.toolCalls.length, 5); // 3 ok + 2 fail actually executed
        assert.match(out.history[3].error, /Blocked repeated identical MCP call "mysql_query"/);
        assert.match(out.history[6].error, /Blocked repeated failing MCP call "mysql_query"/);
    });

    it("stops after MAX_CONSECUTIVE_FAILURES (4) and returns [ERROR:...]", async () => {
        mockFetch = mockMcpDown();
        const call = '{"action":"rest","whatIsBeingDone":"Trying","agentId":"file-explorer","taskPrompt":"fail"}';
        const loginMode = createMockLoginMode([call, call, call, call, "Stopped after 4 failures."]);
        const sdk = makeSdkStub({
            callAgentFn: async () => ({ errorMessage: "boom", retryable: true })
        });
        const orch = new Orchestrator(sdk, loginMode);
        const out = await orch.orchestrate("keep failing", [{ role: "user", content: "keep failing" }]);

        assert.equal(out.msg, "[ERROR:Stopped after 4 failures.]");
        assert.equal(out.history.length, 4);
    });

    it("stops after MAX_STEPS (20) without completing", async () => {
        mockFetch = mockMcpDown();
        const calls = Array.from({ length: 20 }, (_, i) =>
            JSON.stringify({ action: "rest", whatIsBeingDone: `Step ${i}`, agentId: "file-explorer", taskPrompt: `t${i}` })
        );
        calls.push("Max steps exceeded.");
        const loginMode = createMockLoginMode(calls);
        const sdk = makeSdkStub({ callAgentFn: async () => "ok" });
        const orch = new Orchestrator(sdk, loginMode);
        const out = await orch.orchestrate("endless", [{ role: "user", content: "endless" }]);

        assert.equal(out.msg, "[ERROR:Max steps exceeded.]");
        assert.equal(out.history.length, 20);
    });

    it("buildFinalResponse and buildErrorMarker fall back gracefully when LLM fails", async () => {
        const loginMode = createMockLoginMode([new Error("llm down"), new Error("llm down")]);
        const orch = new Orchestrator(makeSdkStub(), loginMode);

        const doneMsg = await orch.buildFinalResponse(
            "req",
            [{ role: "user", content: "req" }],
            [{ ok: true, source: "rest", agentId: "a", rawResult: "RAW" }],
            ""
        );
        assert.equal(doneMsg, "[DONE:RAW]");

        const errMsg = await orch.buildErrorMarker(
            "bad things",
            [{ ok: true, source: "rest", agentId: "a", taskPrompt: "step1" }],
            "req"
        );
        assert.match(errMsg, /^\[ERROR:bad things \| Completed before failure:/);
    });

    it("honors useSpeficAgentsOnly filtering when building MCP catalog", async () => {
        const mcp = mockMcpServer();
        mockFetch = mcp.mock;
        // Filtered to REST agent with NO MCP counterpart -> activeMcp becomes false, falls back to REST prompt
        const loginMode = createMockLoginMode([
            '{"action":"done","whatIsBeingDone":"Done","finalNotes":"REST only"}'
        ]);
        const sdk = makeSdkStub({
            agents: [{ id: "tools-explorer", name: "Tools", description: "tools" }],
            isFiltered: true
        });
        const orch = new Orchestrator(sdk, loginMode);
        const out = await orch.orchestrate("check tools", [{ role: "user", content: "check tools" }]);

        assert.equal(out.msg, "[DONE:REST only]");
        assert.match(loginMode.inferCalls[0].messages[0].content, /RELEVANT CONTEXT:/);
        assert.doesNotMatch(loginMode.inferCalls[0].messages[0].content, /MCP TOOL RULES:/);
    });
});
