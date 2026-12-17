import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountGroupLabel, isNormalAccount, normalizeAccountGroup,
} from "../lib/account-group.mjs";
import { parseAccounts } from "../lib/credentials.mjs";
import { runBatch } from "../lib/importer.mjs";
import { listPool, setPoolGroups, upsertPool } from "../lib/pool-vault.mjs";
import { normalizePoolPolicy, DEFAULT_POOL_POLICY } from "../lib/pool-policy.mjs";
import { accountWeight } from "../lib/pool-weight.mjs";
import { isWebOnlyToken, selectPoolOrder } from "../lib/codex-pool.mjs";
import { accountSlotTag } from "../lib/pool-connection.mjs";
import { AUTH_FAIL_LIMIT, createInMemoryStatsStore } from "../lib/pool-stats.mjs";
import { createGuiService } from "../lib/gui-service.mjs";

const seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const futureJwt = () => [
  Buffer.from('{"alg":"RS256"}').toString("base64url"),
  Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/profile": { email: "buyer@outlook.com", email_verified: true },
  })).toString("base64url"),
  "sig",
].join(".");

test("account group normalization defaults to burner and only accepts normal explicitly", () => {
  assert.equal(normalizeAccountGroup(undefined), "burner");
  assert.equal(normalizeAccountGroup(""), "burner");
  assert.equal(normalizeAccountGroup("NORMAL"), "normal");
  assert.equal(normalizeAccountGroup("normal"), "normal");
  assert.equal(normalizeAccountGroup("anything-else"), "burner");
  assert.equal(isNormalAccount({ group: "normal" }), true);
  assert.equal(isNormalAccount({}), false);
  assert.equal(accountGroupLabel("normal"), "普通号");
  assert.equal(accountGroupLabel("burner"), "一次性号");
});

test("parseAccounts accepts seller card JSON/JSONL with 2fa, AT, RT and chatgpt_account_id", () => {
  const at = futureJwt();
  const card = {
    phone: "611593830",
    email: "Buyer@Outlook.com",
    password: "p#1",
    "2fa": seed,
    chatgpt_account_id: "172dbf51-dbdc-4bd4-8c17-3f8aca99a551",
    access_token: at,
    refresh_token: "rt.1.abc",
  };
  const parsed = parseAccounts(JSON.stringify(card));
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.accounts.length, 1);
  const a = parsed.accounts[0];
  assert.equal(a.email, "buyer@outlook.com");
  assert.equal(a.kind, "access_token");
  assert.equal(a.totp, seed);
  assert.equal(a.refreshToken, "rt.1.abc");
  assert.equal(a.chatgptAccountId, "172dbf51-dbdc-4bd4-8c17-3f8aca99a551");
  assert.equal(a.tokenState, "unexpired_unverified");

  // JSONL: 每行一个对象，坏行单独报错，不影响好行。
  const jsonl = [JSON.stringify(card), "{ broken", JSON.stringify({ ...card, email: "second@outlook.com" })].join("\n");
  const multi = parseAccounts(jsonl);
  assert.equal(multi.accounts.length, 2);
  assert.equal(multi.errors.length, 1);
  assert.equal(multi.errors[0].line, 2);
  assert.equal(multi.duplicates, 0);
});

test("parseAccounts accepts Sub2API export JSON with wrapped credentials and extra.email", () => {
  const at = futureJwt();
  const exportJson = {
    exported_at: "2026-12-16T13:42:57+08:00",
    proxies: [],
    accounts: [
      {
        name: "Buyer@Outlook.com",
        platform: "openai",
        type: "oauth",
        credentials: {
          access_token: at,
          refresh_token: "rt.1.sub2",
          chatgpt_account_id: "485ccbc3-d1c0-4686-9eaf-c9a2dcee809c",
          email: "buyer@outlook.com",
          plan_type: "free",
        },
        extra: { email: "buyer@outlook.com", name: "buyer@outlook.com", source: "codex_cpa_json" },
      },
      // 非 OpenAI 平台应被跳过，不产生错误也不计入账号。
      { name: "other@example.com", platform: "claude", credentials: { access_token: at } },
      // 第二条 OpenAI 账号，email 只出现在 name 上。
      {
        name: "second@outlook.com",
        platform: "openai",
        credentials: { access_token: at, refresh_token: "rt.1.sub2b", chatgpt_account_id: "acct-2" },
      },
    ],
  };
  const parsed = parseAccounts(JSON.stringify(exportJson));
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.accounts.length, 2);
  const first = parsed.accounts.find((a) => a.email === "buyer@outlook.com");
  assert.equal(first.kind, "access_token");
  assert.equal(first.refreshToken, "rt.1.sub2");
  assert.equal(first.chatgptAccountId, "485ccbc3-d1c0-4686-9eaf-c9a2dcee809c");
  assert.equal(first.verifiedHint, true);
  const second = parsed.accounts.find((a) => a.email === "second@outlook.com");
  assert.equal(second.chatgptAccountId, "acct-2");
});

