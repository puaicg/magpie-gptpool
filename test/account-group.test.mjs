import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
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

    const changed = await setPoolGroups(["burner@example.com"], "normal", { root });
    assert.equal(changed.updated, 1);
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

test("group policy defaults keep legacy behavior and normalizes overrides", () => {
  const def = normalizePoolPolicy({});
  assert.equal(def.groupPolicy.normalWeightMul, 1);
  assert.equal(def.groupPolicy.protectNormalFromFallback, true);
  assert.equal(def.groupPolicy.protectNormalFromBatchDelete, true);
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
