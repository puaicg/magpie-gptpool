import { readFile } from "node:fs/promises";
import { parseAccounts, safeAccountName, validateProxyUrl } from "./credentials.mjs";
import { loginHTTPAccount } from "./dsh-http-auth.mjs";
import { probeAccountImageQuota, renewAccount, verifyAccessToken } from "./codex-pool.mjs";
import { accountSlotTag, formatAccountSlotLabel } from "./pool-connection.mjs";
import { defaultStatsFile } from "./pool-stats.mjs";
import { upsertPool } from "./pool-vault.mjs";
import { defaultBatchLabel, newBatchId, recordBatch } from "./batch-registry.mjs";
import { normalizeImportGroup, resolveImportGroup } from "./account-group.mjs";

/**
 * DSH-style HTTP authentication with a separate Magpie token pool.
 * No Codex CLI command, no browser launch, no DSH service dependency.
 */
export async function runBatch({
  file, consent = false, dryRun = false, proxy = "", skipInvalid = false,
  mode = "pool", onProgress = () => {}, signal,
  read = readFile, login = loginHTTPAccount,
  verifyToken = verifyAccessToken, savePool = upsertPool,
  checkQuota, statsFile, statsStore,
  // 一次导入 = 一个批次。CLI 和面板各自传来源，写进批次元数据方便区分。
  source = "cli", batchFile,
  // 这批账号归类：auto（按 Token 里的邮箱已验证 / phone 信号自动识别，默认）/
  // normal（全部普通号）/ burner（全部一次性号）。
  group = "auto",
  // 复用 AT 入池后，立刻用 refresh_token 续期一次：验证 RT 可用 + 拿新 AT/RT 写回。
  refreshOnImport = true,
  // 注入用（测试）；默认走真实 renewAccount（只走 refresh_token，不跑密码/MFA）。
  refresh = undefined,
} = {}) {
  const importGroupMode = normalizeImportGroup(group);
  if (!file || typeof file !== "string") throw new Error("请指定 TXT 文件的完整路径");
  if (mode !== "pool") throw new Error("已移除 Codex CLI 原生导入，请使用 GPTFree号池");
  const raw = await read(file, "utf8");
  const parsed = parseAccounts(raw);
  if (dryRun) {
    return {
      total: parsed.accounts.length, duplicates: parsed.duplicates,
      invalid: parsed.errors, added: 0, failed: [], mode,
      ready: parsed.accounts.map((a) => ({
        line: a.line, email: safeAccountName(a.email),
        has2FA: !!a.totp, kind: a.kind,
        hasRefreshToken: !!a.refreshToken,
        tokenState: a.kind === "access_token" ? a.tokenState : undefined,
      })),
    };
  }
  if (!consent) throw new Error("导入真实账号前必须确认账号的使用授权");
  if (!parsed.accounts.length) throw new Error("TXT 中没有有效账号");
  if (parsed.errors.length && !skipInvalid) throw new Error("账号列表存在格式错误，请先检查导入预览");
  const proxyCheck = validateProxyUrl(proxy);
  if (proxyCheck.error) throw new Error(proxyCheck.error);
  const safeProxy = proxyCheck.proxy;
  const quotaChecker = checkQuota !== undefined
    ? checkQuota
    : (savePool === upsertPool && verifyToken === verifyAccessToken && login === loginHTTPAccount
      ? probeAccountImageQuota
      : null);
  const quotaTarget = (statsFile !== undefined || statsStore !== undefined)
    ? {
        ...(statsFile !== undefined ? { statsFile } : {}),
        ...(statsStore !== undefined ? { statsStore } : {}),
      }
    : (savePool === upsertPool ? { statsFile: defaultStatsFile() } : { statsFile: null });
  // 导入后立即续期：只对「复用 AT 入池」的号做（密码登录刚拿到的新 token 不需要）。
  // 和 quotaChecker 同一套守卫：只有真实号池链路才启用，单测注入 savePool 时默认不碰网络。
  const tokenRefresher = refreshOnImport === false
    ? null
    : refresh !== undefined
      ? refresh
      : (savePool === upsertPool && verifyToken === verifyAccessToken && login === loginHTTPAccount
        ? (record, opts) => renewAccount(record, { proxy: opts?.proxy || "", allowPassword: false })
        : null);
  // 批次元数据只在真的走真实号池（或测试显式给了 batchFile）时才写，
  // 免得单测里往真实的 ~/.magpie-gptfree 丢文件。
  const batchTarget = (savePool === upsertPool || batchFile !== undefined)
    ? { ...(batchFile !== undefined ? { file: batchFile } : {}) }
    : null;
  const batchId = newBatchId();
  const batchStartedAt = Date.now();
  const result = {
    total: parsed.accounts.length, added: 0, reused: 0, refreshed: 0,
    mode, failed: [], duplicates: parsed.duplicates,
    invalid: skipInvalid ? parsed.errors.slice(0, 100).map(({ line, reason }) => ({ line, reason })) : [],
    formats: { standard: 0, mail_link: 0, access_token: 0 },
    tokenNeedsOAuth: 0,
    groupCounts: { normal: 0, burner: 0 },
  };
  for (const account of parsed.accounts) {
    if (signal?.aborted) throw new Error("批量导入已取消");
    // 每个号单独判定：显式指定整批就用指定值；auto 则看这个号有没有验证信号。
    const accountGroup = resolveImportGroup(importGroupMode, account);
    result.formats[account.kind]++;
    const safe = { email: safeAccountName(account.email), line: account.line };
    const slotMeta = { slotTag: accountSlotTag(account.email), accountLabel: formatAccountSlotLabel(account.email) };
    if (account.kind === "mail_link") {
      // Additional mailbox URL is format metadata, not fetched by the importer.
      onProgress({ state: "mail_link_ignored", ...safe });
    }
    try {
      if (account.kind === "access_token") {
        if (account.tokenState === "unexpired_unverified") {
          const probe = await verifyToken(account.accessToken, {
            expectedEmail: account.email,
            accountId: account.chatgptAccountId || "",
            signal,
          });
          if (probe.accepted) {
            const savedRecord = {
              email: account.email, password: account.password,
              totp: account.totp, accessToken: account.accessToken,
              // TXT 第五列可能带 refresh_token，有就一起存 —— 否则这个号
              // 过期后还得靠密码重登，白瞎了导入时给的续期凭证。
              refreshToken: account.refreshToken || "",
              // 卡密 JSON 里的 chatgpt_account_id（AT 的 JWT 里可能没有这个声明）。
              chatgptAccountId: account.chatgptAccountId || "",
              group: accountGroup,
            };
            await savePool(savedRecord, { batchId });
            result.added++;
            result.reused++;
            result.groupCounts[accountGroup] = (result.groupCounts[accountGroup] || 0) + 1;
            onProgress({ state: "token_reused", ...safe, ...slotMeta });
            // 复用 AT 入池后立刻用 refresh_token 续期一次：卡密里的 AT 剩余有效期
            // 不可控，RT 才是长期凭证；顺手验证 RT 是否真的可用，并把轮换后的
            // 新 AT/RT 写回号池（renewAccount 内部走 upsertPool）。
            let activeRecord = savedRecord;
            if (typeof tokenRefresher === "function" && savedRecord.refreshToken) {
              try {
                const updated = await tokenRefresher(savedRecord, { proxy: safeProxy, signal });
                if (updated?.accessToken) {
                  activeRecord = updated;
                  result.refreshed++;
                  onProgress({ state: "token_refreshed", ...safe, ...slotMeta });
                }
              } catch {
                // RT 失效或网络抖动：不影响导入，原 AT 有效就照常可用；
                // 后面巡检/401 会再尝试续期或重登。
              }
            }
            if (typeof quotaChecker === "function") {
              await quotaChecker(activeRecord, {
                proxy: safeProxy, signal, ...quotaTarget, reauthenticate: null,
              }).catch(() => {});
            }
            continue;
          }
        }
        result.tokenNeedsOAuth++;
        onProgress({
          state: account.tokenState === "expired" ? "token_expired" : "token_needs_oauth",
          ...safe,
        });
      }
      onProgress({ state: "authorizing", ...safe });
      // DSH Platform HTTP OAuth login, not Codex CLI PKCE or Playwright.
      const { tokens } = await login(account, { signal, proxy: safeProxy });
      // Platform and Codex tokens are not automatically interchangeable.
      // Only a live Codex model response is sufficient for admission.
      const probe = await verifyToken(tokens.access, {
        expectedEmail: account.email,
        accountId: account.chatgptAccountId || "",
        signal,
      });
      if (!probe.accepted) throw new Error("DSH HTTP 登录成功，但 Platform Token 未通过 Magpie 模型访问验证");
      const savedRecord = {
        email: account.email, password: account.password,
        totp: account.totp, accessToken: tokens.access,
        // 登录后端本来就返回了 refresh_token（normalizeWorkerResult 里有），以前丢掉了。
        // 存下来之后这个号过期只需一次 HTTPS 续期，不用再跑 Python 重登。
        refreshToken: tokens.refresh || "",
        chatgptAccountId: account.chatgptAccountId || "",
        group: accountGroup,
      };
      await savePool(savedRecord, { batchId });
      result.added++;
      result.groupCounts[accountGroup] = (result.groupCounts[accountGroup] || 0) + 1;
      onProgress({ state: "added", ...safe, ...slotMeta });
      if (typeof quotaChecker === "function") {
        await quotaChecker(savedRecord, {
          proxy: safeProxy, signal, ...quotaTarget, reauthenticate: null,
        }).catch(() => {});
      }
    } catch (err) {
      if (signal?.aborted) throw new Error("批量导入已取消");
      // Do not relay arbitrary upstream exceptions that may contain auth data.
      const message = String(err?.message || "");
      const known = /DSH HTTP|Platform Token|没有返回可用|未找到可用 Python|HTTP 登录|认证后端/.test(message);
      const reason = known ? message.slice(0, 180) :
        "后台 HTTP 授权失败；请检查账号、TOTP、网络或代理。不会自动打开登录网页";
      result.failed.push({ line: account.line, email: safeAccountName(account.email), reason });
      onProgress({ state: "failed", ...safe, reason });
    }
  }
  // 一个号都没进池就不记批次 —— 空批次只会在面板里制造噪音。
  if (batchTarget && result.added > 0) {
    await recordBatch({
      id: batchId,
      label: defaultBatchLabel(batchStartedAt, result.added),
      importedAt: new Date(batchStartedAt).toISOString(),
      count: result.added,
      source,
    }, batchTarget).catch(() => {});
  }
  result.batchId = result.added > 0 ? batchId : null;
  result.group = importGroupMode;
  return result;
}
