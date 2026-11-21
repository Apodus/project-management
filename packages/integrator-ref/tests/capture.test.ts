import { describe, expect, it } from "vitest";
import { createHeadTailCapture } from "../src/capture.js";

describe("createHeadTailCapture", () => {
  it("under the cap it is the stream, byte for byte", () => {
    const c = createHeadTailCapture(100);
    c.append("abc");
    c.append("def");
    expect(c.text()).toBe("abcdef");
  });

  it("over the cap it keeps the head AND the tail — the verdict prints last", () => {
    const c = createHeadTailCapture(20);
    c.append("HEAD-");
    for (let i = 0; i < 1000; i++) c.append(`noise${i}\n`);
    c.append("VERDICT");
    const t = c.text();
    expect(t.startsWith("HEAD-")).toBe(true);
    expect(t.endsWith("VERDICT")).toBe(true);
    expect(t).toMatch(/…\[\d+ chars elided by the integrator capture\]…/);
  });

  it("the elided count is exact and the kept text is bounded by the cap", () => {
    const c = createHeadTailCapture(10);
    const stream = "0123456789".repeat(50);
    for (const ch of stream) c.append(ch);
    const t = c.text();
    const m = t.match(/…\[(\d+) chars elided/);
    expect(Number(m?.[1])).toBe(stream.length - 10);
    expect(t.replace(/\n…\[.*\]…\n/, "")).toBe(stream.slice(0, 5) + stream.slice(-5));
  });

  it("a single chunk larger than the cap still splits head and tail", () => {
    const c = createHeadTailCapture(8);
    c.append("abcdefghijklmnopqrstuvwxyz");
    expect(c.text().replace(/\n…\[.*\]…\n/, "")).toBe("abcdwxyz");
  });
});
