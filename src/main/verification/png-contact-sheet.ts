/**
 * AntiFan Browser Desktop — PNG contact sheets for side-by-side comparison.
 *
 * Pure Node (zlib only): decode 8-bit RGB/RGBA non-interlaced PNGs (the format CDP captures
 * produce), box-downscale by an integer factor, lay images out left-to-right with a gutter on a
 * shared background, and encode the result as one PNG. Kept dependency-free and Electron-free
 * so it runs in unit tests and in any process.
 */
import * as zlib from 'node:zlib';

export interface RgbaImage {
  width: number;
  height: number;
  /** Tightly packed RGBA, width * height * 4 bytes. */
  data: Buffer;
}

export interface ContactSheetOptions {
  /** Gap between columns in output pixels (default 24). */
  gutter?: number;
  /** Background RGB (default light grey). */
  background?: [number, number, number];
  /** Integer-downscale until the sheet is at most this wide (default 4096). */
  maxWidth?: number;
  /** ...and at most this tall (default 4096). */
  maxHeight?: number;
  /** Colour bar drawn above each column so columns stay identifiable (default 8px). */
  headerBarHeight?: number;
}

/** Column bar colours: baseline first (grey), then distinct hues for candidates. */
export const CONTACT_SHEET_COLUMN_COLORS: ReadonlyArray<[number, number, number]> = [
  [120, 120, 120],
  [220, 38, 38],
  [37, 99, 235],
  [22, 163, 74],
  [217, 119, 6],
  [147, 51, 234],
  [8, 145, 178],
];

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EMPTY_BUFFER = Buffer.alloc(0);

/** Fast deflate level for large capture tiles and contact sheets; trades minimal size for CPU speed. */
const PNG_ENCODE_ZLIB_LEVEL = zlib.constants.Z_BEST_SPEED;

/** Pixel budget processed per synchronous chunk in async PNG paths before yielding the event loop. */
const ASYNC_ROW_CHUNK_PIXELS = 2_000_000;

export const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

const zlibCrc32 = (zlib as unknown as { crc32?: (data: string | NodeJS.ArrayBufferView, value?: number) => number }).crc32;

function crc32(type: string, data: Buffer): number {
  if (typeof zlibCrc32 === 'function') {
    return zlibCrc32(data, zlibCrc32(type)) >>> 0;
  }
  let c = 0xffffffff;
  for (let i = 0; i < 4; i++) c = CRC32_TABLE[(c ^ type.charCodeAt(i)) & 0xff]! ^ (c >>> 8);
  for (let i = 0; i < data.length; i++) c = CRC32_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface PngChunks {
  width: number;
  height: number;
  colorType: number;
  idat: Buffer;
}

/**
 * Walk the chunk list of a supported PNG (8-bit RGB/RGBA, non-interlaced); null otherwise.
 * Skips per-chunk CRC verification for trusted internal/CDP tiles to avoid scanning multi-MB IDAT buffers on decode.
 */
function readPngChunks(buf: Buffer, headerOnly: boolean): PngChunks | null {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  let sawIhdr = false;
  const idat: Buffer[] = [];
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('latin1', offset + 4, offset + 8);
    const start = offset + 8;
    const end = start + len;
    if (end + 4 > buf.length) return null;
    if (type === 'IHDR') {
      if (len !== 13) return null;
      width = buf.readUInt32BE(start);
      height = buf.readUInt32BE(start + 4);
      const bitDepth = buf[start + 8]!;
      colorType = buf[start + 9]!;
      const interlace = buf[start + 12]!;
      if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) return null;
      sawIhdr = true;
      if (headerOnly) break;
    } else if (type === 'IDAT') {
      idat.push(buf.subarray(start, end));
    } else if (type === 'IEND') {
      break;
    }
    offset = end + 4;
  }
  if (!sawIhdr || width <= 0 || height <= 0) return null;
  if (!headerOnly && idat.length === 0) return null;
  return {
    width,
    height,
    colorType,
    idat: headerOnly ? EMPTY_BUFFER : (idat.length === 1 ? idat[0]! : Buffer.concat(idat)),
  };
}

