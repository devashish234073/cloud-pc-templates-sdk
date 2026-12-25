import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AgentCallResolver } from "../agentCallResolver.mjs";
import { createMockLoginMode } from "./helpers.mjs";

function makeSdk({ vectorSuggestions = [], systemOneAnswer = null, systemOneError = null } = {}) {
    return {
        selectedModel: "test-model",
        getSelectedModel() {
            return this.selectedModel;
        },
        async getVectorDbApiDocSuggestion() {
            if (vectorSuggestions instanceof Error) throw vectorSuggestions;
            return vectorSuggestions;
        },
        getSystemOne() {
            return {
                async inferUsingTopPrioritySystemOneModel(state, questions) {
                    if (systemOneError) throw systemOneError;
                    if (typeof systemOneAnswer === "function") return systemOneAnswer(state, questions);
                    return systemOneAnswer;
                }
            };
        }
    };
}

function makeAgent(id = "file-explorer", apiDoc = "FULL API DOC") {
    return {
        getId: () => id,
        apiDocCalls: 0,
        async getApiDoc() {
            this.apiDocCalls++;
            return apiDoc;
        }
    };
}

describe("AgentCallResolver", () => {
    it("resolves via vector DB context on Attempt 1 when relevant", async () => {
        const loginMode = createMockLoginMode(['{"httpMethod":"GET","path":"/files?ext=js","body":null}']);
        const sdk = makeSdk({
            vectorSuggestions: ["GET /files?ext=js"],
            systemOneAnswer: { relevant: { type: "choice", choice: "yes" } }
        });
        const agent = makeAgent();
        const resolver = new AgentCallResolver(sdk, loginMode);

        const resolved = await resolver.resolveAgentCall(agent, "find js files", [
            { agentId: "git-explorer", taskPrompt: "list repos", result: "repo-a" }
        ]);
        assert.deepEqual(resolved, { httpMethod: "GET", path: "/files?ext=js", body: null });
        assert.equal(agent.apiDocCalls, 0);
        // Prior orchestration history should be included as user message
        assert.equal(loginMode.inferCalls[0].messages.some((m) => m.content.includes("Prior orchestration step:")), true);
    });

    it("skips irrelevant vector context and falls back to full API doc", async () => {
        const loginMode = createMockLoginMode(['{"httpMethod":"POST","path":"/search","body":{"q":"x"}}']);
        const sdk = makeSdk({
            vectorSuggestions: ["UNRELATED DOC"],
            systemOneAnswer: { relevant: { type: "choice", choice: "no" } }
        });
        const agent = makeAgent();
        const resolver = new AgentCallResolver(sdk, loginMode);

        const resolved = await resolver.resolveAgentCall(agent, "search x");
        assert.deepEqual(resolved, { httpMethod: "POST", path: "/search", body: { q: "x" } });
        assert.equal(agent.apiDocCalls, 1);
        assert.equal(loginMode.inferCalls.length, 1);
        assert.match(loginMode.inferCalls[0].messages.at(-1).content, /FULL API DOC/);
    });

    it("falls back to full API doc when Attempt 1 returns warning", async () => {
        const loginMode = createMockLoginMode([
            '{"warning":"missing endpoint"}',
            '{"httpMethod":"GET","path":"/status","body":null}'
        ]);
        const sdk = makeSdk({
            vectorSuggestions: ["PARTIAL DOC"],
            systemOneAnswer: null // unavailable -> fails open to true
        });
        const agent = makeAgent();
        const resolver = new AgentCallResolver(sdk, loginMode);

        const resolved = await resolver.resolveAgentCall(agent, "check status");
        assert.deepEqual(resolved, { httpMethod: "GET", path: "/status", body: null });
        assert.equal(agent.apiDocCalls, 1);
        assert.equal(loginMode.inferCalls.length, 2);
    });

    it("throws when even full API doc cannot resolve a call", async () => {
        const loginMode = createMockLoginMode(['{"warning":"still missing"}']);
        const sdk = makeSdk({ vectorSuggestions: new Error("vector db down") });
        const agent = makeAgent();
        const resolver = new AgentCallResolver(sdk, loginMode);

        await assert.rejects(
            () => resolver.resolveAgentCall(agent, "do impossible"),
            /Unable to resolve API call for agent file-explorer even with full api doc: still missing/
        );
    });

    it("isContextRelevant fails open to true when SystemOne throws", async () => {
        const sdk = makeSdk({ systemOneError: new Error("timeout") });
        const resolver = new AgentCallResolver(sdk, createMockLoginMode());
        assert.equal(await resolver.isContextRelevant(makeAgent(), "req", "doc"), true);
    });

    it("buildAgentError returns validated LLM JSON and falls back on invalid output", async () => {
        const loginMode = createMockLoginMode([
            '{"errorMessage":"Not found","retryable":false}',
            "not json at all"
        ]);
        const resolver = new AgentCallResolver(makeSdk(), loginMode);

        const parsed = await resolver.buildAgentError("p", { httpMethod: "GET", path: "/x" }, new Error("404"));
        assert.deepEqual(parsed, { errorMessage: "Not found", retryable: false });

        const fallback = await resolver.buildAgentError("p", null, new Error("boom"));
        assert.deepEqual(fallback, { errorMessage: "boom", retryable: false });
    });

    it("summarizeAgentResponse sends call + raw response and returns model text", async () => {
        const loginMode = createMockLoginMode(["Found 2 files: a.js and b.js"]);
        const resolver = new AgentCallResolver(makeSdk(), loginMode);

        const text = await resolver.summarizeAgentResponse("list files", { httpMethod: "GET", path: "/files" }, ["a.js", "b.js"]);
        assert.equal(text, "Found 2 files: a.js and b.js");
        assert.match(loginMode.inferCalls[0].messages[0].content, /"a.js","b.js"/);
        assert.equal(loginMode.inferCalls[0].messages[1].content, "list files");
    });
});
