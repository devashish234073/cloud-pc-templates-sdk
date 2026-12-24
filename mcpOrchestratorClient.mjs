import { Logger } from "./logger.mjs";

const MCP_PORT = 3029;
const MCP_PROBE_TIMEOUT_MS = 1500;
const MCP_AGENTS_TIMEOUT_MS = 5000;
const MCP_INIT_TIMEOUT_MS = 10000;
const MCP_TOOL_TIMEOUT_MS = 120000;
const MAX_HISTORY_RESULT_CHARS = 50000;

// Maps REST agent IDs (agents.mjs) to their corresponding MCP agent IDs
// on the cloud-pc-templates MCP server so deduplication and group filtering work accurately.
export const REST_TO_MCP_ID = Object.freeze({
    "angular connector": "angular-agent",
    "cve-search-connector": "cve-search",
    "file-explorer": "file-explorer",
    "git-explorer": "git-explorer",
    "http-request-connector": "http-connector",
    "java-maven-spring connector": "java-maven-spring",
    "nodejs-connector": "node-connector",
    "playwright connector": "playwright",
    "mysql connector": "sql-connector",
    "web-explorer": "web-search"
});

const MCP_TO_REST_ID = Object.freeze(
    Object.fromEntries(Object.entries(REST_TO_MCP_ID).map(([restId, mcpId]) => [mcpId, restId]))
);

// Mirrors camelCase aliases supported by the MCP server's git-explorer handler.
const TOOL_NAME_ALIASES = Object.freeze({
    git_filesByExtension: "git_files_by_extension",
    git_findByName: "git_find_by_name",
    git_findByPartialName: "git_find_by_partial_name",
    git_readFiles: "git_read_files",
    git_writeFile: "git_write_file",
    git_deleteFile: "git_delete_file",
    git_createDir: "git_create_dir",
    git_renameFile: "git_rename_file",
    git_remoteUrl: "git_remote_url"
});

function normalizeId(value) {
    return String(value || "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

function getBaseForPort(host, port) {
    const rawBase = String(host || "http://localhost").trim().replace(/\/$/, "");
    const base = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawBase) ? rawBase : `http://${rawBase}`;
    try {
        const url = new URL(base);
        url.port = String(port);
        url.pathname = "";
        url.search = "";
        url.hash = "";
        return url.origin;
    } catch {
        return base.replace(/:\d+$/, "") + `:${port}`;
    }
}

export function tryParseJson(text) {
    if (typeof text !== "string") return text;
    const trimmed = text.trim();
    if (!trimmed) return "";
    const first = trimmed[0];
    const looksJson =
        first === "{" ||
        first === "[" ||
        first === '"' ||
        trimmed === "true" ||
        trimmed === "false" ||
        trimmed === "null" ||
        /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed);
    if (!looksJson) return text;
    try {
        return JSON.parse(trimmed);
    } catch {
        return text;
    }
}

export function stableArgsString(value) {
    const normalize = (item) => {
        if (Array.isArray(item)) return item.map(normalize);
        if (item && typeof item === "object") {
            return Object.keys(item)
                .sort()
                .reduce((acc, key) => {
                    if (item[key] !== undefined) acc[key] = normalize(item[key]);
                    return acc;
                }, {});
        }
        return item;
    };
    return JSON.stringify(normalize(value ?? {}));
}

function formatSchemaType(schema) {
    if (!schema || typeof schema !== "object") return "any";
    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        return schema.enum.map(v => JSON.stringify(v)).join("|");
    }
    const type = schema.type || "any";
    if (type === "array") {
        if (schema.items?.properties && typeof schema.items.properties === "object") {
            return `${formatObjectShape(schema.items)}[]`;
        }
        return `${formatSchemaType(schema.items)}[]`;
    }
    if (type === "object" && schema.properties && typeof schema.properties === "object") {
        return formatObjectShape(schema);
    }
    return String(type);
}

function formatObjectShape(schema) {
    const props = schema?.properties || {};
    const req = new Set(Array.isArray(schema?.required) ? schema.required : []);
    const fields = Object.entries(props).map(([key, prop]) => {
        return `${key}${req.has(key) ? "*" : "?"}:${formatSchemaType(prop)}`;
    });
    return `{${fields.join(", ")}}`;
}

