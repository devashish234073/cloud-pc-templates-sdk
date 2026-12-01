import { Logger } from "./logger.mjs";
import { safeParseJson } from "./safeParseJson.mjs";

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
            "If the most recent history entry has an 'error' field, do not repeat the identical taskPrompt. " +
            "Instead, based on the error message: split the action into smaller pieces if it was too broad for a " +
            "single call, rephrase it if the agent may have misunderstood the intent, try a different available " +
            "agent if a better fit exists, or skip to a different remaining action if this one is not achievable. " +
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
            "If an history entry contains result.errorMessage, that step failed even though no exception was thrown. An agent 'isn't running' error cannot be solved by calling that same agent again; try an available alternative agent or emit [ERROR]. Do not repeat an identical or semantically equivalent task prompt.\n\n" +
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

    async decideNextStep(originalPrompt, sdkHistory, history, agentsCatalog, vectorContext) {
        const messages = [
            { role: "system", content: this.buildSystemPrompt(agentsCatalog, vectorContext) },
            ...sdkHistory,
            {
                role: "user",
                content: "Original request:\n" + originalPrompt +
                    "\n\nSteps so far:\n" + (history.length ? JSON.stringify(history) : "(none yet)")
            }
        ];
        this.logger.debug("Orchestrator messages: ", messages);
        let {fullText, reasoningText} = await this.loginMode.infer(this.sdk.getSelectedModel(), messages, null);
        return safeParseJson(fullText || reasoningText);
    }

    async orchestrate(originalPrompt, sdkHistory, onStream = null) {
        const history = [];
        let consecutiveFailures = 0;
        const MAX_CONSECUTIVE_FAILURES = 3;

        const vectorSuggestions = await this.sdk.getVectorDbApiDocSuggestion(originalPrompt, "text");
        const vectorContext = Array.isArray(vectorSuggestions) && vectorSuggestions.length
            ? vectorSuggestions.join("\n---\n")
            : "(no relevant context found)";

        const agentsCatalog = this.buildAgentsCatalog();

        for (let step = 0; step < MAX_STEPS; step++) {
            let decision;
            try {
                decision = await this.decideNextStep(originalPrompt, sdkHistory, history, agentsCatalog, vectorContext);
            } catch (e) {
                const msg = await this.buildErrorMarker(e?.message ?? String(e), history, originalPrompt);
                if (onStream) onStream(msg, history);
                return {msg,history};
            }

            if (!decision || typeof decision.whatIsBeingDone !== "string") {
                const msg = await this.buildErrorMarker("Orchestrator returned an invalid decision", history, originalPrompt);
                if (onStream) onStream(msg, history);
                return {msg,history};
            }

            if (onStream) onStream(decision.whatIsBeingDone, history);

            if (decision.whatIsBeingDone.startsWith("[DONE:") || decision.whatIsBeingDone.startsWith("[ERROR:")) {
                return {msg: decision.whatIsBeingDone, history};
            }

            if (!decision.agentId || !decision.taskPrompt) {
                const msg = await this.buildErrorMarker("Orchestrator step missing agentId or taskPrompt", history, originalPrompt);
                if (onStream) onStream(msg, history);
                return {msg,history};
            }

            // Normalize the current step for repeated-step detection
            const currentStepSignature = this.normalizeStep(decision.agentId, decision.taskPrompt);

            // Check the entire history: small prompt rephrases are normalized together.
            const isRepeatedStep = history.some(h =>
                this.normalizeStep(h.agentId, h.taskPrompt) === currentStepSignature
            );
            if (isRepeatedStep) {
                const msg = await this.buildErrorMarker("Detected a repeated step, halting to avoid loops", history, originalPrompt);
                if (onStream) onStream(msg, history);
                return {msg,history};
            }

            try {
                const agentResult = await this.sdk.callAgent(decision.agentId, decision.taskPrompt, history);
                history.push({ agentId: decision.agentId, taskPrompt: decision.taskPrompt, result: agentResult });

                if (agentResult && typeof agentResult === "object" && typeof agentResult.errorMessage === "string") {
                    consecutiveFailures++;
                    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
                        const msg = await this.buildErrorMarker(
                            "Agent " + decision.agentId + " failed " + consecutiveFailures + " times in a row: " + agentResult.errorMessage,
                            history,
                            originalPrompt
                        );
                        if (onStream) onStream(msg, history);
                        return {msg,history};
                    }
                } else {
                    consecutiveFailures = 0;
                }
                
            } catch (e) {
                const errorMessage = e?.message ?? String(e);
                history.push({ agentId: decision.agentId, taskPrompt: decision.taskPrompt, error: errorMessage });
                consecutiveFailures++;

                if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
                    const msg = await this.buildErrorMarker(
                        "Agent " + decision.agentId + " failed " + consecutiveFailures + " times in a row: " + errorMessage,
                        history,
                        originalPrompt
                    );
                    if (onStream) onStream(msg, history);
                    return {msg,history};
                }
            }
        }

        const msg = await this.buildErrorMarker(
            "Orchestration exceeded maximum steps (" + MAX_STEPS + ") without completing",
            history,
            originalPrompt
        );
        if (onStream) onStream(msg, history);
        return {msg,history};
    }

    normalizeStep(agentId, taskPrompt) {
        const normalizedPrompt = String(taskPrompt)
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, " ")
            .replace(/\s+/g, " ")
            .trim();
        return String(agentId).toLowerCase().trim() + "|" + normalizedPrompt;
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
            const {fullText, reasoningText} = await this.loginMode.infer(this.sdk.getSelectedModel(), messages, null);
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