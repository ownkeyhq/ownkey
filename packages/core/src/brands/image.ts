import { Refusal } from "../ops/registry";

const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];

export async function imageType(bytes: Uint8Array<ArrayBuffer>) {
  const view = new DataView(bytes.buffer);
  if (pngSignature.every((byte, i) => bytes[i] === byte)) {
    if (await png(bytes, view)) return "image/png";
  } else if (bytes[0] === 255 && bytes[1] === 216) {
    if (jpeg(bytes, view)) return "image/jpeg";
  } else if (bytes.length >= 12 && view.getUint32(0) === RIFF && view.getUint32(8) === WEBP) {
    if (webp(view)) return "image/webp";
  } else {
    throw new Refusal("unsupported_image", "Use a PNG, JPEG or WebP file", 422);
  }
  throw new Refusal("invalid_image", "The file could not be read as an image", 422);
}

const IHDR = 0x49484452;
const IDAT = 0x49444154;
const IEND = 0x49454e44;
const PLTE = 0x504c5445;
const pngChannels = new Map([
  [0, 1],
  [2, 3],
  [3, 1],
  [4, 2],
  [6, 4],
]);
const pngDepths = new Map([
  [0, [1, 2, 4, 8, 16]],
  [2, [8, 16]],
  [3, [1, 2, 4, 8]],
  [4, [8, 16]],
  [6, [8, 16]],
]);
const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  for (let bit = 0; bit < 8; bit++) {
    byte = (byte >>> 1) ^ ((byte & 1) === 1 ? 0xedb88320 : 0);
  }
  return byte;
});

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ (crcTable[(crc ^ byte) & 255] ?? 0);
  return (crc ^ 0xffffffff) >>> 0;
}

const adam7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

async function png(bytes: Uint8Array<ArrayBuffer>, view: DataView) {
  if (bytes.length < 45 || view.getUint32(8) !== 13 || view.getUint32(12) !== IHDR) return false;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  const depth = view.getUint8(24);
  const color = view.getUint8(25);
  const interlace = view.getUint8(28);
  const channels = pngChannels.get(color);
  if (
    !width ||
    !height ||
    !channels ||
    !pngDepths.get(color)?.includes(depth) ||
    view.getUint8(26) !== 0 ||
    view.getUint8(27) !== 0 ||
    interlace > 1
  )
    return false;

  const data: Uint8Array<ArrayBuffer>[] = [];
  let palette = false;
  let afterData = false;
  let end = false;
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const length = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    const start = offset + 8;
    const checksum = start + length;
    if (
      checksum + 4 > bytes.length ||
      crc32(bytes.subarray(offset + 4, checksum)) !== view.getUint32(checksum)
    )
      return false;

    if (type === IEND) {
      end = length === 0 && checksum + 4 === bytes.length;
      break;
    }
    if (type === IDAT) {
      if (afterData) return false;
      data.push(bytes.subarray(start, checksum));
    } else {
      if (data.length) afterData = true;
      if (type === PLTE) {
        if (
          palette ||
          afterData ||
          color === 0 ||
          color === 4 ||
          length === 0 ||
          length % 3 !== 0 ||
          length > 768 ||
          (color === 3 && length / 3 > 2 ** depth)
        ) {
          return false;
        }
        palette = true;
      } else if (offset !== 8 && (view.getUint8(offset + 4) & 32) === 0) {
        return false;
      }
    }
    offset = checksum + 4;
  }
  if (!end || !data.length || (color === 3 && !palette)) return false;

  const passes = (interlace === 1 ? adam7 : ([[0, 0, 1, 1]] as const))
    .map(([x, y, dx, dy]) => {
      const columns = Math.ceil((width - x) / dx);
      const rows = Math.ceil((height - y) / dy);
      return {
        rows: columns > 0 ? rows : 0,
        stride: Math.ceil((columns * channels * depth) / 8) + 1,
      };
    })
    .filter(({ rows }) => rows > 0);

  const reader = new Blob(data)
    .stream()
    .pipeThrough(new DecompressionStream("deflate"))
    .getReader();
  let pass = 0;
  let row = 0;
  let left = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return pass === passes.length;
      for (let offset = 0; offset < value.length; ) {
        const active = passes[pass];
        if (!active || (left === 0 && (value[offset] ?? 5) > 4)) {
          await reader.cancel();
          return false;
        }
        if (left === 0) left = active.stride;
        const size = Math.min(left, value.length - offset);
        offset += size;
        left -= size;
        if (left === 0 && ++row === active.rows) {
          pass++;
          row = 0;
        }
      }
    }
  } catch {
    return false;
  } finally {
    reader.releaseLock();
  }
}

