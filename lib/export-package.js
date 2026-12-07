/**
 * 导出压缩包：纯内存的 zip 读写 + 包内条目命名约定。
 *
 * 这个模块只做 Buffer 数学（CRC32、local header、central directory、EOCD），
 * 不碰文件系统、不开流、不依赖任何第三方 zip 库：路由层负责把工作流图与技能正文
 * 读成 Buffer 再交进来，导入端把整包读成 Buffer 再交进来。
 *
 * 包内布局（导出与导入共用，导入端逐条按前缀分派）：
 *   dsh-comfyui-export.json          设置信封（settings + 技能清单/正文 + 工作流清单）
 *   workflows/<name>.json            每条已存工作流的 API 格式图
 *   skills/<kind>/<name>.md          每个技能按 store 相对路径原样落盘
 */

import { deflateRawSync, inflateRawSync } from "node:zlib";

/** local file header 的签名（"PK\u0003\u0004"）。 */
export const ZIP_LOCAL_SIG = 0x04034b50;
/** central directory header 的签名（"PK\u0001\u0002"）。 */
export const ZIP_CENTRAL_SIG = 0x02014b50;
/** end of central directory 的签名（"PK\u0005\u0006"）。 */
export const ZIP_EOCD_SIG = 0x06054b50;
/** zip64 end of central directory 的签名（本模块不认，遇到就明确报错）。 */
export const ZIP64_EOCD_SIG = 0x06064b50;
/** zip64 end of central directory locator 的签名。 */
export const ZIP64_LOCATOR_SIG = 0x07064b50;

/** 压缩方式：原样存储。 */
export const ZIP_STORED = 0;
/** 压缩方式：deflate（raw，无 zlib 头）。 */
export const ZIP_DEFLATED = 8;

/** 通用标志位 bit 11：文件名是 UTF-8。 */
export const ZIP_UTF8_FLAG = 0x0800;

/** 包内清单文件名（固定放根目录，导入端按它找设置信封）。 */
export const PACKAGE_MANIFEST_NAME = "dsh-comfyui-export.json";
/** 工作流条目前缀。 */
export const WORKFLOW_ENTRY_PREFIX = "workflows/";
/** 技能条目前缀（技能 path 本身就带 skills/ 这一段）。 */
export const SKILL_ENTRY_PREFIX = "skills/";

/** 压缩包 body 上限（压缩后的字节数）。 */
export const MAX_PACKAGE_BODY_BYTES = 32 * 1024 * 1024;
/** 解包后总字节上限（按 central directory 声明的尺寸预检，先判后解）。 */
export const MAX_PACKAGE_UNPACKED_TOTAL_BYTES = 48 * 1024 * 1024;
/** 单个条目解包后上限。 */
export const MAX_PACKAGE_ENTRY_BYTES = 8 * 1024 * 1024;
/** 条目数上限（导入端的策略上限，防条目洪泛）。 */
export const MAX_PACKAGE_ENTRIES = 4096;
/**
 * 写端能表示的上限：EOCD 的条目数是 UInt16，> 65535 就得靠 zip64，而本模块不写 zip64。
 * 这个数和 MAX_PACKAGE_ENTRIES（导入策略上限 4096）是两件事：前者是格式物理边界，
 * 后者是本插件愿意接受的量。
 */
export const MAX_ZIP_ENTRY_COUNT = 0xFFFF;
/** 条目名长度上限（POSIX 路径长度给足余量）。 */
export const MAX_PACKAGE_ENTRY_NAME_LENGTH = 512;
/** 包内清单 json 上限（技能正文也躺在里面，所以比单个技能大）。 */
export const MAX_PACKAGE_MANIFEST_BYTES = 8 * 1024 * 1024;

const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const EOCD_BYTES = 22;
const EOCD_MAX_COMMENT_BYTES = 0xFFFF;
const U32_MAX = 0xFFFFFFFF;

