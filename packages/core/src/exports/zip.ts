const encoder = new TextEncoder();
const maxUint16 = 0xffff;
const zip32Sentinel = 0xffffffff;
const flags = 0x0808;
const dosEpoch = 0x0021;
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  for (let bit = 0; bit < 8; bit++) index = (index >>> 1) ^ (index & 1 ? 0xedb88320 : 0);
  return index;
});

export function zip32Offset(offset: number, length: number) {
  const end = offset + length;
  if (end >= zip32Sentinel) throw new RangeError("Export exceeds the ZIP32 size limit");
  return end;
}

function header(size: number, signature: number) {
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  const u16 = (offset: number, value: number) => view.setUint16(offset, value, true);
  const u32 = (offset: number, value: number) => view.setUint32(offset, value, true);
  u32(0, signature);
  return { bytes, u16, u32 };
}

export function storeZip(writer: { write(bytes: Uint8Array): Promise<void> }) {
  let offset = 0;
  const entries: { name: Uint8Array; offset: number; size: number; crc: number }[] = [];
  async function write(bytes: Uint8Array) {
    offset = zip32Offset(offset, bytes.length);
    await writer.write(bytes);
  }

  return {
    async start(name: string) {
      if (entries.length === maxUint16 - 1) {
        throw new RangeError("Export exceeds the ZIP32 entry limit");
      }
      const encodedName = encoder.encode(name);
      if (encodedName.length > maxUint16) throw new RangeError("ZIP32 entry name is too long");
      const entry = { name: encodedName, offset, size: 0, crc: 0xffffffff };
      const local = header(30, 0x04034b50);
      local.u16(4, 20);
      local.u16(6, flags);
      local.u16(12, dosEpoch);
      local.u16(26, entry.name.length);
      await write(local.bytes);
      await write(entry.name);
      return {
        async write(text: string) {
          const bytes = encoder.encode(text);
          await write(bytes);
          let crc = entry.crc;
          for (const byte of bytes) {
            crc = (crc >>> 8) ^ (crcTable[(crc ^ byte) & 0xff] ?? 0);
          }
          entry.crc = crc;
          entry.size += bytes.length;
        },
        async finish() {
          entry.crc = (entry.crc ^ 0xffffffff) >>> 0;
          const descriptor = header(16, 0x08074b50);
          descriptor.u32(4, entry.crc);
          descriptor.u32(8, entry.size);
          descriptor.u32(12, entry.size);
          await write(descriptor.bytes);
          entries.push(entry);
        },
      };
    },
    async finish() {
      const start = offset;
      for (const entry of entries) {
        const central = header(46, 0x02014b50);
        central.u16(4, 20);
        central.u16(6, 20);
        central.u16(8, flags);
        central.u16(14, dosEpoch);
        central.u32(16, entry.crc);
        central.u32(20, entry.size);
        central.u32(24, entry.size);
        central.u16(28, entry.name.length);
        central.u32(42, entry.offset);
        await write(central.bytes);
        await write(entry.name);
      }
      const end = header(22, 0x06054b50);
      end.u16(8, entries.length);
      end.u16(10, entries.length);
      end.u32(12, offset - start);
      end.u32(16, start);
      await write(end.bytes);
    },
  };
}
