import { Logger } from "./logger.mjs";
let registry = [
    { "id": "huggingface", "port": 3003 },
    { "id": "ollamacloud", "port": 3004 },
    { "id": "ollamalocal", "port": 3005 },
    { "id": "deepseek", "port": 3006 },
    { "id": "sarvam", "port": 3007 },
    { "id": "gemini", "port": 3008 }
];

const UNIFIED_ROUTES = {
    huggingface: "huggingface",
    ollamacloud: "ollama",
    ollamalocal: "ollamaoffline",
    deepseek: "deepseek",
    sarvam: "sarvam",
    gemini: "gemini"
};

let registryMap = Object.fromEntries(registry.map(item => [item.id, item]));
const LOGIN_RATE_LIMIT_MS = 2 * 60 * 1000;

export class LoginMode {
    host;
    id;
    logger = new Logger("LoginMode");
    availableModels;
    lastSuccessfulLoginAt = null;
    endpoint = null;
    constructor(host, id) {
        if (!registryMap[id]) {
            throw new Error("Invalid login mode id: " + id + ". Available modes: " + Object.keys(registryMap).join(", "));
        }
        this.host = host;
        this.id = id;
    }
    getDetails() {
        return registryMap[this.id];
    }

    getBaseForPort(port) {
        const rawBase = this.host.replace(/\/$/, "");
        const base = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawBase)
            ? rawBase
            : `http://${rawBase}`;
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

    async resolveEndpoint() {
        const fallback = {
            unified: false,
            port: this.getDetails().port,
            baseUrl: this.getBaseForPort(this.getDetails().port),
            modelsPath: "/v1/models"
        };

        const healthUrl = this.getBaseForPort(3000) + "/health";
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 1500);
        try {
            const response = await fetch(healthUrl, { signal: controller.signal });
            if (!response.ok && response.status !== 304) return fallback;

            const health = await response.json();
            if (health.status !== "UP" || health.service !== "express-backend") return fallback;

            const route = UNIFIED_ROUTES[this.id];
            return {
                unified: true,
                port: 3000,
                baseUrl: this.getBaseForPort(3000),
                route,
                modelsPath: `/${route}/v1/models`,
                healthPath: `/${route}/health`
            };
        } catch {
            return fallback;
        } finally {
            clearTimeout(timeout);
        }
    }

    async listModels() {
        await this.login();// Ensure models are loaded
        return { ...this.availableModels };
    }

    async containsModel(modelName) {
        await this.listModels(); // Ensure models are loaded
        return this.availableModels && this.availableModels[modelName] !== undefined;
    }

    async getFirstModel() {
        await this.listModels(); // Ensure models are loaded
        if (!this.availableModels) {
            return null;
        }
        let keys = Object.keys(this.availableModels);
        return keys.length > 0 ? keys[0] : null;
    }

    getInferenceUrl(apiPath) {
        if (!this.endpoint) {
            throw new Error(`Endpoint not resolved for login mode ${this.id}`);
        }
        if (this.endpoint.unified) {
            return this.endpoint.baseUrl + `/${this.endpoint.route}` + apiPath;
        }
        return this.endpoint.baseUrl + apiPath;
    }

    async infer(modelName, messages, onToken = null, apiPath = "/v1/chat/completions") {
        const loggedIn = await this.login();
        if (!loggedIn) {
            throw new Error(`Login failed for mode ${this.id}; cannot run inference`);
        }

        let inferenceUrl = this.getInferenceUrl(apiPath);
        let payload = null;
        if(apiPath == "/v1/systemone") {
            if(typeof messages == "string") {
                payload = messages;
            } else {
                payload = JSON.stringify(messages);
            }
            return this.inferSystemOne(inferenceUrl, modelName, messages);
        } else {
            payload = JSON.stringify({ model: modelName, messages, temperature: 0.5, top_p: 0.7, stream: true });
        }

        const response = await fetch(inferenceUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: payload
        });

        if (response.status !== 200) {
            throw new Error(`Inference request failed: HTTP ${response.status}`);
        }

        let fullText = "";
        let reasoningText = "";
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop();

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith("data:")) continue;

                const jsonStr = trimmed.slice(5).trim();
                if (jsonStr === "[DONE]") continue;

                try {
                    const parsed = JSON.parse(jsonStr);
                    const delta = parsed.choices?.[0]?.delta?.content;
                    if (delta) {
                        fullText += delta;
                        if(parsed.choices?.[0]?.delta?.reasoning_content) {
                            reasoningText += parsed.choices[0].delta.reasoning_content;
                        }
                        if (onToken) onToken(delta);
                    }
                } catch (e) {
                    this.logger.error("Failed to parse SSE chunk: " + jsonStr);
                }
            }
        }

        const ollamaErrorMatch = fullText.match(/⚠️\s*Ollama error:\s*(.+)/i);
        if (ollamaErrorMatch) {
            throw new Error(`Ollama error: ${ollamaErrorMatch[1].trim()}`);
        }

        return {fullText, reasoningText};
    }

    async inferSystemOne(url, modelName, request) {
        const body = typeof request === "string" ? JSON.parse(request) : { ...request };
        if (!body.model) body.model = modelName;

        const response = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body)
        });

        const text = await response.text();
        if (!response.ok) {
            throw new Error(`SystemOne request failed: HTTP ${response.status} ${text}`);
        }

        try {
            return JSON.parse(text);
        } catch (e) {
            throw new Error(`SystemOne returned non-JSON response: ${text.slice(0, 200)}`);
        }
    }

    async login() {
        if (this.lastSuccessfulLoginAt && (Date.now() - this.lastSuccessfulLoginAt) < LOGIN_RATE_LIMIT_MS) {
            this.logger.debug("Skipping login for mode " + this.id + " — rate limited, last successful login was recent");
            return true;
        }

        this.endpoint = await this.resolveEndpoint();
        const healthUrl = this.endpoint.baseUrl + this.endpoint.modelsPath;
        try {
            const response = await fetch(healthUrl);

            if (response.status !== 200) {
                return false;
            }

            const data = await response.json();

            if (Array.isArray(data.data) && data.data.length) {
                this.logger.debug("Login successful for mode " + this.id);
                this.availableModels = Object.fromEntries(data.data
                    .filter(item => item.object == 'model')
                    .filter(item => item.id.indexOf('embed') === -1)
                    .map(item => [item.id, item]));
                this.lastSuccessfulLoginAt = Date.now();
                return true;
            }
            this.logger.error("Login failed for mode " + this.id);
            return false;
        } catch (error) {
            this.logger.error("Error checking health: ", error);
            return false;
        }
    }

    async getHealthCheckUrl() {
        this.endpoint = await this.resolveEndpoint();
        const healthUrl = this.endpoint.baseUrl + (this.endpoint.unified
            ? this.endpoint.healthPath
            : "/health");
        this.logger.debug("Health check URL for mode " + this.id + ": " + healthUrl);
        return healthUrl;
    }
}