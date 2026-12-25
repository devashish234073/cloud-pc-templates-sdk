import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
    McpOrchestratorClient,
    REST_TO_MCP_ID,
    tryParseJson,
    stableArgsString,
    formatToolSignature,
    detectToolFailure,
    formatResultForHistory,
    validateToolArgs
} from "../mcpOrchestratorClient.mjs";
import { createMockFetch, makeJsonResponse, makeSseResponse, makeTextResponse } from "./helpers.mjs";

let mockFetch;
afterEach(() => {
    if (mockFetch) {
        mockFetch.restore();
        mockFetch = null;
    }
});

const sampleMcpAgents = [
    {
        id: "git-explorer",
        name: "Git Explorer MCP",
        description: "Git operations",
        enabled: true,
        tools: [
            {
                name: "git_read_files",
                description: "Read files from repo",
                inputSchema: {
                    type: "object",
                    required: ["repo", "paths"],
                    additionalProperties: false,
                    properties: {
                        repo: { type: "string", minLength: 1, description: "Repository name" },
                        paths: { type: "array", items: { type: "string" } },
                        mode: { type: "string", enum: ["full", "head"] }
                    }
                }
            }
        ]
    },
    {
        id: "sql-connector",
        name: "SQL MCP",
        description: "Run MySQL queries",
        enabled: true,
        tools: [
            {
                name: "mysql_query",
                description: "Execute SQL",
                inputSchema: {
                    type: "object",
                    required: ["query"],
                    properties: {
                        query: { type: "string" }
                    }
                }
            }
        ]
    },
    {
        id: "disabled-agent",
        name: "Disabled",
        description: "Should be filtered",
        enabled: false,
        tools: []
    }
];