/** Width and height from the IHDR chunk, without inflating the image data. */
export function readPngSize(buf: Buffer): { width: number; height: number } | null {
  const head = readPngChunks(buf, true);
  return head ? { width: head.width, height: head.height } : null;
}

/** Decode an 8-bit RGB or RGBA, non-interlaced PNG; returns null for anything else. */
export function decodePng(buf: Buffer): RgbaImage | null {
  const chunks = readPngChunks(buf, false);
  if (!chunks) return null;
  let raw: Buffer;
  try {
    raw = zlib.inflateSync(chunks.idat);
  } catch {
    return null;
  }
  return unfilter(raw, chunks.width, chunks.height, chunks.colorType);
}

/** decodePng with the inflate step on the zlib thread pool instead of the calling thread. */
export async function decodePngAsync(buf: Buffer): Promise<RgbaImage | null> {
  const chunks = readPngChunks(buf, false);
  if (!chunks) return null;
  let raw: Buffer;
  try {
    raw = await new Promise<Buffer>((resolve, reject) => zlib.inflate(chunks.idat, (err, out) => (err ? reject(err) : resolve(out))));
  } catch {
    return null;
  }
  return unfilterAsync(raw, chunks.width, chunks.height, chunks.colorType);
}

interface RgbScratch {
  prev: Buffer;
  row: Buffer;
}

function unfilterRgbaRows(raw: Buffer, out: Buffer, width: number, yStart: number, yEnd: number): void {
  const stride = width * 4;
  const rawStride = stride + 1;
  for (let y = yStart; y < yEnd; y++) {
    const rawBase = y * rawStride;
    const filter = raw[rawBase]!;
    const srcStart = rawBase + 1;
    const outBase = y * stride;
    const prevBase = outBase - stride;

    switch (filter) {
      case 0: {
        raw.copy(out, outBase, srcStart, srcStart + stride);
        break;
      }
      case 1: {
        for (let x = 0; x < 4; x++) {
          out[outBase + x] = raw[srcStart + x]!;
        }
        for (let x = 4; x < stride; x++) {
          out[outBase + x] = (raw[srcStart + x]! + out[outBase + x - 4]!) & 0xff;
        }
        break;
      }
      case 2: {
        if (y === 0) {
          raw.copy(out, outBase, srcStart, srcStart + stride);
        } else {
          for (let x = 0; x < stride; x++) {
            out[outBase + x] = (raw[srcStart + x]! + out[prevBase + x]!) & 0xff;
          }
        }
        break;
      }
      case 3: {
        if (y === 0) {
          for (let x = 0; x < 4; x++) {
            out[outBase + x] = raw[srcStart + x]!;
          }
          for (let x = 4; x < stride; x++) {
            out[outBase + x] = (raw[srcStart + x]! + (out[outBase + x - 4]! >>> 1)) & 0xff;
          }
        } else {
          for (let x = 0; x < 4; x++) {
            out[outBase + x] = (raw[srcStart + x]! + (out[prevBase + x]! >>> 1)) & 0xff;
          }
          for (let x = 4; x < stride; x++) {
            out[outBase + x] = (raw[srcStart + x]! + ((out[outBase + x - 4]! + out[prevBase + x]!) >>> 1)) & 0xff;
          }
        }
        break;
      }
      case 4: {
        if (y === 0) {
          for (let x = 0; x < 4; x++) {
            out[outBase + x] = raw[srcStart + x]!;
          }
          for (let x = 4; x < stride; x++) {
            out[outBase + x] = (raw[srcStart + x]! + out[outBase + x - 4]!) & 0xff;
          }
        } else {
          for (let x = 0; x < 4; x++) {
            out[outBase + x] = (raw[srcStart + x]! + out[prevBase + x]!) & 0xff;
          }
          for (let x = 4; x < stride; x++) {
            const a = out[outBase + x - 4]!;
            const b = out[prevBase + x]!;
            const c = out[prevBase + x - 4]!;
            const p = a + b - c;
            let pa = p - a;
            if (pa < 0) pa = -pa;
            let pb = p - b;
            if (pb < 0) pb = -pb;
            let pc = p - c;
            if (pc < 0) pc = -pc;
            const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
            out[outBase + x] = (raw[srcStart + x]! + pred) & 0xff;
          }
        }
        break;
      }
      default: {
        raw.copy(out, outBase, srcStart, srcStart + stride);
        break;
      }
    }
  }
}

