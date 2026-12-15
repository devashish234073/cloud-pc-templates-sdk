import { Logger } from "./logger.mjs";
import { safeParseJson } from "./safeParseJson.mjs";

const MCP_BASE_URL = "http://localhost:3029";
const MCP_HEALTH_URL = `${MCP_BASE_URL}/health`;
const MCP_AGENTS_URL = `${MCP_BASE_URL}/mcp/agents`;
const MCP_ENDPOINT = `${MCP_BASE_URL}/mcp`;
const MCP_PROBE_TIMEOUT_MS = 1500;

// ─────────────────────────────────────────────────────────────────────────────
// McpOrchestratorClient
//
// One instance per orchestration run.  Owns:
//   • server probe & agent catalog fetch
//   • MCP session lifecycle (open once, reuse, close in finally)
//   • tool call execution + result summarisation
//   • system-prompt construction for the unified catalog
// ─────────────────────────────────────────────────────────────────────────────
export class McpOrchestratorClient {
    logger = new Logger("McpOrchestratorClient");
    available = false;
    mcpAgents = [];
    sessionId = null;
    // injected by Orchestrator so MCP step summarisation can call the LLM
    loginMode = null;
    getModel = null;

    // ── probe ─────────────────────────────────────────────────────────────────

    async probe() {
        if (this.available) return true;
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), MCP_PROBE_TIMEOUT_MS);
            const res = await fetch(MCP_HEALTH_URL, { signal: controller.signal });
            clearTimeout(timer);
            if (!res.ok) return false;
            const body = await res.json();
            this.available = body.status === "UP" && body.mcp === true;
            return this.available;
        } catch {
            return false;
        }
    }

    // ── catalog ───────────────────────────────────────────────────────────────

    async fetchAgents() {
        if (!(await this.probe())) return [];
        try {
            const res = await fetch(MCP_AGENTS_URL);
            if (!res.ok) return [];
            const body = await res.json();
            this.mcpAgents = (Array.isArray(body.agents) ? body.agents : [])
                .filter(a => a.enabled !== false);
            return this.mcpAgents;
        } catch (e) {
            this.logger.error("Failed to fetch MCP agents: " + e);
            return [];
        }
    }

    /**
     * Builds the unified agent catalog for the decision prompt.
     * MCP agents come first (with their tools[]); REST agents follow, deduplicated.
     * Every entry carries a `source` field so the router knows which path to use.
     */
    buildCatalog(restAgents) {
        const mcpEntries = this.mcpAgents.map(a => ({
            id: a.id,
            name: a.name,
            description: a.description,
            source: "mcp",
            tools: (a.tools || []).map(t => ({
                name: t.name,
                description: t.description,
                inputSchema: t.inputSchema || {}
            }))
        }));

        const mcpIds = new Set(mcpEntries.map(a => a.id));
        const restEntries = restAgents
            .filter(a => !mcpIds.has(a.id))
            .map(a => ({ ...a, source: "rest" }));

        return [...mcpEntries, ...restEntries];
    }

    // ── system-prompt builder ─────────────────────────────────────────────────

    /**
     * Returns the full orchestrator system prompt.
     * Extends the original prompt with MCP-awareness when useMcp is true.
     */
    buildSystemPrompt(catalog, originalSystemPrompt) {
        const useMcp = catalog.some(a => a.source === "mcp");

        const catalogJson = JSON.stringify(
            catalog.map(a => {
                const entry = { id: a.id, name: a.name, description: a.description, source: a.source };
                if (a.source === "mcp" && Array.isArray(a.tools) && a.tools.length > 0) {
                    entry.tools = a.tools.map(t => ({
                        name: t.name,
                        description: t.description,
                        inputSchema: t.inputSchema
                    }));
                }
                return entry;
            }),
            null,
            2
        );

        const mcpNote = useMcp
            ? 'Agents with source "mcp" are served by the MCP server. ' +
              'When selecting an MCP agent you MUST also set "toolName" to one of the tool names listed ' +
              'under that agent\'s tools array, and "toolArgs" to an object whose keys match the tool\'s ' +
              'inputSchema. Do not invent tool names — use only names from the catalog.\n\n'
            : "";

        const responseShapes = useMcp
            ? "Respond with ONLY raw JSON, no markdown fences, no commentary, in exactly ONE of these shapes:\n" +
              "1. Call a REST agent next:\n" +
              '   {"whatIsBeingDone": "short present-tense description", "agentId": "<id>", "source": "rest", "taskPrompt": "<ONE atomic instruction>"}\n' +
              "2. Call an MCP agent next:\n" +
              '   {"whatIsBeingDone": "short present-tense description", "agentId": "<id>", "source": "mcp", "toolName": "<tool name from catalog>", "toolArgs": {<args matching inputSchema>}, "taskPrompt": "<what this tool call achieves>"}\n' +
              '3. Request fully satisfied: {"whatIsBeingDone": "[DONE:<final response summarizing everything done, for the user>]"}\n' +
              '4. Cannot proceed / fatal error: {"whatIsBeingDone": "[ERROR:<explanation for the user, after adaptation attempts failed>]"}\n' +
              "Never fabricate an agent response. Never return more than one shape."
            : null; // null → keep original prompt's response shapes unchanged

        // Splice into the original prompt: replace the catalog section and optionally the response shapes
        let prompt = originalSystemPrompt
            .replace(/Available agents:\n.*?\n\n/s, `Available agents (each has a source: "mcp" or "rest"):\n${catalogJson}\n\n`)
            + (mcpNote ? "\n" + mcpNote : "");

        if (responseShapes) {
            // Replace from "Respond with ONLY raw JSON" to end
            const marker = "Respond with ONLY raw JSON";
            const idx = prompt.indexOf(marker);
            if (idx !== -1) {
                prompt = prompt.slice(0, idx) + responseShapes;
            } else {
                prompt += "\n" + responseShapes;
            }
        }

        return prompt;
    }

    // ── LLM wiring (set by Orchestrator before first use) ────────────────────

    setLlm(loginMode, getModel) {
        this.loginMode = loginMode;
        this.getModel = getModel;
    }

    // ── MCP session ───────────────────────────────────────────────────────────

    async openSession() {
        if (this.sessionId) return this.sessionId;

        const res = await fetch(MCP_ENDPOINT, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Accept": "application/json, text/event-stream" },
            body: JSON.stringify({
                jsonrpc: "2.0", id: 1, method: "initialize",
                params: {
                    protocolVersion: "2024-11-05",
                    capabilities: { tools: {} },
                    clientInfo: { name: "cloud-pc-templates-sdk-orchestrator", version: "1.0.0" }
                }
            })
        });

        if (!res.ok) throw new Error(`MCP initialize failed: HTTP ${res.status}`);
        const sid = res.headers.get("mcp-session-id");
        if (!sid) throw new Error("MCP server did not return a session ID");
        this.sessionId = sid;
        this.logger.log(`MCP session opened: ${sid}`);
        return sid;
    }

    async closeSession() {
        if (!this.sessionId) return;
        try {
            await fetch(MCP_ENDPOINT, { method: "DELETE", headers: { "mcp-session-id": this.sessionId } });
        } catch { /* best-effort */ }
        this.logger.log(`MCP session closed: ${this.sessionId}`);
        this.sessionId = null;
    }

    // ── tool call ─────────────────────────────────────────────────────────────

    async callTool(toolName, args = {}) {
        const sessionId = await this.openSession();
        const res = await fetch(MCP_ENDPOINT, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Accept": "application/json, text/event-stream",
                "mcp-session-id": sessionId
            },
            body: JSON.stringify({
                jsonrpc: "2.0", id: Date.now(), method: "tools/call",
                params: { name: toolName, arguments: args }
            })
        });

        if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(`MCP tools/call failed: HTTP ${res.status} ${text}`);
        }

        const contentType = res.headers.get("content-type") || "";
        const rpcResponse = contentType.includes("text/event-stream")
            ? await this.readSse(res)
            : await res.json();

        if (rpcResponse.error) throw new Error(`MCP tool error: ${rpcResponse.error.message}`);

        const result = rpcResponse.result;
        if (!result) return null;

        if (Array.isArray(result.content)) {
            const textParts = result.content.filter(c => c.type === "text").map(c => c.text);
            if (textParts.length === 1) return safeParseJson(textParts[0]) ?? textParts[0];
            if (textParts.length > 1) return textParts.map(t => safeParseJson(t) ?? t);
        }
        return result;
    }

    async readSse(res) {
        const text = await res.text();
        for (const line of text.split("\n")) {
            const trimmed = line.trim();
            if (trimmed.startsWith("data:")) {
                const json = trimmed.slice(5).trim();
                if (json && json !== "[DONE]") {
                    try { return JSON.parse(json); } catch { /* keep looking */ }
                }
            }
        }
        throw new Error("Could not parse SSE response from MCP server");
    }

    // ── step execution (called by Orchestrator) ───────────────────────────────

    /**
     * Runs a single MCP tool call decided by the LLM and returns a human-readable summary.
     * @param {{ agentId, toolName, toolArgs, taskPrompt }} decision
     */
    async executeStep(decision) {
        const { agentId, toolName, toolArgs, taskPrompt } = decision;
        this.logger.log(`MCP call: agent=${agentId} tool=${toolName} args=${JSON.stringify(toolArgs)}`);

        const rawResult = await this.callTool(toolName, toolArgs || {});

        const systemPrompt =
            "You are an assistant that just performed an action on behalf of the user via an MCP tool.\n" +
            "Reply to the user's original request as if you carried out the action yourself — do not mention " +
            "MCP, tool names, JSON, or any internal plumbing.\n" +
            "Do NOT omit any important information present in the result.\n" +
            `Agent: ${agentId}\nTool: ${toolName}\nArgs: ${JSON.stringify(toolArgs)}\n\nResult:\n${JSON.stringify(rawResult)}`;

        const { fullText, reasoningText } = await this.loginMode.infer(
            this.getModel(),
            [{ role: "system", content: systemPrompt }, { role: "user", content: taskPrompt }],
            null
        );
        return fullText || reasoningText;
    }

    // ── cleanup ───────────────────────────────────────────────────────────────

    async close() {
        await this.closeSession();
    }
}
