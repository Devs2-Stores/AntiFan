import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import {
  CRC32_TABLE,
  composeContactSheet,
  composeContactSheetFromPngs,
  decodePng,
  decodePngAsync,
  encodePng,
  encodePngAsync,
  stackPngsVertically,
  type RgbaImage,
} from '../../src/main/verification/png-contact-sheet';
import { finalizeFullPageTiles, stitchPngTiles } from '../../src/main/verification/full-page-tiles';
import { validatePngBuffer } from '../../src/main/verification/visual-capture';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function tableCrc32(type: string, data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < 4; i++) c = CRC32_TABLE[(c ^ type.charCodeAt(i)) & 0xff]! ^ (c >>> 8);
  for (let i = 0; i < data.length; i++) c = CRC32_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paethRef(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function encodeWithRowFilters(img: RgbaImage, colorType: 2 | 6, rowFilters: number[]): Buffer {
  const bpp = colorType === 6 ? 4 : 3;
  const stride = img.width * bpp;
  const raw = Buffer.alloc(img.height * (stride + 1));
  let prev = Buffer.alloc(stride);

  for (let y = 0; y < img.height; y++) {
    const cur = Buffer.alloc(stride);
    for (let px = 0; px < img.width; px++) {
      const s = (y * img.width + px) * 4;
      const d = px * bpp;
      cur[d] = img.data[s]!;
      cur[d + 1] = img.data[s + 1]!;
      cur[d + 2] = img.data[s + 2]!;
      if (bpp === 4) cur[d + 3] = img.data[s + 3]!;
    }
    const filter = rowFilters[y % rowFilters.length] ?? 0;
    const base = y * (stride + 1);
    raw[base] = filter;
    for (let x = 0; x < stride; x++) {
      const v = cur[x]!;
      const a = x >= bpp ? cur[x - bpp]! : 0;
      const b = prev[x]!;
      const c = x >= bpp ? prev[x - bpp]! : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >>> 1;
      else if (filter === 4) pred = paethRef(a, b, c);
      raw[base + 1 + x] = (v - pred) & 0xff;
    }
    prev = cur;
  }

  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    out.writeUInt32BE(tableCrc32(type, data), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;

  return Buffer.concat([PNG_SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

function makePatternImage(width: number, height: number, opaqueAlpha: boolean): RgbaImage {
  const data = Buffer.allocUnsafe(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      data[o] = (x * 37 + y * 13 + (x === 0 ? 255 : 0)) & 0xff;
      data[o + 1] = (x * 17 + y * 59 + 128) & 0xff;
      data[o + 2] = (x * 73 + y * 29 + 1) & 0xff;
      data[o + 3] = opaqueAlpha ? 255 : ((x * 19 + y * 41 + 127) & 0xff);
    }
  }
  return { width, height, data };
}

function assertValidPngStructureAndCrc(png: Buffer, expectedWidth: number, expectedHeight: number): void {
  assert.ok(png.subarray(0, 8).equals(PNG_SIG), 'PNG signature must match');
  const validated = validatePngBuffer(png);
  assert.equal(validated.ok, true, `validatePngBuffer failed: ${validated.code}`);
  assert.equal(validated.width, expectedWidth);
  assert.equal(validated.height, expectedHeight);

  let offset = 8;
  const types: string[] = [];
  while (offset + 12 <= png.length) {
    const len = png.readUInt32BE(offset);
    const type = png.toString('latin1', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    assert.ok(dataEnd + 4 <= png.length, `chunk ${type} truncated`);
    const payload = png.subarray(dataStart, dataEnd);
    const actualCrc = png.readUInt32BE(dataEnd);
    const expectedCrc = tableCrc32(type, payload);
    assert.equal(actualCrc, expectedCrc, `CRC32 mismatch on chunk ${type}`);
    if (type === 'IHDR') {
      assert.equal(len, 13);
      assert.equal(payload.readUInt32BE(0), expectedWidth);
      assert.equal(payload.readUInt32BE(4), expectedHeight);
      assert.equal(payload[8], 8, 'bit depth must be 8');
      assert.equal(payload[9], 6, 'color type must be 6 (RGBA)');
      assert.equal(payload[10], 0);
      assert.equal(payload[11], 0);
      assert.equal(payload[12], 0);
    }
    types.push(type);
    offset = dataEnd + 4;
    if (type === 'IEND') break;
  }

  assert.equal(offset, png.length, 'PNG must terminate right after IEND CRC');
  assert.equal(types[0], 'IHDR');
  assert.ok(types.includes('IDAT'));
  assert.equal(types[types.length - 1], 'IEND');
}

describe('png-contact-sheet optimized decode/encode & CRC32', () => {
  it('decodes all 5 PNG filter types (0..4) accurately for RGB and RGBA on both sync and async paths', async () => {
    for (const colorType of [2, 6] as const) {
      const img = makePatternImage(17, 7, colorType === 2);

      // Cover every filter on row y=0 (special-cased in unfilter) as well as across subsequent rows.
      for (const firstRowFilter of [0, 1, 2, 3, 4]) {
        const filters = [firstRowFilter, 0, 1, 2, 3, 4, 4];
        const encoded = encodeWithRowFilters(img, colorType, filters);

        const syncDecoded = decodePng(encoded);
        assert.ok(syncDecoded, `sync decode failed for colorType=${colorType}, firstFilter=${firstRowFilter}`);
        assert.equal(syncDecoded.width, img.width);
        assert.equal(syncDecoded.height, img.height);
        assert.equal(syncDecoded.data.equals(img.data), true, `sync pixel mismatch for colorType=${colorType}, firstFilter=${firstRowFilter}`);

        const asyncDecoded = await decodePngAsync(encoded);
        assert.ok(asyncDecoded, `async decode failed for colorType=${colorType}, firstFilter=${firstRowFilter}`);
        assert.equal(asyncDecoded.data.equals(img.data), true, `async pixel mismatch for colorType=${colorType}, firstFilter=${firstRowFilter}`);
      }
    }
  });

  it('produces valid PNG headers, CRC32 checksums, and pixel parity across encode/stack/contact-sheet', async () => {
    const tileA = makePatternImage(19, 11, false);
    const tileB = makePatternImage(19, 13, false);

    const pngA = encodePng(tileA);
    const pngAAsync = await encodePngAsync(tileA);
    assert.equal(pngAAsync.equals(pngA), true, 'encodePng and encodePngAsync must emit identical bytes');
    assertValidPngStructureAndCrc(pngA, 19, 11);

    const pngB = encodePng(tileB);
    const stacked = await stackPngsVertically([pngA, pngB]);
    assert.ok(stacked);
    assertValidPngStructureAndCrc(stacked, 19, 24);
    const decodedStacked = decodePng(stacked);
    assert.ok(decodedStacked);
    assert.equal(decodedStacked.data.subarray(0, tileA.data.length).equals(tileA.data), true);
    assert.equal(decodedStacked.data.subarray(tileA.data.length).equals(tileB.data), true);

    const expectedSheet = composeContactSheet([tileA, tileB], { maxWidth: 1024, maxHeight: 1024 });
    const asyncSheet = await composeContactSheetFromPngs([pngA, pngB], { maxWidth: 1024, maxHeight: 1024 });
    assert.ok(asyncSheet);
    assert.equal(asyncSheet.factor, expectedSheet.factor);
    assertValidPngStructureAndCrc(asyncSheet.png, expectedSheet.image.width, expectedSheet.image.height);
    const decodedSheet = decodePng(asyncSheet.png);
    assert.ok(decodedSheet);
    assert.equal(decodedSheet.data.equals(expectedSheet.image.data), true);
  });

  it('stitches and encodes multi-megapixel tiles quickly without blocking the main event loop', async () => {
    const width = 1280;
    const tileHeight = 2048;
    const tile1Img = makePatternImage(width, tileHeight, true);
    const tile2Img = makePatternImage(width, tileHeight, true);
    // Flip a few marker pixels on tile2 so top/bottom seams are distinguishable.
    tile2Img.data[0] = 12;
    tile2Img.data[1] = 34;
    tile2Img.data[2] = 56;
    const lastOffset = (width * tileHeight - 1) * 4;
    tile2Img.data[lastOffset] = 98;
    tile2Img.data[lastOffset + 1] = 76;
    tile2Img.data[lastOffset + 2] = 54;

    const tile1Png = encodePng(tile1Img);
    const tile2Png = encodePng(tile2Img);

    let maxLagMs = 0;
    let lastTick = performance.now();
    const lagProbe = setInterval(() => {
      const now = performance.now();
      const lag = now - lastTick - 20;
      if (lag > maxLagMs) maxLagMs = lag;
      lastTick = now;
    }, 20);

    // CPU time, not wall-clock: under a parallel suite the scheduler can delay this process by many seconds
    // while the work itself (main thread plus the zlib libuv threadpool) stays well under a second.
    const startCpu = process.cpuUsage();
    let finalized: Awaited<ReturnType<typeof finalizeFullPageTiles>>;
    let sheet: Awaited<ReturnType<typeof composeContactSheetFromPngs>>;
    try {
      finalized = await finalizeFullPageTiles([tile1Png, tile2Png], { format: 'png' });
      sheet = await composeContactSheetFromPngs([tile1Png, tile2Png], { maxWidth: 4096, maxHeight: 4096 });
    } finally {
      clearInterval(lagProbe);
    }
    const cpuDelta = process.cpuUsage(startCpu);
    const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;

    assert.ok(finalized);
    assert.equal(finalized.format, 'png');
    assert.equal(finalized.width, width);
    assert.equal(finalized.height, tileHeight * 2);
    assertValidPngStructureAndCrc(finalized.data, width, tileHeight * 2);

    const stitched = await stitchPngTiles([tile1Png, tile2Png]);
    assert.ok(stitched);
    assert.deepEqual([...stitched.data.subarray(0, 4)], [...tile1Img.data.subarray(0, 4)]);
    const tile2Start = width * tileHeight * 4;
    assert.deepEqual([...stitched.data.subarray(tile2Start, tile2Start + 4)], [12, 34, 56, 255]);
    const stitchedLast = (width * tileHeight * 2 - 1) * 4;
    assert.deepEqual([...stitched.data.subarray(stitchedLast, stitchedLast + 4)], [98, 76, 54, 255]);

    assert.ok(sheet);
    assertValidPngStructureAndCrc(sheet.png, decodePng(sheet.png)!.width, decodePng(sheet.png)!.height);

    assert.ok(cpuMs > 0, `Expected the stitch + contact sheet to register real CPU time, got ${cpuMs.toFixed(1)}ms`);
    assert.ok(cpuMs < 5_000, `Expected fast multi-tile stitch + contact sheet (<5000ms CPU), got ${cpuMs.toFixed(1)}ms`);
    assert.ok(maxLagMs < 500, `Expected event-loop tick lag <500ms (well below 5s heartbeat), got ${maxLagMs.toFixed(1)}ms`);
  });
});