function unfilterRgbRows(raw: Buffer, out: Buffer, width: number, yStart: number, yEnd: number, scratch: RgbScratch): void {
  const stride = width * 3;
  const rawStride = stride + 1;
  let prev = scratch.prev;
  let row = scratch.row;

  for (let y = yStart; y < yEnd; y++) {
    const rawBase = y * rawStride;
    const filter = raw[rawBase]!;
    const srcStart = rawBase + 1;

    switch (filter) {
      case 0: {
        raw.copy(row, 0, srcStart, srcStart + stride);
        break;
      }
      case 1: {
        row[0] = raw[srcStart]!;
        row[1] = raw[srcStart + 1]!;
        row[2] = raw[srcStart + 2]!;
        for (let x = 3; x < stride; x++) {
          row[x] = (raw[srcStart + x]! + row[x - 3]!) & 0xff;
        }
        break;
      }
      case 2: {
        if (y === 0) {
          raw.copy(row, 0, srcStart, srcStart + stride);
        } else {
          for (let x = 0; x < stride; x++) {
            row[x] = (raw[srcStart + x]! + prev[x]!) & 0xff;
          }
        }
        break;
      }
      case 3: {
        row[0] = (raw[srcStart]! + (prev[0]! >>> 1)) & 0xff;
        row[1] = (raw[srcStart + 1]! + (prev[1]! >>> 1)) & 0xff;
        row[2] = (raw[srcStart + 2]! + (prev[2]! >>> 1)) & 0xff;
        for (let x = 3; x < stride; x++) {
          row[x] = (raw[srcStart + x]! + ((row[x - 3]! + prev[x]!) >>> 1)) & 0xff;
        }
        break;
      }
      case 4: {
        if (y === 0) {
          row[0] = raw[srcStart]!;
          row[1] = raw[srcStart + 1]!;
          row[2] = raw[srcStart + 2]!;
          for (let x = 3; x < stride; x++) {
            row[x] = (raw[srcStart + x]! + row[x - 3]!) & 0xff;
          }
        } else {
          row[0] = (raw[srcStart]! + prev[0]!) & 0xff;
          row[1] = (raw[srcStart + 1]! + prev[1]!) & 0xff;
          row[2] = (raw[srcStart + 2]! + prev[2]!) & 0xff;
          for (let x = 3; x < stride; x++) {
            const a = row[x - 3]!;
            const b = prev[x]!;
            const c = prev[x - 3]!;
            const p = a + b - c;
            let pa = p - a;
            if (pa < 0) pa = -pa;
            let pb = p - b;
            if (pb < 0) pb = -pb;
            let pc = p - c;
            if (pc < 0) pc = -pc;
            const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
            row[x] = (raw[srcStart + x]! + pred) & 0xff;
          }
        }
        break;
      }
      default: {
        raw.copy(row, 0, srcStart, srcStart + stride);
        break;
      }
    }

    let o = y * width * 4;
    for (let s = 0; s < stride; s += 3) {
      out[o] = row[s]!;
      out[o + 1] = row[s + 1]!;
      out[o + 2] = row[s + 2]!;
      out[o + 3] = 255;
      o += 4;
    }

    // Swap preallocated scanline buffers instead of allocating Buffer.from(row) per row.
    const tmp = prev;
    prev = row;
    row = tmp;
  }

  scratch.prev = prev;
  scratch.row = row;
}

