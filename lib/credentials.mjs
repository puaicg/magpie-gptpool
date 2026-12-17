import { createHmac } from "node:crypto";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BASE32 = /^[A-Z2-7]+=*$/;
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
export const MAX_ACCOUNTS = 100;
export const MAX_BYTES = 1024 * 1024;

const SEP_STRICT = /-{3,}/g;
const SEP_LOOSE = /-{2,}/g;

function splitBy(line, re) {
  const fields = [];
  let start = 0, match;
  re.lastIndex = 0;
  while (fields.length < 3 && (match = re.exec(line))) {
    fields.push(line.slice(start, match.index).trim());
    start = re.lastIndex;
  }
  fields.push(line.slice(start).trim());
  return fields;
}

function looksLikeSeed(value) {
  const seed = String(value ?? "").replace(/[\s-]/g, "").toUpperCase();
  return BASE32.test(seed) && seed.replace(/=+$/, "").length >= 16;
}

/**
 * Split on at most the first THREE separators; any dashes inside the last
 * URL/token remain untouched. Canonical separator is `----` (or `---`), but
 * a line written as `邮箱--密码--2FA` is accepted too: an e-mail address and a
 * Base32 secret never contain a dash, so `--` is unambiguous for the first
 * three columns. `--` is only a fallback, so files mixing both styles parse.
 */
export function splitAccountLine(line) {
  const strict = splitBy(line, SEP_STRICT);
  if (strict.length === 1) {
    const loose = splitBy(line, SEP_LOOSE);
    return loose.length > 1 ? loose : strict;
  }
  // Mixed line such as `a@b.com----pw--SECRET`: strict mode only finds two
  // columns, but a `--` split puts a real third column at the end.
  const loose = splitBy(line, SEP_LOOSE);
  const third = loose[2] ?? "";
  if (loose.length > strict.length &&
      (looksLikeSeed(third) || /^https?:\/\//i.test(third) || third.startsWith("eyJ"))) {
    return loose;
  }
  return strict;
}

function jwtPayload(token) {
  try {
    const raw = token.split(".")[1];
    if (!raw || raw.length > 65536) return null;
    const payload = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    return payload && typeof payload === "object" && !Array.isArray(payload) ? payload : null;
  } catch {
    return null;
  }
}

/**
 * 从 access_token 的 JWT 里读「这个号验证过」的信号，给导入时的自动归类用。
 *
 * 依据（都是本地可读的声明，不是上游实时确认）：
 *   - `https://api.openai.com/profile.email_verified === true`
 *   - `https://api.openai.com/profile.phone_number` / `phone_number_verified`
 * 返回 true / false；payload 里没有 profile 段（读不出信号）返回 null。
 */
export function tokenVerifiedHint(token) {
  const payload = jwtPayload(token);
  if (!payload) return null;
  const profile = payload["https://api.openai.com/profile"];
  if (!profile || typeof profile !== "object") return null;
  if (profile.email_verified === true) return true;
  if (profile.phone_number_verified === true) return true;
  if (typeof profile.phone_number === "string" && profile.phone_number.trim() !== "") return true;
  return false;
}

/**
 * Local claims are never cryptographic validation. Even "unexpired" does
 * NOT mean OpenAI has accepted the token or granted Codex permission.
 */
export function accessTokenState(token, now = Date.now()) {
  if (typeof token !== "string" || token.length > 8192 || !JWT.test(token))
    return { state: "invalid" };
  const payload = jwtPayload(token);
  if (!payload) return { state: "invalid" };
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp))
    return { state: "unknown" };
  const time = Math.floor(now / 1000);
  if (payload.exp <= time + 120) return { state: "expired" };
  if (typeof payload.nbf === "number" && payload.nbf > time + 60)
    return { state: "not_yet_valid" };
  return { state: "unexpired_unverified" };
}

function validateSafeHttpUrl(raw, errorLabel) {
  try {
    const u = new URL(raw);
    if (!["http:", "https:"].includes(u.protocol) || !u.hostname ||
        u.username || u.password || raw.length > 8192) {
      return { error: errorLabel };
    }
    return { ok: true, url: raw };
  } catch {
    return { error: errorLabel };
  }
}

export function validateProxyUrl(raw) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return { ok: true, proxy: "" };
  let u;
  try { u = new URL(value); } catch {
    return { error: "代理地址格式不正确" };
  }
  if (!["http:", "https:"].includes(u.protocol) || !u.hostname ||
      u.username || u.password || value.length > 512) {
    return { error: "代理只允许无认证的 http(s) URL" };
  }
  return { ok: true, proxy: value };
}

/**
 * Split the 4th column into (col4, col5) when a 5th column was appended.
 * `----` always wins. `--` is only used when the tail is clearly a URL, so a
 * JWT signature that happens to contain `--` is never cut in half — a 5-column
 * line therefore has to use `----` (see FORK.md).
 */
