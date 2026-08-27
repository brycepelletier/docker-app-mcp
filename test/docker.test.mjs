import assert from "node:assert/strict";
import test from "node:test";
import { MANAGED_LABEL, REQUEST_LABEL, assertManaged, boundedText, exchangeCapability, resourceName, validateRequestId } from "../runtime/docker.mjs";
test("request IDs are correlated and safe", () => { assert.equal(resourceName("pr-42-123456789"), "environment-controller-pr-42-123456789"); for (const value of ["42", "pr-0-1", "pr-1-latest", "pr-1-2;rm"]) assert.throws(() => validateRequestId(value)); });
test("mutation requires both ownership labels", () => { assert.doesNotThrow(() => assertManaged({ [MANAGED_LABEL]: "true", [REQUEST_LABEL]: "pr-1-2" }, "pr-1-2")); assert.throws(() => assertManaged({}, "pr-1-2")); assert.throws(() => assertManaged({ [MANAGED_LABEL]: "true", [REQUEST_LABEL]: "pr-1-3" }, "pr-1-2")); });
test("logs retain a bounded tail", () => assert.deepEqual(boundedText("abcdef", 4), { text: "cdef", truncated: true }));
test("capability exchange accepts only trusted transports", async () => { assert.equal(await exchangeCapability("https://broker.invalid/c/opaque", async () => ({ ok: true, json: async () => ({ token: "x".repeat(40) }) })), "x".repeat(40)); await assert.rejects(() => exchangeCapability("file:///secret"), /HTTPS/); });