test("parseAccounts accepts CPA/Codex export JSON with account_id and totpSecret", () => {
  const at = futureJwt();
  const codex = {
    access_token: at,
    account_id: "485ccbc3-d1c0-4686-9eaf-c9a2dcee809c",
    email: "buyer@outlook.com",
    password: "p#1",
    refresh_token: "rt.1.codex",
    totpSecret: seed,
    mfaEnabled: true,
    type: "codex",
  };
  const parsed = parseAccounts(JSON.stringify(codex));
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.accounts.length, 1);
  const a = parsed.accounts[0];
  assert.equal(a.email, "buyer@outlook.com");
  assert.equal(a.password, "p#1");
  assert.equal(a.totp, seed);
  assert.equal(a.refreshToken, "rt.1.codex");
  assert.equal(a.chatgptAccountId, "485ccbc3-d1c0-4686-9eaf-c9a2dcee809c");
  assert.equal(a.verifiedHint, true);
});

test("parseAccounts accepts TXT lines with the mail link before the 2FA seed", () => {
  const link = "https://remail.best/pickup?email=buyer%40outlook.com&token=st_abc";
  // 卖家常见顺序：邮箱----密码----邮箱链接----2FA密钥
  const sellerOrder = `buyer@outlook.com----p#1----${link}----${seed}`;
  const parsed = parseAccounts(sellerOrder);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.accounts.length, 1);
  assert.equal(parsed.accounts[0].kind, "mail_link");
  assert.equal(parsed.accounts[0].totp, seed);
  assert.equal(parsed.accounts[0].mailUrl, link);

  // 文档顺序：邮箱----密码----2FA密钥----邮箱链接，仍然可用。
  const docOrder = `buyer@outlook.com----p#1----${seed}----${link}`;
  const parsedDoc = parseAccounts(docOrder);
  assert.equal(parsedDoc.errors.length, 0);
  assert.equal(parsedDoc.accounts[0].totp, seed);
  assert.equal(parsedDoc.accounts[0].mailUrl, link);
});