/** 导出包相关的可读错误（路由层直接把它翻成 4xx 文案）。 */
export class ExportPackageError extends Error {
  constructor(message, code = "package-invalid") {
    super(message);
    this.name = "ExportPackageError";
    this.code = code;
  }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? (0xEDB88320 ^ (value >>> 1)) >>> 0 : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

/**
 * 标准 CRC32（IEEE 802.3，多项式 0xEDB88320）。
 * @param {Buffer} buffer
 * @returns {number} 无符号 32 位
 */
export function crc32(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    throw new TypeError("crc32 需要 Buffer");
  }
  let crc = U32_MAX;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = (CRC_TABLE[(crc ^ buffer[index]) & 0xFF] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ U32_MAX) >>> 0;
}

/**
 * 把 Date 折成 zip 的 DOS 时间/日期字段（2 秒精度）。
 * @param {Date} date
 * @returns {{time: number, date: number}}
 */
export function dosDateTimeOf(date) {
  const safe = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
  const year = Math.min(2107, Math.max(1980, safe.getFullYear()));
  const time = (safe.getHours() << 11) | (safe.getMinutes() << 5) | Math.floor(safe.getSeconds() / 2);
  const day = ((year - 1980) << 9) | ((safe.getMonth() + 1) << 5) | safe.getDate();
  return { time: time & 0xFFFF, date: day & 0xFFFF };
}

/**
 * 条目名安全校验：只接受相对 POSIX 路径，反斜杠、盘符、绝对路径、`..` 一律拒绝。
 * @param {unknown} name
 * @returns {string|null} 合法时返回原名，否则 null
 */
export function safeZipEntryName(name) {
  if (typeof name !== "string" || name.length === 0) return null;
  if (name.length > MAX_PACKAGE_ENTRY_NAME_LENGTH) return null;
  if (name.includes("\0") || name.includes("\\")) return null;
  if (/^[A-Za-z]:/u.test(name)) return null;
  if (name.startsWith("/")) return null;
  for (const segment of name.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return null;
  }
  return name;
}

/**
 * 条目名 → 包内角色。认不出来的返回 "unknown"（导入端一律拒绝）。
 * @param {string} name
 * @returns {"manifest"|"workflow"|"skill"|"unknown"}
 */
export function classifyPackageEntry(name) {
  if (name === PACKAGE_MANIFEST_NAME) return "manifest";
  if (name.startsWith(WORKFLOW_ENTRY_PREFIX) && name.endsWith(".json")) return "workflow";
  if (name.startsWith(SKILL_ENTRY_PREFIX) && name.endsWith(".md")) return "skill";
  return "unknown";
}

/**
 * 工作流的包内条目名：`workflows/<name>.json`（name 已由 NAME_RE 保证是安全字符）。
 * @param {string} name
 * @returns {string}
 */
export function workflowEntryName(name) {
  return `${WORKFLOW_ENTRY_PREFIX}${name}.json`;
}

/**
 * 从工作流条目名里取回工作流名：`workflows/<name>.json` → `<name>`。
 * @param {string} entryName
 * @returns {string|null}
 */
export function workflowNameOfEntry(entryName) {
  if (typeof entryName !== "string") return null;
  if (!entryName.startsWith(WORKFLOW_ENTRY_PREFIX) || !entryName.endsWith(".json")) return null;
  const name = entryName.slice(WORKFLOW_ENTRY_PREFIX.length, entryName.length - ".json".length);
  if (name.length === 0 || name.includes("/")) return null;
  return name;
}

/**
 * 条目名解码（我们写出的包一定带 UTF-8 位；外部包没带位也按 UTF-8 解，坏了就报错）。
 * @param {Buffer} nameBuffer
 * @param {number} flags
 * @returns {string}
 */
export function decodeZipEntryName(nameBuffer, flags = 0) {
  const text = nameBuffer.toString("utf8");
  if (flags & ZIP_UTF8_FLAG) return text;
  // 没置位时标准是 CP437，但实际工具多半写 UTF-8；utf8 解码出替换字符说明真有非 UTF-8 名字。
  if (text.includes("\uFFFD")) {
    throw new ExportPackageError("压缩包里的文件名不是合法 UTF-8（本插件只认 UTF-8 条目名）", "zip-name-encoding");
  }
  return text;
}