export function formatToolSignature(tool) {
    const schema = tool?.inputSchema || {};
    const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    const req = new Set(Array.isArray(schema.required) ? schema.required : []);

    const params = Object.entries(props).map(([key, prop]) => {
        const typeStr = formatSchemaType(prop);
        const desc = typeof prop?.description === "string" && prop.description.trim()
            ? ` "${prop.description.replace(/\s+/g, " ").trim()}"`
            : "";
        return `${key}${req.has(key) ? "*" : "?"}:${typeStr}${desc}`;
    });

    const desc = typeof tool?.description === "string" && tool.description.trim()
        ? ` — ${tool.description.replace(/\s+/g, " ").trim()}`
        : "";
    return `${tool.name}(${params.join(", ")})${desc}`;
}

export function detectToolFailure(rawResult, isRpcError = false) {
    if (isRpcError) {
        if (typeof rawResult === "string" && rawResult.trim()) return rawResult.trim();
        if (rawResult && typeof rawResult === "object") {
            return rawResult.error || rawResult.errorMessage || rawResult.message || JSON.stringify(rawResult);
        }
        return "MCP tool returned an error";
    }

    if (!rawResult || typeof rawResult !== "object" || Array.isArray(rawResult)) {
        return null;
    }

    const parts = [];
    const hasTopErrorString = typeof rawResult.error === "string" && rawResult.error.trim().length > 0;
    const hasTopErrorObj = rawResult.error && typeof rawResult.error === "object";
    const hasErrorMessage = typeof rawResult.errorMessage === "string" && rawResult.errorMessage.trim().length > 0;
    const isExplicitFailure =
        rawResult.ok === false ||
        rawResult.success === false ||
        rawResult.buildSuccess === false ||
        rawResult.failed === true;

    if (!hasTopErrorString && !hasTopErrorObj && !hasErrorMessage && !isExplicitFailure) {
        return null;
    }

    if (hasTopErrorString) parts.push(rawResult.error.trim());
    else if (hasTopErrorObj) parts.push(JSON.stringify(rawResult.error));

    if (hasErrorMessage && !parts.includes(rawResult.errorMessage.trim())) {
        parts.push(rawResult.errorMessage.trim());
    }
    if (parts.length === 0 && typeof rawResult.message === "string" && rawResult.message.trim()) {
        parts.push(rawResult.message.trim());
    }
    if (rawResult.buildSuccess === false && Array.isArray(rawResult.errorSummary) && rawResult.errorSummary.length > 0) {
        parts.push("Errors: " + rawResult.errorSummary.slice(0, 15).join(" | "));
    }
    if (typeof rawResult.hint === "string" && rawResult.hint.trim()) {
        parts.push("Hint: " + rawResult.hint.trim());
    }
    if (typeof rawResult.details === "string" && rawResult.details.trim()) {
        parts.push("Details: " + rawResult.details.trim().slice(0, 400));
    }
    if (typeof rawResult.stderr === "string" && rawResult.stderr.trim()) {
        parts.push("stderr: " + rawResult.stderr.trim().slice(-500));
    }
    if (parts.length === 0) {
        if (rawResult.buildSuccess === false) parts.push("Build failed");
        else parts.push("Tool reported failure");
    }

    return parts.join(" | ");
}

export function formatResultForHistory(rawResult, maxChars = MAX_HISTORY_RESULT_CHARS) {
    let text;
    if (rawResult === null || rawResult === undefined) {
        return "(no output)";
    } else if (typeof rawResult === "string") {
        text = rawResult;
    } else {
        try {
            const pretty = JSON.stringify(rawResult, null, 2);
            const body = pretty.length <= maxChars ? pretty : JSON.stringify(rawResult);
            text = "```json\n" + body + "\n```";
        } catch {
            text = String(rawResult);
        }
    }

    if (text.length > maxChars) {
        const omitted = text.length - maxChars;
        const head = text.slice(0, maxChars);
        const isFenced = head.startsWith("```json\n") && !head.endsWith("\n```");
        return head + `\n...[truncated ${omitted} chars]` + (isFenced ? "\n```" : "");
    }
    return text;
}