test("pool vault stores group, defaults legacy rows to burner, preserves group on re-import and supports batch update", async () => {
  const root = await mkdtemp(join(tmpdir(), "gptfree-group-vault-"));
  try {
    const at = futureJwt();
    const base = {
      email: "normal@outlook.com", password: "p", totp: seed,
      accessToken: at, refreshToken: "rt", group: "normal",
      chatgptAccountId: "acct-1",
    };
    await upsertPool(base, { root });
    // 重新导入同一个邮箱（默认一次性号）不应把普通号降级。
    await upsertPool({ ...base, group: "burner", chatgptAccountId: "" }, { root });
    let rows = await listPool({ root });
    assert.equal(rows[0].group, "normal");
    assert.equal(rows[0].chatgptAccountId, "acct-1");

    await upsertPool({ email: "burner@example.com", password: "p", totp: seed, accessToken: at }, { root });
    rows = await listPool({ root });
    assert.equal(rows.find((r) => r.email === "burner@example.com").group, "burner");

    // 重新导入时选了普通号：一次性号可以升级成普通号（0.12.13 初版这里升不了）。
    await upsertPool({ email: "burner@example.com", password: "p", totp: seed, accessToken: at, group: "normal" }, { root });
    rows = await listPool({ root });
    assert.equal(rows.find((r) => r.email === "burner@example.com").group, "normal");

    const changed = await setPoolGroups(["burner@example.com"], "normal", { root });
    assert.equal(changed.updated, 0); // 已经是普通号，不重复计数
    rows = await listPool({ root });
    assert.equal(rows.find((r) => r.email === "burner@example.com").group, "normal");

    const back = await setPoolGroups(["normal@outlook.com", "burner@example.com"], "burner", { root });
    assert.equal(back.updated, 2);
    rows = await listPool({ root });
    assert(rows.every((r) => r.group === "burner"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runBatch passes group and chatgptAccountId into the saved record", async () => {
  const at = futureJwt();
  const content = JSON.stringify({
    email: "buyer@outlook.com", password: "p", "2fa": seed,
    access_token: at, refresh_token: "rt", chatgpt_account_id: "acct-x",
  });
  const stored = [];
  const result = await runBatch({
    file: "virtual.jsonl", read: async () => content, consent: true,
    group: "normal",
    login: () => { throw new Error("should reuse token"); },
    verifyToken: async () => ({ accepted: true }),
    savePool: async (record) => { stored.push(record); },
    checkQuota: null,
  });
  assert.equal(result.added, 1);
  assert.equal(result.group, "normal");
  assert.equal(stored[0].group, "normal");
  assert.equal(stored[0].chatgptAccountId, "acct-x");
});

test("import refreshes the token once right after a reused-AT account is saved", async () => {
  const at = futureJwt();
  const content = JSON.stringify({
    email: "buyer@outlook.com", password: "p", "2fa": seed,
    access_token: at, refresh_token: "rt-old", chatgpt_account_id: "acct-x",
  });
  const stored = [];
  const refreshedWith = [];
  const quotaSaw = [];
  const progress = [];
  const result = await runBatch({
    file: "virtual.jsonl", read: async () => content, consent: true,
    login: () => { throw new Error("should reuse token"); },
    verifyToken: async () => ({ accepted: true }),
    savePool: async (record) => { stored.push(record); },
    checkQuota: async (record) => { quotaSaw.push(record.accessToken); },
    refresh: async (record) => {
      refreshedWith.push(record.refreshToken);
      return { ...record, accessToken: "at-new", refreshToken: "rt-new" };
    },
    onProgress: (event) => progress.push(event.state),
  });
  assert.equal(result.added, 1);
  assert.equal(result.refreshed, 1);
  assert.deepEqual(refreshedWith, ["rt-old"]);
  // 额度探测用的是续期后的新 AT。
  assert.deepEqual(quotaSaw, ["at-new"]);
  assert(progress.includes("token_reused"));
  assert(progress.includes("token_refreshed"));

  // refresh 失败不影响导入：原 AT 仍然入池，quota 探测照常跑。
  const failedRefresh = await runBatch({
    file: "virtual.jsonl", read: async () => content, consent: true,
    login: () => { throw new Error("should reuse token"); },
    verifyToken: async () => ({ accepted: true }),
    savePool: async (record) => { stored.push(record); },
    checkQuota: async (record) => { quotaSaw.push(record.accessToken); },
    refresh: async () => { throw new Error("invalid_grant"); },
  });
  assert.equal(failedRefresh.added, 1);
  assert.equal(failedRefresh.refreshed, 0);
  assert.equal(quotaSaw.at(-1), at);

  // 关掉 refreshOnImport 就不再刷新。
  let called = 0;
  const off = await runBatch({
    file: "virtual.jsonl", read: async () => content, consent: true,
    refreshOnImport: false,
    login: () => { throw new Error("should reuse token"); },
    verifyToken: async () => ({ accepted: true }),
    savePool: async () => {},
    checkQuota: null,
    refresh: async () => { called += 1; return null; },
  });
  assert.equal(off.added, 1);
  assert.equal(off.refreshed, 0);
  assert.equal(called, 0);
});

test("auto import group detects verified email / phone signals and explicit group overrides", async () => {
  const verifiedToken = futureJwt(); // JWT 里带 email_verified: true
  const plainToken = [
    Buffer.from('{"alg":"RS256"}').toString("base64url"),
    Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url"),
    "sig",
  ].join(".");
  const cardVerified = JSON.stringify({
    email: "verified@outlook.com", password: "p", "2fa": seed,
    access_token: verifiedToken, refresh_token: "rt", chatgpt_account_id: "acct",
  });
  const cardUnverified = JSON.stringify({
    email: "plain@outlook.com", password: "p", "2fa": seed,
    access_token: plainToken, refresh_token: "rt",
  });
  const cardPhoneOnly = JSON.stringify({
    email: "phone@outlook.com", password: "p", "2fa": seed, phone: "611593830",
  });
  const stored = [];
  const auto = await runBatch({
    file: "virtual.jsonl",
    read: async () => [cardVerified, cardUnverified, cardPhoneOnly].join("\n"),
    consent: true,
    login: async (account) => {
      // 只有 phone 字段、没有 AT 的卡密走密码登录；其余必须复用 AT。
      if (account.email === "phone@outlook.com") {
        return { tokens: { access: verifiedToken, refresh: "rt" } };
      }
      throw new Error("should reuse token");
    },
    verifyToken: async () => ({ accepted: true }),
    savePool: async (record) => { stored.push(record); },
    checkQuota: null,
  });
  assert.equal(auto.added, 3);
  assert.equal(auto.group, "auto");
  assert.deepEqual(auto.groupCounts, { normal: 2, burner: 1 });
  const byEmail = new Map(stored.map((r) => [r.email, r.group]));
  assert.equal(byEmail.get("verified@outlook.com"), "normal");
  assert.equal(byEmail.get("plain@outlook.com"), "burner");
  assert.equal(byEmail.get("phone@outlook.com"), "normal");

  // 显式整批指定优先于自动识别。
  const forced = await runBatch({
    file: "virtual.jsonl", read: async () => cardVerified, consent: true,
    group: "burner",
    login: () => { throw new Error("should reuse token"); },
    verifyToken: async () => ({ accepted: true }),
    savePool: async (record) => { stored.push(record); },
    checkQuota: null,
  });
  assert.equal(forced.group, "burner");
  assert.deepEqual(forced.groupCounts, { normal: 0, burner: 1 });
  assert.equal(stored.at(-1).group, "burner");
});

test("group policy defaults keep legacy behavior and normalizes overrides", () => {
  const def = normalizePoolPolicy({});
  assert.equal(def.groupPolicy.normalWeightMul, 1);
  assert.equal(def.groupPolicy.protectNormalFromFallback, true);
  assert.equal(def.groupPolicy.protectNormalFromBatchDelete, true);
  assert.equal(def.refreshOnImport, true);
  assert.equal(def.defaultImportGroup, "auto");
  // 兼容旧字段名 nativeImportGroup
  assert.equal(normalizePoolPolicy({ nativeImportGroup: "normal" }).defaultImportGroup, "normal");
  assert.equal(normalizePoolPolicy({ defaultImportGroup: "burner" }).defaultImportGroup, "burner");
  assert.equal(normalizePoolPolicy({ defaultImportGroup: "whatever" }).defaultImportGroup, "auto");
  const custom = normalizePoolPolicy({
    groupPolicy: { normalWeightMul: 99, protectNormalFromFallback: false, protectNormalFromBatchDelete: false },
  });
  assert.equal(custom.groupPolicy.normalWeightMul, 5);
  assert.equal(custom.groupPolicy.protectNormalFromFallback, false);
  assert.equal(custom.groupPolicy.protectNormalFromBatchDelete, false);
});

test("accountWeight applies normalWeightMul only to normal accounts", () => {
  const stats = { accounts: {} };
  const policy = {
    ...DEFAULT_POOL_POLICY,
    groupPolicy: { ...DEFAULT_POOL_POLICY.groupPolicy, normalWeightMul: 2 },
  };
  const burner = { email: "b@example.com", group: "burner" };
  const normal = { email: "n@example.com", group: "normal" };
  const wb = accountWeight(burner, stats, { policy });
  const wn = accountWeight(normal, stats, { policy });
  assert.equal(wn, wb * 2);
});

test("normal accounts are excluded from the failure fallback tail unless protection is disabled", () => {
  const normal = { email: "normal@example.com", password: "p", totp: seed, accessToken: "t", group: "normal" };
  const burner = { email: "burner@example.com", password: "p", totp: seed, accessToken: "t", group: "burner" };
  const stats = {
    accounts: {
      [accountSlotTag(normal.email)]: {
        imageQuota: 0, authFails: AUTH_FAIL_LIMIT, deadAt: new Date().toISOString(),
      },
      [accountSlotTag(burner.email)]: { imageQuota: 10, successCalls: 3 },
    },
  };
  const protectedOrder = selectPoolOrder({ accounts: [normal, burner], stats });
  assert.equal(protectedOrder.length, 1);
  assert.equal(protectedOrder[0].email, burner.email);

  const unprotected = selectPoolOrder({
    accounts: [normal, burner], stats,
    policy: {
      ...DEFAULT_POOL_POLICY,
      groupPolicy: { ...DEFAULT_POOL_POLICY.groupPolicy, protectNormalFromFallback: false },
    },
  });
  assert.equal(unprotected.length, 2);
  assert.equal(unprotected.at(-1).email, normal.email);
});

test("chatgpt_account_id from the card makes a token count as a Codex token", () => {
  const token = futureJwt();
  assert.equal(isWebOnlyToken(token), true);
  assert.equal(isWebOnlyToken(token, "172dbf51-dbdc-4bd4-8c17-3f8aca99a551"), false);
});

test("summarizePoolStats reports per-group counters matching the global shape", async () => {
  const { summarizePoolStats } = await import("../lib/pool-stats.mjs");
  const at = futureJwt();
  const rows = [
    { email: "n1@outlook.com", password: "p", totp: seed, accessToken: at, group: "normal", imageQuota: 25, planType: "free" },
    { email: "n2@outlook.com", password: "p", totp: seed, accessToken: at, group: "normal", imageQuota: 0, planType: "free" },
    { email: "b1@outlook.com", password: "p", totp: seed, accessToken: at, imageQuota: 10, planType: "free" },
  ];
  const stats = { accounts: {} };
  stats.accounts[accountSlotTag("n1@outlook.com")] = {
    imageQuota: 25, quotaCheckedAt: new Date().toISOString(), successCalls: 3, failCalls: 1,
  };
  stats.accounts[accountSlotTag("n2@outlook.com")] = {
    imageQuota: 0, quotaCheckedAt: new Date().toISOString(), limitedAt: new Date().toISOString(),
  };
  stats.accounts[accountSlotTag("b1@outlook.com")] = {
    imageQuota: 10, quotaCheckedAt: new Date().toISOString(), successCalls: 2, failCalls: 4,
  };
  const snap = summarizePoolStats(rows, stats, { nowMs: Date.now() });
  assert.equal(snap.groups.normal.total, 2);
  assert.equal(snap.groups.normal.active, 1);
  assert.equal(snap.groups.normal.limited, 1);
  assert.equal(snap.groups.normal.totalQuota, 25);
  assert.equal(snap.groups.normal.totalSuccess, 3);
  assert.equal(snap.groups.normal.totalFail, 1);
  assert.equal(snap.groups.burner.total, 1);
  assert.equal(snap.groups.burner.active, 1);
  assert.equal(snap.groups.burner.totalQuota, 10);
  assert.equal(snap.groups.burner.totalFail, 4);
  // 两组加起来必须等于全局，不然总览切分组数字会对不上。
  assert.equal(snap.groups.normal.total + snap.groups.burner.total, snap.quotaStats.total);
  assert.equal(snap.groups.normal.totalQuota + snap.groups.burner.totalQuota, snap.quotaStats.totalQuota);
});

test("native Providers import forwards the selected group to the batch", async () => {
  const { nativeImportMethod } = await import("../lib/provider-native-signin.mjs");
  const calls = [];
  const method = nativeImportMethod({
    picker: async () => "/tmp/accounts.txt",
    server: async () => ({
      startNativeImport: async (file, options) => {
        calls.push({ file, options });
        return { cancel() {}, first: Promise.resolve({ ok: true }) };
      },
    }),
    group: "normal",
  });
  const result = await method.authorize({});
  assert.equal(typeof result.callback, "function");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.group, "normal");

  const override = nativeImportMethod({
    picker: async () => "/tmp/accounts.txt",
    server: async () => ({
      startNativeImport: async (file, options) => {
        calls.push({ file, options });
        return { cancel() {}, first: Promise.resolve({ ok: true }) };
      },
    }),
  });
  await override.authorize({ group: "normal" });
  assert.equal(calls[1].options.group, "normal");
});

test("GUI import sends the selected group to the batch and legacy clients fall back to defaultImportGroup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gptfree-group-start-"));
  const prevHome = process.env.MAGPIE_GPTFREE_HOME;
  process.env.MAGPIE_GPTFREE_HOME = dir;
  const card = JSON.stringify({
    email: "buyer@outlook.com", password: "p", "2fa": seed,
    access_token: futureJwt(), refresh_token: "rt", chatgpt_account_id: "acct",
  });
  const seen = [];
  const batch = async (opts) => {
    seen.push({ group: opts.group, refreshOnImport: opts.refreshOnImport });
    return {
      total: 1, added: 1, reused: 1, group: opts.group,
      failed: [], duplicates: 0, invalid: [],
    };
  };
  const service = createGuiService({
    port: 0, batch,
    statsStore: createInMemoryStatsStore(),
    sessionFile: false, onPoolChange: null,
  });
  try {
    const addr = await service.listen();
    const base = "http://127.0.0.1:" + addr.port + "/";
    const ui = await fetch(base + "ui");
    const html = await ui.text();
    // 更新后 WebView 不能拿旧 HTML / 旧 app.js，否则新功能像没生效。
    assert.equal(ui.headers.get("cache-control"), "no-store");
    assert.equal((await fetch(base + "assets/app.js")).headers.get("cache-control"), "no-store");
    const token = html.match(/meta name="gptfree-session" content="([0-9a-f]{64})"/)?.[1];
    const call = async (route, body) => {
      const r = await fetch(base + "api/" + route, {
        method: body === undefined ? "GET" : "POST",
        headers: { Origin: "null", "X-GPTFree-Session": token, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, json: await r.json() };
    };
    const waitJob = async () => {
      for (let i = 0; i < 50; i++) {
        const st = await call("status");
        if (st.json?.state !== "running") return st.json;
        await new Promise((r) => setTimeout(r, 20));
      }
      return null;
    };

    const previewRes = await call("preview", { text: card });
    assert.equal(previewRes.status, 200);
    // 预览直接给出自动归类结果：这个卡密带 email_verified，自动识别为普通号。
    assert.equal(previewRes.json.autoGroups.normal, 1);
    assert.equal(previewRes.json.verifiedCount, 1);
    const started = await call("start", {
      mode: "pool", consent: true, skipInvalid: false, group: "normal", proxy: "",
    });
    assert.equal(started.status, 202);
    assert.equal(started.json.group, "normal");
    const done = await waitJob();
    assert.equal(done.state, "completed");
    assert.equal(done.result.group, "normal");
    assert.equal(seen.at(-1).group, "normal");
    assert.equal(seen.at(-1).refreshOnImport, true);

    // 旧版页面（缓存）不带 group 字段：按设置里的 defaultImportGroup 走，而不是硬编码 burner。
    await writeFile(join(dir, "settings.json"), JSON.stringify({
      poolPolicy: { defaultImportGroup: "normal" },
    }));
    await call("preview", { text: card });
    const legacy = await call("start", { mode: "pool", consent: true, skipInvalid: false, proxy: "" });
    assert.equal(legacy.status, 202);
    assert.equal(legacy.json.group, "normal");
    await waitJob();
    assert.equal(seen.at(-1).group, "normal");
  } finally {
    await service.close();
    if (prevHome === undefined) delete process.env.MAGPIE_GPTFREE_HOME;
    else process.env.MAGPIE_GPTFREE_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  }
});

test("native Providers import falls back to defaultImportGroup from settings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gptfree-group-native-"));
  const prevHome = process.env.MAGPIE_GPTFREE_HOME;
  process.env.MAGPIE_GPTFREE_HOME = dir;
  const cardPath = join(dir, "card.json");
  await writeFile(cardPath, JSON.stringify({
    email: "buyer@outlook.com", password: "p", "2fa": seed,
    access_token: futureJwt(), refresh_token: "rt", chatgpt_account_id: "acct",
  }));
  await writeFile(join(dir, "settings.json"), JSON.stringify({
    poolPolicy: { defaultImportGroup: "normal" },
  }));
  const seen = [];
  const batch = async (opts) => {
    seen.push(opts.group);
    return { total: 1, added: 1, reused: 1, group: opts.group, failed: [], duplicates: 0, invalid: [] };
  };
  const service = createGuiService({
    port: 0, batch,
    statsStore: createInMemoryStatsStore(),
    sessionFile: false, onPoolChange: null,
  });
  try {
    const job = await service.startNativeImport(cardPath, { mode: "pool", skipInvalid: false });
    const first = await job.first;
    assert.equal(first.ok, true);
    assert.equal(seen[0], "normal");
    job.cancel();
  } finally {
    await service.close();
    if (prevHome === undefined) delete process.env.MAGPIE_GPTFREE_HOME;
    else process.env.MAGPIE_GPTFREE_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  }
});