/**
 * 把若干条目写成 zip（stored 与 deflate 各走一条：谁小用谁）。
 * @param {Array<{name: string, data: Buffer|string}>} entries
 * @param {{date?: Date}} [options]
 * @returns {Buffer}
 */
export function zipWrite(entries, options = {}) {
  if (!Array.isArray(entries)) {
    throw new ExportPackageError("zipWrite 需要一个条目数组", "zip-arg");
  }
  /* R5-F4: the EOCD stores the entry count in a UInt16, so a 65536-entry array would silently
     truncate (writeUInt16LE throws RangeError on some Node builds, and on others writes a count
     that no reader can trust). We refuse to write zip64, so the honest answer is a named refusal
     rather than a corrupt archive — checked BEFORE anything is deflated. */
  if (entries.length > MAX_ZIP_ENTRY_COUNT) {
    throw new ExportPackageError(
      `包内条目 ${entries.length} 超过 ${MAX_ZIP_ENTRY_COUNT}：本插件不写 zip64，请在设置页删掉不再需要的条目/技能后再导出`,
      "package-too-many-entries",
    );
  }
  const { time, date } = dosDateTimeOf(options.date);
  const prepared = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      throw new ExportPackageError("zipWrite 的每个条目都必须是 {name, data}", "zip-arg");
    }
    const name = safeZipEntryName(entry.name);
    if (name === null) {
      throw new ExportPackageError(`条目名不安全：${JSON.stringify(entry.name)}`, "zip-name");
    }
    if (seen.has(name)) {
      throw new ExportPackageError(`条目名重复：${name}`, "zip-name");
    }
    seen.add(name);
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ""), "utf8");
    if (raw.length > U32_MAX) {
      throw new ExportPackageError(`条目 ${name} 太大（超过 4 GiB，本插件不写 zip64）`, "zip64");
    }
    const deflated = raw.length > 0 ? deflateRawSync(raw, { level: 9 }) : raw;
    const useDeflate = deflated.length < raw.length;
    prepared.push({
      name,
      nameBuffer: Buffer.from(name, "utf8"),
      raw,
      payload: useDeflate ? deflated : raw,
      method: useDeflate ? ZIP_DEFLATED : ZIP_STORED,
      crc: crc32(raw),
    });
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const item of prepared) {
    const local = Buffer.alloc(LOCAL_HEADER_BYTES);
    local.writeUInt32LE(ZIP_LOCAL_SIG, 0);
    local.writeUInt16LE(20, 4); // version needed to extract: 2.0（deflate）
    local.writeUInt16LE(ZIP_UTF8_FLAG, 6);
    local.writeUInt16LE(item.method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(item.crc, 14);
    local.writeUInt32LE(item.payload.length, 18);
    local.writeUInt32LE(item.raw.length, 22);
    local.writeUInt16LE(item.nameBuffer.length, 26);
    local.writeUInt16LE(0, 28); // extra field 长度

    const central = Buffer.alloc(CENTRAL_HEADER_BYTES);
    central.writeUInt32LE(ZIP_CENTRAL_SIG, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(ZIP_UTF8_FLAG, 8);
    central.writeUInt16LE(item.method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(item.crc, 16);
    central.writeUInt32LE(item.payload.length, 20);
    central.writeUInt32LE(item.raw.length, 24);
    central.writeUInt16LE(item.nameBuffer.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk number start
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(0, 38); // external attributes
    if (offset > U32_MAX) {
      throw new ExportPackageError("导出包超过 4 GiB，本插件不写 zip64", "zip64");
    }
    central.writeUInt32LE(offset, 42);

    localParts.push(local, item.nameBuffer, item.payload);
    centralParts.push(central, item.nameBuffer);
    offset += LOCAL_HEADER_BYTES + item.nameBuffer.length + item.payload.length;
  }

  const centralBuffer = Buffer.concat(centralParts);
  if (offset + centralBuffer.length > U32_MAX) {
    throw new ExportPackageError("导出包超过 4 GiB，本插件不写 zip64", "zip64");
  }
  const eocd = Buffer.alloc(EOCD_BYTES);
  eocd.writeUInt32LE(ZIP_EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4); // 本盘编号
  eocd.writeUInt16LE(0, 6); // central directory 起始盘
  eocd.writeUInt16LE(prepared.length, 8);
  eocd.writeUInt16LE(prepared.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // 注释长度

  return Buffer.concat([...localParts, centralBuffer, eocd]);
}

/**
 * 在 buffer 里找 EOCD（从尾部往前扫，最多 22 + 65535 字节）。
 * @param {Buffer} buffer
 * @returns {number} EOCD 起始偏移，找不到 -1
 */
function findEocd(buffer) {
  const lowest = Math.max(0, buffer.length - EOCD_BYTES - EOCD_MAX_COMMENT_BYTES);
  for (let at = buffer.length - EOCD_BYTES; at >= lowest; at -= 1) {
    if (buffer.readUInt32LE(at) !== ZIP_EOCD_SIG) continue;
    const commentLength = buffer.readUInt16LE(at + 20);
    if (at + EOCD_BYTES + commentLength <= buffer.length) return at;
  }
  return -1;
}

/**
 * 读 zip：EOCD → central directory → local header 逐条解出。
 * 解压前先按 central directory 声明的尺寸做上限预检（防 zip bomb）。
 * @param {Buffer} buffer
 * @param {{maxEntries?: number, maxUnpackedTotalBytes?: number, maxEntryBytes?: number}} [limits]
 * @returns {{entries: Array<{name: string, data: Buffer, method: number, bytes: number}>, entryCount: number, unpackedBytes: number}}
 */
export function zipRead(buffer, limits = {}) {
  const maxEntries = limits.maxEntries ?? MAX_PACKAGE_ENTRIES;
  const maxUnpackedTotal = limits.maxUnpackedTotalBytes ?? MAX_PACKAGE_UNPACKED_TOTAL_BYTES;
  const maxEntryBytes = limits.maxEntryBytes ?? MAX_PACKAGE_ENTRY_BYTES;
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ExportPackageError("压缩包是空的（0 字节）", "zip-empty");
  }
  if (buffer.length < EOCD_BYTES) {
    throw new ExportPackageError("这不是一个完整的 zip（文件短于 EOCD）", "zip-truncated");
  }
  const eocdAt = findEocd(buffer);
  if (eocdAt < 0) {
    throw new ExportPackageError("找不到 zip 的 EOCD（文件被截断，或者根本不是 zip）", "zip-truncated");
  }
  if (eocdAt >= 20 && buffer.readUInt32LE(eocdAt - 20) === ZIP64_LOCATOR_SIG) {
    throw new ExportPackageError("这个压缩包是 zip64 格式，本插件不支持；请重压成普通 zip（条目数 < 65535、总大小 < 4 GiB）", "zip64");
  }
  const totalEntries = buffer.readUInt16LE(eocdAt + 10);
  const centralBytes = buffer.readUInt32LE(eocdAt + 12);
  const centralOffset = buffer.readUInt32LE(eocdAt + 16);
  if (centralOffset === U32_MAX || centralBytes === U32_MAX || totalEntries === 0xFFFF) {
    throw new ExportPackageError("这个压缩包看起来是 zip64 格式，本插件不支持；请重压成普通 zip", "zip64");
  }
  if (centralOffset + centralBytes > buffer.length) {
    throw new ExportPackageError("压缩包的 central directory 越界（文件被截断？）", "zip-truncated");
  }
  if (totalEntries > maxEntries) {
    /* T19-F2: an actionable refusal. The count alone ("4097 > 4096") told a user nothing about what
       to do, and the exporter now refuses to BUILD such a package (route side) — so the only way to
       meet this in practice is an archive made by another tool or an older build. Name the cap and
       the action; the caller decides which entries are a skill versus a graph. */
    throw new ExportPackageError(
      `压缩包里条目太多（${totalEntries} 个 > 上限 ${maxEntries} 个）：本插件一个包最多装 ${maxEntries} 个条目`
      + `（1 个主清单 + 每个工作流 1 个 json + 每个技能 1 个 md），技能通常是最多的一类——`
      + `请在设置页删掉不再需要的技能/工作流后重新导出，或分两个包导入`,
      "zip-too-many-entries",
    );
  }

  /** @type {Array<{name: string, flags: number, method: number, crc: number, compressedBytes: number, bytes: number, localOffset: number}>} */
  const headers = [];
  let cursor = centralOffset;
  let declaredTotal = 0;
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + CENTRAL_HEADER_BYTES > buffer.length) {
      throw new ExportPackageError("压缩包的 central directory 被截断", "zip-truncated");
    }
    if (buffer.readUInt32LE(cursor) !== ZIP_CENTRAL_SIG) {
      throw new ExportPackageError(`central directory 第 ${index} 条的签名不对`, "zip-corrupt");
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressedBytes = buffer.readUInt32LE(cursor + 20);
    const bytes = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    if (cursor + CENTRAL_HEADER_BYTES + nameLength + extraLength + commentLength > buffer.length) {
      throw new ExportPackageError("压缩包的 central directory 条目越界", "zip-truncated");
    }
    const nameBuffer = buffer.subarray(cursor + CENTRAL_HEADER_BYTES, cursor + CENTRAL_HEADER_BYTES + nameLength);
    const name = decodeZipEntryName(nameBuffer, flags);
    cursor += CENTRAL_HEADER_BYTES + nameLength + extraLength + commentLength;
    if (compressedBytes === U32_MAX || bytes === U32_MAX || localOffset === U32_MAX) {
      throw new ExportPackageError("压缩包里出现了 zip64 条目，本插件不支持", "zip64");
    }
    if (method !== ZIP_STORED && method !== ZIP_DEFLATED) {
      throw new ExportPackageError(`条目 ${name} 用了不支持的压缩方式 ${method}（只认 stored / deflate）`, "zip-method");
    }
    if (bytes > maxEntryBytes) {
      throw new ExportPackageError(`条目 ${name} 解包后 ${bytes} bytes，超过单文件上限 ${maxEntryBytes} bytes`, "zip-entry-too-large");
    }
    declaredTotal += bytes;
    if (declaredTotal > maxUnpackedTotal) {
      throw new ExportPackageError(`压缩包解包后合计 ${declaredTotal} bytes，超过上限 ${maxUnpackedTotal} bytes`, "zip-unpacked-too-large");
    }
    headers.push({ name, flags, method, crc, compressedBytes, bytes, localOffset });
  }

  const entries = [];
  let unpackedBytes = 0;
  for (const header of headers) {
    if (header.name.endsWith("/")) continue; // 目录条目（我们不写，但别人的包可能有）
    const name = safeZipEntryName(header.name);
    if (name === null) {
      throw new ExportPackageError(`压缩包里的条目路径不安全：${JSON.stringify(header.name)}（拒绝 .. / 绝对路径 / 盘符 / 反斜杠）`, "zip-unsafe-name");
    }
    const localOffset = header.localOffset;
    if (localOffset + LOCAL_HEADER_BYTES > buffer.length) {
      throw new ExportPackageError(`条目 ${name} 的 local header 越界`, "zip-truncated");
    }
    if (buffer.readUInt32LE(localOffset) !== ZIP_LOCAL_SIG) {
      throw new ExportPackageError(`条目 ${name} 的 local header 签名不对`, "zip-corrupt");
    }
    /* R5-F5: central directory 和 local header 各存了一份 crc / 压缩后字节数 / 解包后字节数。
       真实世界的包（尤其被截断或拼接过的）会让两边对不上，而这里若只信 central，另一份就
       成了永远不会被校验的死数据。所以两边都读，并逐字段比对：不一致就是包被动过。 */
    const localCrc = buffer.readUInt32LE(localOffset + 14);
    const localCompressedBytes = buffer.readUInt32LE(localOffset + 18);
    const localBytes = buffer.readUInt32LE(localOffset + 22);
    if (localCrc !== header.crc || localCompressedBytes !== header.compressedBytes || localBytes !== header.bytes) {
      throw new ExportPackageError(
        `条目 ${name} 的 local header 与 central directory 不一致（crc ${localCrc}/${header.crc}，`
        + `压缩后 ${localCompressedBytes}/${header.compressedBytes}，解包后 ${localBytes}/${header.bytes}）`,
        "zip-header-mismatch",
      );
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + LOCAL_HEADER_BYTES + localNameLength + localExtraLength;
    const dataEnd = dataStart + header.compressedBytes;
    if (dataEnd > buffer.length) {
      throw new ExportPackageError(`条目 ${name} 的数据超出文件末尾（压缩包被截断）`, "zip-truncated");
    }
    const payload = buffer.subarray(dataStart, dataEnd);
    let data;
    if (header.method === ZIP_DEFLATED) {
      try {
        data = inflateRawSync(payload, { maxOutputLength: Math.max(1, header.bytes) });
      } catch (error) {
        throw new ExportPackageError(`解压条目 ${name} 失败：${error instanceof Error ? error.message : String(error)}`, "zip-inflate");
      }
    } else {
      data = Buffer.from(payload);
    }
    if (data.length !== header.bytes) {
      throw new ExportPackageError(`条目 ${name} 解压后 ${data.length} bytes，和清单声明的 ${header.bytes} bytes 不一致`, "zip-corrupt");
    }
    if (crc32(data) !== header.crc) {
      throw new ExportPackageError(`条目 ${name} 的 CRC32 校验失败（包被改过或损坏）`, "zip-crc");
    }
    unpackedBytes += data.length;
    entries.push({ name, data, method: header.method, bytes: data.length });
  }
  return { entries, entryCount: entries.length, unpackedBytes };
}

/**
 * 根据前 4 个字节判断是不是 zip（空包 PK\u0005\u0006、普通包 PK\u0003\u0004）。
 * @param {Buffer} buffer
 * @returns {boolean|null} 字节不够时 null
 */
export function zipMagicOf(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  const magic = buffer.readUInt32LE(0);
  if (magic === ZIP_LOCAL_SIG) return true;
  if (magic === ZIP_EOCD_SIG) return true;
  return false;
}

/**
 * 是不是 zip 包体。
 * @param {Buffer} buffer
 * @returns {boolean}
 */
export function looksLikeZip(buffer) {
  return zipMagicOf(buffer) === true;
}

/**
 * 读导入 body：先按前 4 字节嗅探 zip，zip 用包级上限、非 zip 用设置信封的既有上限。
 * 一旦在非 zip 分支超过 json 上限就立刻停读（和 readJsonBody 的早停语义一致）。
 * @param {AsyncIterable<Buffer|string>} req
 * @param {{jsonMaxBytes: number, zipMaxBytes?: number}} options
 * @returns {Promise<{ok: true, buffer: Buffer, isZip: boolean} | {ok: false, reason: "too_large", maxBytes: number, isZip: boolean}>}
 */
export async function readImportBody(req, options) {
  const jsonMaxBytes = Number(options?.jsonMaxBytes);
  const zipMaxBytes = Number(options?.zipMaxBytes ?? MAX_PACKAGE_BODY_BYTES);
  if (!Number.isFinite(jsonMaxBytes) || jsonMaxBytes <= 0) {
    throw new TypeError("readImportBody 需要正的 jsonMaxBytes");
  }
  const chunks = [];
  let totalBytes = 0;
  let isZip = null;
  /* 前 4 个字节可能横跨两个 chunk，所以先攒够 4 字节再一次性判别；判别前按更紧的 json
     上限记字节数不成立（zip 允许 32 MiB），因此判别前不早停，只累计。 */
  let probe = Buffer.alloc(0);
  let oversizeCap = null;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (isZip === null) {
      probe = Buffer.concat([probe, buffer]).subarray(0, 4);
      if (probe.length === 4) {
        const magic = zipMagicOf(probe);
        if (magic !== null) isZip = magic;
      }
    }
    const cap = isZip === true ? zipMaxBytes : jsonMaxBytes;
    if (totalBytes > cap) {
      oversizeCap = cap;
      break;
    }
    chunks.push(buffer);
  }
  const buffer = Buffer.concat(chunks);
  if (isZip === null) {
    const magic = zipMagicOf(buffer);
    if (magic !== null) isZip = magic;
  }
  if (oversizeCap !== null) {
    return { ok: false, reason: "too_large", maxBytes: oversizeCap, isZip: isZip === true };
  }
  return { ok: true, buffer, isZip: isZip === true };
}