function splitFourth(value) {
  const cut = (index, length) => [
    value.slice(0, index).trim(),
    value.slice(index + length).trim(),
  ];
  const strict = /-{3,}/.exec(value);
  if (strict) return cut(strict.index, strict[0].length);
  const beforeUrl = /-{2,}(?=https?:\/\/)/i.exec(value);
  if (beforeUrl) return cut(beforeUrl.index, beforeUrl[0].length);
  return null;
}

function classifyFourth(value, loose = false) {
  if (!value) return { error: "第四字段为空" };
  if (/^https?:\/\//i.test(value)) {
    const check = validateSafeHttpUrl(value, "邮箱链接格式不正确");
    if (check.error) return check;
    // Metadata only: not fetched, never sent to a different host.
    return { kind: "mail_link", mailUrl: check.url };
  }
  const split = splitFourth(value);
  if (split) {
    const [rawCol4, rawCol5] = split;
    if (!rawCol4) return { error: "第四字段为空" };
    if (!rawCol5) return { error: "第五字段为空" };
    const tok4 = rawCol4.replace(/^Bearer\s+/i, "").trim();
    if (tok4.startsWith("eyJ")) {
      const info4 = accessTokenState(tok4);
      if (info4.state === "invalid") return { error: "第四字段 JWT Token 格式不正确" };
      if (/^https?:\/\//i.test(rawCol5)) {
        const url5 = validateSafeHttpUrl(rawCol5, "第五字段邮箱链接格式不正确");
        if (url5.error) return url5;
        return { kind: "access_token", accessToken: tok4, tokenState: info4.state, mailUrl: url5.url };
      }
      if (rawCol5.length > 8192 || /[\r\n\0\s]/.test(rawCol5))
        return { error: "第五字段 Token 格式不正确" };
      // 第五列就是 refresh_token。以前只记了个 hasRefreshToken 布尔、值直接扔掉，
      // 于是这个号照样得靠密码反复重登 —— 现在把值带出去落库。
      return {
        kind: "access_token", accessToken: tok4, tokenState: info4.state,
        hasRefreshToken: true, refreshToken: rawCol5,
      };
    }
    const tok5 = rawCol5.replace(/^Bearer\s+/i, "").trim();
    if (tok5.startsWith("eyJ") && rawCol4.length <= 8192 && !/[\r\n\0\s]/.test(rawCol4)) {
      const info5 = accessTokenState(tok5);
      if (info5.state === "invalid") return { error: "第五字段 JWT Token 格式不正确" };
      // 反过来写的顺序：第四列是 refresh_token，第五列才是 access_token。
      return {
        kind: "access_token", accessToken: tok5, tokenState: info5.state,
        hasRefreshToken: true, refreshToken: rawCol4,
      };
    }
  }
  const token = value.replace(/^Bearer\s+/i, "").trim();
  if (token.startsWith("eyJ")) {
    // A JWT signature may contain `--`, so a `--`-separated 5th column cannot
    // be told apart from a signature tail. Refuse rather than glue them.
    if (loose && token.includes("--"))
      return { error: "Token 与后面的列请用 3 个以上连字符分隔" };
    const info = accessTokenState(token);
    if (info.state === "invalid") return { error: "第四字段 JWT Token 格式不正确" };
    return { kind: "access_token", accessToken: token, tokenState: info.state };
  }
  return { error: "第四字段只能是 http(s) 邮箱链接或 JWT access_token" };
}

/**
 * 展开常见的导出包装格式，让一条 JSON 也可以是：
 *   - 单个账号对象（含 CPA/Codex 导出的 account_id / totpSecret 字段）
 *   - Sub2API 导出：{ accounts: [{ name, platform, credentials: { access_token, ... } }] }
 *   - 带 credentials 包装的单条账号
 * 返回需要解析的扁平对象数组。
 */
function expandAccountObjects(obj) {
  const list = [];
  const pushFlat = (raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    // 非 OpenAI 平台的账号（比如同文件里混了别的平台）直接跳过。
    if (raw.platform && typeof raw.platform === "string" && raw.platform.toLowerCase() !== "openai") return;
    const cred = raw.credentials && typeof raw.credentials === "object" && !Array.isArray(raw.credentials)
      ? raw.credentials : raw;
    const extra = raw.extra && typeof raw.extra === "object" && !Array.isArray(raw.extra) ? raw.extra : {};
    const email = cred.email ?? raw.email ?? raw.name ?? extra.email ?? "";
    const flat = { ...cred };
    if (email) flat.email = email;
    if (flat.password === undefined && typeof raw.password === "string") flat.password = raw.password;
    if (flat["2fa"] === undefined && flat.totp === undefined && flat.totp_secret === undefined && flat.totpSecret === undefined) {
      const seed = raw["2fa"] ?? raw.totp ?? raw.totp_secret ?? raw.totpSecret;
      if (seed !== undefined) flat["2fa"] = seed;
    }
    if (flat.chatgpt_account_id === undefined && flat.chatgptAccountId === undefined) {
      const accountId = raw.account_id ?? raw.accountId ?? raw.chatgpt_account_id ?? raw.chatgptAccountId;
      if (accountId !== undefined) flat.chatgpt_account_id = accountId;
    }
    list.push(flat);
  };
  if (Array.isArray(obj.accounts)) {
    for (const item of obj.accounts) pushFlat(item);
  } else {
    pushFlat(obj);
  }
  return list;
}

