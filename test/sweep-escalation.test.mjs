import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  accountsNeedingAuthRefresh,
  accountsNeedingQuotaRefresh,
  estimateSweepCoverage,
  refreshExpiredQuotas,
  runQuotaSweepOnce,
} from "../lib/codex-pool.mjs";
import {
  QUOTA_DEAD_STREAK,
  accountDeadReason,
  createInMemoryStatsStore,
  recordQuotaCheck,
  summarizePoolStats,
} from "../lib/pool-stats.mjs";
import { accountSlotTag } from "../lib/pool-connection.mjs";
import { normalizePoolPolicy } from "../lib/pool-policy.mjs";

const liveToken = () => [
  Buffer.from('{"alg":"RS256"}').toString("base64url"),
  Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url"),
  "sig",
].join(".");
const expiredToken = () => [
  Buffer.from('{"alg":"RS256"}').toString("base64url"),
  Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 3600 })).toString("base64url"),
  "sig",
].join(".");

const account = (email, extra = {}) => ({
  email,
  password: "p",
  totp: "seed",
  accessToken: liveToken(),
  ...extra,
});

function statsWith(entries) {
  const accounts = {};
  for (const [email, entry] of Object.entries(entries)) {
    accounts[accountSlotTag(email)] = {
      imageQuota: null, successCalls: 0, failCalls: 0, ...entry,
    };
  }
  return { totals: { successCalls: 0, failCalls: 0 }, accounts };
}

test("three identical quota errors mark quota-dead; alternating codes reset the streak", async () => {
  const store = createInMemoryStatsStore();
  const email = "strike@example.com";
  const tag = accountSlotTag(email);
  const error = "网页鉴权 401（Token 无 chatgpt.com 网页权限或已失效）";

  for (let i = 1; i <= QUOTA_DEAD_STREAK; i++) {
    await recordQuotaCheck({ email, error, errorCode: "unauthorized" }, { statsStore: store });
    assert.equal(store.state.accounts[tag].quotaErrorStreak, i);
  }
  assert.equal(accountDeadReason(email, store.state), "quota");
  const snap = summarizePoolStats([account(email)], store.state);
  assert.equal(snap.deadBreakdown.quota, 1);

  // 成功一次就复活并清零。
  await recordQuotaCheck({ email, quota: 4, hasImageLimit: true }, { statsStore: store });
  assert.equal(accountDeadReason(email, store.state), "");
  assert.equal(store.state.accounts[tag].quotaErrorStreak, 0);
  assert.equal(store.state.accounts[tag].quotaDeadAt, null);

  // 换码会从 1 重新计数，不会把两种错误拼成三次。
  await recordQuotaCheck({ email, error, errorCode: "unauthorized" }, { statsStore: store });
  await recordQuotaCheck({ email, error, errorCode: "upstream_banned" }, { statsStore: store });
  assert.equal(store.state.accounts[tag].quotaErrorStreak, 1);
  assert.equal(accountDeadReason(email, store.state), "");
});

test("network errors never count toward the quota strike", async () => {
  const store = createInMemoryStatsStore();
  const email = "net-quota@example.com";
  const tag = accountSlotTag(email);
  for (const error of ["connect ETIMEDOUT 104.18.32.47:443", "fetch failed", "代理不可用"]) {
    await recordQuotaCheck({ email, error, errorCode: "quota_check_failed" }, { statsStore: store });
  }
  assert.equal(store.state.accounts[tag].quotaErrorStreak, 0);
  assert.equal(accountDeadReason(email, store.state), "");
});

