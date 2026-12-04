import { describe, expect, it } from "vitest";
import { readableJobError, readableJobText } from "../src/job-errors";
import en from "../src/locales/en.json";
import tr from "../src/locales/tr.json";

const failed = `The composition still fails validation after 3 repair rounds:
- overlay_faint_layer: Overlay scene s2: 83% of the frame is covered by an almost invisible layer (alpha 8% or less) at 14.60 s.
- scene_shows_nothing: Scene s3 shows nothing at 20.00 s.
- some_lint_rule: something else`;

describe("job errors in the panel's language", () => {
  it("turns a failed validation into a plain sentence with the reasons it knows", () => {
    expect(readableJobError(failed)).toEqual({
      key: "job.checksFailed",
      vars: { n: 3 },
      reasons: ["check.overlay_faint_layer", "check.scene_shows_nothing"],
    });
  });

  it("says an expired API key plainly, with the provider's name", () => {
    expect(
      readableJobError(
        "openrouter rejected the API key. Check it in the settings: API key expired.",
      ),
    ).toEqual({ key: "job.keyExpired", vars: { provider: "OpenRouter" }, reasons: [] });
  });

  it("says any other rejected key in the panel's language", () => {
    expect(
      readableJobError("xai rejected the API key. Check it in the settings: Incorrect API key"),
    ).toEqual({ key: "job.keyRejected", vars: { provider: "xAI" }, reasons: [] });
    expect(readableJobError("acme rejected the API key. Check it in the settings: nope")).toEqual({
      key: "job.keyRejected",
      vars: { provider: "acme" },
      reasons: [],
    });
  });

  it("says a local model's context was too small, also inside a scene's failure", () => {
    const message =
      "The model's context in LM Studio is too small for compose s1 (38000 tokens loaded, about 36000 needed for the request alone). Load the model in LM Studio with a longer context (at least 64K) or choose a shorter range.";
    expect(readableJobError(message)).toEqual({
      key: "job.contextTooSmall",
      vars: {},
      reasons: [],
    });
    expect(readableJobError(`Scene s1 failed: ${message}`)?.key).toBe("job.contextTooSmall");
  });

  it("says in the panel's language that LM Studio or Ollama is not running", () => {
    expect(
      readableJobError(
        "LM Studio is not running. Open LM Studio and start its server (Developer tab).",
      )?.key,
    ).toBe("job.lmstudioNotRunning");
    expect(readableJobError("Ollama is not running. Open Ollama and try again.")?.key).toBe(
      "job.ollamaNotRunning",
    );
    expect(tr["job.lmstudioNotRunning"]).toContain("çalışmıyor");
    expect(tr["job.ollamaNotRunning"]).toContain("çalışmıyor");
  });

  it("says in the panel's language that the local voice server is not running", () => {
    const down = "Could not reach the speech server at http://127.0.0.1:8890: fetch failed";
    expect(readableJobError(down)).toEqual({
      key: "job.localSpeechNotRunning",
      vars: { url: "http://127.0.0.1:8890" },
      reasons: [],
    });
    expect(readableJobText(`Story failed. ${down}`)).toBe(
      "The local voice server is not running at http://127.0.0.1:8890. Start it and try again.",
    );
    expect(tr["job.localSpeechNotRunning"]).toContain("çalışmıyor");
    expect(tr["job.localSpeechNotRunning"]).toContain("{url}");
    expect(en["job.localSpeechNotRunning"]).toContain("{url}");
  });

  it("writes the local voice's option labels in Title Case in both languages", () => {
    for (const key of ["story.localName", "fix.providerLocal"] as const) {
      expect(en[key]).toBe("Local Voice");
      expect(tr[key]).toBe("Yerel Ses");
    }
  });

  it("has the context sentence in both languages, without dashes in Turkish", () => {
    expect(en["job.contextTooSmall"]).toContain("64K");
    expect(tr["job.contextTooSmall"]).toContain("64K");
    expect(tr["job.contextTooSmall"]).not.toMatch(/[\u2013\u2014]/);
  });

  it("leaves any other message as it is", () => {
    expect(readableJobError("OpenRouter error 500: down")).toBeNull();
  });

  it("says a Gemini key's free tier daily limit, with about how long until it resets", () => {
    const message =
      'gemini error 429: {"error":{"code":429,"message":"You exceeded your current quota. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: gemini-3.8-flash\nPlease retry in 9h33m12.5s."}}';
    expect(readableJobError(message)).toEqual({
      key: "job.geminiFreeTier",
      vars: { limit: 20, hours: 10 },
      reasons: [],
    });
  });

  it("says a free tier limit without a wait when Google gives none", () => {
    expect(
      readableJobError("gemini error 429: generate_content_free_tier_requests, limit: 20"),
    ).toEqual({ key: "job.geminiFreeTierNoWait", vars: { limit: 20 }, reasons: [] });
  });

  it("says Lyria is not on the free tier", () => {
    expect(
      readableJobError(
        "Lyria failed (429): Quota exceeded, limit: 0 requests per day on Free Tier",
      ),
    ).toEqual({ key: "job.lyriaFreeTier", vars: {}, reasons: [] });
  });

  it("has every new message in both languages", () => {
    for (const k of ["job.geminiFreeTier", "job.geminiFreeTierNoWait", "job.lyriaFreeTier"]) {
      expect(en).toHaveProperty(k);
      expect(tr).toHaveProperty(k);
    }
  });

  it("says Ollama's context was too small, with Ollama's own fix", () => {
    expect(
      readableJobError(
        "The model's context in Ollama is too small for compose s1 (4096 tokens loaded, about 9000 needed for the request alone). Set Ollama's context length to at least 64K",
      ),
    ).toEqual({ key: "job.contextTooSmallOllama", vars: {}, reasons: [] });
    expect(en).toHaveProperty("job.contextTooSmallOllama");
    expect(tr).toHaveProperty("job.contextTooSmallOllama");
  });

  it("says Ollama's unreadable context in the panel's language", () => {
    expect(
      readableJobError(
        "Kilnframe could not read the context Ollama runs the model with, so Ollama might cut the prompt without saying so.",
      ),
    ).toEqual({ key: "job.ollamaContextUnknown", vars: {}, reasons: [] });
    expect(tr).toHaveProperty("job.ollamaContextUnknown");
  });

  it("says a missing music key in the panel's language", () => {
    expect(readableJobError("Music needs a Google Gemini key. Add it in Settings.")).toEqual({
      key: "music.noKey",
      vars: {},
      reasons: [],
    });
  });

  it("says an account out of credits or over its spending limit, without the provider's key link", () => {
    expect(
      readableJobError(
        "openrouter error 402: This request requires more credits, or fewer max_tokens. You requested up to 64000 tokens, but can only afford 9356. To increase, visit https://openrouter.ai/workspaces/default/keys/abc and adjust the key's weekly limit",
      ),
    ).toEqual({ key: "job.noCredits", vars: { provider: "OpenRouter" }, reasons: [] });
    expect(tr).toHaveProperty("job.noCredits");
  });

  it("says a Z.ai key with no balance behind it is out of credits", () => {
    expect(
      readableJobError(
        "zai error 429: Insufficient balance or no resource package. Please recharge.",
      ),
    ).toEqual({ key: "job.noCredits", vars: { provider: "Z.ai" }, reasons: [] });
    // a busy endpoint stays a plain error
    expect(readableJobError("zai error 429: Too many requests")).toBeNull();
  });

  it("says a provider too busy for the model, in the panel's language", () => {
    expect(
      readableJobError(
        "gemini error 503: This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.",
      ),
    ).toEqual({ key: "job.providerBusy", vars: { provider: "Google Gemini" }, reasons: [] });
    expect(readableJobError("openrouter error 502: Provider returned error")).toBeNull();
    expect(tr["job.providerBusy"]).toContain("{provider}");
  });

  it("names a check the animation failed, one text for codes that mean the same", () => {
    const r = readableJobError(
      "The composition still fails validation after 3 repair rounds:\n- content_overlap: Two text blocks overlap and may render unreadable.\n- clipped_text: x\n- text_box_overflow: y",
    );
    expect(r).toEqual({
      key: "job.checksFailed",
      vars: { n: 3 },
      reasons: ["check.content_overlap", "check.text_overflow"],
    });
    for (const k of r!.reasons) expect(tr).toHaveProperty(k);
  });

  it("says no AI is connected instead of the core's terminal advice", () => {
    expect(
      readableJobError(
        "No Claude API key found. Set it in this terminal with export ANTHROPIC_API_KEY=... (or store it in the companion app), then run again.",
      ),
    ).toEqual({ key: "job.noAi", vars: {}, reasons: [] });
    expect(tr["job.noAi"]).not.toMatch(/terminal|export/);
  });

  it("says Antigravity's account and setup problems in the panel's language", () => {
    const cases: [string, string][] = [
      [
        "Plan failed: Your Google account is busy on this model: RESOURCE_EXHAUSTED (code 429) Wait a minute and try again, or use an API key.",
        "job.agyBusy",
      ],
      [
        "Google account usage limit reached: quota exceeded. Wait for it to reset or use an API key.",
        "job.agyLimit",
      ],
      [
        "Antigravity CLI is not signed in. Run `agy` in a terminal and sign in with Google, then try again.",
        "job.agyNotSignedIn",
      ],
      [
        "Antigravity CLI is not installed. Install it from antigravity.google, or use an API key.",
        "job.agyNotInstalled",
      ],
      [
        "Antigravity CLI could not reach Google. Check the internet connection and try again.",
        "job.agyOffline",
      ],
    ];
    for (const [message, key] of cases) {
      expect(readableJobError(message)).toEqual({ key, vars: {}, reasons: [] });
      expect(en).toHaveProperty(key);
      expect(tr).toHaveProperty(key);
    }
  });
});
