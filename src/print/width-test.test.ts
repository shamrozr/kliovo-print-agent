import { describe, it, expect } from "vitest";
import { buildWidthTestPage, widthRuler, widthBar, WIDTH_TEST_INIT } from "./width-test";

describe("widthRuler", () => {
  it.each([48, 42, 35, 32, 30])("is exactly %i chars and ends with |N", (n) => {
    const r = widthRuler(n);
    expect(r).toHaveLength(n);
    expect(r.endsWith("|" + n)).toBe(true);
  });

  it("matches the spec example for 48", () => {
    expect(widthRuler(48)).toBe("123456789012345678901234567890123456789012345|48");
  });
});

describe("widthBar", () => {
  it("420 dots is 53 bytes per row, 16 rows, last byte trailing 4 bits zero", () => {
    const bar = widthBar(420);
    expect(bar.subarray(0, 8)).toEqual(Buffer.from([0x1d, 0x76, 0x30, 0x00, 53, 0, 16, 0]));
    const data = bar.subarray(8);
    expect(data.length).toBe(53 * 16);
    for (let y = 0; y < 16; y++) {
      const last = data[y * 53 + 52];
      expect(last & 0x0f).toBe(0);
    }
  });

  it("has a white gap of 8 dots before the end notch", () => {
    const data = widthBar(576).subarray(8, 8 + 72);
    // dots 560..567 white, 568..575 black
    expect(data[70]).toBe(0x00);
    expect(data[71]).toBe(0xff);
    expect(data[69]).toBe(0xff);
  });
});

describe("buildWidthTestPage", () => {
  const page = buildWidthTestPage({ title: "Kitchen é", subtitle: "10.0.0.5:9100" });

  it("starts with the init bytes and ends with feed + partial cut", () => {
    expect(page.subarray(0, WIDTH_TEST_INIT.length)).toEqual(WIDTH_TEST_INIT);
    expect(page.subarray(page.length - 7)).toEqual(Buffer.from([0x1b, 0x64, 0x04, 0x1d, 0x56, 0x42, 0x00]));
  });

  it("replaces non-ASCII with ? and cuts to 30 chars", () => {
    const p = buildWidthTestPage({ title: "Aé" + "x".repeat(40) }).toString("latin1");
    expect(p).toContain("A?" + "x".repeat(28) + "\n");
    expect(p).not.toContain("x".repeat(29));
  });

  it("contains every ruler", () => {
    const text = page.toString("latin1");
    for (const n of [48, 42, 35, 32, 30]) expect(text).toContain(widthRuler(n) + "\n\n");
  });
});
