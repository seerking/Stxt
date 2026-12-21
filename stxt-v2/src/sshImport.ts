export interface ParsedSshHost {
  name: string;
  group: string;
  host: string;
  port: number;
  username: string;
  password: string;
  private_key: string;
  passphrase: string;
  identity_file_hint?: string;
}

export type SshImportFormat = "json" | "ssh_config" | "csv" | "lines" | "empty";

export interface ParseSshImportResult {
  format: SshImportFormat;
  hosts: ParsedSshHost[];
  warnings: string[];
}

export function decodeBase64Utf8(b64: string): string {
  const cleaned = b64.replace(/\s+/g, "");
  if (!cleaned) return "";
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function clampPort(value: unknown, fallback = 22): number {
  const n = typeof value === "number" ? value : Number.parseInt(String(value ?? "").trim(), 10);
  if (Number.isFinite(n) && n >= 1 && n <= 65535) return Math.floor(n);
  return fallback;
}

function pickStr(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val;
    }
  }
  return "";
}

function normalizeJsonEntry(
  raw: unknown,
  index: number,
  warnings: string[],
): ParsedSshHost | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push(`第 ${index + 1} 项不是有效的对象，已跳过`);
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const host = pickStr(obj, ["host", "hostname", "HostName", "ip", "address", "addr"]).trim();
  if (!host) {
    warnings.push(`第 ${index + 1} 项缺少主机地址 (host/ip)，已跳过`);
    return null;
  }
  const port = clampPort(obj.port ?? obj.Port, 22);
  const username = pickStr(obj, ["username", "user", "User", "login"]).trim() || "root";
  const name = pickStr(obj, ["name", "label", "alias", "title", "Host"]).trim() || `${username}@${host}`;
  const group = pickStr(obj, ["group", "folder", "tag", "category"]).trim();
  const password = pickStr(obj, ["password", "pass", "pwd"]);
  let privateKey = pickStr(obj, ["private_key", "privateKey", "key", "ssh_key", "pem"]);
  const privateKeyB64 = pickStr(obj, [
    "private_key_b64",
    "privateKeyB64",
    "key_b64",
    "ssh_key_b64",
  ]);
  if (!privateKey && privateKeyB64) {
    try {
      privateKey = decodeBase64Utf8(privateKeyB64);
    } catch {
      warnings.push(`${name}: private_key_b64 Base64 解码失败`);
    }
  }
  const passphrase = pickStr(obj, ["passphrase", "key_passphrase", "keyPassphrase"]);
  const identityFileHint = pickStr(obj, ["identity_file", "identityFile", "IdentityFile"]).trim() || undefined;

  return {
    name,
    group,
    host,
    port,
    username,
    password,
    private_key: privateKey.replace(/\r\n/g, "\n").trim(),
    passphrase,
    identity_file_hint: identityFileHint,
  };
}

function parseJsonImport(text: string): ParseSshImportResult {
  const warnings: string[] = [];
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return {
      format: "json",
      hosts: [],
      warnings: [`JSON 解析失败：${e instanceof Error ? e.message : String(e)}`],
    };
  }

  let list: unknown[];
  if (Array.isArray(data)) {
    list = data;
  } else if (data && typeof data === "object") {
    const record = data as Record<string, unknown>;
    if (Array.isArray(record.hosts)) {
      list = record.hosts;
    } else if (Array.isArray(record.sites)) {
      list = record.sites;
    } else if (record.host || record.hostname || record.ip) {
      list = [record];
    } else {
      return {
        format: "json",
        hosts: [],
        warnings: ["JSON 中未找到主机数组（支持直接传数组或 { hosts: [...] }）"],
      };
    }
  } else {
    return {
      format: "json",
      hosts: [],
      warnings: ["JSON 根节点必须是数组或对象"],
    };
  }

  const hosts: ParsedSshHost[] = [];
  list.forEach((item, idx) => {
    const parsed = normalizeJsonEntry(item, idx, warnings);
    if (parsed) hosts.push(parsed);
  });
  return { format: "json", hosts, warnings };
}

