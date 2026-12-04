import { describe, expect, it } from "vitest";
import { reconcileVoices } from "../src/story-voices";

const only = [{ name: "default", character: "", label: "default" }];

describe("the story's voice after a fresh voice list", () => {
  it("keeps a local clone that a server with no voice list does not have", () => {
    const r = reconcileVoices("local", only, "Kilnframe: Sahne 1");
    expect(r.voice).toBe("Kilnframe: Sahne 1");
    expect(r.voices.map((v) => v.name)).toEqual(["default", "Kilnframe: Sahne 1"]);
    expect(r.voices[1]?.own).toBe(true);
  });

  it("does not add a voice the list already has", () => {
    expect(reconcileVoices("local", only, "default")).toEqual({ voices: only, voice: "default" });
  });

  it("still falls back to the first voice for a cloud provider", () => {
    const list = [{ name: "a", character: "" }];
    expect(reconcileVoices("elevenlabs", list, "gone")).toEqual({ voices: list, voice: "a" });
    expect(reconcileVoices("gemini", list, "")).toEqual({ voices: list, voice: "a" });
  });

  it("leaves an empty list alone", () => {
    expect(reconcileVoices("local", [], "x")).toEqual({ voices: [], voice: "x" });
  });
});