function parseJsonAccounts(content) {
  const accounts = [], errors = [], seen = new Set();
  let duplicates = 0;
  const items = [];
  const addItem = (obj, line) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      errors.push({ line, reason: "JSON 条目必须是对象" });
      return;
    }
    for (const flat of expandAccountObjects(obj)) items.push({ __line: line, obj: flat });
  };
  if (content.startsWith("[")) {
    let arr;
    try { arr = JSON.parse(content); } catch { throw new Error("JSON 账号文件无法解析"); }
    if (!Array.isArray(arr)) throw new Error("JSON 账号文件无法解析");
    for (const [i, obj] of arr.entries()) addItem(obj, i + 1);
  } else {
    // 先尝试整体解析（单个对象，或跨行的 JSON）；失败再按 JSONL 逐行。
    let whole = null;
    try { whole = JSON.parse(content); } catch { whole = null; }
    if (whole && typeof whole === "object" && !Array.isArray(whole)) {
      addItem(whole, 1);
    } else if (Array.isArray(whole)) {
      for (const [i, obj] of whole.entries()) addItem(obj, i + 1);
    } else {
      for (const [i, raw] of content.split(/\r?\n/).entries()) {
        const line = raw.trim();
        if (!line || line.startsWith("#") || line.startsWith("//")) continue;
        try {
          const obj = JSON.parse(line);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            addItem(obj, i + 1);
          } else {
            errors.push({ line: i + 1, reason: "JSON 行必须是对象" });
          }
        } catch {
          errors.push({ line: i + 1, reason: "JSON 行无法解析" });
        }
      }
    }
  }
  for (const { __line: line, obj } of items) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      errors.push({ line, reason: "JSON 条目必须是对象" }); continue;
    }
    const email = String(obj.email ?? "").trim().toLowerCase();
    if (!EMAIL.test(email) || email.length > 254) {
      errors.push({ line, reason: "邮箱格式不正确" }); continue;
    }
    const password = String(obj.password ?? "");
    if (password.length > 512 || /[\r\n\0]/.test(password)) {
      errors.push({ line, reason: "密码为空或太长" }); continue;
    }
    const accessRaw = String(obj.access_token ?? obj.accessToken ?? "")
      .replace(/^Bearer\s+/i, "").trim();
    if (!password && !accessRaw) {
      errors.push({ line, reason: "密码为空或太长" }); continue;
    }
    const totp = String(obj["2fa"] ?? obj.totp ?? obj.totp_secret ?? obj.totpSecret ?? "")
      .replace(/[\s-]/g, "").toUpperCase();
    if (totp && (!BASE32.test(totp) || totp.replace(/=+$/, "").length < 16)) {
      errors.push({ line, reason: "2FA密钥不是合法的 Base32 TOTP Secret" }); continue;
    }
    let kind = "standard", accessToken = "", tokenState;
    if (accessRaw) {
      const info = accessTokenState(accessRaw);
      if (info.state === "invalid") {
        errors.push({ line, reason: "access_token 格式不正确" }); continue;
      }
      kind = "access_token"; accessToken = accessRaw; tokenState = info.state;
    }
    if (kind === "standard" && !password) {
      errors.push({ line, reason: "密码为空或太长" }); continue;
    }
    const refreshRaw = String(obj.refresh_token ?? obj.refreshToken ?? "").trim();
    if (refreshRaw && (refreshRaw.length > 8192 || /[\r\n\0\s]/.test(refreshRaw))) {
      errors.push({ line, reason: "refresh_token 格式不正确" }); continue;
    }
    // 兼容 CPA / Codex 导出里的 account_id 字段名（和 chatgpt_account_id 同义）。
    const accountId = String(obj.chatgpt_account_id ?? obj.chatgptAccountId ?? obj.account_id ?? obj.accountId ?? "").trim();
    if (accountId && (accountId.length > 128 || !/^[A-Za-z0-9_-]+$/.test(accountId))) {
      errors.push({ line, reason: "chatgpt_account_id 格式不正确" }); continue;
    }
    if (seen.has(email)) { duplicates++; continue; }
    seen.add(email);
    // 自动归类信号：卡密顶层的 phone 字段也算「验证过」（卖家卡密里常带）。
    const phoneRaw = String(obj.phone ?? obj.phone_number ?? "").trim();
    const tokenHint = kind === "access_token" ? tokenVerifiedHint(accessToken) : null;
    const verifiedHint = tokenHint === true || phoneRaw !== "" ? true : tokenHint;
    accounts.push({
      email, password, totp, line, kind,
      ...(kind === "access_token" ? { accessToken, tokenState } : {}),
      ...(refreshRaw ? { hasRefreshToken: true, refreshToken: refreshRaw } : {}),
      ...(accountId ? { chatgptAccountId: accountId } : {}),
      ...(verifiedHint === null ? {} : { verifiedHint }),
    });
    if (accounts.length > MAX_ACCOUNTS)
      throw new Error("单次最多导入 100 个账号；请分批执行");
  }
  return { accounts, errors, duplicates };
}