function parseSshConfigImport(text: string): ParseSshImportResult {
  const warnings: string[] = [];
  const hosts: ParsedSshHost[] = [];

  interface Block {
    aliases: string[];
    hostName?: string;
    port?: number;
    user?: string;
    identityFile?: string;
  }

  const blocks: Block[] = [];
  let current: Block | null = null;

  const flush = () => {
    if (!current) return;
    const concreteAliases = current.aliases.filter(
      (a) => a && !a.includes("*") && !a.includes("?") && !a.startsWith("!"),
    );
    if (concreteAliases.length === 0) {
      current = null;
      return;
    }
    const primary = concreteAliases[0];
    const host = (current.hostName || primary).trim();
    if (!host) {
      current = null;
      return;
    }
    const username = (current.user || "root").trim();
    const port = current.port ?? 22;
    hosts.push({
      name: primary,
      group: "",
      host,
      port,
      username,
      password: "",
      private_key: "",
      passphrase: "",
      identity_file_hint: current.identityFile,
    });
    current = null;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const match = line.match(/^([A-Za-z]+)(?:\s*=\s*|\s+)(.+)$/);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const val = match[2].trim().replace(/^["']|["']$/g, "");
    if (key === "host") {
      flush();
      current = { aliases: val.split(/\s+/).filter(Boolean) };
    } else if (current) {
      if (key === "hostname") current.hostName = val;
      else if (key === "port") current.port = clampPort(val, 22);
      else if (key === "user") current.user = val;
      else if (key === "identityfile") current.identityFile = val;
    }
  }
  flush();

  if (hosts.some((h) => h.identity_file_hint)) {
    warnings.push("SSH Config 中仅含私钥路径，不包含私钥内容；可在下方“统一私钥”中导入或粘贴私钥。");
  }
  return { format: "ssh_config", hosts, warnings };
}

function splitCsvLine(line: string, delimiter: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

const CSV_HEADER_ALIASES: Record<string, string> = {
  name: "name",
  label: "name",
  alias: "name",
  title: "name",
  备注: "name",
  名称: "name",
  主机名: "name",
  group: "group",
  folder: "group",
  tag: "group",
  分组: "group",
  host: "host",
  hostname: "host",
  ip: "host",
  address: "host",
  地址: "host",
  主机地址: "host",
  port: "port",
  端口: "port",
  username: "username",
  user: "username",
  login: "username",
  用户名: "username",
  登录名: "username",
  password: "password",
  pass: "password",
  pwd: "password",
  密码: "password",
  private_key: "private_key",
  privatekey: "private_key",
  key: "private_key",
  私钥: "private_key",
  private_key_b64: "private_key_b64",
  passphrase: "passphrase",
  口令: "passphrase",
};

function parseCsvImport(text: string): ParseSshImportResult {
  const warnings: string[] = [];
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  if (lines.length === 0) return { format: "csv", hosts: [], warnings };

  const delimiter = lines[0].includes("\t") ? "\t" : ",";
  const firstCols = splitCsvLine(lines[0], delimiter);
  const mappedHeaders = firstCols.map((c) => CSV_HEADER_ALIASES[c.toLowerCase()] ?? "");
  const hasHeader = mappedHeaders.includes("host");

  const hosts: ParsedSshHost[] = [];
  const startIdx = hasHeader ? 1 : 0;

  for (let i = startIdx; i < lines.length; i++) {
    const cols = splitCsvLine(lines[i], delimiter);
    if (cols.every((c) => !c)) continue;
    let obj: Record<string, string> = {};
    if (hasHeader) {
      mappedHeaders.forEach((h, colIdx) => {
        if (h) obj[h] = cols[colIdx] ?? "";
      });
    } else if (cols.length >= 5) {
      obj = {
        name: cols[0],
        host: cols[1],
        port: cols[2],
        username: cols[3],
        password: cols[4],
      };
    } else if (cols.length === 4) {
      obj = {
        host: cols[0],
        port: cols[1],
        username: cols[2],
        password: cols[3],
      };
    } else if (cols.length === 3) {
      obj = {
        host: cols[0],
        username: cols[1],
        password: cols[2],
      };
    } else if (cols.length === 2) {
      obj = {
        host: cols[0],
        username: cols[1],
      };
    } else {
      warnings.push(`第 ${i + 1} 行列数不足，已跳过`);
      continue;
    }

    const parsed = normalizeJsonEntry(obj, i, warnings);
    if (parsed) hosts.push(parsed);
  }
  return { format: "csv", hosts, warnings };
}

function parseLinesImport(text: string): ParseSshImportResult {
  const warnings: string[] = [];
  const hosts: ParsedSshHost[] = [];
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;

    // Supports:
    //   user@host[:port] [password]
    //   name user@host[:port] [password]
    const tokens = line.split(/\s+/);
    let name = "";
    let target = "";
    let password = "";

    const atIdx = tokens.findIndex((t) => t.includes("@"));
    if (atIdx === 0) {
      target = tokens[0];
      password = tokens.slice(1).join(" ");
    } else if (atIdx === 1) {
      name = tokens[0];
      target = tokens[1];
      password = tokens.slice(2).join(" ");
    } else {
      warnings.push(`第 ${i + 1} 行无法识别（示例：root@192.168.1.10:22 密码）`);
      continue;
    }

    const match = target.match(/^([^@]+)@([^:\s]+)(?::(\d+))?$/);
    if (!match) {
      warnings.push(`第 ${i + 1} 行地址格式无效：${target}`);
      continue;
    }
    const username = match[1].trim();
    const host = match[2].trim();
    const port = match[3] ? clampPort(match[3], 22) : 22;
    hosts.push({
      name: name || `${username}@${host}`,
      group: "",
      host,
      port,
      username,
      password,
      private_key: "",
      passphrase: "",
    });
  }

  return { format: "lines", hosts, warnings };
}

export function parseSshImportText(raw: string): ParseSshImportResult {
  const text = raw.trim();
  if (!text) return { format: "empty", hosts: [], warnings: [] };

  if (text.startsWith("[") || text.startsWith("{")) {
    return parseJsonImport(text);
  }
  if (/^\s*Host\s+\S+/im.test(text) && /^\s*(HostName|User|Port|IdentityFile)\s+/im.test(text)) {
    return parseSshConfigImport(text);
  }
  const firstLine = text.split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith("#")) ?? "";
  if (firstLine.includes(",") || firstLine.includes("\t")) {
    return parseCsvImport(text);
  }
  return parseLinesImport(text);
}

export function hostDedupKey(host: { host: string; port: number; username: string }): string {
  return `${host.username.trim().toLowerCase()}@${host.host.trim().toLowerCase()}:${host.port}`;
}

export function describeAuthMethod(host: {
  password?: string;
  private_key?: string;
  passphrase?: string;
}): string {
  const hasPk = Boolean(host.private_key && host.private_key.trim());
  const hasPw = Boolean(host.password && host.password.length > 0);
  const hasPp = Boolean(host.passphrase && host.passphrase.length > 0);
  if (hasPk && hasPw) return hasPp ? "私钥(+口令) / 密码" : "私钥 / 密码";
  if (hasPk) return hasPp ? "私钥(+口令)" : "私钥";
  if (hasPw) return "密码";
  return "未填写凭据";
}
