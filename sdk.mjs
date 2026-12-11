import { LoginMode } from "./loginMode.mjs";
import { Logger } from "./logger.mjs";
import { VectorDB } from "./vectordb.mjs";
import { Agents } from "./agents.mjs";
import { SystemOne } from "./systemone.mjs";
import { AgentCallResolver } from "./agentCallResolver.mjs";
import { Orchestrator } from "./orchestrator.mjs";
import { toBase64 } from "./utils.mjs";

export class Sdk {
    logger = new Logger("Sdk");
    loginMode;
    agentCallResolver;
    messageHistory = [];
    messageHistoryMetaData = [];
    selectedModel = null;
    vectorDb;
    agents;
    systemOne;
    host;
    constructor(loginModeId, systemPrompt = null, host = "http://localhost") {
        this.host = host;
        this.loginMode = new LoginMode(host, loginModeId);
        this.systemOne = new SystemOne(host);
        this.vectorDb = new VectorDB(host);
        this.agents = new Agents(host);
        if (systemPrompt) {
            this.pushMessageHistory({ role: "system", content: systemPrompt });
        }
        this.agentCallResolver = new AgentCallResolver(this, this.loginMode);
    }

    useSpeficAgentsOnly(agentIds) {
        this.agents = new Agents(this.host, agentIds);
    }

    changeLoginMode(loginModeId) {
        this.loginMode = new LoginMode(this.host, loginModeId);
        this.agentCallResolver = new AgentCallResolver(this, this.loginMode);
    }

    getSelectedModel() {
        return this.selectedModel;
    }

    getSystemOne() {
        return this.systemOne;
    }

    setSelectedModel(modelName) {
        this.selectedModel = modelName;
    }

    async getVectorDbApiDocSuggestion(prompt, attribute = null) {
        return await this.vectorDb.getSuggestion(prompt, attribute);
    }

    getAgentById(agentId) {
        return this.agents.getAgentById(agentId);
    }

    getAllAgents() {
        return this.agents;
    }

    async listModels() {
        const models = await this.loginMode.listModels();
        for (let k in models) {
            this.logger.log("Available model: " + k);
        }
        return models;
    }

    async selectModel(modelName) {
        if (await this.loginMode.containsModel(modelName)) {
            this.selectedModel = modelName;
            this.logger.log("Selected model: " + modelName);
        } else {
            throw new Error("Model " + modelName + " is not available for login mode " + this.loginMode.id);
        }
    }

    async callAgent(agentId, prompt, history = [], apiCallFrequency = null) {
        const agent = this.getAgentById(agentId);
        if (!agent) {
            throw new Error("Agent not found");
        }

        const isUp = await agent.login();
        if (!isUp) {
            const details = agent.getDetails();
            return {
                errorMessage: `${details.name} isn't running. Start it first using appropriate npx command e.g. npx cloud-pc-templates ai agents startAllOn docker for starting agents in docker or use 'linux' for linux machine.`,
                retryable: true
            };
        }

        if (!this.selectedModel) {
            this.selectedModel = await this.loginMode.getFirstModel();
            if (!this.selectedModel) {
                throw new Error("No model selected and no available models for login mode " + this.loginMode.id);
            }
        }

        let structured;
        try {
            structured = await this.agentCallResolver.resolveAgentCall(agent, prompt, history);
        } catch (resolveError) {
            return await this.agentCallResolver.buildAgentError(prompt, null, resolveError);
        }

        const frequencyCheck = this.trackApiCallFrequency(apiCallFrequency, structured);
        if (frequencyCheck.tracked && frequencyCheck.frequency > 5) {
            return {
                errorMessage: `Repeated API call blocked after 3 executions: ${frequencyCheck.method} ${frequencyCheck.path}`,
                retryable: false,
                blockedRepeatedCall: true,
                apiCallKey: frequencyCheck.apiCallKey,
                frequency: frequencyCheck.frequency
            };
        }

        try {
            const agentResponse = await agent.call(structured.httpMethod, structured.path, structured.body ?? null);
            return await this.agentCallResolver.summarizeAgentResponse(prompt, structured, agentResponse);
        } catch (callError) {
            return await this.agentCallResolver.buildAgentError(prompt, structured, callError);
        }
    }

    async chatAgentMode(message, onStream = null) {
        try {
            this.pushMessageHistory({ role: "user", content: message });

            if (!this.selectedModel) {
                this.selectedModel = await this.loginMode.getFirstModel();
                if (!this.selectedModel) {
                    throw new Error("No model selected and no available models for login mode " + this.loginMode.id + ". Please use one of the npx command from loginMode card to login and select a model.");
                }
            }

            let orchestrator = new Orchestrator(this, this.loginMode);

            const finalMarker = await orchestrator.orchestrate(message, this.messageHistory, onStream);
            const content = this.extractMarkerContent(finalMarker.msg);
            this.pushMessageHistory({ role: "assistant", content }, finalMarker.history);
            return content;
        } catch (e) {
            this.logger.log(e);
            const errText = String(e);
            if (onStream) onStream("[ERROR:" + errText + "]", null);
            this.pushMessageHistory({ role: "assistant", content: errText });
            return errText;
        }
    }

    extractMarkerContent(marker) {
        const done = marker.match(/^\[DONE:([\s\S]*)\]$/);
        if (done) return done[1];
        const err = marker.match(/^\[ERROR:([\s\S]*)\]$/);
        if (err) return err[1];
        return marker;
    }

