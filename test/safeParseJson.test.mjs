import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { safeParseJson } from "../safeParseJson.mjs";

describe("safeParseJson", () => {
    it("parses valid raw JSON object", () => {
        const result = safeParseJson('{"action":"done","whatIsBeingDone":"All set"}');
        assert.deepEqual(result, { action: "done", whatIsBeingDone: "All set" });
    });

    it("strips markdown json code fences", () => {
        const result = safeParseJson('```json\n{"httpMethod":"GET","path":"/health","body":null}\n```');
        assert.deepEqual(result, { httpMethod: "GET", path: "/health", body: null });
    });

    it("strips generic code fences", () => {
        const result = safeParseJson('```\n{"ok":true}\n```');
        assert.deepEqual(result, { ok: true });
    });

    it("extracts JSON surrounded by prose", () => {
        const result = safeParseJson('Here is the step:\n{"action":"rest","agentId":"file-explorer"}\nThanks!');
        assert.deepEqual(result, { action: "rest", agentId: "file-explorer" });
    });

    it("handles braces inside quoted strings using balanced extraction", () => {
        const input = 'Prefix {"text":"value with } and { braces","nested":{"a":1}} trailing } brace';
        const result = safeParseJson(input);
        assert.deepEqual(result, { text: "value with } and { braces", nested: { a: 1 } });
    });

    it("handles escaped quotes inside strings", () => {
        const input = '{"msg":"say \\"hello\\" } world"} extra }';
        const result = safeParseJson(input);
        assert.deepEqual(result, { msg: 'say "hello" } world' });
    });

    it("repairs slightly malformed JSON via jsonrepair", () => {
        const input = "{action: 'done', finalNotes: 'ok',}";
        const result = safeParseJson(input);
        assert.deepEqual(result, { action: "done", finalNotes: "ok" });
    });

    it("throws on non-string input", () => {
        assert.throws(() => safeParseJson(null), /Expected string response from model/);
        assert.throws(() => safeParseJson(123), /Expected string response from model/);
    });

    it("returns a repaired string when given plain prose (jsonrepair behavior)", () => {
        assert.equal(safeParseJson("just plain text without json"), "just plain text without json");
    });
});
