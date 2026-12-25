export function makeJsonResponse(body, { status = 200, headers = {} } = {}) {
    const mergedHeaders = new Headers({ "content-type": "application/json", ...headers });
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return new Response(text, { status, headers: mergedHeaders });
}

export function makeTextResponse(text, { status = 200, headers = {} } = {}) {
    const mergedHeaders = new Headers({ "content-type": "text/plain", ...headers });
    return new Response(String(text), { status, headers: mergedHeaders });
}

export function makeSseResponse(events, { status = 200, headers = {} } = {}) {
    const payload = events
        .map((evt) => (typeof evt === "string" ? evt : `event: message\ndata: ${JSON.stringify(evt)}`))
        .join("\n\n") + "\n\n";
    const mergedHeaders = new Headers({ "content-type": "text/event-stream", ...headers });
    return new Response(payload, { status, headers: mergedHeaders });
}

export function createMockFetch(handler) {
    const originalFetch = globalThis.fetch;
    const calls = [];

    globalThis.fetch = async (url, options = {}) => {
        const record = {
            url: String(url),
            method: (options.method || "GET").toUpperCase(),
            headers: options.headers || {},
            body: options.body ?? null
        };
        calls.push(record);
        return handler(record, calls);
    };

    return {
        calls,
        restore() {
            globalThis.fetch = originalFetch;
        }
    };
}

export function createMockLoginMode(responses = []) {
    const queue = [...responses];
    const inferCalls = [];
    let firstModel = "mock-model";

    return {
        id: "mock-login",
        inferCalls,
        setFirstModel(name) {
            firstModel = name;
        },
        async getFirstModel() {
            return firstModel;
        },
        async listModels() {
            return firstModel ? { [firstModel]: {} } : {};
        },
        async containsModel(name) {
            return name === firstModel;
        },
        async infer(model, messages, onStream = null, endpoint = null) {
            inferCalls.push({ model, messages, onStream, endpoint });
            if (queue.length === 0) {
                throw new Error("Mock loginMode ran out of queued responses");
            }
            const next = queue.shift();
            if (typeof next === "function") {
                return next({ model, messages, onStream, endpoint, index: inferCalls.length - 1 });
            }
            if (next instanceof Error) {
                throw next;
            }
            if (typeof next === "string") {
                return { fullText: next, reasoningText: "" };
            }
            return { fullText: next.fullText ?? "", reasoningText: next.reasoningText ?? "" };
        }
    };
}