function jpeg(bytes: Uint8Array, view: DataView) {
  let frame = false;
  let scan = false;
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset++] !== 255) return false;
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9) return frame && scan && offset === bytes.length;
    if (
      marker === undefined ||
      marker < 0xc0 ||
      marker === 0xd8 ||
      (marker >= 0xd0 && marker <= 0xd7) ||
      offset + 2 > bytes.length
    )
      return false;
    const length = view.getUint16(offset);
    const end = offset + length;
    if (length < 2 || end > bytes.length) return false;

    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (
        frame ||
        length < 11 ||
        (bytes[offset + 2] !== 8 && bytes[offset + 2] !== 12) ||
        !view.getUint16(offset + 3) ||
        !view.getUint16(offset + 5) ||
        length !== 8 + 3 * view.getUint8(offset + 7)
      )
        return false;
      frame = true;
    }
    if (marker === 0xda) {
      if (!frame || length < 8 || length !== 6 + 2 * view.getUint8(offset + 2)) return false;
      let hasData = false;
      offset = end;
      while (offset < bytes.length) {
        if (bytes[offset] !== 255) {
          hasData = true;
          offset++;
        } else {
          const next = bytes[offset + 1];
          if (next === 0 || (next !== undefined && next >= 0xd0 && next <= 0xd7)) {
            if (next === 0) hasData = true;
            offset += 2;
          } else break;
        }
      }
      if (!hasData) return false;
      scan = true;
    } else {
      offset = end;
    }
  }
  return false;
}

const RIFF = 0x52494646;
const WEBP = 0x57454250;
const VP8 = 0x56503820;
const VP8L = 0x5650384c;
const VP8X = 0x56503858;
const ANMF = 0x414e4d46;
const ANIM = 0x414e494d;

function webp(view: DataView) {
  return (
    view.getUint32(4, true) + 8 === view.byteLength && webpChunks(view, 12, view.byteLength, false)
  );
}

function webpChunks(view: DataView, start: number, end: number, frame: boolean) {
  let image = false;
  let animated = false;
  let animationHeader = false;
  let frames = 0;
  let offset = start;
  while (offset + 8 <= end) {
    const type = view.getUint32(offset);
    const length = view.getUint32(offset + 4, true);
    const data = offset + 8;
    const next = data + length + (length % 2);
    if (next > end || (length % 2 === 1 && view.getUint8(next - 1) !== 0)) return false;

    if (type === VP8X) {
      if (frame || offset !== start || length !== 10 || view.getUint32(data) & 0xc1ffffff) {
        return false;
      }
      animated = (view.getUint8(data) & 2) !== 0;
    } else if (type === ANIM) {
      if (!animated || animationHeader || length !== 6) return false;
      animationHeader = true;
    } else if (type === ANMF) {
      if (!animationHeader || length < 24 || !webpChunks(view, data + 16, data + length, true)) {
        return false;
      }
      frames++;
    } else if (type === VP8 || type === VP8L) {
      if (image || animated || !webpImage(view, data, length, type)) return false;
      image = true;
    }
    offset = next;
  }
  return offset === end && (animated ? frames > 0 : image);
}

function webpImage(view: DataView, data: number, length: number, type: number) {
  if (type === VP8L) {
    return length > 5 && view.getUint8(data) === 0x2f && (view.getUint8(data + 4) & 0xe0) === 0;
  }
  if (length <= 10) return false;
  const frame = view.getUint8(data) + (view.getUint16(data + 1, true) << 8);
  return (
    (frame & 1) === 0 &&
    (frame >>> 5) + 10 <= length &&
    view.getUint16(data + 3) === 0x9d01 &&
    view.getUint8(data + 5) === 0x2a &&
    (view.getUint16(data + 6, true) & 0x3fff) > 0 &&
    (view.getUint16(data + 8, true) & 0x3fff) > 0
  );
}