    async chat(message, selectedModel = null, onStream = null) {
        try {
            this.pushMessageHistory({ role: "user", content: message });

            if (selectedModel) {
                this.selectModel(selectedModel);
            }
            if (!this.selectedModel) {
                this.selectedModel = await this.loginMode.getFirstModel();
                if (!this.selectedModel) {
                    throw new Error("No model selected and no available models for login mode " + this.loginMode.id + ". Please use one of the npx command from loginMode card to login and select a model.");
                }
            }
            let {fullText, reasoningText} = await this.loginMode.infer(this.selectedModel, this.messageHistory, onStream);
            if (onStream) onStream(null);
            this.pushMessageHistory({ role: "assistant", content: fullText || reasoningText });
            return fullText || reasoningText;
        } catch (e) {
            this.logger.log(e);
            this.pushMessageHistory({ role: "assistant", content: String(e) });
            return String(e);
        }
    }

    pushMessageHistory(message, agentHistory = null) {
        this.messageHistory.push(message);
        this.messageHistoryMetaData.push({
            timestamp: new Date(),
            modelUsed: this.selectedModel,
            agentHistory: agentHistory ? [...agentHistory] : null
        });
    }

    getChatHistory() {
        return [...this.messageHistory];
    }

    getChatHistoryWithMetadata() {
        return this.messageHistory.map((msg, index) => ({
            ...msg,
            metadata: this.messageHistoryMetaData[index]
        }));
    }

    setMessageHistory(historyWithMetadata) {
        if (!Array.isArray(historyWithMetadata)) {
            throw new Error("Message history must be an array");
        }

        const messageHistory = [];
        const messageHistoryMetaData = [];

        historyWithMetadata.forEach((entry, index) => {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
                throw new Error("Message history entry at index " + index + " must be an object");
            }

            if (!Object.prototype.hasOwnProperty.call(entry, "metadata")) {
                throw new Error("Message history entry at index " + index + " must include metadata");
            }

            const { metadata, ...message } = entry;

            if (!message.role || typeof message.role !== "string") {
                throw new Error("Message history entry at index " + index + " must include a string role");
            }

            if (!Object.prototype.hasOwnProperty.call(message, "content")) {
                throw new Error("Message history entry at index " + index + " must include content");
            }

            if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
                throw new Error("Message history metadata at index " + index + " must be an object");
            }

            messageHistory.push({ ...message });
            messageHistoryMetaData.push({ ...metadata });
        });

        this.messageHistory = messageHistory;
        this.messageHistoryMetaData = messageHistoryMetaData;
    }

    clearChatHistory() {
        this.messageHistory = [];
        this.messageHistoryMetaData = [];
    }

    async getLoginModeHealthCheckUrl() {
        return await this.loginMode.getHealthCheckUrl();
    }

    hasMeaningfulPayload(value) {
        if (value === null || value === undefined) return false;
        if (typeof value === "string") return value.trim().length > 0;
        if (Array.isArray(value)) return value.length > 0;
        if (typeof value === "object") return Object.keys(value).length > 0;
        return true;
    }

    stablePayloadString(value) {
        const normalize = (item) => {
            if (Array.isArray(item)) return item.map(normalize);
            if (item && typeof item === "object") {
                return Object.keys(item).sort().reduce((result, key) => {
                    result[key] = normalize(item[key]);
                    return result;
                }, {});
            }
            return item;
        };
        return JSON.stringify(normalize(value));
    }

    trackApiCallFrequency(apiCallFrequency, structured) {
        if (!(apiCallFrequency instanceof Map) || !structured || typeof structured !== "object") return { tracked: false };

        const method = String(structured.httpMethod || "").toUpperCase().trim();
        const path = String(structured.path || "").trim();
        if (!method || !path) return { tracked: false };

        const queryString = path.includes("?") ? path.slice(path.indexOf("?") + 1) : "";
        const explicitParams = structured.params ?? structured.queryParams;
        const body = structured.body;

        const payloadParts = {};
        if (queryString) payloadParts.params = queryString;
        if (this.hasMeaningfulPayload(explicitParams)) payloadParts.params = explicitParams;
        if (this.hasMeaningfulPayload(body)) payloadParts.body = body;

        if (Object.keys(payloadParts).length === 0) return { tracked: false };

        const payloadString = this.stablePayloadString(payloadParts);
        const payloadBase64 = toBase64(method + "|" + path + "|" + payloadString);
        const apiCallKey = method + "|" + path + "|" + payloadBase64;
        const frequency = (apiCallFrequency.get(apiCallKey) || 0) + 1;
        this.logger.log(`frequency of API call ${method} ${path} with payload Base64 ${payloadBase64}: ${frequency}`);
        apiCallFrequency.set(apiCallKey, frequency);

        return { tracked: true, apiCallKey, frequency, method, path, payloadBase64 };
    }
}

/*let sdk = new Sdk("ollamacloud");
sdk.setSelectedModel("gpt-oss:120b");
sdk.listModels();
let response1 = await sdk.chat("Who are you?",null, (token) => {
    process.stdout.write(token);
});
let response2 = await sdk.chat("Hello");

console.log("\n---");
console.log(sdk.getChatHistory());
let agentResponse = await sdk.callAgent(
    'playwright connector',
    'Go to https://cloud-pc-templates.com/ and tell me what all you see'
);
console.log(agentResponse);*/