test("GUI batch delete skips normal accounts unless forced, and batch group endpoint updates them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gptfree-group-gui-"));
  const prevHome = process.env.MAGPIE_GPTFREE_HOME;
  process.env.MAGPIE_GPTFREE_HOME = dir;
  const rows = [
    { email: "normal@example.com", password: "p", totp: seed, accessToken: futureJwt(), group: "normal" },
    { email: "burner@example.com", password: "p", totp: seed, accessToken: futureJwt(), group: "burner" },
  ];
  const removed = [];
  const groupCalls = [];
  const service = createGuiService({
    port: 0,
    poolRead: async () => rows,
    poolRemove: async (email) => { removed.push(email); return { removed: 1, total: 1 }; },
    poolGroupSet: async (emails, group) => { groupCalls.push({ emails, group }); return { updated: emails.length }; },
    statsStore: createInMemoryStatsStore(),
    sessionFile: false,
    onPoolChange: null,
  });
  try {
    const addr = await service.listen();
    const base = "http://127.0.0.1:" + addr.port + "/";
    const html = await (await fetch(base + "ui")).text();
    const token = html.match(/meta name="gptfree-session" content="([0-9a-f]{64})"/)?.[1];
    const call = async (route, body) => {
      const r = await fetch(base + "api/" + route, {
        method: body === undefined ? "GET" : "POST",
        headers: { Origin: "null", "X-GPTFree-Session": token, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, json: await r.json() };
    };
    const stats = await call("stats");
    const byGroup = new Map(stats.json.accounts.map((a) => [a.group, a]));
    assert.equal(byGroup.get("normal").slotLabel.startsWith("no***"), true);
    // 总览分组切换用的分组统计与权重合计要一起下发。
    assert.equal(stats.json.groups.normal.total, 1);
    assert.equal(stats.json.groups.burner.total, 1);
    assert.equal(typeof stats.json.groupWeights.normal, "number");
    assert.equal(typeof stats.json.groupWeights.burner, "number");

    const groupRes = await call("accounts/group", { ids: [byGroup.get("burner").id], group: "normal" });
    assert.equal(groupRes.status, 200);
    assert.equal(groupRes.json.updated, 1);
    assert.deepEqual(groupCalls[0].group, "normal");

    const batch = await call("remove", {
      ids: [byGroup.get("normal").id, byGroup.get("burner").id],
    });
    assert.equal(batch.status, 200);
    assert.equal(batch.json.count, 1);
    assert.equal(batch.json.skippedNormal, 1);
    assert.deepEqual(batch.json.skippedIds, [byGroup.get("normal").id]);
    assert.deepEqual(removed, ["burner@example.com"]);

    const forced = await call("remove", {
      ids: [byGroup.get("normal").id], force: true,
    });
    assert.equal(forced.status, 200);
    assert.equal(forced.json.count, 1);
    assert.deepEqual(removed, ["burner@example.com", "normal@example.com"]);
  } finally {
    await service.close();
    if (prevHome === undefined) delete process.env.MAGPIE_GPTFREE_HOME;
    else process.env.MAGPIE_GPTFREE_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  }
});
