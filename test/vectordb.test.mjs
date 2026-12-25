import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { VectorDB } from "../vectordb.mjs";
import { createMockFetch, makeJsonResponse, makeTextResponse } from "./helpers.mjs";

let mockFetch;
afterEach(() => {
    if (mockFetch) {
        mockFetch.restore();
        mockFetch = null;
    }
});

describe("VectorDB", () => {
    it("healthcheck returns parsed JSON body on UP", async () => {
        mockFetch = createMockFetch((req) => {
            assert.equal(req.url, "http://localhost:4302/health");
            return makeJsonResponse({ status: "UP" });
        });
        const db = new VectorDB("http://localhost");
        const res = await db.healthcheck();
        assert.deepEqual(res, { status: 200, body: { status: "UP" } });
    });

    it("healthcheck returns raw text when body is not JSON", async () => {
        mockFetch = createMockFetch(() => makeTextResponse("OK"));
        const db = new VectorDB("http://localhost");
        const res = await db.healthcheck();
        assert.deepEqual(res, { status: 200, body: "OK" });
    });

    it("healthcheck returns status 0 on fetch failure", async () => {
        mockFetch = createMockFetch(() => {
            throw new Error("ECONNREFUSED");
        });
        const db = new VectorDB("http://localhost");
        const res = await db.healthcheck();
        assert.deepEqual(res, { status: 0, body: null });
    });

    it("getSuggestion filters to endpoint chunks, sorts by score desc, and formats with attribute", async () => {
        mockFetch = createMockFetch((req) => {
            assert.equal(req.url, "http://example.local:4302/query");
            assert.equal(req.method, "POST");
            assert.deepEqual(JSON.parse(req.body), { prompt: "list files", topK: 3 });
            return makeJsonResponse({
                results: [
                    {
                        score: 0.99,
                        metadata: { chunkKind: "overview", agentId: "file-explorer", text: "overview" }
                    },
                    {
                        score: 0.65,
                        metadata: {
                            chunkKind: "endpoint",
                            agentId: "file-explorer",
                            endpointMethod: "GET",
                            endpointPath: "/search",
                            text: "Search endpoint docs",
                            ignored: "value"
                        }
                    },
                    {
                        score: 0.92,
                        metadata: {
                            chunkKind: "endpoint",
                            agentId: "file-explorer",
                            endpointMethod: "POST",
                            endpointPath: "/read",
                            text: "Read endpoint docs"
                        }
                    }
                ]
            });
        });

        const db = new VectorDB("http://example.local");
        const suggestions = await db.getSuggestion("list files", "text");
        assert.equal(suggestions.length, 2);
        assert.match(suggestions[0], /"endpointPath":"\/read"/);
        assert.match(suggestions[0], /\ntext: Read endpoint docs$/);
        assert.match(suggestions[1], /"endpointPath":"\/search"/);
        assert.doesNotMatch(suggestions[1], /ignored/);
    });

    it("getSuggestion omits attribute line when attribute is null or missing", async () => {
        mockFetch = createMockFetch(() =>
            makeJsonResponse({
                results: [
                    {
                        score: 0.8,
                        metadata: {
                            chunkKind: "endpoint",
                            agentId: "git-explorer",
                            endpointMethod: "GET",
                            endpointPath: "/repos"
                        }
                    }
                ]
            })
        );

        const db = new VectorDB();
        const withoutAttr = await db.getSuggestion("repos");
        assert.deepEqual(withoutAttr, ['Metadata: {"agentId":"git-explorer","endpointMethod":"GET","endpointPath":"/repos"}']);

        const missingAttr = await db.getSuggestion("repos", "text");
        assert.deepEqual(missingAttr, ['Metadata: {"agentId":"git-explorer","endpointMethod":"GET","endpointPath":"/repos"}']);
    });

    it("getSuggestion returns null on non-200, invalid payload, or fetch error", async () => {
        const db = new VectorDB();

        mockFetch = createMockFetch(() => makeJsonResponse({ error: "fail" }, { status: 500 }));
        assert.equal(await db.getSuggestion("q"), null);
        mockFetch.restore();

        mockFetch = createMockFetch(() => makeJsonResponse({ notResults: [] }));
        assert.equal(await db.getSuggestion("q"), null);
        mockFetch.restore();

        mockFetch = createMockFetch(() => {
            throw new Error("network down");
        });
        assert.equal(await db.getSuggestion("q"), null);
    });
});
