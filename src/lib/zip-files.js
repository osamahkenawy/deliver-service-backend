/**
 * zip-files.js — several files in one .zip, made in memory with Node's own zlib (no package to install on the server).
 * Used by Orders › By shipper (Nov 21 2026): one file per shipper, all in one download.
 *
 *   zipFiles([{ name: 'متجر الشهامة 2026-11-21.pdf', data: Buffer }, …])  →  Buffer
 *
 * Names are stored as UTF-8 (general purpose bit 11), so Arabic names open right in Windows Explorer, macOS and 7-Zip.
 * Two files with the same name get " (2)", " (3)" before the extension. Files are deflated, or stored when deflating
 * does not make them smaller (PDFs often). At most 65,535 files and 4 GB: far more than a download here can be.
 */
import zlib from 'zlib';

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 of a buffer (zlib.crc32 where Node has it, 20.15 and later) */
export function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** The DOS time and date a zip entry carries (local wall clock of the given Date, 2 second steps) */
function dosStamp(d) {
  const year = Math.max(1980, d.getFullYear());
  return {
    time: ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | (Math.floor(d.getSeconds() / 2) & 31),
    date: (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31),
  };
}

/** A name that is safe as a zip entry: no folders, no control characters, never empty, never repeated */
function uniqueNames(names) {
  const seen = new Map();
  return names.map((raw) => {
    let name = String(raw || 'file').replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim() || 'file';
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    let n = 1;
    let key = name.toLowerCase();
    while (seen.has(key)) { n += 1; name = `${stem} (${n})${ext}`; key = name.toLowerCase(); }
    seen.set(key, true);
    return name;
  });
}

/**
 * The zip of the files. files: [{ name, data: Buffer | string }]. when: the files' time (now unless given).
 */
export function zipFiles(files, when = new Date()) {
  const list = (Array.isArray(files) ? files : []).filter(Boolean);
  if (list.length > 65535) throw new Error('Too many files for one zip');
  const names = uniqueNames(list.map(f => f.name));
  const { time, date } = dosStamp(when);
  const locals = [];
  const centrals = [];
  let offset = 0;
  list.forEach((f, i) => {
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data ?? ''), 'utf8');
    const name = Buffer.from(names[i], 'utf8');
    const crc = crc32(data);
    const packed = zlib.deflateRawSync(data, { level: 6 });
    const deflate = packed.length < data.length;
    const body = deflate ? packed : data;
    const method = deflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);          // version needed
    local.writeUInt16LE(0x0800, 6);      // flags: UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);        // made by
    central.writeUInt16LE(20, 6);        // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);        // extra
    central.writeUInt16LE(0, 32);        // comment
    central.writeUInt16LE(0, 34);        // disk
    central.writeUInt16LE(0, 36);        // internal attributes
    central.writeUInt32LE(0, 38);        // external attributes
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += 30 + name.length + body.length;
  });
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(list.length, 8);
  end.writeUInt16LE(list.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, dir, end]);
}
