import { Logger } from "./logger.mjs";
import { safeParseJson } from "./safeParseJson.mjs";
import {
    McpOrchestratorClient,
    formatToolSignature,
    stableArgsString,
    validateToolArgs
} from "./mcpOrchestratorClient.mjs";

const MAX_STEPS = 20;
const MAX_CONSECUTIVE_FAILURES = 4;
const MAX_DECISION_REPAIRS = 1;
const MAX_DUPLICATE_MCP_CALLS = 3;
const MAX_DUPLICATE_MCP_FAILURES = 2;

const DECISION_HISTORY_TOTAL_BUDGET = 36000;
const DECISION_STEP_CAP = 12000;
const DECISION_RECENT_STEP_CAP = 16000;
const SYNTHESIS_HISTORY_TOTAL_BUDGET = 60000;
const SYNTHESIS_STEP_CAP = 24000;

function truncateKeepHeadTail(text, maxChars) {
    if (typeof text !== "string" || text.length <= maxChars) return text;
    if (maxChars <= 80) return text.slice(0, maxChars);
    const marker = (omitted) => `\n...[truncated ${omitted} chars — middle omitted]...\n`;
    const reserve = 60;
    const headLen = Math.floor((maxChars - reserve) * 0.72);
    const tailLen = Math.max(0, maxChars - reserve - headLen);
    const omitted = text.length - headLen - tailLen;
    return text.slice(0, headLen) + marker(omitted) + (tailLen > 0 ? text.slice(-tailLen) : "");
}

function serializeForPrompt(value, maxChars) {
    if (value === null || value === undefined) return "(none)";
    let text;
    if (typeof value === "string") {
        text = value;
    } else {
        try {
            const compact = JSON.stringify(value);
            text = compact;
        } catch {
            text = String(value);
        }
    }
    return truncateKeepHeadTail(text, maxChars);
}

