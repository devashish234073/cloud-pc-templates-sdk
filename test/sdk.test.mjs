import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Sdk } from "../sdk.mjs";
import { createMockFetch, createMockLoginMode, makeJsonResponse } from "./helpers.mjs";

let mockFetch;
afterEach(() => {
    if (mockFetch) {
        mockFetch.restore();
        mockFetch = null;
    }
});

describe("Sdk orchestration entry points", () => {
    it("extractMarkerContent unwraps [DONE:...], [ERROR:...], multiline, and plain text", () => {
        const sdk = new Sdk("ollamalocal");
        assert.equal(sdk.extractMarkerContent("[DONE:All set]"), "All set");
        assert.equal(sdk.extractMarkerContent("[DONE:line1\nline2]"), "line1\nline2");
        assert.equal(sdk.extractMarkerContent("[ERROR:Failed]"), "Failed");
        assert.equal(sdk.extractMarkerContent("plain text"), "plain text");
    });

    it("chatAgentMode pushes history, resolves default model, unwraps marker, and stores agentHistory", async () => {
        mockFetch = createMockFetch(() => {
            throw new Error("no network");
        });
        const sdk = new Sdk("ollamalocal");
        sdk.loginMode = createMockLoginMode([
            '{"action":"done","whatIsBeingDone":"Done","finalNotes":"Hi from orchestrator"}'
        ]);

        const response = await sdk.chatAgentMode("hello");
        assert.equal(response, "Hi from orchestrator");
        assert.equal(sdk.getSelectedModel(), "mock-model");

        const hist = sdk.getChatHistoryWithMetadata();
        assert.equal(hist.length, 2);
        assert.deepEqual(hist[0].role, "user");
        assert.deepEqual(hist[0].content, "hello");
        assert.deepEqual(hist[1].role, "assistant");
        assert.deepEqual(hist[1].content, "Hi from orchestrator");
        assert.deepEqual(hist[1].metadata.agentHistory, []);
    });

    it("chatAgentMode handles uncaught errors by streaming [ERROR:...] with null history", async () => {
        const sdk = new Sdk("ollamalocal");
        sdk.loginMode = {
            id: "broken",
            async getFirstModel() {
                return null;
            }
        };
        const streamed = [];
        const res = await sdk.chatAgentMode("hello", (msg, h) => streamed.push({ msg, h }));
        assert.match(res, /No model selected and no available models/);
        assert.equal(streamed.length, 1);
        assert.match(streamed[0].msg, /^\[ERROR:/);
        assert.equal(streamed[0].h, null);
    });

    it("callAgent validates agent existence and health status", async () => {
        const sdk = new Sdk("ollamalocal");
        await assert.rejects(() => sdk.callAgent("does-not-exist", "hi"), /Agent not found/);

        mockFetch = createMockFetch(() => makeJsonResponse({ status: "DOWN" }));
        const down = await sdk.callAgent("file-explorer", "list");
        assert.equal(down.retryable, true);
        assert.match(down.errorMessage, /File Explorer isn't running/);
    });

    it("callAgent tracks repeated API call frequency and blocks when frequency > 5", async () => {
        mockFetch = createMockFetch((req) => {
            if (req.url.endsWith("/health")) return makeJsonResponse({ status: "UP" });
            if (req.url.endsWith("/search?q=abc")) return makeJsonResponse({ hits: [] });
            return makeJsonResponse({}, { status: 404 });
        });

        const sdk = new Sdk("ollamalocal");
        sdk.setSelectedModel("mock-model");
        sdk.agentCallResolver = {
            async resolveAgentCall() {
                return { httpMethod: "GET", path: "/search?q=abc", body: null };
            },
            async summarizeAgentResponse() {
                return "summarized";
            },
            async buildAgentError(_p, _s, err) {
                return { errorMessage: err.message, retryable: false };
            }
        };

        const freq = new Map();
        for (let i = 0; i < 5; i++) {
            assert.equal(await sdk.callAgent("file-explorer", "search abc", [], freq), "summarized");
        }
        const blocked = await sdk.callAgent("file-explorer", "search abc", [], freq);
        assert.equal(blocked.blockedRepeatedCall, true);
        assert.equal(blocked.retryable, false);
        assert.equal(blocked.frequency, 6);
        assert.match(blocked.errorMessage, /Repeated API call blocked after 3 executions: GET \/search\?q=abc/);
    });

    it("trackApiCallFrequency ignores calls without query params or body", () => {
        const sdk = new Sdk("ollamalocal");
        const freq = new Map();
        const res = sdk.trackApiCallFrequency(freq, { httpMethod: "GET", path: "/plain", body: null });
        assert.deepEqual(res, { tracked: false });
        assert.equal(freq.size, 0);
    });

    it("useSpeficAgentsOnly filters agent registry and sets isFiltered", () => {
        const sdk = new Sdk("ollamalocal");
        assert.equal(sdk.getAllAgents().isFiltered, false);
        sdk.useSpeficAgentsOnly(["file-explorer"]);
        assert.equal(sdk.getAllAgents().isFiltered, true);
        assert.deepEqual(sdk.getAllAgents().list().map((a) => a.id), ["file-explorer"]);
    });
});
