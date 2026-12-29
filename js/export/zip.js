// Minimal ZIP writer (stored, no compression) – one download with all formats.
const TABLE = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
export function crc32(u8) {
  let c = 0xffffffff;
  for (let i = 0; i < u8.length; i++) c = TABLE[(c ^ u8[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** @param {{name: string, data: string|ArrayBuffer|Uint8Array}[]} files @returns {Uint8Array} */
export function toZIP(files, date = new Date()) {
  const enc = new TextEncoder();
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const items = files.map((f) => {
    const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data instanceof Uint8Array ? f.data : new Uint8Array(f.data);
    return { name: enc.encode(f.name), data, crc: crc32(data) };
  });
  const size = items.reduce((s, f) => s + 76 + 2 * f.name.length + f.data.length, 22);
  const out = new Uint8Array(size), v = new DataView(out.buffer);
  let o = 0;
  const u16 = (x) => { v.setUint16(o, x, true); o += 2; }, u32 = (x) => { v.setUint32(o, x, true); o += 4; };
  const bytes = (b) => { out.set(b, o); o += b.length; };
  const common = (f) => { u16(20); u16(0x0800); u16(0); u16(time); u16(day); u32(f.crc); u32(f.data.length); u32(f.data.length); u16(f.name.length); u16(0); };
  for (const f of items) { f.at = o; u32(0x04034b50); common(f); bytes(f.name); bytes(f.data); }
  const dir = o;
  for (const f of items) { u32(0x02014b50); u16(20); common(f); u16(0); u16(0); u16(0); u32(0); u32(f.at); bytes(f.name); }
  const dirSize = o - dir;
  u32(0x06054b50); u16(0); u16(0); u16(items.length); u16(items.length); u32(dirSize); u32(dir); u16(0);
  return out;
}
