import { describe, expect, it } from "vitest";
import { contentHash, normalizeForHash } from "../../src/feedback/normalize";

describe("dedup normalization", () => {
  it.each([
    ["case", "Add Dark Mode", "add dark mode"],
    ["surrounding and repeated whitespace", "  add \t dark\n\nmode ", "add dark mode"],
    ["non-breaking spaces", "add dark mode", "add dark mode"],
    ["composed vs decomposed unicode", "café menu", "café menu"],
  ])("treats %s as identical", (_name, a, b) => {
    expect(contentHash(a)).toBe(contentHash(b));
  });

  it.each([
    ["punctuation", "add. dark mode", "add dark mode"],
    ["extra words", "Add dark mode please", "Add dark mode"],
  ])("keeps %s distinct", (_name, a, b) => {
    expect(contentHash(a)).not.toBe(contentHash(b));
  });

  it("hashes to a sha256 hex digest of the normalized text", () => {
    expect(normalizeForHash("  Add  Dark Mode ")).toBe("add dark mode");
    expect(contentHash("x")).toMatch(/^[0-9a-f]{64}$/);
  });
});
