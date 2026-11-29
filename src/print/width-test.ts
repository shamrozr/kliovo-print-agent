/**
 * Width test page: staff measure a receipt printer's real printable width.
 * Kliovo Dine builds the byte-identical page from the web; keep both in step.
 *
 * Pure: raw ESC/POS bytes only, no I/O.
 */

const ESC = 0x1b;
const GS = 0x1d;

const RULER_WIDTHS = [48, 42, 35, 32, 30];
const BAR_DOTS = [576, 512, 420, 384, 360];
const BAR_HEIGHT = 16;

function ascii(text: string): Buffer {
  return Buffer.from(text, "latin1");
}

function cleanLine(text: string): string {
  let out = "";
  for (const ch of text) {
    const c = ch.codePointAt(0) as number;
    out += c >= 0x20 && c <= 0x7e ? ch : "?";
  }
  return out.slice(0, 30);
}

/** Exactly n chars: first n-3 chars of "1234567890" repeated, then "|" + n. */
export function widthRuler(n: number): string {
  const tail = "|" + n;
  const fill = n - tail.length;
  let body = "";
  for (let i = 0; i < fill; i++) body += "1234567890"[i % 10];
  return body + tail;
}

/** GS v 0 raster bar: black body, white gap, black 8-dot end notch. */
export function widthBar(dots: number): Buffer {
  const widthBytes = Math.ceil(dots / 8);
  const row = Buffer.alloc(widthBytes);
  for (let x = 0; x < dots; x++) {
    const black = x <= dots - 17 || x >= dots - 8;
    if (black) row[x >> 3] |= 0x80 >> (x & 7);
  }
  const header = Buffer.from([
    GS, 0x76, 0x30, 0x00,
    widthBytes & 0xff, (widthBytes >> 8) & 0xff,
    BAR_HEIGHT & 0xff, (BAR_HEIGHT >> 8) & 0xff,
  ]);
  const rows: Buffer[] = [];
  for (let y = 0; y < BAR_HEIGHT; y++) rows.push(row);
  return Buffer.concat([header, ...rows]);
}

export const WIDTH_TEST_INIT = Buffer.from([
  ESC, 0x40,
  ESC, 0x4d, 0x00,
  ESC, 0x21, 0x00,
  GS, 0x21, 0x00,
  GS, 0x4c, 0x00, 0x00,
  GS, 0x57, 0x40, 0x02,
  ESC, 0x32,
]);

export const WIDTH_TEST_TAIL = Buffer.from([ESC, 0x64, 0x04, GS, 0x56, 0x42, 0x00]);

export function buildWidthTestPage(opts: { title: string; subtitle?: string }): Buffer {
  const parts: Buffer[] = [WIDTH_TEST_INIT];

  parts.push(Buffer.from([ESC, 0x61, 0x01, ESC, 0x21, 0x30]));
  parts.push(ascii("WIDTH TEST\n"));
  parts.push(Buffer.from([ESC, 0x21, 0x00]));
  parts.push(ascii(cleanLine(opts.title) + "\n"));
  if (opts.subtitle) parts.push(ascii(cleanLine(opts.subtitle) + "\n"));
  parts.push(ascii("\n"));

  parts.push(Buffer.from([ESC, 0x61, 0x00]));
  parts.push(ascii(
    "Find the LONGEST ruler line\n" +
    "that prints on ONE line.\n" +
    "That number is the width.\n" +
    "\n"
  ));

  for (const n of RULER_WIDTHS) parts.push(ascii(widthRuler(n) + "\n" + "\n"));

  parts.push(ascii("\n"));
  for (const d of BAR_DOTS) {
    parts.push(ascii(String(d) + " dots\n"));
    parts.push(widthBar(d));
    parts.push(ascii("\n"));
  }

  parts.push(ascii(
    "\n" +
    "A bar fits if it prints in full\n" +
    "with its small end mark.\n" +
    "\n" +
    "Set the width in Kliovo:\n" +
    "48 = 80mm, 48 characters\n" +
    "42 = 80mm, 42 characters\n" +
    "35 = 58mm, 35 characters\n" +
    "32 = 58mm, 32 characters\n" +
    "30 = 58mm, 30 characters\n"
  ));

  parts.push(WIDTH_TEST_TAIL);
  return Buffer.concat(parts);
}