function extractWrappingMarker(text) {
    if (typeof text !== "string") return null;
    const trimmed = text.trim();
    const match = trimmed.match(/^\[(DONE|ERROR):([\s\S]*)\]$/);
    if (match) {
        return { type: match[1].toLowerCase(), content: match[2].trim() };
    }
    const openMatch = trimmed.match(/^\[(DONE|ERROR):([\s\S]*)$/);
    if (openMatch) {
        return { type: openMatch[1].toLowerCase(), content: openMatch[2].trim() };
    }
    return null;
}

function extractBareMarker(raw) {
    if (typeof raw !== "string") return null;
    const idxDone = raw.indexOf("[DONE:");
    const idxErr = raw.indexOf("[ERROR:");
    let start = -1;
    let type = null;
    if (idxDone !== -1 && (idxErr === -1 || idxDone < idxErr)) {
        start = idxDone;
        type = "done";
    } else if (idxErr !== -1) {
        start = idxErr;
        type = "error";
    }
    if (start === -1) return null;

    const prefixLen = type === "done" ? 6 : 7;
    // Scan for matching closing bracket while respecting nested brackets
    let depth = 1;
    let end = -1;
    for (let i = start + prefixLen; i < raw.length; i++) {
        if (raw[i] === "[") depth++;
        else if (raw[i] === "]") {
            depth--;
            if (depth === 0) {
                end = i;
                break;
            }
        }
    }
    const content = end !== -1
        ? raw.slice(start + prefixLen, end).trim()
        : raw.slice(start + prefixLen).trim();
    const full = end !== -1 ? raw.slice(start, end + 1) : `[${type.toUpperCase()}:${content}]`;
    return { type, content, full };
}

function stripOuterMarkerWrapper(text, tag) {
    let cleaned = String(text || "").trim();
    const prefix = `[${tag}:`;
    if (cleaned.toUpperCase().startsWith(prefix)) {
        cleaned = cleaned.slice(prefix.length).trim();
        if (cleaned.endsWith("]")) {
            cleaned = cleaned.slice(0, -1).trim();
        }
    }
    return cleaned;
}

export class Orchestrator {
    logger = new Logger("Orchestrator");
    sdk;
    loginMode;

    constructor(sdk, loginMode) {
        this.sdk = sdk;
        this.loginMode = loginMode;
    }

    buildAgentsCatalog() {
        return this.sdk.getAllAgents().list();
    }

    buildSystemPrompt(agentsCatalog, vectorContext, { useMcp = false, mcpClient = null } = {}) {
        const catalogSection = useMcp && mcpClient
            ? mcpClient.formatCatalogForPrompt(agentsCatalog)
            : JSON.stringify(agentsCatalog);

        const commonRules =
            "CORE EXECUTION RULES:\n" +
            "1. Plan multi-step work carefully, but execute exactly ONE atomic step per turn. Use the actual outputs returned by earlier steps (exact names, paths, IDs, URLs, table schemas, branch names, errors) as inputs for later steps.\n" +
            "2. Check EVERY requirement in the original user request before deciding you are done. Do NOT stop early after a discovery, setup, or intermediate step if the user asked you to create, modify, query, build, verify, or fetch additional items.\n" +
            "3. Do NOT repeat extra calls once ALL requested information or actions are genuinely complete and present in the step results.\n" +
            "4. Stay in scope. Do not perform destructive or unrequested cleanup/deletion/reset actions unless the user explicitly asked for them.\n" +
            "5. If the user's request is genuinely ambiguous and cannot be safely acted on without missing details, finish with action \"done\" and ask clear, concise clarification questions in finalNotes.\n" +
            "6. If a step fails (status \"failed\" or an error field), read the exact error carefully and adapt:\n" +
            "   - Missing/invalid parameters or wrong path/name → fix parameters or inspect first (e.g., list projects/repos/files/tables, rescan).\n" +
            "   - Service/DB not ready or setup required → call the appropriate health/setup tool first before retrying.\n" +
            "   - Build/command error → read the exact compiler/stderr errors and fix the root cause before rebuilding.\n" +
            "   - Never blindly repeat the exact same failing call.\n" +
            "   - Only finish with action \"error\" after reasonable adaptation attempts fail or no available agent/tool has the required capability.\n" +
            "7. Never fabricate tool outputs, file contents, query results, or success claims.\n" +
            "8. When ALL parts of the user's request are fulfilled, emit action \"done\" immediately — a dedicated final writer will compile the complete, detailed response directly from every step's raw result, so you do NOT need to cram full data into JSON.\n";

        if (useMcp) {
            return (
                "You are an autonomous task orchestrator choosing the single next step to fulfill a user's request using MCP and REST agents.\n\n" +
                "AVAILABLE AGENTS:\n" + catalogSection + "\n\n" +
                "MCP TOOL RULES:\n" +
                "- Parameter syntax: `name*:type` is REQUIRED, `name?:type` is optional. Enum values are shown as `\"a\"|\"b\"`.\n" +
                "- Use the EXACT `agentId` and EXACT `toolName` listed under that agent's `Tools:` section. Never invent tool names or parameter names.\n" +
                "- Every argument in `toolArgs` must match the tool's parameter names and types.\n" +
                "- Prefer direct, specific tools over generic ones (e.g., inspect before editing, check status/setup if a service fails).\n" +
                "- Notice each agent's `[source: mcp]` or `[source: rest]` tag and set `source` accordingly.\n\n" +
                commonRules + "\n" +
                "RESPONSE FORMAT:\n" +
                "Respond with ONLY a single raw JSON object (no markdown fences, no commentary outside JSON) in EXACTLY ONE of these shapes:\n" +
                '1. Call an MCP tool:\n' +
                '   {"action":"mcp","whatIsBeingDone":"short present-tense status","agentId":"<mcp agent id>","source":"mcp","toolName":"<exact tool name>","toolArgs":{...},"taskPrompt":"<concise description of what this call achieves>"}\n' +
                '2. Call a REST agent:\n' +
                '   {"action":"rest","whatIsBeingDone":"short present-tense status","agentId":"<rest agent id>","source":"rest","taskPrompt":"<ONE atomic instruction for that agent>"}\n' +
                '3. Task fully complete (or asking user for clarification / answering directly without tools):\n' +
                '   {"action":"done","whatIsBeingDone":"short summary of completion","finalNotes":"<optional: key takeaway, or full clarification/answer if no tools were called>"}\n' +
                '4. Cannot proceed / fatal error:\n' +
                '   {"action":"error","whatIsBeingDone":"clear explanation of why the request could not be completed"}'
            );
        }

        return (
            "You are an autonomous task orchestrator choosing the single next step to fulfill a user's request using a set of agents.\n\n" +
            "AVAILABLE AGENTS:\n" + catalogSection + "\n\n" +
            "RELEVANT CONTEXT:\n" + vectorContext + "\n\n" +
            commonRules + "\n" +
            "RESPONSE FORMAT:\n" +
            "Respond with ONLY a single raw JSON object (no markdown fences, no commentary outside JSON) in EXACTLY ONE of these shapes:\n" +
            '1. Call an agent next:\n' +
            '   {"action":"rest","whatIsBeingDone":"short present-tense status","agentId":"<id>","taskPrompt":"<ONE atomic instruction for that agent>"}\n' +
            '2. Task fully complete (or asking user for clarification / answering directly without tools):\n' +
            '   {"action":"done","whatIsBeingDone":"short summary of completion","finalNotes":"<optional: key takeaway, or full clarification/answer if no tools were called>"}\n' +
            '3. Cannot proceed / fatal error:\n' +
            '   {"action":"error","whatIsBeingDone":"clear explanation of why the request could not be completed"}'
        );
    }

    formatConversationHistory(sdkHistory) {
        if (!Array.isArray(sdkHistory) || sdkHistory.length <= 1) return "(none)";
        // Exclude the last entry because it is the current originalPrompt
        return sdkHistory
            .slice(0, -1)
            .filter(m => m && (m.role === "user" || m.role === "assistant"))
            .map(m => `${m.role.toUpperCase()}: ${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`)
            .join("\n");
    }

    formatStepsForPrompt(internalSteps, { totalBudget = DECISION_HISTORY_TOTAL_BUDGET, stepCap = DECISION_STEP_CAP, recentStepCap = DECISION_RECENT_STEP_CAP } = {}) {
        if (!Array.isArray(internalSteps) || internalSteps.length === 0) {
            return "(none yet)";
        }

        // Format newest-first so recent steps preserve full detail when budgeting
        const rendered = new Array(internalSteps.length);
        let used = 0;

        for (let i = internalSteps.length - 1; i >= 0; i--) {
            const step = internalSteps[i];
            const isRecent = i >= internalSteps.length - 2;
            const remaining = Math.max(400, totalBudget - used);
            const cap = Math.min(isRecent ? recentStepCap : stepCap, remaining);

            const header = {
                step: i + 1,
                status: step.ok ? "ok" : "failed",
                source: step.source || "rest",
                agentId: step.agentId
            };
            if (step.toolName) header.toolName = step.toolName;
            if (step.toolArgs !== undefined && step.source === "mcp") header.toolArgs = step.toolArgs;
            if (step.taskPrompt) header.taskPrompt = step.taskPrompt;
            if (step.durationMs !== undefined) header.durationMs = step.durationMs;

            const lines = [`Step ${i + 1} [${header.status.toUpperCase()}]: ${JSON.stringify(header)}`];
            if (!step.ok && step.errorMessage) {
                lines.push(`Error: ${truncateKeepHeadTail(String(step.errorMessage), Math.min(2000, cap))}`);
            }
            if (step.rawResult !== undefined) {
                const bodyCap = Math.max(300, cap - lines.join("\n").length);
                lines.push(`Result: ${serializeForPrompt(step.rawResult, bodyCap)}`);
            }

            const block = lines.join("\n");
            rendered[i] = block;
            used += block.length + 2;
        }

        return rendered.join("\n\n");
    }

    parseDecision(raw) {
        const text = String(raw || "").trim();
        if (!text) return null;

        let parsed = null;
        try {
            const jsonObj = safeParseJson(text);
            if (jsonObj && typeof jsonObj === "object" && !Array.isArray(jsonObj)) {
                parsed = jsonObj;
            }
        } catch (parseErr) {
            const bare = extractBareMarker(text);
            if (bare) {
                return {
                    kind: bare.type,
                    whatIsBeingDone: bare.full,
                    content: bare.content
                };
            }
            throw parseErr;
        }

        if (!parsed) {
            const bare = extractBareMarker(text);
            if (bare) {
                return {
                    kind: bare.type,
                    whatIsBeingDone: bare.full,
                    content: bare.content
                };
            }
            return null;
        }

        const action = typeof parsed.action === "string" ? parsed.action.trim().toLowerCase() : "";
        const whatIsBeingDone = typeof parsed.whatIsBeingDone === "string" ? parsed.whatIsBeingDone.trim() : "";
        const marker = extractWrappingMarker(whatIsBeingDone);

        if (action === "done" || marker?.type === "done") {
            const note =
                (typeof parsed.finalNotes === "string" && parsed.finalNotes.trim()) ||
                (marker?.type === "done" ? marker.content : "") ||
                whatIsBeingDone;
            return {
                kind: "done",
                whatIsBeingDone: whatIsBeingDone || "[DONE:Completed]",
                content: note
            };
        }

        if (action === "error" || marker?.type === "error") {
            const reason =
                (marker?.type === "error" ? marker.content : "") ||
                (typeof parsed.finalNotes === "string" && parsed.finalNotes.trim()) ||
                (typeof parsed.error === "string" && parsed.error.trim()) ||
                whatIsBeingDone ||
                "Orchestrator could not complete the request.";
            return {
                kind: "error",
                whatIsBeingDone: `[ERROR:${reason}]`,
                content: reason
            };
        }

        // Action step (MCP or REST)
        return {
            kind: "call",
            action,
            whatIsBeingDone,
            agentId: typeof parsed.agentId === "string" ? parsed.agentId.trim() : "",
            source: typeof parsed.source === "string" ? parsed.source.trim().toLowerCase() : "",
            toolName: typeof parsed.toolName === "string" ? parsed.toolName.trim() : "",
            toolArgs: parsed.toolArgs,
            taskPrompt: typeof parsed.taskPrompt === "string" ? parsed.taskPrompt.trim() : ""
        };
    }

    async decideNextStep(originalPrompt, sdkHistory, internalSteps, agentsCatalog, vectorContext, mcpClient = null, repairFeedback = null) {
        const useMcp = Boolean(mcpClient);
        const systemPrompt = this.buildSystemPrompt(agentsCatalog, vectorContext, { useMcp, mcpClient });

        const userParts = [
            "Prior conversation:\n" + this.formatConversationHistory(sdkHistory),
            "Current user request:\n" + originalPrompt,
            "Steps taken for current request (" + internalSteps.length + "/" + MAX_STEPS + "):\n" + this.formatStepsForPrompt(internalSteps)
        ];

        if (repairFeedback) {
            userParts.push(
                "IMPORTANT — YOUR PREVIOUS RESPONSE WAS INVALID:\n" +
                repairFeedback +
                "\nReturn a single valid raw JSON object matching one of the allowed shapes."
            );
        }

        const messages = [
            { role: "system", content: systemPrompt },
            { role: "user", content: userParts.join("\n\n") }
        ];

        this.logger.debug("Orchestrator messages: ", messages);
        const { fullText, reasoningText } = await this.loginMode.infer(this.sdk.getSelectedModel(), messages, null);
        const raw = (fullText || reasoningText || "").trim();
        return this.parseDecision(raw);
    }

    async orchestrate(originalPrompt, sdkHistory, onStream = null) {
        const history = [];       // UI-compatible AgentHistory[] (result is always a string for MCP)
        const internalSteps = []; // Rich structured step records for decision LLM & final synthesis
        const apiCallFrequency = new Map();
        const mcpCallCounts = new Map();
        const mcpCallFailures = new Map();
        let consecutiveFailures = 0;

        // ── MCP discovery (once per run, host-aware) ──────────────────────────
        const mcpClient = new McpOrchestratorClient(this.sdk.host);
        const useMcp = await mcpClient.probe().catch(() => false);
        if (useMcp) {
            this.logger.log(`MCP server available at ${mcpClient.baseUrl} — fetching MCP agent catalog`);
            await mcpClient.fetchAgents().catch(e => this.logger.warn("MCP agent fetch failed: " + e));
        } else {
            this.logger.log("MCP server not available — using REST agents only");
        }

        // ── Unified catalog (deduplicated & respecting useSpeficAgentsOnly) ──
        const allAgents = this.sdk.getAllAgents();
        const restAgentList = allAgents.list();
        const isFiltered = Boolean(allAgents.isFiltered);
        const hasMcpAgents = useMcp && mcpClient.mcpAgents.length > 0;
        const agentsCatalog = hasMcpAgents
            ? mcpClient.buildCatalog(restAgentList, { isFiltered })
            : restAgentList;
        const activeMcp = hasMcpAgents && agentsCatalog.some(a => a.source === "mcp");

        // ── vectorDB context (REST-only path; never crash if vector DB is down) ──
        let vectorContext = "(no relevant context found)";
        if (!activeMcp) {
            try {
                const vectorSuggestions = await this.sdk.getVectorDbApiDocSuggestion(originalPrompt, "text");
                vectorContext = Array.isArray(vectorSuggestions) && vectorSuggestions.length
                    ? vectorSuggestions.join("\n---\n")
                    : "(no relevant context found)";
            } catch (e) {
                this.logger.warn("Vector DB suggestion failed, continuing without it: " + e);
            }
        }

        try {
            for (let step = 0; step < MAX_STEPS; step++) {
                // ── Decision with 1 self-repair attempt on invalid JSON/shape ──
                let decision = null;
                let repairFeedback = null;
                let decisionError = null;

                for (let attempt = 0; attempt <= MAX_DECISION_REPAIRS; attempt++) {
                    try {
                        decision = await this.decideNextStep(
                            originalPrompt, sdkHistory, internalSteps, agentsCatalog, vectorContext,
                            activeMcp ? mcpClient : null, repairFeedback
                        );
                        decisionError = null;
                    } catch (e) {
                        decision = null;
                        decisionError = e?.message ?? String(e);
                        repairFeedback = `Failed to parse valid JSON: ${decisionError}`;
                        this.logger.warn(`Decision parse failed (attempt ${attempt + 1}): ${decisionError}`);
                        continue;
                    }

                    if (!decision) {
                        repairFeedback = "Response was empty or not a valid JSON object.";
                        continue;
                    }

                    if (decision.kind === "done" || decision.kind === "error") {
                        break;
                    }

                    // Validate basic call shape before executing
                    if (!decision.agentId && !(activeMcp && decision.toolName)) {
                        repairFeedback = "Missing required \"agentId\" (and \"toolName\" for MCP calls).";
                        decision = null;
                        continue;
                    }
                    if (!decision.whatIsBeingDone) {
                        decision.whatIsBeingDone = decision.toolName
                            ? `Running ${decision.toolName} on ${decision.agentId || "MCP agent"}`
                            : `Running ${decision.agentId}`;
                    }
                    break;
                }

                if (!decision) {
                    const reason = decisionError || repairFeedback || "Orchestrator returned an invalid decision";
                    const msg = await this.buildErrorMarker(reason, internalSteps, originalPrompt);
                    if (onStream) onStream(msg, history);
                    return { msg, history };
                }

                // ── Completion ────────────────────────────────────────────────
                if (decision.kind === "done") {
                    let msg;
                    if (internalSteps.length === 0) {
                        const direct = (decision.content || stripOuterMarkerWrapper(decision.whatIsBeingDone, "DONE") || "Done.").trim();
                        msg = `[DONE:${direct}]`;
                    } else {
                        if (onStream) onStream("Preparing final response...", history);
                        msg = await this.buildFinalResponse(originalPrompt, sdkHistory, internalSteps, decision.content);
                    }
                    if (onStream) onStream(msg, history);
                    return { msg, history };
                }

                // ── Error termination ─────────────────────────────────────────
                if (decision.kind === "error") {
                    const msg = await this.buildErrorMarker(
                        decision.content || "Orchestrator could not complete the request",
                        internalSteps,
                        originalPrompt
                    );
                    if (onStream) onStream(msg, history);
                    return { msg, history };
                }

                if (onStream) onStream(decision.whatIsBeingDone, history);

                // ── Route to MCP or REST ──────────────────────────────────────
                const mcpResolution = activeMcp
                    ? mcpClient.resolveMcpDecision(decision)
                    : { isMcp: false };

                if (mcpResolution.isMcp) {
                    const targetAgentId = mcpResolution.agentId || decision.agentId || "(unknown)";
                    const targetToolName = mcpResolution.toolName || decision.toolName || "(missing)";
                    const taskPrompt = decision.taskPrompt || decision.whatIsBeingDone || `${targetToolName}(${JSON.stringify(decision.toolArgs || {})})`;

                    if (mcpResolution.error) {
                        const errorMessage = mcpResolution.error;
                        history.push({
                            agentId: targetAgentId,
                            taskPrompt,
                            source: "mcp",
                            toolName: targetToolName,
                            error: errorMessage,
                            result: `Failed: ${errorMessage}`
                        });
                        internalSteps.push({
                            ok: false,
                            source: "mcp",
                            agentId: targetAgentId,
                            toolName: targetToolName,
                            toolArgs: decision.toolArgs ?? {},
                            taskPrompt,
                            errorMessage
                        });
                        consecutiveFailures++;
                    } else {
                        // Client-side schema validation BEFORE hitting MCP server
                        const validation = validateToolArgs(mcpResolution.tool, decision.toolArgs);
                        if (!validation.valid) {
                            const sig = formatToolSignature(mcpResolution.tool);
                            const errorMessage =
                                `Invalid arguments for tool "${targetToolName}": ${validation.errors.join("; ")}. ` +
                                `Expected signature: ${sig}`;
                            history.push({
                                agentId: targetAgentId,
                                taskPrompt,
                                source: "mcp",
                                toolName: targetToolName,
                                error: errorMessage,
                                result: `Failed: ${errorMessage}`
                            });
                            internalSteps.push({
                                ok: false,
                                source: "mcp",
                                agentId: targetAgentId,
                                toolName: targetToolName,
                                toolArgs: decision.toolArgs ?? {},
                                taskPrompt,
                                errorMessage
                            });
                            consecutiveFailures++;
                        } else {
                            // Duplicate / loop protection for MCP calls
                            const callKey = `${targetAgentId}|${targetToolName}|${stableArgsString(validation.args)}`;
                            const prevCalls = mcpCallCounts.get(callKey) || 0;
                            const prevFails = mcpCallFailures.get(callKey) || 0;

                            if (prevFails >= MAX_DUPLICATE_MCP_FAILURES || prevCalls >= MAX_DUPLICATE_MCP_CALLS) {
                                const errorMessage = prevFails >= MAX_DUPLICATE_MCP_FAILURES
                                    ? `Blocked repeated failing MCP call "${targetToolName}" with identical arguments (already failed ${prevFails} times). Change parameters, take a prerequisite step, try another tool, or report the error.`
                                    : `Blocked repeated identical MCP call "${targetToolName}" (already executed ${prevCalls} times). Use the previous result, change parameters, or finish the task.`;
                                history.push({
                                    agentId: targetAgentId,
                                    taskPrompt,
                                    source: "mcp",
                                    toolName: targetToolName,
                                    error: errorMessage,
                                    result: `Failed: ${errorMessage}`
                                });
                                internalSteps.push({
                                    ok: false,
                                    source: "mcp",
                                    agentId: targetAgentId,
                                    toolName: targetToolName,
                                    toolArgs: validation.args,
                                    taskPrompt,
                                    errorMessage
                                });
                                consecutiveFailures++;
                            } else {
                                mcpCallCounts.set(callKey, prevCalls + 1);
                                try {
                                    const stepResult = await mcpClient.executeStep({
                                        agentId: targetAgentId,
                                        toolName: targetToolName,
                                        toolArgs: validation.args,
                                        taskPrompt
                                    });

                                    if (stepResult.ok) {
                                        history.push({
                                            agentId: targetAgentId,
                                            taskPrompt,
                                            source: "mcp",
                                            toolName: targetToolName,
                                            result: stepResult.displayResult
                                        });
                                        internalSteps.push({
                                            ok: true,
                                            source: "mcp",
                                            agentId: targetAgentId,
                                            toolName: targetToolName,
                                            toolArgs: validation.args,
                                            taskPrompt,
                                            durationMs: stepResult.durationMs,
                                            rawResult: stepResult.rawResult
                                        });
                                        consecutiveFailures = 0;
                                    } else {
                                        mcpCallFailures.set(callKey, prevFails + 1);
                                        history.push({
                                            agentId: targetAgentId,
                                            taskPrompt,
                                            source: "mcp",
                                            toolName: targetToolName,
                                            error: stepResult.errorMessage,
                                            result: `Failed: ${stepResult.errorMessage}`
                                        });
                                        internalSteps.push({
                                            ok: false,
                                            source: "mcp",
                                            agentId: targetAgentId,
                                            toolName: targetToolName,
                                            toolArgs: validation.args,
                                            taskPrompt,
                                            durationMs: stepResult.durationMs,
                                            errorMessage: stepResult.errorMessage,
                                            rawResult: stepResult.rawResult
                                        });
                                        consecutiveFailures++;
                                    }
                                } catch (e) {
                                    const errorMessage = e?.message ?? String(e);
                                    mcpCallFailures.set(callKey, prevFails + 1);
                                    history.push({
                                        agentId: targetAgentId,
                                        taskPrompt,
                                        source: "mcp",
                                        toolName: targetToolName,
                                        error: errorMessage,
                                        result: `Failed: ${errorMessage}`
                                    });
                                    internalSteps.push({
                                        ok: false,
                                        source: "mcp",
                                        agentId: targetAgentId,
                                        toolName: targetToolName,
                                        toolArgs: validation.args,
                                        taskPrompt,
                                        errorMessage
                                    });
                                    consecutiveFailures++;
                                }
                            }
                        }
                    }
                } else {
                    // REST agent path
                    const taskPrompt = decision.taskPrompt || decision.whatIsBeingDone;
                    if (!decision.agentId || !taskPrompt) {
                        const errorMessage = "REST orchestrator step missing agentId or taskPrompt";
                        history.push({ agentId: decision.agentId || "(unknown)", taskPrompt: taskPrompt || "", error: errorMessage });
                        internalSteps.push({ ok: false, source: "rest", agentId: decision.agentId || "(unknown)", taskPrompt: taskPrompt || "", errorMessage });
                        consecutiveFailures++;
                    } else {
                        try {
                            const agentResult = await this.sdk.callAgent(decision.agentId, taskPrompt, history, apiCallFrequency);
                            const isErrorObj = agentResult && typeof agentResult === "object" && typeof agentResult.errorMessage === "string";
                            history.push({ agentId: decision.agentId, taskPrompt, result: agentResult });
                            internalSteps.push({
                                ok: !isErrorObj,
                                source: "rest",
                                agentId: decision.agentId,
                                taskPrompt,
                                rawResult: agentResult,
                                errorMessage: isErrorObj ? agentResult.errorMessage : null
                            });
                            consecutiveFailures = isErrorObj ? consecutiveFailures + 1 : 0;
                        } catch (e) {
                            const errorMessage = e?.message ?? String(e);
                            history.push({ agentId: decision.agentId, taskPrompt, error: errorMessage });
                            internalSteps.push({
                                ok: false,
                                source: "rest",
                                agentId: decision.agentId,
                                taskPrompt,
                                errorMessage
                            });
                            consecutiveFailures++;
                        }
                    }
                }

                if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
                    const last = internalSteps[internalSteps.length - 1];
                    const reason = last?.errorMessage || "repeated failures";
                    const msg = await this.buildErrorMarker(
                        "Agent " + (last?.agentId || decision.agentId) + " failed " + consecutiveFailures + " times in a row: " + reason,
                        internalSteps, originalPrompt
                    );
                    if (onStream) onStream(msg, history);
                    return { msg, history };
                }
            }

            const msg = await this.buildErrorMarker(
                "Orchestration exceeded maximum steps (" + MAX_STEPS + ") without completing",
                internalSteps, originalPrompt
            );
            if (onStream) onStream(msg, history);
            return { msg, history };

        } finally {
            if (useMcp) await mcpClient.close().catch(e => this.logger.warn("Failed to close MCP session: " + e));
        }
    }

    async buildFinalResponse(originalPrompt, sdkHistory, internalSteps, completionNote = "") {
        const stepsContext = this.formatStepsForPrompt(internalSteps, {
            totalBudget: SYNTHESIS_HISTORY_TOTAL_BUDGET,
            stepCap: SYNTHESIS_STEP_CAP,
            recentStepCap: SYNTHESIS_STEP_CAP
        });

        const fallback = (completionNote && completionNote.trim()) ||
            internalSteps
                .filter(s => s.ok)
                .map(s => (typeof s.rawResult === "string" ? s.rawResult : JSON.stringify(s.rawResult, null, 2)))
                .join("\n\n") ||
            "Task completed.";

        try {
            const messages = [
                {
                    role: "system",
                    content:
                        "You write the final response to the user after executing one or more actions on their behalf.\n" +
                        "Rules:\n" +
                        "- Answer the user's original request directly, thoroughly, and accurately using ONLY facts present in the step outputs and conversation.\n" +
                        "- Preserve ALL key details verbatim: exact names, IDs, paths, URLs, numbers, counts, dates, versions, commit hashes, CVE details, SQL rows, HTTP status codes, build results, and relevant code or command outputs.\n" +
                        "- Do NOT omit important items, silently summarize away rows/fields, or drop warnings/errors.\n" +
                        "- If any step failed or a task was only partially completed, clearly state what succeeded and what failed (with the exact reason). Never claim a failed step succeeded.\n" +
                        "- Format clearly in Markdown (use tables, bullet lists, or fenced code blocks where appropriate).\n" +
                        "- Do NOT mention internal orchestration mechanics (like 'source: mcp', 'JSON-RPC', 'toolArgs', or 'internalSteps').\n" +
                        "- Return ONLY the final answer text — do NOT wrap it in JSON or in [DONE:...]."
                },
                {
                    role: "user",
                    content:
                        "Prior conversation:\n" + this.formatConversationHistory(sdkHistory) +
                        "\n\nOriginal user request:\n" + originalPrompt +
                        (completionNote ? "\n\nCompletion note:\n" + completionNote : "") +
                        "\n\nExecuted steps and exact results:\n" + stepsContext
                }
            ];

            this.logger.debug("Final synthesis messages: ", messages);
            const { fullText, reasoningText } = await this.loginMode.infer(this.sdk.getSelectedModel(), messages, null);
            let answer = (fullText || reasoningText || "").trim();
            answer = stripOuterMarkerWrapper(answer, "DONE");
            if (answer) {
                return `[DONE:${answer}]`;
            }
        } catch (e) {
            this.logger.warn("Failed to synthesize final response via LLM, using fallback: " + e);
        }

        return `[DONE:${fallback}]`;
    }

    async buildErrorMarker(reason, internalSteps, originalPrompt = null) {
        const steps = Array.isArray(internalSteps) ? internalSteps : [];
        const completedSteps = steps
            .filter(s => s.ok !== false && s.error === undefined && !(s.result && typeof s.result === "object" && s.result.errorMessage))
            .map(s => ({
                agentId: s.agentId,
                taskPrompt: s.taskPrompt,
                toolName: s.toolName || undefined,
                status: "completed"
            }));

        const failures = steps
            .filter(s => s.ok === false || s.error || (s.result && typeof s.result === "object" && s.result.errorMessage))
            .map(s => ({
                agentId: s.agentId,
                taskPrompt: s.taskPrompt,
                toolName: s.toolName || undefined,
                error: s.errorMessage || s.error || s.result?.errorMessage
            }));

        const fallbackSummary = completedSteps.length
            ? reason + " | Completed before failure: " + JSON.stringify(completedSteps.map(h => ({
                agentId: h.agentId,
                taskPrompt: h.taskPrompt
            })))
            : reason + " | No steps completed before failure.";

        try {
            const messages = [
                {
                    role: "system",
                    content:
                        "You write concise, friendly, accurate end-user error summaries for an application orchestrator. " +
                        "Explain what the request was trying to do, why it could not finish (including key actionable details like missing tools, invalid paths, or build errors), and what work was already completed. " +
                        "Use plain language, avoid raw stack traces and internal plumbing names unless helpful to the user. " +
                        "Do not invent missing outcomes or claim failed work succeeded. " +
                        "Respond with 2-4 short sentences as plain text, with no markdown fences, JSON, or [ERROR:] wrapper."
                },
                {
                    role: "user",
                    content:
                        "Original request:\n" + (originalPrompt || "Not provided") + "\n\n" +
                        "Failure reason:\n" + reason + "\n\n" +
                        "Completed steps:\n" + JSON.stringify(completedSteps) + "\n\n" +
                        "Failed steps:\n" + JSON.stringify(failures)
                }
            ];

            this.logger.debug("Error marker messages: ", messages);
            const { fullText, reasoningText } = await this.loginMode.infer(this.sdk.getSelectedModel(), messages, null);
            let userSummary = (fullText || reasoningText || "").trim();

            userSummary = userSummary
                .replace(/^```(?:text)?\s*/i, "")
                .replace(/```\s*$/, "")
                .trim();
            userSummary = stripOuterMarkerWrapper(userSummary, "ERROR");

            if (userSummary) {
                return "[ERROR:" + userSummary + "]";
            }
        } catch (e) {
            this.logger.log("Failed to format orchestration error via LLM: " + e);
        }

        return "[ERROR:" + fallbackSummary + "]";
    }
}