function checkType(value, expectedType) {
    if (value === null) return false;
    switch (expectedType) {
        case "string": return typeof value === "string";
        case "number": return typeof value === "number" && Number.isFinite(value);
        case "integer": return typeof value === "number" && Number.isInteger(value);
        case "boolean": return typeof value === "boolean";
        case "array": return Array.isArray(value);
        case "object": return typeof value === "object" && !Array.isArray(value);
        default: return true;
    }
}

export function validateToolArgs(tool, rawArgs) {
    if (rawArgs === undefined || rawArgs === null) {
        rawArgs = {};
    }
    if (typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
        return {
            valid: false,
            args: {},
            errors: [`toolArgs must be a JSON object, got ${Array.isArray(rawArgs) ? "array" : typeof rawArgs}`]
        };
    }

    const args = { ...rawArgs };
    const schema = tool?.inputSchema || {};
    const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    const errors = [];

    for (const reqKey of required) {
        if (!Object.prototype.hasOwnProperty.call(args, reqKey) || args[reqKey] === undefined || args[reqKey] === null) {
            errors.push(`Missing required parameter "${reqKey}"`);
        }
    }

    for (const [key, value] of Object.entries(args)) {
        if (value === undefined) {
            delete args[key];
            continue;
        }
        const propSchema = props[key];
        if (!propSchema) {
            if (schema.additionalProperties === false) {
                errors.push(`Unexpected parameter "${key}" (allowed: ${Object.keys(props).join(", ") || "none"})`);
            }
            continue;
        }
        if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0 && !propSchema.enum.includes(value)) {
            errors.push(`Invalid value for "${key}": ${JSON.stringify(value)} (must be one of ${propSchema.enum.map(v => JSON.stringify(v)).join(", ")})`);
            continue;
        }
        if (propSchema.type && !checkType(value, propSchema.type)) {
            errors.push(`Parameter "${key}" must be of type ${propSchema.type}, got ${Array.isArray(value) ? "array" : (value === null ? "null" : typeof value)}`);
        }
        if (propSchema.type === "string" && typeof value === "string") {
            if (typeof propSchema.minLength === "number" && value.length < propSchema.minLength) {
                errors.push(`Parameter "${key}" must have length >= ${propSchema.minLength}`);
            }
            if (typeof propSchema.maxLength === "number" && value.length > propSchema.maxLength) {
                errors.push(`Parameter "${key}" must have length <= ${propSchema.maxLength}`);
            }
        }
        if (propSchema.type === "array" && Array.isArray(value) && propSchema.items?.type) {
            const badIdx = value.findIndex(item => !checkType(item, propSchema.items.type));
            if (badIdx !== -1) {
                errors.push(`Parameter "${key}[${badIdx}]" must be of type ${propSchema.items.type}`);
            }
        }
    }

    return { valid: errors.length === 0, args, errors };
}

// ─────────────────────────────────────────────────────────────────────────────
// McpOrchestratorClient
//
// One instance per orchestration run. Owns:
//   • host-aware server probe & agent catalog fetch
//   • MCP Streamable HTTP session lifecycle (open, notify, reconnect on 404, close)
//   • compact lossless catalog formatting & REST deduplication
//   • tool/agent alias resolution & client-side inputSchema validation
//   • structured tool call execution + accurate failure detection
// ─────────────────────────────────────────────────────────────────────────────
export class McpOrchestratorClient {
    logger = new Logger("McpOrchestratorClient");
    baseUrl;
    healthUrl;
    agentsUrl;
    endpoint;
    available = false;
    mcpAgents = [];
    agentMap = new Map();
    toolOwners = new Map(); // toolName -> Array<{ agent, tool }>
    sessionId = null;
    nextRpcId = 1;

    constructor(host = "http://localhost") {
        this.baseUrl = getBaseForPort(host, MCP_PORT);
        this.healthUrl = `${this.baseUrl}/health`;
        this.agentsUrl = `${this.baseUrl}/mcp/agents`;
        this.endpoint = `${this.baseUrl}/mcp`;
    }

