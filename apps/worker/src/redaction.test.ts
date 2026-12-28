import { describe, expect, it } from "vitest";

import { redactEvidence } from "./redaction.js";

describe("redactEvidence", () => {
  it("removes common provider keys and bearer tokens before upload", () => {
    const source = [
      "OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature",
      "result: tests failed in src/auth.ts",
    ].join("\n");

    const result = redactEvidence({ source, maximumCharacters: 1_000 });

    expect(result.text).toContain("OPENAI_API_KEY=[redacted]");
    expect(result.text).toContain("Authorization: Bearer [redacted]");
    expect(result.text).not.toContain("sk-proj");
    expect(result.redactions).toBe(2);
  });

  it("removes credentials from structured findings before an outbox record exists", () => {
    const result = redactEvidence({
      source: JSON.stringify({
        evidence: [
          "GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz123456",
          "AWS key AKIA1234567890ABCDEF",
        ],
        apiKey: "plain-provider-secret-value",
      }),
      maximumCharacters: 2_000,
    });

    expect(result.text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz123456");
    expect(result.text).not.toContain("AKIA1234567890ABCDEF");
    expect(result.text).not.toContain("plain-provider-secret-value");
    expect(result.redactions).toBe(3);
  });

  it("removes every Sisyphus channel credential from JSON evidence", () => {
    const credentials = {
      SISYPHUS_HOOK_TOKEN: "hook-secret-0123456789abcdef0123456789abcdef",
      SISYPHUS_MCP_TOKEN: "mcp-secret-0123456789abcdef0123456789abcdef",
      SISYPHUS_DESKTOP_TOKEN: "desktop-secret-0123456789abcdef0123456789abcdef",
      deviceCredential: "device-secret-0123456789abcdef0123456789abcdef",
      evidence_access_token: "evidence-secret-0123456789abcdef0123456789abcdef",
    };

    const result = redactEvidence({ source: JSON.stringify(credentials), maximumCharacters: 4_000 });

    for (const credential of Object.values(credentials)) {
      expect(result.text).not.toContain(credential);
    }
    expect(result.redactions).toBe(Object.keys(credentials).length);
  });

  it.each([
    ["a header that names a shell variable", 'curl -H "Authorization: Bearer $TOKEN" https://example.com'],
    ["a header built in code", 'headers = "Authorization: Bearer " + token'],
    ["a complete private key", "-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----"],
  ])("redacts %s instead of failing", (_label, source) => {
    for (const text of [source, JSON.stringify({ command: source })]) {
      const result = redactEvidence({ source: text, maximumCharacters: 4_000 });
      expect(result.text).toContain("[redacted]");
      expect(result.text).not.toContain("MIIabc");
      expect(result.text).not.toContain("BEGIN PRIVATE KEY");
    }
  });

  it.each([
    ["a quoted environment value", 'OPENAI_API_KEY="plainsecretvalue"', "plainsecretvalue"],
    ["the evidence key", "SISYPHUS_EVIDENCE_KEY=c2VjcmV0c2VjcmV0", "c2VjcmV0c2VjcmV0"],
    ["a lower-case assignment", "password=hunter2hunter2", "hunter2hunter2"],
    ["a YAML value", "password: hunter2hunter2", "hunter2hunter2"],
    ["a database URL", "postgres://admin:s3cr3tpass@db.example.com/app", "s3cr3tpass"],
    ["basic authentication", "Authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA"],
    ["a value with an escaped quote", JSON.stringify({ password: 'ab"cdefghijk' }), "cdefghijk"],
    ["a bare JSON web token", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N", "eyJzdWIi"],
    ["a fine-grained GitHub token", `github_pat_${"1a".repeat(20)}`, "1a1a1a1a"],
    ["a GitLab token", `glpat-${"1a".repeat(10)}`, "1a1a1a1a"],
    ["a Slack token", `xoxb-${"1a".repeat(10)}`, "1a1a1a1a"],
    ["a Google key", `AIza${"1a".repeat(18)}`, "1a1a1a1a"],
    ["a temporary AWS key", "ASIA1234567890ABCDEF", "1234567890ABCDEF"],
  ])("removes %s, also when it is nested in JSON", (_label, source, secret) => {
    const once = JSON.stringify({ output: `first line\n${source}` });
    for (const text of [source, once, JSON.stringify({ result: once })]) {
      expect(redactEvidence({ source: text, maximumCharacters: 4_000 }).text).not.toContain(secret);
    }
  });

  it("keeps ordinary source text readable", () => {
    const source = "token count: 12 files; password reset flow; author: Sam; key = value";
    expect(redactEvidence({ source, maximumCharacters: 1_000 })).toEqual({
      text: source,
      redactions: 0,
      clipped: false,
    });
  });

  it.each([
    ["unclosed quotes", 'token="'],
    ["escaped quotes", '\\"'],
    ["key headers without an end", "-----BEGIN PRIVATE KEY-----"],
    ["authorization padding", `Authorization${" ".repeat(1_000)}`],
  ])("stays fast on repeated %s", (_label, unit) => {
    const source = unit.repeat(Math.ceil((256 * 1_024) / unit.length));
    const startedAt = performance.now();
    redactEvidence({ source, maximumCharacters: 1_000 });
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  it("does not leave half of a redaction marker at the clip point", () => {
    const source = "password=hunter2hunter2 and more text after the credential";
    const { text } = redactEvidence({ source, maximumCharacters: 16 });
    expect(text).toBe("password= …");
  });

  it("clips excerpts without splitting a surrogate pair", () => {
    const result = redactEvidence({ source: `pass ✅ ${"x".repeat(100)}`, maximumCharacters: 8 });
    expect(result.text).toBe("pass ✅ …");
  });

  it("rejects a non-positive excerpt limit", () => {
    expect(() => redactEvidence({ source: "value", maximumCharacters: 0 })).toThrow(
      "maximumCharacters",
    );
  });
});
