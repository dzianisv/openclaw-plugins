import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ModelCircuitBreaker,
  buildModelChain,
  classifyModelFailure,
  isHardFailure,
  modelKey,
  nextCompactionModel,
  pickHealthyModel,
} from "../dist/model-guard.js";

const NOW = 1_800_000_000_000;
const SUPER_VL = "openrouter/nvidia/nemotron-3.5-super-vl:free";

describe("classifyModelFailure", () => {
  it("classifies the Dec 2026 plan-inclusion rejection", () => {
    assert.equal(
      classifyModelFailure("LLM request rejected: Model hy4-flash-free isn't included in OpenCode Go."),
      "plan-inclusion",
    );
  });

  it("classifies an expired auth token", () => {
    assert.equal(classifyModelFailure("401: Your authentication token has expired."), "auth");
  });

  it("classifies a quota rejection", () => {
    assert.equal(
      classifyModelFailure("429 OpenCode Go usage limit reached (monthly)"),
      "quota",
    );
  });

  it("classifies a timeout as transient", () => {
    assert.equal(classifyModelFailure("request timed out after 240s"), "transient");
  });

  it("plan-inclusion wins over quota wording in the same text", () => {
    assert.equal(
      classifyModelFailure("model isn't included in your plan; billing unchanged"),
      "plan-inclusion",
    );
  });

  it("hard classes are plan-inclusion, auth, quota", () => {
    assert.equal(isHardFailure("plan-inclusion"), true);
    assert.equal(isHardFailure("auth"), true);
    assert.equal(isHardFailure("quota"), true);
    assert.equal(isHardFailure("transient"), false);
    assert.equal(isHardFailure("unknown"), false);
  });
});

describe("ModelCircuitBreaker", () => {
  it("opens immediately on a hard failure", () => {
    const b = new ModelCircuitBreaker();
    b.recordFailure("hy4-flash-free", "plan-inclusion", NOW);
    assert.equal(b.isOpen("hy4-flash-free", NOW + 1), true);
    assert.equal(b.lastFailureClass("hy4-flash-free"), "plan-inclusion");
  });

  it("half-opens after the hard cooldown so the model is probed again", () => {
    const b = new ModelCircuitBreaker();
    b.recordFailure("hy4-flash-free", "plan-inclusion", NOW);
    assert.equal(b.isOpen("hy4-flash-free", NOW + 6 * 3_600_000 + 1), false);
  });

  it("a success clears the breaker", () => {
    const b = new ModelCircuitBreaker();
    b.recordFailure("hy4-flash-free", "auth", NOW);
    b.recordSuccess("opencode-go/hy4-flash-free");
    assert.equal(b.isOpen("hy4-flash-free", NOW + 1), false);
  });

  it("transient failures open only after repeated consecutive failures", () => {
    const b = new ModelCircuitBreaker();
    b.recordFailure("m1", "transient", NOW);
    b.recordFailure("m1", "transient", NOW + 1);
    assert.equal(b.isOpen("m1", NOW + 2), false);
    b.recordFailure("m1", "transient", NOW + 3);
    assert.equal(b.isOpen("m1", NOW + 4), true);
  });

  it("quota opens with the shorter quota cooldown", () => {
    const b = new ModelCircuitBreaker();
    b.recordFailure("deepseek-v4.1-flash", "quota", NOW);
    assert.equal(b.isOpen("deepseek-v4.1-flash", NOW + 3_600_001), false);
  });
});

describe("buildModelChain + pickHealthyModel", () => {
  it("builds primary, fallbacks, then guard fallbacks, de-duplicated", () => {
    const chain = buildModelChain("opencode-go/hy4-flash-free", ["opencode-go/deepseek-v4.1-flash", SUPER_VL], [SUPER_VL]);
    assert.deepEqual(chain, ["opencode-go/hy4-flash-free", "opencode-go/deepseek-v4.1-flash", SUPER_VL]);
  });

  it("returns the primary untouched when it is healthy", () => {
    const b = new ModelCircuitBreaker();
    const chain = buildModelChain("opencode-go/hy4-flash-free", [], [SUPER_VL]);
    const pick = pickHealthyModel(chain, b, NOW);
    assert.equal(pick.model, "opencode-go/hy4-flash-free");
    assert.equal(pick.probe, false);
  });

  it("Dec 2026 trap: plan-rejected primary + quota-out fallback picks the guard fallback", () => {
    const b = new ModelCircuitBreaker();
    b.recordFailure("hy4-flash-free", "plan-inclusion", NOW);
    b.recordFailure("deepseek-v4.1-flash", "quota", NOW);
    const chain = buildModelChain(
      "opencode-go/hy4-flash-free",
      ["opencode-go/deepseek-v4.1-flash"],
      [SUPER_VL],
    );
    const pick = pickHealthyModel(chain, b, NOW + 1000);
    assert.equal(pick.model, SUPER_VL);
    assert.equal(pick.probe, false);
  });

  it("probes the soonest-expiring breaker when every model is open", () => {
    const b = new ModelCircuitBreaker();
    b.recordFailure("hy4-flash-free", "plan-inclusion", NOW); // 6h
    b.recordFailure("deepseek-v4.1-flash", "quota", NOW); // 1h
    const chain = buildModelChain("opencode-go/hy4-flash-free", ["opencode-go/deepseek-v4.1-flash"], []);
    const pick = pickHealthyModel(chain, b, NOW + 1000);
    assert.equal(pick.model, "opencode-go/deepseek-v4.1-flash");
    assert.equal(pick.probe, true);
  });

  it("empty chain picks nothing", () => {
    assert.equal(pickHealthyModel([], new ModelCircuitBreaker(), NOW), null);
  });
});

describe("nextCompactionModel", () => {
  it("rotates off a breaker-open compaction model to the guard fallback", () => {
    const b = new ModelCircuitBreaker();
    b.recordFailure("hy4-flash-free", "plan-inclusion", NOW);
    b.recordFailure("deepseek-v4.1-flash", "quota", NOW);
    const chain = buildModelChain(
      "opencode-go/hy4-flash-free",
      ["opencode-go/deepseek-v4.1-flash"],
      [SUPER_VL],
    );
    assert.equal(nextCompactionModel(chain, "opencode-go/hy4-flash-free", b, NOW + 1), SUPER_VL);
  });

  it("never rotates to the current model itself", () => {
    const b = new ModelCircuitBreaker();
    const chain = buildModelChain(SUPER_VL, [], []);
    assert.equal(nextCompactionModel(chain, SUPER_VL, b, NOW), null);
  });

  it("modelKey compares bare names across provider prefixes", () => {
    assert.equal(modelKey("opencode-go/hy4-flash-free"), "hy4-flash-free");
    assert.equal(modelKey("hy4-flash-free"), "hy4-flash-free");
  });
});
