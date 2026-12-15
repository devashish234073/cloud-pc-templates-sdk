import { Logger } from "./logger.mjs";
import { safeParseJson } from "./safeParseJson.mjs";
import { McpOrchestratorClient } from "./mcpOrchestratorClient.mjs";

const MAX_STEPS = 20;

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

    buildSystemPrompt(agentsCatalog, vectorContext) {
        return "You are an orchestrator deciding the next step to fulfill a user's request using a set of agents.\n" +
            "Available agents:\n" + JSON.stringify(agentsCatalog) + "\n\n" +
            "Relevant context:\n" + vectorContext + "\n\n" +
            "You are given the original user request and the history of steps already taken.\n" +
            "Each history entry has: agentId, taskPrompt, and either result (success) or error (failure).\n\n" +
            "CRITICAL — task granularity:\n" +
            "Each taskPrompt you issue must describe exactly ONE atomic action for the chosen agent — the smallest " +
            "unit of work that agent can perform in a single call. Do not bundle multiple distinct actions into one " +
            "taskPrompt, even if they are related or would logically happen together. If you are unsure whether an " +
            "action is atomic, assume it is not and split it further. If the overall request requires several " +
            "actions from one or more agents, plan to reach [DONE:...] only after issuing one step per action, " +
            "using the result of each prior step to inform the next.\n\n" +
            "Reacting to a failed step:\n" +
            "If the most recent history entry has an 'error' field, adapt the task based on the failure rather than changing intent blindly. You may retry the same or a more specific atomic action when useful. " +
            "A single failed step is not by itself grounds to emit [ERROR:...] — only do so after a reasonable " +
            "adaptation attempt still cannot make progress, or the request requires a capability no available " +
            "agent has.\n\n" +
            "Deciding when you're done:\n" +
            "Emit [DONE:...] only when every part of the original request has been addressed — re-check the " +
            "original request against the full step history before concluding, not just the outcome of the most " +
            "recent step.\n\n" +
            "Staying in scope:\n" +
            "Only take actions that directly progress the original request. Do not perform cleanup, deletion, verification, or maintenance actions unless the user explicitly asked for them.\n" +
            "Failure handling:\n" +
            "If an history entry contains result.errorMessage, that step failed even though no exception was thrown. An agent 'isn't running' error cannot be solved by calling that same agent again; try an available alternative agent or emit [ERROR]. Retrying is allowed when the task is made more specific or uses corrected parameters. " +
            "Do not expand scope after success:\n" +
            "After an agent returns a successful result, first compare that result against the original request. " +
            "If the result contains the requested information, emit [DONE:...] immediately. Do not call another agent merely to fetch or reformat information that was already retrieved successfully. " +
            "If there are vague instructions in original request ask for clarification. " +
            "Completion markers belong ONLY in whatIsBeingDone. Never put [DONE:...] or [ERROR:...] in taskPrompt, agentId, or after the JSON object. " +
            "For completion, return only {\"whatIsBeingDone\":\"[DONE:<summary>]\"}; do not include agentId or taskPrompt.\n\n" +
            "Decide the single next step required.\n" +
            "Respond with ONLY raw JSON, no markdown fences, no commentary, in exactly ONE of these shapes:\n" +
            '1. Call an agent next: {"whatIsBeingDone": "short present-tense description of this step", "agentId": "<id>", "taskPrompt": "<ONE atomic instruction for that agent>"}\n' +
            '2. Request fully satisfied: {"whatIsBeingDone": "[DONE:<final response summarizing everything that was done, for the user]"}\n' +
            '3. Cannot proceed / fatal error: {"whatIsBeingDone": "[ERROR:<explanation for the user, after adaptation attempts failed>]"}\n' +
            "Never fabricate an agent response. Never return more than one shape.";
    }

    formatConversationHistory(sdkHistory) {
        if (!Array.isArray(sdkHistory) || sdkHistory.length <= 1) return "(none)";
        // Exclude the last entry because it is the current originalPrompt
        return sdkHistory
            .slice(0, -1)
            .filter(m => m && (m.role === "user" || m.role === "assistant"))
            .map(m => `${m.role.toUpperCase()}: ${m.content}`)
            .join("\n");
    }

    async decideNextStep(originalPrompt, sdkHistory, history, agentsCatalog, vectorContext, mcpClient = null) {
        const basePrompt = this.buildSystemPrompt(agentsCatalog, vectorContext);
        const systemPrompt = mcpClient
            ? mcpClient.buildSystemPrompt(agentsCatalog, basePrompt)
            : basePrompt;

        const messages = [
            { role: "system", content: systemPrompt },
            {
                role: "user",
                content:
                    "Prior conversation:\n" + this.formatConversationHistory(sdkHistory) +
                    "\n\nCurrent user request:\n" + originalPrompt +
                    "\n\nSteps taken for current request:\n" + (history.length ? JSON.stringify(history) : "(none yet)")
            }
        ];
        this.logger.debug("Orchestrator messages: ", messages);
        const { fullText, reasoningText } = await this.loginMode.infer(this.sdk.getSelectedModel(), messages, null);
        const raw = (fullText || reasoningText || "").trim();

        // Fallback: if model emits bare [DONE:...] or [ERROR:...] without JSON wrapper
        const bareMarker = raw.match(/\[(DONE|ERROR):[\s\S]*\]/);
        try {
            const parsed = safeParseJson(raw);
            if (parsed && typeof parsed === "object") return parsed;
        } catch (_) {
            if (bareMarker) return { action: bareMarker[1].toLowerCase(), whatIsBeingDone: bareMarker[0] };
            throw _;
        }
        if (bareMarker) return { action: bareMarker[1].toLowerCase(), whatIsBeingDone: bareMarker[0] };
        return null;
    }

    async orchestrate(originalPrompt, sdkHistory, onStream = null) {
        const history = [];
        const apiCallFrequency = new Map();
        let consecutiveFailures = 0;
        const MAX_CONSECUTIVE_FAILURES = 3;

        // ── MCP discovery (once per run) ──────────────────────────────────────
        const mcpClient = new McpOrchestratorClient();
        mcpClient.setLlm(this.loginMode, () => this.sdk.getSelectedModel());
        const useMcp = await mcpClient.probe().catch(() => false);
        if (useMcp) {
            this.logger.log("MCP server available — fetching MCP agent catalog");
            await mcpClient.fetchAgents().catch(e => this.logger.warn("MCP agent fetch failed: " + e));
        } else {
            this.logger.log("MCP server not available — using REST agents only");
        }

        // ── Unified catalog ───────────────────────────────────────────────────
        const restAgentList = this.sdk.getAllAgents().list();
        const agentsCatalog = useMcp ? mcpClient.buildCatalog(restAgentList) : restAgentList;

        // ── vectorDB context (REST path only; skipped entirely when MCP is active) ──
        let vectorContext = "(no relevant context found)";
        if (!useMcp) {
            const vectorSuggestions = await this.sdk.getVectorDbApiDocSuggestion(originalPrompt, "text");
            vectorContext = Array.isArray(vectorSuggestions) && vectorSuggestions.length
                ? vectorSuggestions.join("\n---\n")
                : "(no relevant context found)";
        }

        try {
            for (let step = 0; step < MAX_STEPS; step++) {
                let decision;
                try {
                    decision = await this.decideNextStep(
                        originalPrompt, sdkHistory, history, agentsCatalog, vectorContext,
                        useMcp ? mcpClient : null
                    );
                } catch (e) {
                    const msg = await this.buildErrorMarker(e?.message ?? String(e), history, originalPrompt);
                    if (onStream) onStream(msg, history);
                    return { msg, history };
                }

                if (!decision || typeof decision.whatIsBeingDone !== "string") {
                    const msg = await this.buildErrorMarker("Orchestrator returned an invalid decision", history, originalPrompt);
                    if (onStream) onStream(msg, history);
                    return { msg, history };
                }

                if (onStream) onStream(decision.whatIsBeingDone, history);

                if (decision.whatIsBeingDone.startsWith("[DONE:") || decision.whatIsBeingDone.startsWith("[ERROR:")) {
                    return { msg: decision.whatIsBeingDone, history };
                }

                if (!decision.agentId || !decision.taskPrompt) {
                    const msg = await this.buildErrorMarker("Orchestrator step missing agentId or taskPrompt", history, originalPrompt);
                    if (onStream) onStream(msg, history);
                    return { msg, history };
                }

                // ── Route to MCP or REST ──────────────────────────────────────
                if (useMcp && decision.source === "mcp") {
                    if (!decision.toolName) {
                        history.push({ agentId: decision.agentId, taskPrompt: decision.taskPrompt, error: "MCP step missing toolName" });
                        consecutiveFailures++;
                    } else {
                        try {
                            const result = await mcpClient.executeStep(decision);
                            history.push({ agentId: decision.agentId, taskPrompt: decision.taskPrompt, source: "mcp", toolName: decision.toolName, result });
                            consecutiveFailures = 0;
                        } catch (e) {
                            history.push({ agentId: decision.agentId, taskPrompt: decision.taskPrompt, source: "mcp", toolName: decision.toolName, error: e?.message ?? String(e) });
                            consecutiveFailures++;
                        }
                    }
                } else {
                    try {
                        const agentResult = await this.sdk.callAgent(decision.agentId, decision.taskPrompt, history, apiCallFrequency);
                        history.push({ agentId: decision.agentId, taskPrompt: decision.taskPrompt, result: agentResult });

                        if (agentResult && typeof agentResult === "object" && typeof agentResult.errorMessage === "string") {
                            consecutiveFailures++;
                        } else {
                            consecutiveFailures = 0;
                        }
                    } catch (e) {
                        const errorMessage = e?.message ?? String(e);
                        history.push({ agentId: decision.agentId, taskPrompt: decision.taskPrompt, error: errorMessage });
                        consecutiveFailures++;
                    }
                }

                if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
                    const last = history[history.length - 1];
                    const reason = last?.error || last?.result?.errorMessage || "repeated failures";
                    const msg = await this.buildErrorMarker(
                        "Agent " + decision.agentId + " failed " + consecutiveFailures + " times in a row: " + reason,
                        history, originalPrompt
                    );
                    if (onStream) onStream(msg, history);
                    return { msg, history };
                }
            }

            const msg = await this.buildErrorMarker(
                "Orchestration exceeded maximum steps (" + MAX_STEPS + ") without completing",
                history, originalPrompt
            );
            if (onStream) onStream(msg, history);
            return { msg, history };

        } finally {
            if (useMcp) await mcpClient.close().catch(e => this.logger.warn("Failed to close MCP session: " + e));
        }
    }

    async buildErrorMarker(reason, history, originalPrompt = null) {
        const completedSteps = history
            .filter(h => h.result !== undefined)
            .map(h => ({
                agentId: h.agentId,
                taskPrompt: h.taskPrompt,
                status: h.result && typeof h.result === "object" && h.result.errorMessage
                    ? "failed: " + h.result.errorMessage
                    : "completed"
            }));

        const failures = history
            .filter(h => h.error)
            .map(h => ({ agentId: h.agentId, taskPrompt: h.taskPrompt, error: h.error }));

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
                        "You write concise, friendly end-user error summaries for an application orchestrator. " +
                        "Explain what the request was trying to do, why it could not finish, and what work was completed. " +
                        "Use plain language, avoid raw JSON, stack traces, internal model details, and technical implementation names unless necessary. " +
                        "Do not invent missing outcomes or suggest that work succeeded. " +
                        "Respond with 2-4 short sentences as plain text, with no markdown, JSON, or [ERROR:] wrapper."
                },
                {
                    role: "user",
                    content:
                        "Original request:\n" + (originalPrompt || "Not provided") + "\n\n" +
                        "Technical failure reason:\n" + reason + "\n\n" +
                        "Completed or failed agent steps:\n" + JSON.stringify(completedSteps) + "\n\n" +
                        "Exception failures:\n" + JSON.stringify(failures)
                }
            ];

            this.logger.debug("Error marker messages: ", messages);
            const { fullText, reasoningText } = await this.loginMode.infer(this.sdk.getSelectedModel(), messages, null);
            let userSummary = (fullText || reasoningText || "").trim();

            userSummary = userSummary
                .replace(/^```(?:text)?\s*/i, "")
                .replace(/```\s*$/, "")
                .replace(/^\[ERROR:\s*/i, "")
                .replace(/\]$/g, "")
                .trim();

            if (userSummary) {
                return "[ERROR:" + userSummary + "]";
            }
        } catch (e) {
            this.logger.log("Failed to format orchestration error via LLM: " + e);
        }

        return "[ERROR:" + fallbackSummary + "]";
    }
}