function unfilter(raw: Buffer, width: number, height: number, colorType: number): RgbaImage | null {
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) return null;
  const out = Buffer.allocUnsafe(width * height * 4);
  if (bpp === 4) {
    unfilterRgbaRows(raw, out, width, 0, height);
  } else {
    const scratch: RgbScratch = { prev: Buffer.alloc(stride), row: Buffer.allocUnsafe(stride) };
    unfilterRgbRows(raw, out, width, 0, height, scratch);
  }
  return { width, height, data: out };
}

async function unfilterAsync(raw: Buffer, width: number, height: number, colorType: number): Promise<RgbaImage | null> {
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) return null;
  const out = Buffer.allocUnsafe(width * height * 4);
  const rowsPerChunk = Math.max(256, Math.floor(ASYNC_ROW_CHUNK_PIXELS / Math.max(1, width)));
  const scratch: RgbScratch | null = bpp === 3 ? { prev: Buffer.alloc(stride), row: Buffer.allocUnsafe(stride) } : null;

  for (let yStart = 0; yStart < height; yStart += rowsPerChunk) {
    const yEnd = Math.min(height, yStart + rowsPerChunk);
    if (bpp === 4) {
      unfilterRgbaRows(raw, out, width, yStart, yEnd);
    } else {
      unfilterRgbRows(raw, out, width, yStart, yEnd, scratch!);
    }
    if (yEnd < height) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return { width, height, data: out };
}

function filterRows(img: RgbaImage): Buffer {
  const stride = img.width * 4;
  const rowBytes = stride + 1;
  const rows = Buffer.allocUnsafe(img.height * rowBytes);
  const src = img.data;
  for (let y = 0; y < img.height; y++) {
    const dstBase = y * rowBytes;
    const srcStart = y * stride;
    rows[dstBase] = 0;
    src.copy(rows, dstBase + 1, srcStart, srcStart + stride);
  }
  return rows;
}