test("countStrike:false records the code but leaves the streak alone", async () => {
  const store = createInMemoryStatsStore();
  const email = "defer@example.com";
  const tag = accountSlotTag(email);
  await recordQuotaCheck({
    email, error: "401 unauthorized", errorCode: "unauthorized", countStrike: false,
  }, { statsStore: store });
  assert.equal(store.state.accounts[tag].quotaErrorCode, "unauthorized");
  assert.equal(store.state.accounts[tag].quotaErrorStreak, 0);
  assert.equal(accountDeadReason(email, store.state), "");

  // 延迟探测之后的统一计票：同一个码从 1 开始。
  await recordQuotaCheck({
    email, error: "401 unauthorized", errorCode: "unauthorized",
  }, { statsStore: store });
  assert.equal(store.state.accounts[tag].quotaErrorStreak, 1);

  // 换码必须从 1 重新数，不能接着上一串。
  await recordQuotaCheck({
    email, error: "upstream banned", errorCode: "upstream_banned",
  }, { statsStore: store });
  assert.equal(store.state.accounts[tag].quotaErrorStreak, 1);
});

test("quota probes are ordered by recovery value, not pool order", () => {
  const resetPast = new Date(Date.now() - 3600_000).toISOString();
  const fresh = new Date(Date.now() - 60_000).toISOString();
  const stale = new Date(Date.now() - 7 * 3600_000).toISOString();
  const a = account("a-zero@example.com");
  const b = account("b-never@example.com");
  const c = account("c-stale@example.com");
  const stats = statsWith({
    [a.email]: { imageQuota: 0, restoreAt: resetPast, quotaCheckedAt: fresh },
    [b.email]: { imageQuota: 12, quotaCheckedAt: null },
    [c.email]: { imageQuota: 12, quotaCheckedAt: stale },
  });
  const picked = accountsNeedingQuotaRefresh([c, b, a], stats, {
    limit: 3, probedAt: new Map(), staleAfterMs: 6 * 3600_000,
  });
  assert.deepEqual(picked.map((item) => item.email), [a.email, b.email, c.email]);
});

test("a quota-dead account is only retried after deadRetryHours", () => {
  const email = "revive@example.com";
  const a = account(email);
  const now = Date.now();
  const recent = new Date(now - 60 * 60 * 1000).toISOString();
  const old = new Date(now - 30 * 60 * 60 * 1000).toISOString();
  const recentStats = statsWith({
    [email]: { imageQuota: 0, quotaDeadAt: recent, quotaErrorStreak: 3, quotaError: "401" },
  });
  assert.equal(accountsNeedingQuotaRefresh([a], recentStats, {
    probedAt: new Map(), deadRetryHours: 24,
  }).length, 0);

  const oldStats = statsWith({
    [email]: { imageQuota: 0, quotaDeadAt: old, quotaErrorStreak: 3, quotaError: "401" },
  });
  assert.equal(accountsNeedingQuotaRefresh([a], oldStats, {
    probedAt: new Map(), deadRetryHours: 24,
  }).length, 1);
});

test("the auth lane only picks expired accounts with a refresh_token and never allows passwords", async () => {
  const expired = account("expired@example.com", {
    accessToken: expiredToken(), refreshToken: "rt_1",
  });
  const noRefresh = account("norefresh@example.com", { accessToken: expiredToken() });
  const healthy = account("healthy@example.com");
  const stats = statsWith({
    [expired.email]: { imageQuota: 8, quotaCheckedAt: null },
    [noRefresh.email]: { imageQuota: 8, quotaCheckedAt: null },
    [healthy.email]: { imageQuota: 8, quotaCheckedAt: null },
  });
  const picked = accountsNeedingAuthRefresh([noRefresh, healthy, expired], stats, {
    limit: 5, gapMs: 0, attemptedAt: new Map(),
  });
  assert.deepEqual(picked.map((item) => item.email), [expired.email]);

  let renewOpts = null;
  let probeOpts = null;
  const results = await refreshExpiredQuotas([expired], stats, {
    authMode: "refresh",
    authLimit: 1,
    authGapMs: 0,
    authAttemptedAt: new Map(),
    probedAt: new Map(),
    limit: 0,
    reauthenticate: async (acct, opts) => {
      renewOpts = opts;
      return { ...acct, accessToken: liveToken() };
    },
    probe: async (acct, opts) => {
      probeOpts = opts;
      return { ok: true, imageQuota: 8, account: acct };
    },
  });
  assert.equal(renewOpts.allowPassword, false, "后台续期绝不跑密码/MFA");
  assert.equal(probeOpts.reauthenticate, null, "续期后只探额度，不再重登");
  assert.equal(results.length, 1);
  assert.equal(results[0].stage, "auth");
  assert.equal(results[0].renewed, true);
});

