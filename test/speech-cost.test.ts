// Run with: npm test  (tsx --test)
// Pins speechCost() — in particular the two deliberate asymmetries the
// bytedance/seed-audio-1.0 path (added 0.40.0) has against the ElevenLabs
// formula: no media markup on top on any rail (the $0.003/sec rate is final
// retail, kept through the 2026-11-30 markup removal, PF-12), and
// CJK-aware duration estimation (CJK characters speak ~2.1x slower than
// Latin per character, so they quote ~2.1x the price). All values mirror
// estimateSpeechSeconds()/calculateSpeechPrice() in the gateway.
import { test } from "node:test";
import assert from "node:assert/strict";
import { speechCost } from "../src/tools/speech.js";

test("elevenlabs pricing is chars/1000 x rate x the rail's media markup, plus the tx fee", () => {
  // 1000 chars @ flash, Base/Solana (no markup since 2026-11-30, blockrun
  // 87192b87): $0.05 base + the $0.002 reserved fee, ceiled = $0.052001.
  // Live unpaid 402, 2026-12-02: Base 51000 micro, Solana 50000.
  assert.equal(speechCost("elevenlabs/flash-v2.5", "x".repeat(1000)), 0.052001);
  assert.equal(speechCost("elevenlabs/flash-v2.5", "x".repeat(1000), "solana"), 0.052001);
  // Arc still adds the 5% (live: 53500 micro = 0.0525 + $0.001): the Arc
  // reserve is the pre-2026-11-30 $0.054501.
  assert.equal(speechCost("elevenlabs/flash-v2.5", "x".repeat(1000), "arc"), 0.054501);
});

test("sound effects: $0.05 flat x the rail's markup, plus the tx fee", async () => {
  const { soundEffectCost, SOUND_EFFECT_COST } = await import("../src/tools/speech.js");
  // Live unpaid 402, 2026-12-02: Base 51000, Solana 50000, Arc 53500 micro.
  assert.equal(SOUND_EFFECT_COST, 0.052001);
  assert.equal(soundEffectCost("base"), 0.052001);
  assert.equal(soundEffectCost("arc"), 0.054501);
});

test("seed-audio is the same on every rail (no markup to add or remove)", () => {
  assert.equal(speechCost("bytedance/seed-audio-1.0", "x".repeat(1000), "arc"), speechCost("bytedance/seed-audio-1.0", "x".repeat(1000)));
});

test("seed-audio bills per estimated output second with NO margin", () => {
  // 1000 Latin chars -> 105s (under the 120s cap) x $0.003 = $0.315 base.
  // With a 5% margin wrongly applied this would be $0.33275 — the exact
  // regression this test exists to catch.
  assert.equal(speechCost("bytedance/seed-audio-1.0", "x".repeat(1000)), 0.317);
});

test("seed-audio caps the estimate at 120s of output", () => {
  // 2000 CJK chars -> 450s uncapped; the gateway can only be billed for 120s,
  // so the quote must not exceed 120 x $0.003 either.
  assert.equal(speechCost("bytedance/seed-audio-1.0", "你".repeat(2000)), 0.362);
});

test("seed-audio weighs CJK characters ~2.1x heavier than Latin", () => {
  // "hi" (2 Latin) + 2 CJK: 2x0.105 + 2x0.225 = 0.66s -> $0.00198 base.
  assert.equal(speechCost("bytedance/seed-audio-1.0", "hi你好"), 0.00398);
  // Same length, all Latin, must be cheaper.
  assert.ok(
    speechCost("bytedance/seed-audio-1.0", "hiyo") < speechCost("bytedance/seed-audio-1.0", "hi你好"),
  );
});

test("seed-audio keeps the $0.001 minimum floor", () => {
  // 2 chars -> 0.21s x $0.003 = $0.00063, under the floor -> $0.001 + fee.
  assert.equal(speechCost("bytedance/seed-audio-1.0", "OK"), 0.003);
});