export function parseAccounts(content) {
  if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_BYTES)
    throw new Error("账号文件超过 1 MiB 或不是 UTF-8 文本");
  const cleaned = content.replace(/^\uFEFF/, "");
  const trimmed = cleaned.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return parseJsonAccounts(trimmed);
  }
  const accounts = [], errors = [], seen = new Set();
  let duplicates = 0;
  const lines = cleaned.split(/\r?\n/);
  for (const [i, raw] of lines.entries()) {
    const line = raw.trim(), number = i + 1;
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    const cols = splitAccountLine(line);
    if (cols.length < 2 || cols.length > 4) {
      errors.push({ line: number, reason: "应为 邮箱----密码----2FA密钥[----邮箱链接/Token][----RefreshToken]（连字符写 2 个或 3 个以上都可以）" });
      continue;
    }
    let [rawEmail, password, third = "", fourth] = cols;
    // 兼容「邮箱----密码----邮箱链接----2FA密钥」：链接在第三列、2FA 在第四列
    // （卖家卡密常见的顺序，和我们文档里的 邮箱----密码----2FA----链接 正好相反）。
    if (/^https?:\/\//i.test(third) && fourth && looksLikeSeed(fourth)) {
      const link = third;
      third = fourth;
      fourth = link;
    }
    const rawSeed = third;
    const email = rawEmail.toLowerCase();
    const totp = rawSeed.replace(/[\s-]/g, "").toUpperCase();
    if (!EMAIL.test(email) || email.length > 254) {
      errors.push({ line: number, reason: "邮箱格式不正确" }); continue;
    }
    if (!password || password.length > 512 || /[\r\n\0]/.test(password)) {
      errors.push({ line: number, reason: "密码为空或太长" }); continue;
    }
    if (totp && (!BASE32.test(totp) || totp.replace(/=+$/, "").length < 16)) {
      errors.push({ line: number, reason: "2FA密钥不是合法的 Base32 TOTP Secret" }); continue;
    }
    const extra = cols.length === 4 ? classifyFourth(fourth, !/-{3,}/.test(line)) : { kind: "standard" };
    if (extra.error) {
      errors.push({ line: number, reason: extra.error }); continue;
    }
    if (extra.kind === "access_token" && extra.accessToken) {
      const hint = tokenVerifiedHint(extra.accessToken);
      if (hint !== null) extra.verifiedHint = hint;
    }
    if (seen.has(email)) { duplicates++; continue; }
    seen.add(email);
    accounts.push({ email, password, totp, line: number, ...extra });
    if (accounts.length > MAX_ACCOUNTS)
      throw new Error("单次最多导入 100 个账号；请分批执行");
  }
  return { accounts, errors, duplicates };
}

export function totpCode(seed, now = Date.now()) {
  const normalized = String(seed).toUpperCase().replace(/[\s=-]/g, "");
  if (!normalized || !/^[A-Z2-7]+$/.test(normalized))
    throw new Error("TOTP Secret 无效");
  let bits = 0, buffer = 0;
  const bytes = [];
  for (const ch of normalized) {
    const v = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(ch);
    buffer = (buffer << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bytes.push((buffer >>> (bits -= 8)) & 255);
      buffer &= (1 << bits) - 1;
    }
  }
  const time = BigInt(Math.floor(now / 30000));
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(time);
  const hash = createHmac("sha1", Buffer.from(bytes)).update(msg).digest();
  const n = hash[hash.length - 1] & 0x0f;
  return String(((hash.readUInt32BE(n) & 0x7fffffff) % 1000000)).padStart(6, "0");
}

export function safeAccountName(email) {
  const [name, domain] = email.split("@");
  return name.length <= 2 ? "*@" + domain : name.slice(0, 2) + "***@" + domain;
}