    // Backwards-compatible no-op; MCP steps no longer run a lossy LLM summarizer.
    setLlm(_loginMode, _getModel) {}

    // ── fetch helper with timeout ─────────────────────────────────────────────

    async fetchWithTimeout(url, options = {}, timeoutMs = MCP_TOOL_TIMEOUT_MS) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            return await fetch(url, { ...options, signal: controller.signal });
        } catch (e) {
            if (e?.name === "AbortError") {
                throw new Error(`MCP request timed out after ${timeoutMs}ms (${url})`);
            }
            throw e;
        } finally {
            clearTimeout(timer);
        }
    }

    // ── probe ─────────────────────────────────────────────────────────────────

    async probe() {
        if (this.available) return true;
        try {
            const res = await this.fetchWithTimeout(this.healthUrl, {}, MCP_PROBE_TIMEOUT_MS);
            if (!res.ok) return false;
            const body = await res.json();
            this.available = body?.status === "UP" && (body?.mcp === true || body?.protocol === "model-context-protocol");
            return this.available;
        } catch {
            return false;
        }
    }

    // ── catalog ───────────────────────────────────────────────────────────────

    async fetchAgents() {
        if (!(await this.probe())) return [];
        try {
            const res = await this.fetchWithTimeout(this.agentsUrl, {}, MCP_AGENTS_TIMEOUT_MS);
            if (!res.ok) return [];
            const body = await res.json();
            this.mcpAgents = (Array.isArray(body?.agents) ? body.agents : [])
                .filter(a => a && a.enabled !== false);
            this.indexAgents(this.mcpAgents);
            return this.mcpAgents;
        } catch (e) {
            this.logger.error("Failed to fetch MCP agents: " + e);
            return [];
        }
    }

    indexAgents(agents) {
        this.agentMap.clear();
        this.toolOwners.clear();
        for (const agent of agents) {
            this.agentMap.set(agent.id, agent);
            for (const tool of agent.tools || []) {
                if (!tool?.name) continue;
                const list = this.toolOwners.get(tool.name) || [];
                list.push({ agent, tool });
                this.toolOwners.set(tool.name, list);
            }
        }
    }

    /**
     * Builds the unified agent catalog.
     * - Deduplicates REST agents that have an enabled MCP counterpart (via REST_TO_MCP_ID + normalized id).
     * - When `isFiltered` is true (e.g. UI selected a specific agent group), keeps only MCP agents
     *   matching the allowed REST agents so group boundaries are respected.
     */
    buildCatalog(restAgents = [], { isFiltered = false } = {}) {
        const allowedRestIds = new Set(restAgents.map(a => a.id));
        const allowedNormalized = new Set(restAgents.map(a => normalizeId(a.id)));
        const allowedMcpIds = new Set();
        for (const restId of allowedRestIds) {
            if (REST_TO_MCP_ID[restId]) allowedMcpIds.add(REST_TO_MCP_ID[restId]);
        }

        const mcpAgentsToInclude = isFiltered
            ? this.mcpAgents.filter(a =>
                allowedMcpIds.has(a.id) ||
                allowedRestIds.has(a.id) ||
                allowedNormalized.has(normalizeId(a.id))
            )
            : this.mcpAgents;

        const mcpEntries = mcpAgentsToInclude.map(a => ({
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

        const includedMcpIds = new Set(mcpEntries.map(a => a.id));
        const includedMcpNormalized = new Set(mcpEntries.map(a => normalizeId(a.id)));

        const restEntries = restAgents
            .filter(a => {
                const mappedMcpId = REST_TO_MCP_ID[a.id];
                if (mappedMcpId && includedMcpIds.has(mappedMcpId)) return false;
                if (includedMcpIds.has(a.id)) return false;
                if (includedMcpNormalized.has(normalizeId(a.id))) return false;
                return true;
            })
            .map(a => ({ ...a, source: "rest" }));

        // Keep lookup indexes scoped to the active catalog
        this.indexAgents(mcpEntries);

        return [...mcpEntries, ...restEntries];
    }

    /**
     * Renders the unified catalog in a compact, lossless signature format (~3.5-4x smaller than pretty JSON)
     * preserving every agent, tool, required marker (*), type/enum, and parameter description.
     */
    formatCatalogForPrompt(catalog) {
        return catalog.map(agent => {
            const desc = (agent.description || "").replace(/\s+/g, " ").trim();
            if (agent.source === "mcp") {
                const tools = Array.isArray(agent.tools) ? agent.tools : [];
                const toolLines = tools.length
                    ? tools.map(t => `- ${formatToolSignature(t)}`).join("\n")
                    : "- (no tools listed)";
                return `### ${agent.id} [source: mcp] — ${agent.name}\n${desc}\nTools:\n${toolLines}`;
            }
            return `### ${agent.id} [source: rest] — ${agent.name}\n${desc}`;
        }).join("\n\n");
    }

    // ── tool & agent resolution ───────────────────────────────────────────────

    findToolInAgent(agent, rawToolName) {
        if (!agent || !rawToolName) return null;
        const tools = agent.tools || [];
        const target = String(rawToolName).trim();

        // 1. Exact match
        let match = tools.find(t => t.name === target);
        if (match) return match;

        // 2. Strip agent prefix (e.g. "sql_connector_mysql_query" or "sql-connector.mysql_query")
        const candidates = [target];
        const dotPrefix = `${agent.id}.`;
        const underscorePrefix = `${agent.id.replace(/-/g, "_")}_`;
        const dashPrefix = `${agent.id}_`;
        for (const prefix of [dotPrefix, underscorePrefix, dashPrefix]) {
            if (target.startsWith(prefix)) {
                candidates.push(target.slice(prefix.length));
            }
        }

        for (const cand of candidates) {
            const withUnderscores = cand.replace(/-/g, "_");
            const aliased = TOOL_NAME_ALIASES[cand] || TOOL_NAME_ALIASES[withUnderscores];
            match = tools.find(t =>
                t.name === cand ||
                t.name === withUnderscores ||
                (aliased && t.name === aliased) ||
                t.name.toLowerCase() === withUnderscores.toLowerCase()
            );
            if (match) return match;
        }
        return null;
    }

    resolveMcpAgent(rawAgentId) {
        if (!rawAgentId) return null;
        const id = String(rawAgentId).trim();
        if (this.agentMap.has(id)) return this.agentMap.get(id);
        const mapped = REST_TO_MCP_ID[id];
        if (mapped && this.agentMap.has(mapped)) return this.agentMap.get(mapped);
        const normalized = normalizeId(id);
        for (const [agentId, agent] of this.agentMap.entries()) {
            if (normalizeId(agentId) === normalized) return agent;
        }
        return null;
    }

    /**
     * Resolves whether a decision targets an MCP agent/tool (even if the model forgot source:"mcp",
     * passed a REST alias for agentId, or prefixed toolName).
     */
    resolveMcpDecision(decision) {
        const explicitMcp = decision?.source === "mcp";
        const explicitRest = decision?.source === "rest";
        const hasToolName = typeof decision?.toolName === "string" && decision.toolName.trim().length > 0;
        const rawToolName = hasToolName ? decision.toolName.trim() : "";

        let agent = this.resolveMcpAgent(decision?.agentId);

        // If REST source was explicitly requested AND the agent isn't in MCP catalog, keep REST
        if (explicitRest && !hasToolName && !agent) {
            return { isMcp: false };
        }

        // If the model explicitly asked for a REST-only agent (not in MCP catalog) with no toolName
        if (!explicitMcp && !hasToolName && !agent) {
            return { isMcp: false };
        }

        // If agentId matches an MCP agent (even if model forgot source:"mcp"), route to MCP
        // UNLESS model explicitly set source:"rest" AND we actually have a REST counterpart
        if (explicitRest && !hasToolName && agent && MCP_TO_REST_ID[agent.id]) {
            return { isMcp: false };
        }

        // Resolve tool by name across all MCP agents if agentId didn't resolve or didn't own it
        let tool = agent && rawToolName ? this.findToolInAgent(agent, rawToolName) : null;

        if (!tool && rawToolName) {
            const owners = this.toolOwners.get(rawToolName) || [];
            if (owners.length === 1) {
                agent = owners[0].agent;
                tool = owners[0].tool;
            } else {
                // Try prefix/alias search across all MCP agents
                for (const candidateAgent of this.agentMap.values()) {
                    const found = this.findToolInAgent(candidateAgent, rawToolName);
                    if (found) {
                        agent = candidateAgent;
                        tool = found;
                        break;
                    }
                }
            }
        }

        if (!explicitMcp && !agent && !tool) {
            return { isMcp: false };
        }

        if (!agent) {
            return {
                isMcp: true,
                agentId: decision?.agentId || "(unknown)",
                toolName: rawToolName || "(missing)",
                error: `Unknown MCP agent "${decision?.agentId || ""}". Available MCP agents: ${[...this.agentMap.keys()].join(", ")}`
            };
        }

        if (!rawToolName) {
            const names = (agent.tools || []).map(t => t.name).join(", ");
            return {
                isMcp: true,
                agentId: agent.id,
                agent,
                toolName: "(missing)",
                error: `MCP step for agent "${agent.id}" is missing toolName. Available tools: ${names}`
            };
        }

        if (!tool) {
            const names = (agent.tools || []).map(t => t.name).join(", ");
            return {
                isMcp: true,
                agentId: agent.id,
                agent,
                toolName: rawToolName,
                error: `Unknown tool "${rawToolName}" for MCP agent "${agent.id}". Valid tools: ${names}`
            };
        }

        return {
            isMcp: true,
            agentId: agent.id,
            agent,
            toolName: tool.name,
            tool,
            error: null
        };
    }

    // ── MCP session lifecycle ─────────────────────────────────────────────────

    async openSession() {
        if (this.sessionId) return this.sessionId;

        const initId = this.nextRpcId++;
        const res = await this.fetchWithTimeout(
            this.endpoint,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Accept": "application/json, text/event-stream"
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: initId,
                    method: "initialize",
                    params: {
                        protocolVersion: "2024-11-05",
                        capabilities: { tools: {} },
                        clientInfo: { name: "cloud-pc-templates-sdk-orchestrator", version: "2.0.0" }
                    }
                })
            },
            MCP_INIT_TIMEOUT_MS
        );

        if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(`MCP initialize failed: HTTP ${res.status}${text ? " " + text.slice(0, 300) : ""}`);
        }

        const sid = res.headers.get("mcp-session-id");
        // Drain response body so the underlying HTTP connection can be reused cleanly.
        await res.text().catch(() => "");

        if (!sid) throw new Error("MCP server did not return a session ID");
        this.sessionId = sid;
        this.logger.log(`MCP session opened: ${sid}`);

        // Best-effort MCP Streamable HTTP initialized notification
        try {
            await this.fetchWithTimeout(
                this.endpoint,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "Accept": "application/json, text/event-stream",
                        "mcp-session-id": sid
                    },
                    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
                },
                MCP_PROBE_TIMEOUT_MS
            ).then(r => r.text().catch(() => {}));
        } catch (e) {
            this.logger.debug(`MCP notifications/initialized ignored: ${e?.message ?? e}`);
        }

        return sid;
    }

    async closeSession() {
        if (!this.sessionId) return;
        const sid = this.sessionId;
        this.sessionId = null;
        try {
            await this.fetchWithTimeout(
                this.endpoint,
                { method: "DELETE", headers: { "mcp-session-id": sid } },
                MCP_PROBE_TIMEOUT_MS
            ).then(r => r.text().catch(() => {}));
        } catch { /* best-effort */ }
        this.logger.log(`MCP session closed: ${sid}`);
    }

    // ── tool call ─────────────────────────────────────────────────────────────

    async callTool(toolName, args = {}, { retried = false } = {}) {
        const sessionId = await this.openSession();
        const rpcId = this.nextRpcId++;
        const res = await this.fetchWithTimeout(
            this.endpoint,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Accept": "application/json, text/event-stream",
                    "mcp-session-id": sessionId
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: rpcId,
                    method: "tools/call",
                    params: { name: toolName, arguments: args }
                })
            },
            MCP_TOOL_TIMEOUT_MS
        );

        // Session expired or server restarted — reopen once and retry transparently
        if (res.status === 404 && !retried) {
            await res.text().catch(() => "");
            this.logger.warn(`MCP session ${sessionId} expired (HTTP 404) — reopening session and retrying ${toolName}`);
            this.sessionId = null;
            return this.callTool(toolName, args, { retried: true });
        }

        if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(`MCP tools/call failed: HTTP ${res.status}${text ? " " + text.slice(0, 500) : ""}`);
        }

        const contentType = res.headers.get("content-type") || "";
        const rpcResponse = contentType.includes("text/event-stream")
            ? await this.readSse(res, rpcId)
            : await res.json();

        if (rpcResponse?.error) {
            return {
                isRpcError: true,
                rawResult: rpcResponse.error.message || JSON.stringify(rpcResponse.error)
            };
        }

        const result = rpcResponse?.result;
        if (!result) return { isRpcError: false, rawResult: null };

        const isRpcError = result.isError === true;
        if (Array.isArray(result.content)) {
            const textParts = result.content
                .filter(c => c && c.type === "text" && typeof c.text === "string")
                .map(c => c.text);
            if (textParts.length === 1) {
                return { isRpcError, rawResult: tryParseJson(textParts[0]) };
            }
            if (textParts.length > 1) {
                return { isRpcError, rawResult: textParts.map(t => tryParseJson(t)) };
            }
        }
        return { isRpcError, rawResult: result };
    }

    async readSse(res, expectedId = null) {
        const text = await res.text();
        const events = text.split(/\r?\n\r?\n/);
        let fallbackMessage = null;

        for (const eventBlock of events) {
            const dataLines = [];
            for (const line of eventBlock.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (trimmed.startsWith("data:")) {
                    dataLines.push(trimmed.slice(5).trim());
                }
            }
            if (dataLines.length === 0) continue;
            const payload = dataLines.join("\n").trim();
            if (!payload || payload === "[DONE]") continue;
            try {
                const parsed = JSON.parse(payload);
                if (expectedId !== null && parsed?.id === expectedId) {
                    return parsed;
                }
                if (!fallbackMessage && parsed && (Object.prototype.hasOwnProperty.call(parsed, "result") || Object.prototype.hasOwnProperty.call(parsed, "error"))) {
                    fallbackMessage = parsed;
                }
            } catch {
                // ignore malformed SSE event chunk
            }
        }

        if (fallbackMessage) return fallbackMessage;
        throw new Error("Could not parse SSE response from MCP server");
    }

    // ── step execution (structured, lossless — NO intermediate LLM summary) ───

    /**
     * Executes a validated MCP tool call and returns structured outcome + UI-safe history text.
     * @param {{ agentId: string, toolName: string, toolArgs?: object, taskPrompt?: string }} decision
     */
    async executeStep(decision) {
        const { agentId, toolName, toolArgs = {} } = decision;
        const startedAt = Date.now();
        this.logger.log(`MCP call: agent=${agentId} tool=${toolName} args=${JSON.stringify(toolArgs)}`);

        const { isRpcError, rawResult } = await this.callTool(toolName, toolArgs);
        const durationMs = Date.now() - startedAt;
        const failureReason = detectToolFailure(rawResult, isRpcError);

        if (failureReason) {
            this.logger.warn(`MCP step failed: agent=${agentId} tool=${toolName} durationMs=${durationMs} reason=${failureReason.slice(0, 300)}`);
            return {
                ok: false,
                agentId,
                toolName,
                toolArgs,
                durationMs,
                rawResult,
                errorMessage: failureReason,
                displayResult: formatResultForHistory(rawResult)
            };
        }

        this.logger.log(`MCP step ok: agent=${agentId} tool=${toolName} durationMs=${durationMs}`);
        return {
            ok: true,
            agentId,
            toolName,
            toolArgs,
            durationMs,
            rawResult,
            errorMessage: null,
            displayResult: formatResultForHistory(rawResult)
        };
    }

    // ── cleanup ───────────────────────────────────────────────────────────────

    async close() {
        await this.closeSession();
    }
}
