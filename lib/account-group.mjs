/**
 * 账号分组：普通号 vs 一次性号。
 *
 * 系统无法自动判断「邮箱是否正规 / 是否完成邮箱验证」（verifyAccessToken 只验证
 * token 能否访问 /codex/models），所以分组只能由导入/管理时**人工标注**，这里只做
 * 归一化与默认值。
 *
 * 默认值是一次性号：历史记录没有 group 字段，按一次性号处理，保证升级后选号行为
 * 不变；只有显式标为 normal 的账号才享受保护（失败兜底排除、批量删除跳过、权重倍率）。
 */
export const ACCOUNT_GROUPS = Object.freeze(["burner", "normal"]);
export const DEFAULT_ACCOUNT_GROUP = "burner";
export const ACCOUNT_GROUP_LABELS = Object.freeze({
  burner: "一次性号",
  normal: "普通号",
});

export function normalizeAccountGroup(value) {
  const v = String(value ?? "").trim().toLowerCase();
  return v === "normal" ? "normal" : "burner";
}

export function isNormalAccount(account) {
  return normalizeAccountGroup(account?.group) === "normal";
}

export function accountGroupLabel(value) {
  return ACCOUNT_GROUP_LABELS[normalizeAccountGroup(value)];
}