test("coverage scales the per-round budget within maxLimit", () => {
  const accounts = [];
  const entries = {};
  const past = new Date(Date.now() - 3600_000).toISOString();
  for (let i = 0; i < 100; i++) {
    const email = `coverage-${i}@example.com`;
    accounts.push(account(email));
    entries[email] = { imageQuota: 0, restoreAt: past, quotaCheckedAt: past };
  }
  const stats = statsWith(entries);
  const policy = normalizePoolPolicy({
    sweep: { limit: 2, maxLimit: 5, autoScale: true, intervalMinutes: 10, staleAfterMinutes: 120, authMode: "off" },
  });
  const coverage = estimateSweepCoverage(accounts, stats, policy);
  assert.equal(coverage.eligible, 100);
  assert.equal(coverage.perRound, 5);
  assert.equal(coverage.recommendedLimit, 5);
  assert.ok(coverage.etaHours > 3);
});

test("a sweep round defers strikes and reports the summary", async () => {
  const store = createInMemoryStatsStore();
  const past = new Date(Date.now() - 3600_000).toISOString();
  const accounts = ["round-a@example.com", "round-b@example.com"].map((email) => account(email));
  for (const item of accounts) {
    await recordQuotaCheck({ email: item.email, quota: 0, restoreAt: past }, { statsStore: store });
  }
  const policy = normalizePoolPolicy({
    sweep: { limit: 2, authMode: "off", autoScale: false, intervalMinutes: 10, staleAfterMinutes: 120 },
  });
  let round = 0;
  const run = () => runQuotaSweepOnce({
    read: async () => accounts,
    readStats: async () => store.state,
    policy,
    force: true,
    statsStore: store,
    probe: async () => {
      round += 1;
      return { ok: false, error: "401 unauthorized", errorCode: "unauthorized" };
    },
  });

  const first = await run();
  assert.equal(first.checked, 2);
  assert.equal(first.systemic, false);
  assert.equal(store.state.accounts[accountSlotTag(accounts[0].email)].quotaErrorStreak, 1);

  await run();
  await run();
  assert.equal(accountDeadReason(accounts[0].email, store.state), "quota");
  assert.ok(round >= 6);
});

// 这条必须放在最后：系统性窗口是进程内状态，3 个不同账号会把后续轮次也标成系统性。
test("three different accounts failing with the same code trip the systemic guard", async () => {
  const store = createInMemoryStatsStore();
  const past = new Date(Date.now() - 3600_000).toISOString();
  const accounts = ["sys-a@example.com", "sys-b@example.com", "sys-c@example.com"]
    .map((email) => account(email));
  for (const item of accounts) {
    await recordQuotaCheck({ email: item.email, quota: 0, restoreAt: past }, { statsStore: store });
  }
  const policy = normalizePoolPolicy({
    sweep: { limit: 3, authMode: "off", autoScale: false, intervalMinutes: 10, staleAfterMinutes: 120 },
  });
  const result = await runQuotaSweepOnce({
    read: async () => accounts,
    readStats: async () => store.state,
    policy,
    force: true,
    statsStore: store,
    probe: async () => ({ ok: false, error: "401 unauthorized", errorCode: "unauthorized" }),
  });
  assert.equal(result.checked, 3);
  assert.equal(result.systemic, true);
  assert.equal(result.systemicCode, "unauthorized");
  for (const item of accounts) {
    assert.equal(store.state.accounts[accountSlotTag(item.email)].quotaErrorStreak, 0);
    assert.equal(accountDeadReason(item.email, store.state), "");
  }
});
