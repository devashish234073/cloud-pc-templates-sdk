import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SystemOne } from "../systemone.mjs";

function makeSystemOneStub(models = [], inferFn = null) {
    const s = Object.create(SystemOne.prototype);
    s.logger = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
    s.host = "http://localhost";
    s.failureCount = 0;
    s.cooldownUntil = 0;
    s.loginMode = {
        async listModels() {
            return Object.fromEntries(models.map((m) => [m, {}]));
        },
        async infer(modelName, payload, onStream, endpoint) {
            if (!inferFn) throw new Error("unexpected infer call");
            const res = await inferFn(modelName, payload, onStream, endpoint);
            return { fullText: res, reasoningText: "" };
        }
    };
    return s;
}

const sampleQuestions = {
    relevant: {
        type: "choice",
        instructions: "Is this relevant?",
        criteria: { yes: "Matches", no: "Does not match" }
    }
};

describe("SystemOne", () => {
    it("selects models using preference order nimble > tev1 > tev1:1.4b > tev1:0.8b", async () => {
        const s = makeSystemOneStub(["tev1:0.8b", "other", "TEV1:1.4B", "nimble"]);
        assert.deepEqual(await s.getAvailableSystemOneModels(), ["tev1:0.8b", "tev1:1.4b", "nimble"]);
        assert.equal(await s.getPreferredAvailableModel(), "nimble");

        const s2 = makeSystemOneStub(["tev1:0.8b", "tev1:1.4b"]);
        assert.equal(await s2.getPreferredAvailableModel(), "tev1:1.4b");
    });

    it("skips inference when state exceeds 5000 chars", async () => {
        let called = false;
        const s = makeSystemOneStub(["nimble"], () => {
            called = true;
            return { answers: { relevant: { type: "choice", choice: "yes" } } };
        });
        const res = await s.inferUsingTopPrioritySystemOneModel("x".repeat(5001), sampleQuestions);
        assert.equal(res, null);
        assert.equal(called, false);
    });

    it("skips without tripping circuit breaker when no model is installed", async () => {
        const s = makeSystemOneStub([]);
        for (let i = 0; i < 5; i++) {
            assert.equal(await s.inferUsingTopPrioritySystemOneModel("state", sampleQuestions), null);
        }
        assert.equal(s.failureCount, 0);
        assert.equal(s.cooldownUntil, 0);
    });

    it("returns validated answers and resets failureCount on success", async () => {
        const s = makeSystemOneStub(["tev1"], (modelName, payload, _onStream, endpoint) => {
            assert.equal(modelName, "tev1");
            assert.equal(endpoint, "/v1/systemone");
            const parsed = JSON.parse(payload);
            assert.equal(parsed.state, "hello");
            return { answers: { relevant: { type: "choice", choice: "yes" } } };
        });
        s.failureCount = 2;
        const answers = await s.inferUsingTopPrioritySystemOneModel("hello", sampleQuestions);
        assert.deepEqual(answers, { relevant: { type: "choice", choice: "yes" } });
        assert.equal(s.failureCount, 0);
    });

    it("trips circuit breaker after 3 failures and re-enables after cooldown expires", async () => {
        const s = makeSystemOneStub(["tev1"], () => ({ error: "bad" }));
        assert.equal(await s.inferUsingTopPrioritySystemOneModel("s", sampleQuestions), null);
        assert.equal(s.failureCount, 1);
        assert.equal(await s.inferUsingTopPrioritySystemOneModel("s", sampleQuestions), null);
        assert.equal(s.failureCount, 2);
        assert.equal(await s.inferUsingTopPrioritySystemOneModel("s", sampleQuestions), null);
        assert.equal(s.failureCount, 3);
        assert.ok(s.cooldownUntil > Date.now());
        assert.equal(s.isAvailable(), false);

        // Once cooldown passes, circuit breaker resets
        s.cooldownUntil = Date.now() - 1;
        assert.equal(s.isAvailable(), true);
        assert.equal(s.cooldownUntil, 0);
        assert.equal(s.failureCount, 0);
    });

    it("rejects invalid choice answers not in criteria", async () => {
        const s = makeSystemOneStub(["nimble"], () => ({
            answers: { relevant: { type: "choice", choice: "maybe" } }
        }));
        const res = await s.inferUsingTopPrioritySystemOneModel("s", sampleQuestions);
        assert.equal(res, null);
        assert.equal(s.failureCount, 1);
    });
});