describe("mcpOrchestratorClient helpers", () => {
    it("tryParseJson parses JSON-like values and preserves plain strings", () => {
        assert.deepEqual(tryParseJson('{"a":1}'), { a: 1 });
        assert.deepEqual(tryParseJson("[1,2]"), [1, 2]);
        assert.equal(tryParseJson("true"), true);
        assert.equal(tryParseJson("null"), null);
        assert.equal(tryParseJson("42.5"), 42.5);
        assert.equal(tryParseJson("hello world"), "hello world");
        assert.equal(tryParseJson("   "), "");
        assert.equal(tryParseJson("{not valid json}"), "{not valid json}");
    });

    it("stableArgsString sorts nested keys and removes undefined", () => {
        const a = stableArgsString({ b: 2, a: { z: 1, y: undefined, x: 3 } });
        const b = stableArgsString({ a: { x: 3, z: 1 }, b: 2, c: undefined });
        assert.equal(a, b);
        assert.equal(a, '{"a":{"x":3,"z":1},"b":2}');
    });

    it("formatToolSignature includes required markers, enums, nested types, and descriptions", () => {
        const sig = formatToolSignature({
            name: "create_item",
            description: "Creates an item",
            inputSchema: {
                required: ["name"],
                properties: {
                    name: { type: "string", description: "Item name" },
                    mode: { enum: ["fast", "safe"] },
                    tags: { type: "array", items: { type: "string" } },
                    meta: { type: "object", required: ["id"], properties: { id: { type: "integer" } } }
                }
            }
        });
        assert.equal(
            sig,
            'create_item(name*:string "Item name", mode?:"fast"|"safe", tags?:string[], meta?:{id*:integer}) — Creates an item'
        );
    });

    it("detectToolFailure detects RPC and payload errors accurately", () => {
        assert.equal(detectToolFailure({ ok: true, rows: [] }), null);
        assert.equal(detectToolFailure("plain output"), null);
        assert.equal(detectToolFailure("rpc boom", true), "rpc boom");
        assert.match(detectToolFailure({ error: "bad query", hint: "check table" }), /bad query \| Hint: check table/);
        assert.match(
            detectToolFailure({
                buildSuccess: false,
                errorSummary: ["err1", "err2"],
                details: "compile failed",
                stderr: "exit 1"
            }),
            /Errors: err1 \| err2 \| Details: compile failed \| stderr: exit 1/
        );
        assert.equal(detectToolFailure({ success: false }), "Tool reported failure");
    });

    it("formatResultForHistory formats null, strings, pretty JSON, and truncates with closed fence", () => {
        assert.equal(formatResultForHistory(null), "(no output)");
        assert.equal(formatResultForHistory("raw text"), "raw text");
        assert.equal(formatResultForHistory({ a: 1 }), '```json\n{\n  "a": 1\n}\n```');
        const big = formatResultForHistory({ data: "x".repeat(200) }, 60);
        assert.match(big, /\.\.\.\[truncated \d+ chars\]\n```$/);
    });

    it("validateToolArgs checks required, additionalProperties, enum, types, minLength, and array items", () => {
        const tool = sampleMcpAgents[0].tools[0];

        assert.equal(validateToolArgs(tool, { repo: "demo", paths: ["a.js"], mode: "full", extraUndef: undefined }).valid, true);
        assert.deepEqual(validateToolArgs(tool, { repo: "demo", paths: ["a.js"], extraUndef: undefined }).args, {
            repo: "demo",
            paths: ["a.js"]
        });

        assert.equal(validateToolArgs(tool, "bad").valid, false);
        assert.match(validateToolArgs(tool, { paths: [] }).errors.join(" "), /Missing required parameter "repo"/);
        assert.match(validateToolArgs(tool, { repo: "", paths: [] }).errors.join(" "), /length >= 1/);
        assert.match(validateToolArgs(tool, { repo: "r", paths: [123] }).errors.join(" "), /paths\[0\].*string/);
        assert.match(validateToolArgs(tool, { repo: "r", paths: [], mode: "slow" }).errors.join(" "), /Invalid value for "mode"/);
        assert.match(validateToolArgs(tool, { repo: "r", paths: [], bogus: 1 }).errors.join(" "), /Unexpected parameter "bogus"/);
    });
});

describe("McpOrchestratorClient catalog and routing", () => {
    it("deduplicates REST agents with enabled MCP counterparts and respects isFiltered", () => {
        const client = new McpOrchestratorClient("http://localhost");
        client.mcpAgents = sampleMcpAgents.filter((a) => a.enabled !== false);

        const restAgents = [
            { id: "git-explorer", name: "Git REST", description: "git" },
            { id: "mysql connector", name: "MySQL REST", description: "sql" },
            { id: "tools-explorer", name: "Tools REST", description: "tools" }
        ];

        const full = client.buildCatalog(restAgents, { isFiltered: false });
        assert.deepEqual(
            full.map((a) => ({ id: a.id, source: a.source })),
            [
                { id: "git-explorer", source: "mcp" },
                { id: "sql-connector", source: "mcp" },
                { id: "tools-explorer", source: "rest" }
            ]
        );

        const filtered = client.buildCatalog([{ id: "mysql connector", name: "MySQL REST", description: "sql" }], { isFiltered: true });
        assert.deepEqual(
            filtered.map((a) => ({ id: a.id, source: a.source })),
            [{ id: "sql-connector", source: "mcp" }]
        );

        const promptText = client.formatCatalogForPrompt(full);
        assert.match(promptText, /### git-explorer \[source: mcp\] — Git Explorer MCP/);
        assert.match(promptText, /- git_read_files\(repo\*:string/);
        assert.match(promptText, /### tools-explorer \[source: rest\] — Tools REST/);

        assert.equal(REST_TO_MCP_ID["mysql connector"], "sql-connector");
    });

    it("resolves MCP decisions including REST aliases, prefix stripping, camelCase aliases, and errors", () => {
        const client = new McpOrchestratorClient("http://localhost");
        client.mcpAgents = sampleMcpAgents.filter((a) => a.enabled !== false);
        client.buildCatalog([{ id: "tools-explorer", name: "Tools", description: "tools" }]);

        // REST alias without source:"mcp" still resolves to MCP
        const viaAlias = client.resolveMcpDecision({ agentId: "mysql connector", toolName: "sql_connector_mysql_query" });
        assert.equal(viaAlias.isMcp, true);
        assert.equal(viaAlias.agentId, "sql-connector");
        assert.equal(viaAlias.toolName, "mysql_query");
        assert.equal(viaAlias.error, null);

        // camelCase alias
        const viaCamel = client.resolveMcpDecision({ agentId: "git-explorer", toolName: "git_readFiles" });
        assert.equal(viaCamel.isMcp, true);
        assert.equal(viaCamel.toolName, "git_read_files");

        // Cross-agent tool lookup when agentId omitted
        const cross = client.resolveMcpDecision({ source: "mcp", toolName: "mysql_query" });
        assert.equal(cross.agentId, "sql-connector");
        assert.equal(cross.toolName, "mysql_query");

        // Explicit source:"rest" with REST-only agent stays REST
        const restOnly = client.resolveMcpDecision({ source: "rest", agentId: "tools-explorer" });
        assert.equal(restOnly.isMcp, false);

        // Explicit source:"rest" with MCP counterpart & no toolName stays REST
        const explicitRest = client.resolveMcpDecision({ source: "rest", agentId: "sql-connector" });
        assert.equal(explicitRest.isMcp, false);

        // Errors
        assert.match(client.resolveMcpDecision({ source: "mcp", agentId: "nope", toolName: "x" }).error, /Unknown MCP agent/);
        assert.match(client.resolveMcpDecision({ source: "mcp", agentId: "sql-connector" }).error, /missing toolName/);
        assert.match(client.resolveMcpDecision({ source: "mcp", agentId: "sql-connector", toolName: "bad_tool" }).error, /Unknown tool/);
    });
});

describe("McpOrchestratorClient network lifecycle", () => {
    it("probes, fetches enabled agents, opens session, executes JSON/SSE tool calls, retries on 404, and closes", async () => {
        let sessionCounter = 0;
        let toolAttempt = 0;

        mockFetch = createMockFetch((req) => {
            if (req.url === "http://localhost:3029/health") {
                return makeJsonResponse({ status: "UP", mcp: true });
            }
            if (req.url === "http://localhost:3029/mcp/agents") {
                return makeJsonResponse({ agents: sampleMcpAgents });
            }
            if (req.url === "http://localhost:3029/mcp" && req.method === "DELETE") {
                return makeTextResponse("", { status: 204 });
            }
            if (req.url === "http://localhost:3029/mcp" && req.method === "POST") {
                const payload = JSON.parse(req.body);
                if (payload.method === "initialize") {
                    sessionCounter++;
                    return makeJsonResponse(
                        { jsonrpc: "2.0", id: payload.id, result: {} },
                        { headers: { "mcp-session-id": `sess-${sessionCounter}` } }
                    );
                }
                if (payload.method === "notifications/initialized") {
                    return makeTextResponse("", { status: 202 });
                }
                if (payload.method === "tools/call") {
                    toolAttempt++;
                    if (toolAttempt === 1) {
                        // Simulate expired session -> should reopen and retry once
                        return makeTextResponse("session expired", { status: 404 });
                    }
                    if (toolAttempt === 2) {
                        return makeSseResponse([
                            { jsonrpc: "2.0", id: 999, result: { content: [{ type: "text", text: "ignore" }] } },
                            {
                                jsonrpc: "2.0",
                                id: payload.id,
                                result: { content: [{ type: "text", text: '{"rows":[{"id":1}]}' }] }
                            }
                        ]);
                    }
                    return makeJsonResponse({
                        jsonrpc: "2.0",
                        id: payload.id,
                        result: {
                            isError: true,
                            content: [{ type: "text", text: '{"error":"table missing"}' }]
                        }
                    });
                }
            }
            return makeTextResponse("not found", { status: 404 });
        });

        const client = new McpOrchestratorClient("http://localhost");
        assert.equal(await client.probe(), true);
        const agents = await client.fetchAgents();
        assert.equal(agents.length, 2);

        const okStep = await client.executeStep({
            agentId: "sql-connector",
            toolName: "mysql_query",
            toolArgs: { query: "SELECT 1" }
        });
        assert.equal(okStep.ok, true);
        assert.deepEqual(okStep.rawResult, { rows: [{ id: 1 }] });
        assert.equal(client.sessionId, "sess-2");
        assert.match(okStep.displayResult, /"rows"/);

        const failStep = await client.executeStep({
            agentId: "sql-connector",
            toolName: "mysql_query",
            toolArgs: { query: "SELECT * FROM missing" }
        });
        assert.equal(failStep.ok, false);
        assert.match(failStep.errorMessage, /table missing/);

        await client.close();
        assert.equal(client.sessionId, null);
        assert.ok(mockFetch.calls.some((c) => c.method === "DELETE" && c.headers["mcp-session-id"] === "sess-2"));
    });

    it("probe returns false when server is down or non-MCP", async () => {
        const client = new McpOrchestratorClient("http://localhost");
        mockFetch = createMockFetch(() => makeJsonResponse({ status: "UP", mcp: false }));
        assert.equal(await client.probe(), false);
        mockFetch.restore();

        mockFetch = createMockFetch(() => {
            throw new Error("ECONNREFUSED");
        });
        assert.equal(await client.probe(), false);
    });
});