async function filterRowsAsync(img: RgbaImage): Promise<Buffer> {
  const stride = img.width * 4;
  const rowBytes = stride + 1;
  const rows = Buffer.allocUnsafe(img.height * rowBytes);
  const src = img.data;
  const rowsPerChunk = Math.max(256, Math.floor(ASYNC_ROW_CHUNK_PIXELS / Math.max(1, img.width)));
  for (let yStart = 0; yStart < img.height; yStart += rowsPerChunk) {
    const yEnd = Math.min(img.height, yStart + rowsPerChunk);
    for (let y = yStart; y < yEnd; y++) {
      const dstBase = y * rowBytes;
      const srcStart = y * stride;
      rows[dstBase] = 0;
      src.copy(rows, dstBase + 1, srcStart, srcStart + stride);
    }
    if (yEnd < img.height) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return rows;
}

/** Encode RGBA as an 8-bit RGBA PNG (filter 0 rows, zlib fast speed level). */
export function encodePng(img: RgbaImage): Buffer {
  return assemblePng(img, zlib.deflateSync(filterRows(img), { level: PNG_ENCODE_ZLIB_LEVEL }));
}

/** encodePng with the row prep chunked and the deflate step on the zlib thread pool. */
export async function encodePngAsync(img: RgbaImage): Promise<Buffer> {
  const rows = await filterRowsAsync(img);
  const deflated = await new Promise<Buffer>((resolve, reject) =>
    zlib.deflate(rows, { level: PNG_ENCODE_ZLIB_LEVEL }, (err, out) => (err ? reject(err) : resolve(out)))
  );
  return assemblePng(img, deflated);
}

function assemblePng(img: RgbaImage, deflated: Buffer): Buffer {
  // Total = 8 (sig) + 25 (IHDR) + (12 + deflated.length) (IDAT) + 12 (IEND)
  const out = Buffer.allocUnsafe(57 + deflated.length);
  PNG_SIGNATURE.copy(out, 0);

  const writeChunk = (offset: number, type: string, data: Buffer): number => {
    out.writeUInt32BE(data.length, offset);
    out.write(type, offset + 4, 'latin1');
    if (data.length > 0) data.copy(out, offset + 8);
    out.writeUInt32BE(crc32(type, data), offset + 8 + data.length);
    return offset + 12 + data.length;
  };

  // Write IHDR payload directly into out, then compute its CRC over that slice.
  out.writeUInt32BE(13, 8);
  out.write('IHDR', 12, 'latin1');
  out.writeUInt32BE(img.width, 16);
  out.writeUInt32BE(img.height, 20);
  out[24] = 8;
  out[25] = 6;
  out[26] = 0;
  out[27] = 0;
  out[28] = 0;
  out.writeUInt32BE(crc32('IHDR', out.subarray(16, 29)), 29);

  const iendOffset = writeChunk(33, 'IDAT', deflated);
  writeChunk(iendOffset, 'IEND', EMPTY_BUFFER);
  return out;
}

/** Box-average downscale by an integer factor (factor 1 returns the input). */
export function downscale(img: RgbaImage, factor: number): RgbaImage {
  const f = Math.max(1, Math.floor(factor));
  if (f === 1) return img;
  const sw = img.width;
  const sh = img.height;
  const src = img.data;
  const w = Math.max(1, Math.floor(sw / f));
  const h = Math.max(1, Math.floor(sh / f));
  const out = Buffer.allocUnsafe(w * h * 4);
  for (let y = 0; y < h; y++) {
    const syBase = y * f;
    const dyMax = Math.min(f, sh - syBase);
    for (let x = 0; x < w; x++) {
      const sxBase = x * f;
      const dxMax = Math.min(f, sw - sxBase);
      let r = 0, g = 0, b = 0, a = 0;
      const n = dyMax * dxMax;
      for (let dy = 0; dy < dyMax; dy++) {
        let o = ((syBase + dy) * sw + sxBase) * 4;
        for (let dx = 0; dx < dxMax; dx++) {
          r += src[o]!;
          g += src[o + 1]!;
          b += src[o + 2]!;
          a += src[o + 3]!;
          o += 4;
        }
      }
      const o = (y * w + x) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = Math.round(a / n);
    }
  }
  return { width: w, height: h, data: out };
}

/**
 * Lay images left-to-right on one sheet, each under a colour bar, downscaled by the smallest
 * integer factor that keeps the sheet within maxWidth. Images keep their aspect ratio; shorter
 * columns are padded with the background colour.
 */
export function composeContactSheet(images: RgbaImage[], options: ContactSheetOptions = {}): { image: RgbaImage; factor: number } {
  if (!images.length) throw new Error('composeContactSheet needs at least one image');
  const factor = sheetFactor(images, options);
  return { image: paintSheet(images.map((img) => downscale(img, factor)), options), factor };
}

/**
 * composeContactSheet straight from PNG bytes, for the main process. The downscale factor comes
 * from the IHDR sizes, so each capture is inflated (on the zlib thread pool), downscaled and
 * dropped before the next one is decoded, the event loop gets a turn between images, and the
 * sheet is deflated off-thread. Returns null when any input is not a supported PNG.
 */
export async function composeContactSheetFromPngs(pngs: Buffer[], options: ContactSheetOptions = {}): Promise<{ png: Buffer; factor: number } | null> {
  if (!pngs.length) throw new Error('composeContactSheetFromPngs needs at least one image');
  const sizes = pngs.map((png) => readPngSize(png));
  if (sizes.some((s) => !s)) return null;
  const factor = sheetFactor(sizes as Array<{ width: number; height: number }>, options);
  const scaled: RgbaImage[] = [];
  for (let i = 0; i < pngs.length; i++) {
    const img = await decodePngAsync(pngs[i]!);
    if (!img) return null;
    scaled.push(downscale(img, factor));
    if (i + 1 < pngs.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  const image = paintSheet(scaled, options);
  return { png: await encodePngAsync(image), factor };
}

/** Smallest integer downscale that keeps the sheet within maxWidth x maxHeight. */
function sheetFactor(sizes: Array<{ width: number; height: number }>, options: ContactSheetOptions): number {
  const gutter = Math.max(0, Math.round(options.gutter ?? 24));
  const maxWidth = Math.max(64, Math.round(options.maxWidth ?? 4096));
  const bar = Math.max(0, Math.round(options.headerBarHeight ?? 8));
  const maxHeight = Math.max(64, Math.round(options.maxHeight ?? 4096));
  const rawWidth = sizes.reduce((sum, img) => sum + img.width, 0) + gutter * (sizes.length + 1);
  const rawHeight = Math.max(...sizes.map((img) => img.height)) + bar + gutter * 2;
  return Math.max(1, Math.ceil(rawWidth / maxWidth), Math.ceil(rawHeight / maxHeight));
}

/** Lay already-scaled images left to right under their colour bars. */
function paintSheet(scaled: RgbaImage[], options: ContactSheetOptions): RgbaImage {
  const gutter = Math.max(0, Math.round(options.gutter ?? 24));
  const bg = options.background ?? [236, 236, 236];
  const bar = Math.max(0, Math.round(options.headerBarHeight ?? 8));
  const width = scaled.reduce((sum, img) => sum + img.width, 0) + gutter * (scaled.length + 1);
  const height = Math.max(...scaled.map((img) => img.height)) + bar + gutter * 2;
  const data = Buffer.allocUnsafe(width * height * 4);
  data.fill(Buffer.from([bg[0], bg[1], bg[2], 255]));
  let x0 = gutter;
  scaled.forEach((img, col) => {
    const color = CONTACT_SHEET_COLUMN_COLORS[col % CONTACT_SHEET_COLUMN_COLORS.length]!;
    if (bar > 0 && img.width > 0) {
      const barPixel = Buffer.from([color[0], color[1], color[2], 255]);
      const barSpanBytes = img.width * 4;
      for (let y = gutter; y < gutter + bar; y++) {
        const rowStart = (y * width + x0) * 4;
        data.fill(barPixel, rowStart, rowStart + barSpanBytes);
      }
    }
    const top = gutter + bar;
    const rowBytes = img.width * 4;
    for (let y = 0; y < img.height; y++) {
      img.data.copy(data, ((top + y) * width + x0) * 4, y * rowBytes, (y + 1) * rowBytes);
    }
    x0 += img.width + gutter;
  });
  return { width, height, data };
}

/**
 * Stack equal-width PNGs top to bottom into one RGBA PNG. Every slice is inflated and the result
 * deflated on the zlib thread pool, with a yield between slices, so stitching a tall capture never
 * holds the main process for the whole image. Null when a slice is not a supported PNG or the
 * widths differ.
 */
export async function stackPngsVertically(slices: Buffer[]): Promise<Buffer | null> {
  if (!slices.length) return null;
  const sizes: Array<{ width: number; height: number }> = [];
  let totalHeight = 0;
  for (let i = 0; i < slices.length; i++) {
    const size = readPngSize(slices[i]!);
    if (!size) return null;
    if (i > 0 && size.width !== sizes[0]!.width) return null;
    sizes.push(size);
    totalHeight += size.height;
  }
  const width = sizes[0]!.width;
  const out = Buffer.allocUnsafe(width * totalHeight * 4);
  const rowBytes = width * 4;
  let rowOffset = 0;
  for (let i = 0; i < slices.length; i++) {
    const img = await decodePngAsync(slices[i]!);
    if (!img || img.width !== width || img.height !== sizes[i]!.height) return null;
    img.data.copy(out, rowOffset * rowBytes);
    rowOffset += img.height;
    if (i + 1 < slices.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return encodePngAsync({ width, height: totalHeight, data: out });
}
