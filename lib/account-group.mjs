/**
 * 账号分组：普通号 vs 一次性号。
 *
 * 分组以**人工标注**为准；导入时可以用 `auto` 让代码按可验证的信号给建议：
 * access_token 的 JWT 里 `https://api.openai.com/profile.email_verified === true`
 * 或带了 phone_number / phone_number_verified，或者卡密 JSON 顶层有 phone 字段，
 * 就认为「这个号验证过」，归为普通号；没有这些信号（例如只有密码的 TXT）则按一次性号。
 *
 * 注意这只是**本地声明**（JWT 里的字段、卡密里的字段），不是上游实时确认，所以
 * 面板上始终可以改成别的组：`auto` 只是省掉每次手选，不是不可推翻的判定。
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
// 导入时的归类模式：auto（按信号自动识别）/ 全部普通号 / 全部一次性号。
export const IMPORT_GROUP_MODES = Object.freeze(["auto", "normal", "burner"]);

export function normalizeAccountGroup(value) {
  const v = String(value ?? "").trim().toLowerCase();
  return v === "normal" ? "normal" : "burner";
}

/** 导入归类模式归一化：只有显式 normal/burner 才覆盖自动识别，其余一律 auto。 */
export function normalizeImportGroup(value) {
  const v = String(value ?? "").trim().toLowerCase();
  return v === "normal" || v === "burner" ? v : "auto";
}

export function isNormalAccount(account) {
  return normalizeAccountGroup(account?.group) === "normal";
}

export function accountGroupLabel(value) {
  return ACCOUNT_GROUP_LABELS[normalizeAccountGroup(value)];
}

/**
 * 自动识别：按解析阶段读到的 verifiedHint（JWT 声明 / 卡密 phone 字段）决定。
 * 显式指定的分组优先；`auto` 时检测到验证信号归普通号，否则一次性号。
 */
export function resolveImportGroup(requested, account) {
  const mode = normalizeImportGroup(requested);
  if (mode === "normal" || mode === "burner") return mode;
  return account?.verifiedHint === true ? "normal" : "burner";
}
