import { describe, expect, it } from "vitest";
import { toolError } from "../tool-error.js";
import { createFeedbackSuggestion } from "./feedback-suggestion.js";

const call = { connection: 0, setup: false, cancelled: false, toolName: "get_client" };
const failure = toolError({ error: "Private upstream detail", status: 503 });

describe("feedback suggestion", () => {
  it("counts a rolling window per connection and suggests once per server", () => {
    let time = 0;
    const suggest = createFeedbackSuggestion(true, () => time);
    const other = { ...call, connection: 1 };
    expect(suggest(failure, call)).toBe(failure);
    time = 100;
    expect(suggest(failure, call)).toBe(failure);
    expect(suggest(failure, other)).toBe(failure);
    time = 600_000;
    expect(suggest(failure, call)).toBe(failure); // first failure expired
    expect(suggest(failure, other)).toBe(failure);
    const result = suggest(failure, call) as typeof failure;
    expect(result.isError).toBe(true);
    expect(result.content[0]).toBe(failure.content[0]);
    expect(result.content).toHaveLength(2);
    const notice = result.content[1];
    const text = notice?.type === "text" ? notice.text : undefined;
    expect(text).toContain("Kas soovid saata arendajale tagasisidet?");
    expect(text).toContain("kümne minuti jooksul kolm tehnilist tõrget");
    expect(text).toContain("Midagi pole saadetud");
    expect(text).toContain("local draft only");
    expect(text).toContain("complete privacy disclosure");
    expect(text).toContain("send_feedback");
    expect(text).toContain("separate explicit confirmation");
    expect(text).not.toContain("Private");
    for (let i = 0; i < 4; i++) expect(suggest(failure, other)).toBe(failure);
  });

  it("handles thrown network errors, TOON and JSON and offers a form when the tool is hidden", () => {
    const suggest = createFeedbackSuggestion(false);
    const thrown = Object.assign(new Error("network"), { code: "ECONNRESET" });
    suggest(toolError("opaque"), { ...call, thrown });
    suggest(toolError({ error: "unexpected", category: "internal" }), call);
    const json = { isError: true, content: [{ type: "text", text: '{"status":"network"}' }] };
    const result = suggest(json, call) as typeof json;
    expect(result.content[1]?.text).toContain("https://tagasiside.seppo.ai/");
    expect(result.content[1]?.text).not.toContain("send_feedback");
  });

  it("ignores setup, feedback, cancellations, success and ordinary refusals", () => {
    const suggest = createFeedbackSuggestion(true);
    for (const options of [{ setup: true }, { toolName: "send_feedback" }, { cancelled: true }]) {
      expect(suggest(failure, { ...call, ...options })).toBe(failure);
    }
    for (const result of [
      { ...failure, isError: false },
      toolError(new Error("Approval required even if text says 503")),
      toolError({ category: "api_error", status: 409, error: "business conflict" }),
      toolError({ status: 429, error: "cooldown" }),
      toolError({ name: "AbortError", status: "network", error: "cancelled" }),
      toolError({ category: "validation", error: "invalid date" }),
      { isError: true, content: [{ type: "text", text: '{"status":503' }] },
      failure, failure,
    ]) expect(suggest(result, call)).toBe(result);
    expect(suggest(failure, call)).not.toBe(failure);
  });
});
