#!/usr/bin/env node
import { runBatch } from "../lib/importer.mjs";
import { readPoolPolicy } from "../lib/pool-policy.mjs";

const args = process.argv.slice(2);
const showHelp = () => {
  console.log(`Magpie GPTFree standalone batch importer

用法：
  npx magpie-gptpool --file accounts.txt --dry-run
  npx magpie-gptpool --file accounts.txt --i-own-these-accounts --mode pool
  node bin/import.mjs --file accounts.txt --i-own-these-accounts

可选：
  --proxy http://127.0.0.1:7890        指定可信的 HTTP(S) 代理
  --dry-run                            只检查 TXT 格式（不登录）
  --skip-invalid                       跳过格式错误行，仅导入有效账号
  --mode pool                          仅支持独立 HTTP Token 号池（默认）
  --group auto|normal|burner           这批账号归类：自动识别 / 普通号 / 一次性号（默认取设置页「默认导入分组」，出厂 auto）
  --no-refresh                         导入后不自动用 refresh_token 刷新 Token（默认会刷一次）
  --i-own-these-accounts               确认账号归属/管理权
  --help                               查看帮助

TXT 格式：邮箱----密码----Base32 TOTP密钥[----邮箱链接/Token][----RefreshToken]；没有 2FA 可仅填邮箱----密码。
JSON/JSONL：每行一个对象，字段 email/password/2fa/access_token/refresh_token/chatgpt_account_id。
注：本版本沿用 DSH 后台 HTTP 密码 + TOTP 授权，不打开登录浏览器；额外上游验证可能导致该账号授权失败。
`);
};
if (args.includes("--help") || args.includes("-h")) { showHelp(); process.exit(0); }
const get = (key) => { const i = args.indexOf(key); return i >= 0 ? args[i + 1] : ""; };
const file = get("--file") || args.find((x) => !x.startsWith("-") && !args[args.indexOf(x) - 1]?.startsWith("--"));
if (!file) { showHelp(); process.exitCode = 2; }
else {
  try {
    // 没显式给 --group 时跟设置页「默认导入分组」走（读不到设置就退回 burner）。
    let group = get("--group");
    if (!group) {
      const { policy } = await readPoolPolicy().catch(() => ({ policy: null }));
      const fallback = policy?.defaultImportGroup;
      group = ["auto", "normal", "burner"].includes(fallback) ? fallback : "auto";
    }
    const result = await runBatch({
      file,
      mode: get("--mode") || "pool",
      group,
      refreshOnImport: !args.includes("--no-refresh"),
      proxy: get("--proxy") || "",
      skipInvalid: args.includes("--skip-invalid"),
      dryRun: args.includes("--dry-run"),
      consent: args.includes("--i-own-these-accounts"),
      onProgress: ({ state, email, line, reason }) => {
        console.log(`第 ${line} 行 ${email}: ${state}${reason ? " (" + reason + ")" : ""}`);
      },
    });
    if (args.includes("--dry-run")) {
      for (const item of result.ready) console.log(`第 ${item.line} 行 ${item.email} · ${item.has2FA ? "TOTP" : "无 TOTP"}`);
      for (const err of result.invalid) console.log(`第 ${err.line} 行：${err.reason}`);
      console.log(`有效 ${result.total}，重复 ${result.duplicates}，错误 ${result.invalid.length}`);
      if (result.invalid.length) process.exitCode = 2;
    } else {
      const groupText = result.group === "normal" ? "普通号"
        : result.group === "burner" ? "一次性号"
          : `自动识别（普通号 ${result.groupCounts?.normal || 0} / 一次性号 ${result.groupCounts?.burner || 0}）`;
      console.log(`模式: ${result.mode}; 分组: ${groupText}; 成功: ${result.added}/${result.total}; 复用有效 Token: ${result.reused}; 续期 Token: ${result.refreshed || 0}; 失败: ${result.failed.length}，重复: ${result.duplicates}`);
      if (result.failed.length) process.exitCode = 1;
    }
  } catch (err) {
    console.error(String(err?.message || "导入失败"));
    process.exitCode = 2;
  }
}
