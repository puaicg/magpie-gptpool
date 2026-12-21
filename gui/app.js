// GUI runs in Magpie's sandboxed frame, with a fresh in-memory capability
// sent on every request. Never write input secrets into persistent browser
// storage, query strings, logs, or plugin options.
(() => {
  const $ = (id) => document.getElementById(id);
  const session = document.querySelector('meta[name="gptfree-session"]')?.content || "";
  const labels = {
    standard: "邮箱 + 密码 + 2FA",
    mail_link: "附邮箱链接",
    access_token: "附带 JWT Token",
  };
  const tokenLabels = {
    expired: "Token 过期 · 将自动重登",
    unexpired_unverified: "Token 待服务器验证",
    unknown: "Token 有效期未知",
    not_yet_valid: "Token 尚未生效",
  };
  const stateLabels = {
    authorizing: "正在授权",
    added: "导入成功",
    token_reused: "Token 已验证复用",
    token_refreshed: "Token 已用 refresh_token 续期",
    token_expired: "Token 过期",
    token_needs_oauth: "需要 OAuth",
    token_unverified: "需要验证",
    mail_link_ignored: "邮箱链接已识别",
    failed: "授权失败",
  };

  // ---------- 状态 ----------
  // 唯一数据源：/api/stats 一份快照驱动整页（统计卡、趋势、失败原因、账号表）。
  let snapshot = null;
  // 列表的筛选 / 分组 / 排序。只存在内存里：页面是沙箱页，不写任何持久存储。
  let listState = { query: "", group: "status", type: "", sort: { key: "", dir: 1 } };
  // 表格多选：选中的是界面 id（HMAC 后的），不是邮箱。
  const selectedIds = new Set();
  const collapsedGroups = new Set();
  const rowMessages = new Map();
  let deadFilter = "";
  let poolTask = null;
  let poolBusy = false;
  let historyPeriod = "day";
  let activeTab = "stats";

  // 导入流程状态
  let preview = null, previewSource = "", lastSeq = 0, polling = null, busy = false, checkingDraft = false;
  const jobStates = new Map();

  // 一次请求删/查太多号会很慢且没有反馈，按块发，每块回来就刷新一次进度。
  const BATCH_CHUNK = 20;
  // 检测/刷新比删除慢一个数量级（每个号都要打上游），批次开小一点，
  // 进度数字才动得起来：133 个号按 20 一批要 40 秒才跳一次，按 10 一批是 20 秒。
  const REFRESH_CHUNK = 10;

  // Magpie restarts its plugin host about once an hour (community plugin
  // auto-update). The page outlives that restart, so a request can be refused
  // with an expired page capability. Instead of leaving an error banner for the
  // rest of the session, reload the page once and let it open a fresh one.
  let reconnecting = false;
  function isSessionExpired(message) {
    return /session expired|会话已过期|session/i.test(String(message || ""));
  }
  function reconnectOnce() {
    if (reconnecting) return;
    reconnecting = true;
    notice("插件服务刚刚重启，正在自动重新连接…");
    setTimeout(() => location.reload(), 350);
  }

  // 上面那条只管 403（会话失效）。但服务正在重启的那几秒，端口根本不监听，
  // fetch 会直接 reject，拿不到任何状态码 —— 这种情况重开页面没有用，等它起来就行。
  // 插件宿主大约每小时重启一次，升级时也会重启，所以这段等待是常态路径，不是兜底。
  const WAKE_DELAYS = [400, 800, 1500, 2500, 4000, 6000];   // 合计约 15 秒
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // 所有等在那儿的请求共用同一个探测：状态轮询每 850ms 发一次，
  // 各等各的会把重试堆成十几条并发请求。
  let waking = null;
  function wakeService() {
    if (waking) return waking;
    waking = (async () => {
      for (const delay of WAKE_DELAYS) {
        await sleep(delay);
        try {
          await fetch("api/status", {
            headers: { "X-GPTFree-Session": session },
            cache: "no-store",
            credentials: "omit",
          });
          return true;
        } catch { /* 还没起来，接着等 */ }
      }
      return false;
    })();
    const clear = () => { waking = null; };
    waking.then(clear, clear);
    return waking;
  }

  function el(tag, className, content) {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (content != null) n.textContent = String(content);
    return n;
  }
  function notice(message, error = false) {
    const n = $("notice");
    n.textContent = message;
    n.className = "notice" + (error ? " error" : "");
  }
  // Magpie 把这个页面装在沙箱 iframe 里（请求的 Origin 是 null），而沙箱没有
  // allow-modals 时浏览器会直接丢掉原生 confirm 并返回 false ——
  // 表现就是"点了批量删除没有任何反应"。所以确认框自己画，不用原生弹窗。
  function confirmAction({ title, message, confirmText = "确认", danger = true }) {
    return new Promise((resolve) => {
      const layer = el("div", "confirm-layer");
      layer.setAttribute("role", "dialog");
      layer.setAttribute("aria-modal", "true");
      const box = el("div", "confirm-box");
      const heading = el("h3", "confirm-title", title);
      heading.id = "confirmTitle";
      const body = el("p", "confirm-text", message);
      const actions = el("div", "confirm-actions");
      const cancel = el("button", "btn secondary", "取消");
      cancel.type = "button";
      const ok = el("button", "btn" + (danger ? " danger" : " primary"), confirmText);
      ok.type = "button";
      actions.append(cancel, ok);
      box.setAttribute("aria-labelledby", "confirmTitle");
      box.append(heading, body, actions);
      layer.append(box);
      let done = false;
      const close = (answer) => {
        if (done) return;
        done = true;
        document.removeEventListener("keydown", onKey, true);
        layer.remove();
        resolve(answer);
      };
      // 只接管 Esc：Enter 交给按钮自己的默认行为，避免和 click 重复触发。
      const onKey = (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          close(false);
        }
      };
      cancel.addEventListener("click", () => close(false));
      ok.addEventListener("click", () => close(true));
      layer.addEventListener("click", (event) => {
        if (event.target === layer) close(false);
      });
      document.addEventListener("keydown", onKey, true);
      document.body.append(layer);
      cancel.focus();
    });
  }
  function hidden(id, yes) { $(id).classList.toggle("hidden", yes); }
  function countTextLines(text) {
    let lines = 0;
    for (const raw of String(text || "").split(/\r?\n/)) {
      const s = raw.trim();
      if (s && !s.startsWith("#") && !s.startsWith("//")) lines++;
    }
    return lines;
  }
  function updateLineCounter() {
    const n = countTextLines($("pasteAccounts").value);
    $("lineCount").textContent = n + " 行有效文本";
  }
  async function api(route, data = undefined) {
    const opts = {
      method: data === undefined ? "GET" : "POST",
      headers: { "X-GPTFree-Session": session },
      cache: "no-store",
      credentials: "omit",
    };
    if (data !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(data);
    }
    let response;
    try { response = await fetch("api/" + route, opts); }
    catch {
      // 读请求可以放心等：服务起来后重发一次，用户什么都感觉不到。
      // 写请求不重试 —— 连接被拒说明没送到，但失败原因拿不到，重发有重复提交的风险。
      if (data === undefined && await wakeService()) {
        return api(route, data);
      }
      throw new Error(
        data === undefined
          ? "本地服务没有响应（插件服务可能正在重启）。稍等十几秒再点一次。"
          : "本地服务没有响应（插件服务可能正在重启）。这一步没有执行，等十几秒后重试。",
      );
    }
    let json;
    try { json = await response.json(); }
    catch { throw new Error("本地服务返回无效响应"); }
    if (!response.ok) {
      const error = new Error(json.error || "操作失败");
      error.status = response.status;
      if (response.status === 403 && isSessionExpired(json.error)) reconnectOnce();
      throw error;
    }
    return json;
  }

  // ---------- 导入流程（与旧版一致，只换了所在 tab） ----------
  function hasDraftChanges() {
    return $("pasteAccounts").value !== previewSource;
  }
  function canStartImport() {
    return $("consent").checked && !!$("pasteAccounts").value.trim();
  }
  function setBusy(next) {
    busy = next;
    $("selectFile").disabled = busy;
    $("fileInput").disabled = busy;
    $("checkPaste").disabled = busy;
    $("clearPaste").disabled = busy;
    $("pasteAccounts").disabled = busy;
    $("skipInvalid").disabled = busy;
    $("proxyInput").disabled = busy;
    $("consent").disabled = busy;
    $("dropzone").classList.toggle("disabled", busy);
    $("startButton").disabled = busy || !canStartImport();
  }
  function renderPreview(rows) {
    const tbody = $("previewRows");
    const nodes = [];
    for (const row of rows) {
      const tr = document.createElement("tr");
      tr.dataset.line = row.line;
      const status = jobStates.get(row.line);
      const verifyNote = row.verifiedHint === true
        ? " · 已验证→普通号"
        : row.verifiedHint === false ? " · 未见验证→一次性号" : "";
      const cols = [
        "#" + row.line, row.email,
        labels[row.format] || row.format,
        (status ? stateLabels[status] || status :
          row.tokenState ? tokenLabels[row.tokenState] || "待验证" : "等待导入") + verifyNote,
      ];
      for (const [i, val] of cols.entries()) {
        const td = el("td", i === 3 ? "status-cell" : "", val);
        tr.append(td);
      }
      nodes.push(tr);
    }
    tbody.replaceChildren(...nodes);
  }
  function renderValidation() {
    $("counts").textContent = preview.count + " 条有效 · " +
      preview.duplicates + " 条重复 · " + preview.errors.length + " 条错误";
    const box = $("validation");
    box.replaceChildren();
    if (preview.errors.length) {
      box.append(el("strong", "",
        "以下行存在格式错误，请直接在上方文本框修改对应行，或勾选「跳过格式错误行，仅导入有效账号」："));
      const ul = el("ul");
      for (const e of preview.errors.slice(0, 20))
        ul.append(el("li", "", "第 " + e.line + " 行：" + e.reason));
      box.append(ul);
      hidden("validation", false);
    } else hidden("validation", true);
    renderPreview(preview.rows);
    renderImportGroupHint();
    hidden("previewBox", false);
    setBusy(busy);
  }
  async function previewText(text, sourceLabel = "文本框内容") {
    if (!text || !text.trim()) {
      notice("请先选择 TXT 文件或在文本框输入账号列表", true);
      return false;
    }
    if (new TextEncoder().encode(text).length > 1024 * 1024) {
      notice("账号列表超过 1 MiB，请分批导入", true);
      return false;
    }
    const wasBusy = busy;
    setBusy(true);
    hidden("progressBox", true);
    jobStates.clear();
    preview = null;
    previewSource = text;
    try {
      const data = await api("preview", { text });
      preview = data;
      renderValidation();
      if (data.errors.length && !$("skipInvalid").checked) {
        notice(sourceLabel + " 已加载到文本框（发现 " + data.errors.length + " 行格式错误）：可直接编辑修改后继续，或勾选「跳过格式错误行」", true);
      } else if (data.errors.length) {
        notice(sourceLabel + " 已解析：" + data.count + " 条有效（已选择跳过 " + data.errors.length + " 条错误行），可点击「导入并授权入池」");
      } else {
        notice(sourceLabel + " 已解析（" + data.count + " 条有效），可继续在文本框微调或点击「导入并授权入池」");
      }
      return true;
    } catch (err) {
      hidden("previewBox", true);
      notice(err.message, true);
      return false;
    } finally { setBusy(wasBusy); }
  }
  async function loadText(file) {
    if (busy || !file) return;
    if (file.size > 1024 * 1024) {
      notice("请选择小于 1 MiB 的 TXT 文件", true);
      return;
    }
    if (!/\.txt$/i.test(file.name) && file.type !== "text/plain") {
      notice("请使用 TXT 文件", true);
      return;
    }
    $("fileName").textContent = file.name + " · " + Math.ceil(file.size / 1024) + " KiB（已填入下方文本框，可直接编辑）";
    const text = await file.text();
    // Put loaded file text straight into the editable textarea so malformed lines
    // can be inspected and corrected without re-uploading.
    $("pasteAccounts").value = text;
    updateLineCounter();
    $("pasteAccounts").focus();
    await previewText(text, "TXT 文件");
  }
  function addEvent(entry) {
    const div = el("div", "event");
    div.append(el("span", "event-dot " + entry.state));
    div.append(el("span", "event-account", "第 " + entry.line + " 行 · " + entry.email));
    div.append(el("span", "event-state", stateLabels[entry.state] || entry.state));
    if (entry.reason) div.append(el("span", "event-reason", entry.reason));
    $("events").prepend(div);
    if ($("events").children.length > 100) $("events").lastElementChild.remove();
    if (entry.line) jobStates.set(entry.line, entry.state);
  }
  async function status() {
    let info;
    try { info = await api("status"); }
    catch (err) { stopPolling(); notice(err.message, true); return; }
    if (info.state === "idle") return;
    const incoming = info.events || [];
    if (incoming.length && incoming.at(-1).seq < lastSeq) {
      $("events").replaceChildren();
      lastSeq = 0;
    }
    for (const entry of incoming.filter((event) => event.seq > lastSeq)) addEvent(entry);
    if (incoming.length) lastSeq = incoming.at(-1).seq;
    if (preview?.rows) renderPreview(preview.rows);
    hidden("progressBox", false);
    if (info.state === "running") {
      setBusy(true);
      if (!polling) polling = setInterval(status, 850);
    }
    $("doneCount").textContent = String(info.done || 0);
    $("addedCount").textContent = String(info.result?.added ?? info.added ?? 0);
    $("reusedCount").textContent = String(info.result?.reused ?? info.reused ?? 0);
    $("failedCount").textContent = String(info.result?.failed ?? info.failed ?? 0);
    const percent = Math.round((info.done || 0) / Math.max(1, info.total) * 100);
    $("progressFill").style.width = percent + "%";
    $("progressTrack").setAttribute("aria-valuenow", String(percent));
    $("progressCaption").textContent = (info.done || 0) + " / " + info.total + " · " +
      ({ running: "正在导入", completed: "已完成", canceled: "已取消", error: "导入异常" }[info.state] || "");
    if (info.state !== "running") {
      stopPolling();
      setBusy(false);
      hidden("cancelButton", true);
      hidden("againButton", false);
      await refreshData({ quiet: true });
      if (info.state === "completed") {
        const added = info.result?.added ?? info.added ?? 0;
        const failed = info.result?.failed ?? info.failed ?? 0;
        const skipped = info.result?.invalid ?? 0;
        const refreshed = info.result?.refreshed ?? 0;
        const resultGroup = info.result?.group || "auto";
        const counts = info.result?.groupCounts || null;
        const groupLabel = resultGroup === "normal" ? "普通号"
          : resultGroup === "burner" ? "一次性号"
            : counts
              ? `自动识别：普通号 ${Number(counts.normal || 0)} / 一次性号 ${Number(counts.burner || 0)}`
              : "自动识别";
        const providerCount = info.providerCount ?? added;
        if (info.providerConnected === true)
          notice(`导入完成（${groupLabel}）：本次新增/更新 ${added} 个账号（失败 ${failed}${skipped ? `，已跳过错误行 ${skipped}` : ""}${refreshed ? `，Token 已续期 ${refreshed} 个` : ""}），号池现有 ${providerCount} 个账号（Magpie 里仍是一条供应商记录）`);
        else if (info.providerConnected === false)
          notice(info.message || "账号已入池，但连接 Magpie 号池失败；请检查插件状态", true);
        else
          notice("批量处理完成，可在「总览」查看账号与额度；没有可用账号时不会连接供应商");
      } else notice(info.message || "批量导入已停止，未完成的账号可稍后重试", true);
    }
  }
  function stopPolling() {
    if (polling) clearInterval(polling);
    polling = null;
  }
  // 导入页「这批账号归类」：单选卡片（自动识别 / 全部普通号 / 全部一次性号）。
  // 初始值跟随后端策略 defaultImportGroup；用户手动点过就不再覆盖。
  let importGroupTouched = false;
  function selectedImportGroup() {
    const checked = document.querySelector('input[name="importGroup"]:checked');
    const value = checked?.value;
    return value === "normal" || value === "burner" ? value : "auto";
  }
  function setImportGroup(value) {
    const wanted = value === "normal" || value === "burner" ? value : "auto";
    for (const input of document.querySelectorAll('input[name="importGroup"]')) {
      input.checked = input.value === wanted;
    }
    renderImportGroupHint();
  }
  function syncImportGroupDefault() {
    if (importGroupTouched) return;
    const fallback = snapshot?.defaultImportGroup === "normal" || snapshot?.defaultImportGroup === "burner"
      ? snapshot.defaultImportGroup : "auto";
    if (selectedImportGroup() !== fallback) setImportGroup(fallback);
    else renderImportGroupHint();
  }
  function renderImportGroupHint() {
    const host = $("importGroupHint");
    if (!host) return;
    const mode = selectedImportGroup();
    if (mode === "normal") {
      host.textContent = "已指定：本批全部归为普通号（不走自动识别）。";
      return;
    }
    if (mode === "burner") {
      host.textContent = "已指定：本批全部归为一次性号（不走自动识别）。";
      return;
    }
    const auto = preview?.autoGroups;
    if (!auto || !preview?.count) {
      host.textContent = "自动识别：Token 里有「邮箱已验证 / 手机号」信号的号归普通号，其余归一次性号；没有 Token 的纯密码 TXT 无法判断，按一次性号入池。";
      return;
    }
    const normal = Number(auto.normal || 0);
    const burner = Number(auto.burner || 0);
    const verified = Number(preview.verifiedCount || 0);
    host.textContent = verified > 0
      ? `自动识别：本批检测到 ${verified} 个账号有邮箱已验证 / 手机号信号 → 普通号 ${normal} 个，其余 ${burner} 个 → 一次性号（可手动改上面的选项）。`
      : `自动识别：本批 ${burner} 个账号都没有可判断的验证信号（纯密码 TXT 或 Token 未带声明）→ 全部按一次性号入池；如果它们其实是普通号，请选「全部普通号」。`;
  }
  async function begin() {
    if (busy || !$("consent").checked) return;
    const text = $("pasteAccounts").value;
    const skipInvalid = $("skipInvalid").checked;
    if (!text.trim()) {
      notice("请先选择 TXT 文件或在文本框输入账号", true);
      return;
    }
    if (hasDraftChanges() || !preview) {
      const ok = await previewText(text, "当前编辑文本");
      if (!ok) return;
    }
    if (!preview || !preview.count) {
      notice("没有可导入的有效账号，请检查文本框内容", true);
      return;
    }
    if (preview.errors.length && !skipInvalid) {
      $("previewBox").scrollIntoView({ behavior: "smooth", block: "nearest" });
      notice("仍有 " + preview.errors.length + " 行格式错误：请直接在上方文本框修改，或勾选「跳过格式错误行，仅导入有效账号」", true);
      return;
    }
    setBusy(true);
    jobStates.clear();
    lastSeq = 0;
    $("events").replaceChildren();
    hidden("progressBox", false);
    hidden("againButton", true);
    hidden("cancelButton", false);
    $("progressFill").style.width = "0%";
    try {
      await api("start", {
        mode: "pool",
        consent: true,
        skipInvalid,
        group: selectedImportGroup(),
        proxy: $("proxyInput").value.trim(),
      });
      $("progressBox").scrollIntoView({ behavior: "smooth", block: "nearest" });
      stopPolling();
      await status();
      notice("已开始后台 HTTP 批量登录；成功的账号会并入号池 —— Magpie 里仍只有一条供应商记录，内部按额度自动轮换");
    } catch (err) {
      setBusy(false);
      hidden("progressBox", true);
      notice(err.message, true);
    }
  }
  async function cancel() {
    try {
      await api("cancel", {});
      $("cancelButton").disabled = true;
      $("cancelButton").textContent = "正在停止…";
      notice("已请求停止；当前账号的授权操作正在取消");
    } catch (err) { notice(err.message, true); }
  }
  async function loadPendingDraft() {
    if (busy || checkingDraft) return;
    checkingDraft = true;
    try {
      const draft = await api("draft");
      if (!draft?.hasDraft || typeof draft.text !== "string" || busy) return;
      tab("import");
      $("pasteAccounts").value = draft.text;
      $("fileName").textContent = (draft.filename || "accounts.txt") + "（已预加载，可直接在下方编辑修正）";
      updateLineCounter();
      await previewText(draft.text, "预加载的 TXT 文件");
      $("pasteAccounts").focus();
    } catch {
      // Ignore transient errors when polling pending drafts.
    } finally {
      checkingDraft = false;
    }
  }

  // ---------- 格式化 ----------
  function formatTime(iso, prefix = "更新于 ") {
    if (!iso) return "";
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "" : prefix + d.toLocaleString();
  }
  // 表格里的时间要窄：完整 toLocaleString 在 130px 列里会折成两行。
  function formatShortTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  // 柱顶数字：三位数以上缩写，避免把 14 根柱挤爆。
  function formatCount(value) {
    const n = Number(value) || 0;
    if (n < 1000) return String(n);
    if (n < 10000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k";
    return Math.round(n / 1000) + "k";
  }
  // 失败原因码翻译成人话。认不出来的码原样显示，至少比"失败了 84 次"有用。
  const ERROR_LABELS = {
    mfa_verify_failed_403: "MFA 验证被拦",
    unauthorized: "登录失效",
    request_timeout: "请求超时",
    timeout: "请求超时",
    worker_hang: "上游无响应（卡死）",
    worker_slow: "生图超时（慢）",
    attempt_aborted: "尝试已放弃",
    worker_timeout: "生图超时（本地掐断）",
    worker_start_failed: "Worker 启动失败",
    worker_error: "Worker 调用失败",
    output_too_large: "Worker 输出过大",
    dependencies_missing: "Worker 环境缺失",
    quota_exhausted: "额度用尽",
    rate_limited: "被上游限流",
    rate_limit_exceeded: "被上游限流",
    usage_limit_reached: "用量上限已到",
    insufficient_quota: "额度不足",
    content_policy_violation: "提示词被拒",
    invalid_image: "图片不合规",
    upstream_bad_request: "上游拒绝请求",
    upstream_error: "上游报错",
    upstream_text_reply: "上游只回了文字",
    upstream_unavailable: "上游临时不可用",
    upstream_rate_limited: "上游限流",
    upstream_quota_exceeded: "上游额度用尽",
    upstream_banned: "上游封号",
    upstream_token_invalid: "上游 Token 失效",
    pool_empty: "池里没有可用号",
    reauth_failed: "重新登录失败",
  };
  // 鼠标悬停时给一句人话，不然只看到 worker_timeout 这种代号没法判断要不要处理。
  const ERROR_HINTS = {
    worker_hang: "上游在 10 秒内一个字节都没返回 —— 这才是真卡死。连续 2 次隔离 30 分钟，3 次起 2 小时",
    worker_slow: "上游首字节已经回来了，只是没在单次预算内出图。这是模型慢，不是号的错：只记一次普通失败，不累计卡死",
    attempt_aborted: "这一路被主动放弃了（另一路已经出图，或整单到了预算上限）。上游那边可能已经生成，等于白烧一份额度",
    worker_timeout: "老版本留下的错误码（0.12.2 起拆成 worker_hang / worker_slow）；只记一次慢失败并自动换号，不判死",
    worker_start_failed: "Python worker 起不来，通常是首次安装没装完或缺少依赖",
    dependencies_missing: "Python worker 依赖缺失，重装插件会自动补齐",
    output_too_large: "worker 输出超过上限，多为异常返回，重试一次通常就好",
    mfa_verify_failed_403: "登录时 MFA 被上游拦截，连续 2 次会判为失效",
    unauthorized: "Token 失效，需要重新登录",
    rate_limited: "被上游限流，等额度重置后自动恢复",
    quota_exhausted: "这个号的生图额度用完了，会自动换下一个号",
    content_policy_violation: "提示词被上游安全策略拒绝，换提示词而不是换号",
    upstream_text_reply: "上游对生图请求返回了文字而不是图片，多半是账号状态/额度问题；具体原文见「上次失败」悬停提示",
    upstream_unavailable: "上游自己说「暂时不可用」—— 不是这个号的问题，等一会儿再试；跟限流（你请求太多）是两件事",
    upstream_rate_limited: "上游限流，等恢复或换号",
    upstream_quota_exceeded: "这个号的上游生图额度用尽，会自动换号",
    upstream_banned: "账号被上游封禁/停用，需要换号",
    upstream_token_invalid: "Token 失效，需要重新登录",
  };
  function errorLabel(code) {
    if (!code) return "";
    return ERROR_LABELS[code] || code;
  }
  function errorHint(code) {
    return ERROR_HINTS[code] || "";
  }
  /**
   * 「上次失败」悬停的尾巴：上游原文 + 上游真实状态码。
   * 上游 200 + 一段文字时，只看到 502 会以为是上游网关挂了，所以把真实码也写出来。
   */
  function upstreamNote(account) {
    const parts = [];
    if (account.lastUpstreamStatus === 200) {
      parts.push("\n上游实际返回：200（流是好的，只是内容不是图）");
    } else if (account.lastUpstreamStatus) {
      parts.push("\n上游实际返回：" + account.lastUpstreamStatus);
    }
    if (account.lastErrorMessage) parts.push("\n上游原文：" + account.lastErrorMessage);
    return parts.join("");
  }
  function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return "";
    const min = Math.round(ms / 60000);
    if (min < 60) return `${min} 分钟`;
    const hours = Math.floor(min / 60);
    const rest = min % 60;
    if (hours < 24) return rest ? `${hours} 小时 ${rest} 分` : `${hours} 小时`;
    return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
  }
  /**
   * 限流备注：正在限流就说"限流多久了"，已经恢复就说"上一轮限了多久"。
   * 数据来自 pool-stats 的 limitedAt / lastLimitedAt / recoveredAt / limitedForMs。
   */
  function limitNoteText(account) {
    const span = formatDuration(account?.limitedForMs);
    // 倒推出来的开始时间不能装作是观测到的，前缀一个「约」。
    const approx = account?.limitedAtEstimated ? "约 " : "";
    if (account?.quotaStatus === "limited" && account?.limitedAt) {
      const reset = account.quotaResetAt ? formatTime(account.quotaResetAt, " · 预计 ") : "";
      return {
        text: `限流 ${approx}${span || "刚开始"}`,
        title: `${formatTime(account.limitedAt, `限流开始于${approx}`)}${reset}` +
          (account.limitedAtEstimated
            ? "（开始时间是从上游重置时间倒推的，不是观测值）" : ""),
      };
    }
    // 记这笔账之前就已经在限流的号：开始时间没有，别硬编一个。
    if (account?.quotaStatus === "limited") {
      const reset = formatTime(account?.quotaResetAt, "预计 ");
      return {
        text: reset ? `限流中 · ${reset}` : "限流中",
        title: "这一轮限流开始于记录功能上线之前，没有开始时间；下次进入限流会正常记录起止",
      };
    }
    if (account?.recoveredAt && account?.lastLimitedAt) {
      return {
        text: `已恢复 · 上轮限流 ${span || "—"}`,
        title: `${formatTime(account.lastLimitedAt, "上轮限流开始 ")} · ${formatTime(account.recoveredAt, "恢复于 ")}` +
          (account.limitCount ? ` · 累计 ${account.limitCount} 次` : ""),
      };
    }
    return null;
  }
  function quotaBadgeInfo(account) {
    const status = account.quotaStatus || (typeof account.imageQuota === "number"
      ? (account.imageQuota === 0 ? "limited" : "available")
      : (account.quotaError ? "error" : "unchecked"));
    if (status === "available") {
      return {
        cls: "good",
        pillText: "额度可用",
        statusLabel: "可用",
        quotaCell: String(account.imageQuota),
        title: "生图额度：" + account.imageQuota +
          (account.quotaCheckedAt ? "\n" + formatTime(account.quotaCheckedAt, "检测于 ") : ""),
      };
    }
    if (status === "limited") {
      return {
        cls: "bad",
        pillText: account.cooldownExpired ? "冷却到期" : "已限流",
        statusLabel: account.cooldownExpired ? "待复检" : "限流中",
        quotaCell: "0",
        title: (account.cooldownExpired
          ? "冷却时间已过，点「检测额度」可以复检一次\n"
          : "上游返回剩余额度为 0\n") +
          (account.quotaResetAt ? formatTime(account.quotaResetAt, "预计恢复 ") : "等上游重置额度"),
      };
    }
    if (status === "needs_renew") {
      return {
        cls: "warn",
        pillText: "需先续期",
        statusLabel: "需续期",
        quotaCell: typeof account.imageQuota === "number" ? String(account.imageQuota) : "—",
        title: "Token 已过期，需重新授权后再检测生图额度" +
          (typeof account.imageQuota === "number" ? "\n上次读到的生图额度：" + account.imageQuota : ""),
      };
    }
    if (status === "dead") {
      const why = account.deadReason === "auth" ? "重新登录连续失败（多半是 MFA 被拦）"
        : account.deadReason === "never" ? `导进来一次都没成功过，已经失败 ${account.failCalls || 0} 次`
        : account.deadReason === "stale" ? "连续 3 天没有成功过一次"
        : account.deadReason === "quota"
          ? `额度接口连续 ${account.quotaErrorStreak || 3} 次同一错误，重新登录也没恢复`
          : "已被标记为失效";
      const revive = account.deadReason === "quota"
        ? " · 点「刷新」可再试一次；巡检每 24 小时也会慢速重试"
        : account.deadReason === "auth"
          ? " · 人工「检测额度」通过即可复活"
          : " · 重新导入凭据可复活";
      return {
        cls: "bad",
        pillText: account.deadReason === "quota" ? "额度连续失败" : "已失效",
        statusLabel: account.deadReason === "quota" ? "额度连续失败" : "已失效",
        quotaCell: "失效",
        title: why + revive,
      };
    }
    if (status === "unavailable") {
      return {
        cls: "bad",
        pillText: "额度不可用",
        statusLabel: "不可用",
        quotaCell: "—",
        title: "缺失或异常 Token，请检测/刷新授权",
      };
    }
    if (status === "error") {
      return {
        cls: "warn",
        pillText: "额度查询失败",
        statusLabel: "查询失败",
        quotaCell: "失败",
        title: account.quotaError || "查询 ChatGPT Web 生图额度失败",
      };
    }
    return {
      cls: "neutral",
      pillText: "额度待检测",
      statusLabel: "待检测",
      quotaCell: "待检测",
      title: "尚未向 chatgpt.com 查询生图额度，点击检测/刷新获取真实额度",
    };
  }
  /**
   * Token 到底"确认"到什么程度 —— 这里只认上游的真实反馈，不拿本地解码当结论。
   *
   * 本地能做的只有解码 JWT 看 exp，那只说明"时间上没过期"，不代表 OpenAI 接受它。
   * 真正的证据只有两种：
   *   1. 额度检测真的读回了数字（读 chatgpt.com 额度必须带 Token 认证）；
   *   2. 这个号真的成功出过图。
   * 两种证据都要晚于最近一次换 Token（重新登录会刷新 updatedAt），否则说明
   * 证据是上一个 Token 的，新的还没验证过。
   */
  /**
   * 分级徽章。三种状态要分清：
   * - 手工设的（`account.tier`）→ 一定进权重，用主色；
   * - 自动推断且已进权重（`effectiveTier`）→ 主色；
   * - 自动推断但没进权重（只有 `autoTier`）→ 灰色 + 「仅展示」，否则用户会以为
   *   面板上看到的 S 已经在影响选号。
   */
  function tierPill(account) {
    const manual = account.tier || "";
    const auto = account.autoTier || "";
    const tier = manual || auto;
    if (!tier) return null;
    const effective = account.effectiveTier === tier;
    const pill = el("span", "pill " + (effective ? "plan" : "neutral"), tier + " 级");
    pill.title = manual
      ? `手工设为 ${tier} 级${effective ? "，已进权重" : ""}`
      : `自动推断为 ${tier} 级${effective
        ? "，已进权重"
        : "，仅展示 —— 打开设置页「自动分级进权重」后才会影响选号"}`;
    return pill;
  }

  function tokenBadge(account) {
    if (!account.hasAccess || account.tokenState === "missing")
      return { cls: "bad", text: "无可用 Token", confirmed: false, title: "号池里没有这个账号的 access_token，需要重新导入或重新登录" };
    if (account.tokenState === "invalid")
      return { cls: "bad", text: "Token 格式异常", confirmed: false, title: "本地解析不出这个 JWT 的结构，需要重新登录" };
    if (account.tokenState === "expired")
      return { cls: "warn", text: "Token 已过期", confirmed: false, title: "本地 JWT 的 exp 已经过了；下次派活会先自动重新登录换新 Token" };
    if (account.tokenState === "not_yet_valid")
      return { cls: "warn", text: "Token 尚未生效", confirmed: false, title: "JWT 的 nbf 还没到，稍等再试" };

    const quotaMs = account.quotaError ? 0 : (Date.parse(account.quotaCheckedAt || "") || 0);
    const successMs = Date.parse(account.lastSuccessAt || "") || 0;
    const evidenceMs = Math.max(quotaMs, successMs);
    const issuedMs = Date.parse(account.updatedAt || "") || 0;
    // 换 Token 和检测之间可能差几秒，留一分钟容差。
    const confirmed = evidenceMs > 0 && evidenceMs >= issuedMs - 60000;
    if (confirmed) {
      const when = successMs >= quotaMs
        ? formatTime(account.lastSuccessAt, "出图成功于 ")
        : formatTime(account.quotaCheckedAt, "额度检测通过于 ");
      return {
        cls: "good",
        text: "Token 已确认",
        confirmed: true,
        title: "上游真实接受过这个 Token（" + when + "），不是只解码了本地 JWT。额度够不够看额度列。",
      };
    }
    const issued = issuedMs ? "这个 Token 是 " + formatTime(account.updatedAt, "") + " 换的，" : "";
    return {
      cls: "warn",
      text: "Token 未确认",
      confirmed: false,
      title: issued + "还没被上游接受过：本地只能解出它的过期时间，不代表 OpenAI 认。" +
        "点「刷新授权」会真的请求一次上游，通过后这里会变成「Token 已确认」。",
    };
  }

  // ---------- 分组 / 排序 ----------
  const POOL_GROUPS = [
    { key: "available", title: "可用", note: "有剩余生图额度" },
    { key: "limited", title: "限流中", note: "额度为 0，等上游重置" },
    { key: "unchecked", title: "待检测", note: "还没查过额度" },
    { key: "error", title: "额度查询失败", note: "多半是代理或网络不通；连续两次授权失败会自动进「已失效」" },
    { key: "renew", title: "需续期 / 无 Token", note: "Token 过期或缺失" },
    { key: "dead", title: "已失效", note: "不再派活；确认不要了可以整组删掉" },
  ];
  const GROUP_LABELS = { normal: "普通号", burner: "一次性号" };
  const POOL_TYPE_GROUPS = [
    { key: "type:normal", type: "normal", title: "普通号", note: "正规邮箱 / 已完成邮箱验证；不参与失败兜底，批量删除默认跳过" },
    { key: "type:burner", type: "burner", title: "一次性号", note: "批量导入的消耗号" },
  ];
  function accountGroupOf(account) {
    return account?.group === "normal" ? "normal" : "burner";
  }
  function poolGroupKey(account) {
    const status = account.quotaStatus;
    if (status === "dead") return "dead";
    if (status === "available") return "available";
    if (status === "limited") return "limited";
    if (status === "error") return "error";
    if (status === "unchecked") return "unchecked";
    return "renew";
  }
  function rowGroupKey(account) {
    return listState.group === "type" ? "type:" + accountGroupOf(account) : poolGroupKey(account);
  }
  function quotaNum(account) {
    return typeof account.imageQuota === "number" ? account.imageQuota : -1;
  }
  const STATUS_RANK = {
    available: 0, limited: 1, unchecked: 2, error: 3, needs_renew: 4, unavailable: 5, dead: 6,
  };
  const SORTS = {
    label: (a, b) => String(a.slotLabel || "").localeCompare(String(b.slotLabel || "")),
    plan: (a, b) => String(a.planType || "").localeCompare(String(b.planType || "")),
    status: (a, b) => (STATUS_RANK[a.quotaStatus] ?? 9) - (STATUS_RANK[b.quotaStatus] ?? 9),
    quota: (a, b) => quotaNum(a) - quotaNum(b),
    calls: (a, b) => (a.successCalls || 0) - (b.successCalls || 0),
    checked: (a, b) => (Date.parse(a.quotaCheckedAt || "") || 0) - (Date.parse(b.quotaCheckedAt || "") || 0),
    recent: (a, b) => (Date.parse(a.lastSuccessAt || "") || 0) - (Date.parse(b.lastSuccessAt || "") || 0),
    fails: (a, b) => (a.failCalls || 0) - (b.failCalls || 0),
  };
  // 下拉里的「快捷排序」和表头点击共用同一份 sort 状态。
  const SORT_PRESETS = {
    default: { key: "", dir: 1 },
    "quota-desc": { key: "quota", dir: -1 },
    "quota-asc": { key: "quota", dir: 1 },
    recent: { key: "recent", dir: -1 },
    fails: { key: "fails", dir: -1 },
    label: { key: "label", dir: 1 },
  };
  function presetOfSort(sort) {
    for (const [value, preset] of Object.entries(SORT_PRESETS)) {
      if (preset.key === sort.key && preset.dir === sort.dir) return value;
    }
    return "";
  }
  function sortedForStats(accounts) {
    const cmp = SORTS[listState.sort.key];
    if (!cmp) return accounts;
    return accounts.slice().sort((a, b) => cmp(a, b) * listState.sort.dir);
  }
  function visibleAccounts(accounts) {
    const q = listState.query.trim().toLowerCase();
    const typed = listState.type
      ? accounts.filter((a) => accountGroupOf(a) === listState.type)
      : accounts;
    const rows = q
      ? typed.filter((a) =>
        String(a.slotLabel || "").toLowerCase().includes(q) ||
        String(a.slotTag || "").toLowerCase().includes(q))
      : typed.slice();
    return sortedForStats(rows);
  }
  function markSortHeaders() {
    for (const button of document.querySelectorAll(".sort-th")) {
      const on = button.dataset.sort === listState.sort.key;
      button.classList.toggle("sorted", on);
      button.classList.toggle("desc", on && listState.sort.dir < 0);
      button.setAttribute("aria-pressed", on ? "true" : "false");
    }
  }

  // ---------- 数据 ----------
  function accountsOf() {
    return Array.isArray(snapshot?.accounts) ? snapshot.accounts : [];
  }
  async function refreshData({ quiet = false } = {}) {
    try {
      snapshot = await api("stats");
      renderAll();
    } catch (err) {
      if (!quiet) notice(err.message, true);
      if (!snapshot) {
        $("statsRows").replaceChildren(errorRow(err.message));
        $("overviewMeta").textContent = "无法读取号池：" + err.message;
      }
    }
  }

  // ---------- 渲染 ----------
  function renderAll() {
    const accounts = accountsOf();
    $("poolCount").textContent = String(accounts.length);
    renderGroupChips();
    renderMeta(accounts);
    renderEmptyState(accounts);
    renderCards();
    renderComposition();
    renderRecoverable();
    renderHint();
    renderHistory(snapshot);
    renderFailBreakdown(snapshot);
    renderDeadGroups();
    syncSelection();
    renderTable();
    renderBatchBar();
    // 设置页是独立 tab，但它的值跟统计同一条数据流下发（/api/stats），
    // 所以这里顺手渲染，切过去就是对的，不用再等一次请求。
    adoptSettings();
    renderSettings();
    syncImportGroupDefault();
    // 运行日志页的账号列依赖 slotLabelMap()，快照到了要补画一次（见 renderLiveLabels）。
    if (activeTab === "runLogs") renderLiveLabels();
  }

  // 一个账号都没有时，六个统计数字全是 0，看起来像页面坏了。这里给一条明确的路：
  // 收起账号表 / 筛选 / 批量栏 / 构成条 / 失效分类，把「+ 导入账号」放大摆在中间。
  function renderEmptyState(accounts) {
    const empty = accounts.length === 0;
    $("poolEmpty")?.classList.toggle("hidden", !empty);
    for (const id of [
      "poolGroupChips", "poolFilterBar", "poolBatchBar", "poolList", "tableHint", "poolBatchHint",
      "compositionBar", "recoverableLine", "deadGroups", "poolListHead",
    ]) {
      $(id)?.classList.toggle("hidden", empty);
    }
  }

  // 保留天数 / 清理时段：优先用 /api/stats 下发的值，图片页的 /api/images
  // 也带同一份，谁先到用谁的。两处都写进 imageState，设置页与图片页共用。
  function adoptSettings() {
    if (snapshot?.imageRetention) imageState.retention = snapshot.imageRetention;
    if (snapshot?.imageCleanup) imageState.cleanup = snapshot.imageCleanup;
  }

  // 回复格式：值跟统计一起从 /api/stats 下发，不额外发请求。
  // 环境变量压着设置文件时下拉置灰 —— 让用户改一个改了不生效的东西最坑。
  function renderReplyMode() {
    const select = $("settingsReplyMode");
    const info = snapshot?.imageReply;
    if (!select || !info) return;
    select.value = info.mode;
    select.disabled = Boolean(info.locked);
    select.title = info.locked
      ? `环境变量 MAGPIE_GPTFREE_IMAGE_REPLY=${info.mode} 正在强制覆盖，改这里不生效`
      : "图片模型经 chat/completions 回复时的正文形态；复制出来的是这段正文文本";
    const hint = $("settingsReplyHint");
    if (hint) {
      hint.textContent = info.locked
        ? `环境变量 MAGPIE_GPTFREE_IMAGE_REPLY=${info.mode} 正在强制覆盖，这里改了不生效。`
        : {
          both: "正文里同时给内联图和一行裸地址：既能直接看图，复制出去也是一条可用链接。",
          url: "正文只给一行裸地址：适合把地址粘到别处，聊天框里不显示图。",
          markdown: "正文只给内联图：适合只想看图、不关心地址的场景。",
        }[info.mode] || "";
    }
  }

  function renderSettings() {
    renderReplyMode();
    renderImageCleanup();
    renderImageRetention();
    renderPolicy();
  }

  // 设置页三个分类一次只显示一组，避免一屏堆满选项。
  // 状态只放内存（沙箱页不允许浏览器本地存储），切换 tab 再回来仍停在上次看的那组。
  let settingsSection = "images";
  function setSettingsSection(name) {
    const next = ["images", "sweep", "policy"].includes(name) ? name : "images";
    settingsSection = next;
    document.querySelectorAll(".settings-nav-btn").forEach((button) => {
      const on = button.dataset.settingsSection === next;
      button.classList.toggle("is-on", on);
      button.setAttribute("aria-pressed", on ? "true" : "false");
    });
    document.querySelectorAll("[data-settings-panel]").forEach((panel) => {
      panel.classList.toggle("hidden", panel.dataset.settingsPanel !== next);
    });
  }

  // ---------- 调度策略 ----------
  // 策略决定权重怎么算。默认全部关闭，关着的时候选号和 0.10.x 逐位一致 ——
  // 所以这个面板上每一个勾都是「真的会改变流量分配」的开关，不能随便点。
  let policyState = null;

  async function loadPolicy() {
    try {
      policyState = await api("policy");
      renderPolicy();
    } catch (error) {
      $("policyStatus").textContent = error.message || "策略读取失败";
    }
  }

  function policyFeaturesChosen() {
    const host = $("policyTextFeatures");
    return [...host.querySelectorAll("input[type=checkbox]")]
      .filter((input) => input.checked)
      .map((input) => input.value);
  }

  function renderPolicy() {
    const host = $("policyTextFeatures");
    if (!host) return;
    if (!policyState) {
      host.replaceChildren(el("span", "empty", "正在读取策略…"));
      return;
    }
    const policy = policyState.policy || {};
    $("policyTierAuto").checked = policy.tierAutoWeight === true;
    $("policyEwma").checked = policy.ewmaWeightEnabled === true;
    $("policyLatency").checked = policy.latencyWeightEnabled === true;
    $("policyHang").checked = policy.hangWeightEnabled === true;
    const weights = policy.tierWeights || {};
    for (const tier of ["S", "A", "B", "C"]) {
      $(`policyWeight${tier}`).value = weights[tier] === undefined ? "" : String(weights[tier]);
    }
    const groupPolicy = policy.groupPolicy || {};
    $("policyNormalWeight").value = String(
      groupPolicy.normalWeightMul === undefined ? 1 : groupPolicy.normalWeightMul,
    );
    $("policyProtectFallback").checked = groupPolicy.protectNormalFromFallback !== false;
    $("policyProtectDelete").checked = groupPolicy.protectNormalFromBatchDelete !== false;
    $("policyRefreshOnImport").checked = policy.refreshOnImport !== false;
    $("policyDefaultImportGroup").value = ["auto", "normal", "burner"].includes(policy.defaultImportGroup)
      ? policy.defaultImportGroup : "auto";
    $("policyInflight").value = String(
      policy.perAccountImageInflight === undefined ? 1 : policy.perAccountImageInflight,
    );
    // 轮转策略：缺字段时按默认值显示，别让旧版设置文件把面板显示成空的。
    const rotation = policy.rotation || {};
    $("policyStrategy").value = rotation.strategy || "quotaFirst";
    $("policyRespectPreferred").checked = rotation.respectPreferredSlot !== false;
    renderSweep();

    host.replaceChildren();
    const observed = Array.isArray(policyState.observedFeatures) ? policyState.observedFeatures : [];
    const chosen = new Set(policy.textQuotaFeatures || []);
    if (!observed.length) {
      host.append(el("span", "empty", "还没观测到上游 feature —— 先去总览页点一次「全部刷新」"));
    } else {
      for (const name of observed) {
        const label = el("label");
        const input = document.createElement("input");
        input.type = "checkbox";
        input.value = name;
        input.checked = chosen.has(name);
        label.classList.toggle("is-on", input.checked);
        input.addEventListener("change", () => {
          label.classList.toggle("is-on", input.checked);
          renderPolicyHint();
        });
        label.append(input, el("span", "", name));
        host.append(label);
      }
    }
    renderPolicyHint();
    renderGroupWeightPreview();

    // 环境变量压着的时候整块置灰：改了不生效比不让改更糟。
    const locked = policyState.source === "env";
    for (const id of [
      "policyTierAuto", "policyEwma", "policyLatency", "policyHang", "policyInflight", "policySave",
      "policyNormalWeight", "policyProtectFallback", "policyProtectDelete", "policyRefreshOnImport",
      "policyDefaultImportGroup",
      "policySweepEnabled", "policySweepInterval", "policySweepLimit", "policySweepAuthLimit",
      "policySweepAuthMode", "policySweepAutoScale", "policySweepMaxLimit",
      "policySweepDeadRetryHours", "sweepSave", "sweepApplyRecommend",
    ]) {
      const node = $(id);
      if (node) node.disabled = locked;
    }
    if (locked) {
      $("policyStatus").textContent = "策略被环境变量锁定，面板上改不了";
      $("settingsStatus").textContent = "策略被环境变量锁定，面板上改不了";
    }
  }

  function renderSweep() {
    const sweep = policyState?.policy?.sweep || {};
    $("policySweepEnabled").checked = sweep.enabled !== false;
    $("policySweepInterval").value = String(sweep.intervalMinutes ?? 10);
    $("policySweepLimit").value = String(sweep.limit ?? 2);
    $("policySweepAuthLimit").value = String(sweep.authLimit ?? 2);
    $("policySweepAuthMode").value = sweep.authMode || "refresh";
    $("policySweepAutoScale").checked = sweep.autoScale !== false;
    $("policySweepMaxLimit").value = String(sweep.maxLimit ?? 12);
    $("policySweepDeadRetryHours").value = String(sweep.deadRetryHours ?? 24);
    renderSweepCoverage();
    renderSweepStatus();
  }

  function renderSweepCoverage() {
    const host = $("sweepCoverage");
    if (!host) return;
    const cov = policyState?.sweepStatus?.coverage;
    if (!cov) {
      host.textContent = "";
      host.classList.remove("warn-text");
      return;
    }
    if (!cov.eligible && !cov.authEligible) {
      host.textContent = "当前没有待检账号；额度快照都还新鲜。";
      host.classList.remove("warn-text");
      return;
    }
    const eta = cov.etaHours === null
      ? "—"
      : cov.etaHours < 1 ? "不到 1 小时" : `约 ${cov.etaHours} 小时`;
    host.textContent =
      `待检 ${cov.eligible} 个 · 每轮 ${cov.perRound} 个 · ${eta}轮完` +
      (cov.authEligible ? ` · 待续期 ${cov.authEligible} 个` : "") +
      ` · 推荐上限 ${cov.recommendedLimit}`;
    const tooSlow = cov.etaHours !== null && cov.staleAfterMinutes > 0 &&
      cov.etaHours > (cov.staleAfterMinutes / 60) * 1.5;
    host.classList.toggle("warn-text", tooSlow);
    host.title = `快照过期阈值 ${cov.staleAfterMinutes} 分钟；巡检间隔 ${cov.intervalMinutes} 分钟。` +
      (tooSlow ? "\n当前容量追不上过期速度：调大「上限」或缩短间隔，或点「应用推荐值」。" : "");
  }

  function renderSweepStatus() {
    const host = $("sweepStatus");
    if (!host) return;
    const status = policyState?.sweepStatus;
    const last = status?.last;
    if (!last) {
      host.textContent = status?.running ? "巡检进行中…" : "本次进程内尚未巡检";
      return;
    }
    if (last.error) {
      host.textContent = "最近一次失败：" + last.error;
      return;
    }
    const bits = [
      `最近一次 ${formatShortTime(last.at)}`,
      `查 ${last.checked ?? 0}`,
      `恢复 ${last.recovered ?? 0}`,
    ];
    if (last.reauthed) bits.push(`续期 ${last.reauthed}`);
    if (last.dead) bits.push(`判失效 ${last.dead}`);
    if (last.systemic) bits.push("上游系统性错误 · 本轮未计判死");
    host.textContent = bits.join(" · ");
  }

  async function runSweepNow() {
    await withOp("sweepRunNow", "巡检中…", async () => {
      try {
        const result = await api("sweep/run", { proxy: proxyValue() });
        await refreshData({ quiet: true });
        await loadPolicy();
        if (!result.picked) {
          notice("没有需要巡检的账号");
          return;
        }
        const bits = [`查 ${result.checked} 个`, `恢复 ${result.recovered}`];
        if (result.reauthed) bits.push(`续期 ${result.reauthed}`);
        if (result.dead) bits.push(`判失效 ${result.dead}`);
        notice(`巡检完成：${bits.join(" · ")}` +
          (result.systemic ? "（上游疑似系统性错误，本轮未计判死）" : ""));
      } catch (error) {
        notice(error.message, true);
      }
    });
  }

  function applySweepRecommend() {
    const cov = policyState?.sweepStatus?.coverage;
    if (!cov) return;
    $("policySweepAutoScale").checked = true;
    $("policySweepMaxLimit").value = String(Math.max(
      Number($("policySweepLimit").value) || 2,
      cov.recommendedLimit || 2,
    ));
    notice("已填入推荐上限，点「保存巡检设置」后生效");
  }

  // 分组权重占比预览：把「调倍率会影响多少流量」直接算给用户看，
  // 不用自己猜 0.5 或 2 意味着什么。
  function renderGroupWeightPreview() {
    const host = $("policyGroupHint");
    if (!host) return;
    if (!snapshot) { host.textContent = ""; return; }
    const gw = snapshot?.groupWeights;
    const normalStats = groupStatsOf("normal");
    const burnerStats = groupStatsOf("burner");
    const normalCount = Number(normalStats.total ?? 0);
    const burnerCount = Number(burnerStats.total ?? 0);
    if (!normalCount && !burnerCount) { host.textContent = "当前号池还没有账号。"; return; }
    if (!gw) { host.textContent = ""; return; }
    const currentRaw = Number(policyState?.policy?.groupPolicy?.normalWeightMul ?? 1);
    const currentMul = Number.isFinite(currentRaw) && currentRaw > 0 ? currentRaw : 1;
    const inputRaw = Number($("policyNormalWeight")?.value);
    const nextMul = Number.isFinite(inputRaw) && inputRaw > 0
      ? Math.max(0.05, Math.min(5, inputRaw)) : currentMul;
    // effectiveWeight 已含当前倍率：先除掉得到基准权重，再乘面板上的新倍率。
    const normalBase = Number(gw.normal || 0) / currentMul;
    const burnerWeight = Number(gw.burner || 0);
    const nowTotal = normalBase * currentMul + burnerWeight;
    const nextTotal = normalBase * nextMul + burnerWeight;
    const shareNow = nowTotal > 0 ? Math.round((normalBase * currentMul / nowTotal) * 100) : 0;
    const shareNext = nextTotal > 0 ? Math.round((normalBase * nextMul / nextTotal) * 100) : 0;
    const delta = nextMul !== currentMul ? ` → 按新倍率约 ${shareNext}%` : "";
    host.textContent =
      `当前池：普通号 ${normalCount} 个（可用 ${Number(normalStats.active ?? 0)} · 额度 ${Number(normalStats.totalQuota ?? 0)}）· ` +
      `一次性号 ${burnerCount} 个（可用 ${Number(burnerStats.active ?? 0)} · 额度 ${Number(burnerStats.totalQuota ?? 0)}）；` +
      `按可用权重算，普通号当前占 ${shareNow}%${delta}。` +
      (normalCount === 0 ? " 还没有普通号：先在总览顶部或导入时标注，倍率才会生效。" : "");
  }

  function renderPolicyHint() {
    const chosen = policyFeaturesChosen();
    const hint = $("policyTextHint");
    if (!hint) return;
    hint.textContent = chosen.length
      ? `文本链路会按「${chosen.join(" / ")}」的剩余次数加权。这几个 feature 里哪个真的对应普通对话，得你自己确认 —— 配错会把请求送进「这项还剩很多、但对话其实打不动」的号。`
      : "没选 feature 时文本链路是等权轮转（和 0.10.x 一样）。上游目前返回的是 reason / deep_research / file_upload / paste_text_to_file / image_gen，没有 text_gen。";
  }

  async function savePolicy() {
    if (!policyState) return;
    const tierWeights = {};
    for (const tier of ["S", "A", "B", "C"]) {
      const value = Number($(`policyWeight${tier}`).value);
      if (Number.isFinite(value) && value > 0) tierWeights[tier] = value;
    }
    const body = {
      tierAutoWeight: $("policyTierAuto").checked,
      ewmaWeightEnabled: $("policyEwma").checked,
      latencyWeightEnabled: $("policyLatency").checked,
      hangWeightEnabled: $("policyHang").checked,
      textQuotaFeatures: policyFeaturesChosen(),
      ...(Object.keys(tierWeights).length ? { tierWeights } : {}),
    };
    const inflight = Number($("policyInflight").value);
    if (Number.isFinite(inflight)) body.perAccountImageInflight = Math.max(0, Math.min(8, Math.round(inflight)));
    const normalWeight = Number($("policyNormalWeight").value);
    body.groupPolicy = {
      ...(Number.isFinite(normalWeight) && normalWeight > 0
        ? { normalWeightMul: Math.max(0.05, Math.min(5, normalWeight)) }
        : {}),
      protectNormalFromFallback: $("policyProtectFallback").checked,
      protectNormalFromBatchDelete: $("policyProtectDelete").checked,
    };
    body.refreshOnImport = $("policyRefreshOnImport").checked;
    const defaultGroup = $("policyDefaultImportGroup").value;
    body.defaultImportGroup = ["auto", "normal", "burner"].includes(defaultGroup) ? defaultGroup : "auto";
    // 策略决定谁领跑；巡检决定多久问一次额度。两者都在 /api/policy 里落盘。
    body.rotation = {
      strategy: $("policyStrategy").value,
      respectPreferredSlot: $("policyRespectPreferred").checked,
    };
    const sweepInterval = Number($("policySweepInterval").value);
    const sweepLimit = Number($("policySweepLimit").value);
    const sweepAuthLimit = Number($("policySweepAuthLimit").value);
    const sweepMaxLimit = Number($("policySweepMaxLimit").value);
    const sweepDeadRetry = Number($("policySweepDeadRetryHours").value);
    body.sweep = {
      enabled: $("policySweepEnabled").checked,
      authMode: $("policySweepAuthMode").value,
      autoScale: $("policySweepAutoScale").checked,
      ...(Number.isFinite(sweepInterval)
        ? { intervalMinutes: Math.max(1, Math.min(1440, Math.round(sweepInterval))) }
        : {}),
      ...(Number.isFinite(sweepLimit)
        ? { limit: Math.max(1, Math.min(50, Math.round(sweepLimit))) }
        : {}),
      ...(Number.isFinite(sweepAuthLimit)
        ? { authLimit: Math.max(0, Math.min(10, Math.round(sweepAuthLimit))) }
        : {}),
      ...(Number.isFinite(sweepMaxLimit)
        ? { maxLimit: Math.max(1, Math.min(30, Math.round(sweepMaxLimit))) }
        : {}),
      ...(Number.isFinite(sweepDeadRetry)
        ? { deadRetryHours: Math.max(0, Math.min(720, Math.round(sweepDeadRetry))) }
        : {}),
    };
    try {
      const result = await api("policy", body);
      policyState = { ...policyState, policy: result.policy };
      renderPolicy();
      // 保存按钮分属「定时巡检」「调度与分组」两组，反馈统一写到页头状态位，
      // 避免在另一组里点了保存却看不到任何回应。
      $("settingsStatus").textContent = "已保存，下一次请求生效";
      $("policyStatus").textContent = "已保存，下一次请求生效";
      await refreshData({ quiet: true });
      // 覆盖率随策略变化（每轮数量 / 上限），保存后重新读一次。
      await loadPolicy();
    } catch (error) {
      const message = error.message || "保存失败";
      $("settingsStatus").textContent = "保存失败：" + message;
      $("policyStatus").textContent = message;
    }
  }

  /** 批量设分级：`auto` 传 null，后端据此把 tierSource 清掉。 */
  async function setBatchTier(tier) {
    const ids = [...selectedIds];
    if (!ids.length) {
      $("poolBatchStatus").textContent = "先勾选账号再设分级";
      return;
    }
    try {
      const result = await api("accounts/policy", { ids, tier: tier === "auto" ? null : tier });
      $("poolBatchStatus").textContent = tier === "auto"
        ? `已把 ${result.updated} 个号改回自动分级`
        : `已把 ${result.updated} 个号设为 ${tier} 级`;
      await refreshData({ quiet: true });
    } catch (error) {
      $("poolBatchStatus").textContent = error.message || "设置失败";
    }
  }

  /** 批量设分组：normal（普通号）/ burner（一次性号）。 */
  async function setBatchGroup(group) {
    const ids = [...selectedIds];
    if (!ids.length) {
      $("poolBatchStatus").textContent = "先勾选账号再设类型";
      return;
    }
    try {
      const result = await api("accounts/group", { ids, group });
      $("poolBatchStatus").textContent = `已把 ${result.updated} 个号设为${group === "normal" ? "普通号" : "一次性号"}`;
      await refreshData({ quiet: true });
    } catch (error) {
      $("poolBatchStatus").textContent = error.message || "设置失败";
    }
  }

  // ---------- 分组视图（总览顶部切换 + 账号列表类型筛选共用 listState.type） ----------
  // 同一份状态驱动两处：顶部 chip 点一下，卡片 / 构成条 / 可恢复资源 / 账号列表一起切。
  const EMPTY_GROUP_STATS = () => ({
    total: 0, active: 0, limited: 0, unchecked: 0, errored: 0, needsRenew: 0,
    checked: 0, dead: 0, totalQuota: 0, totalSuccess: 0, totalFail: 0, deadBreakdown: {},
  });
  function groupStatsOf(type) {
    const qs = snapshot?.quotaStats || {};
    if (!type) return qs;
    const g = snapshot?.groups?.[type];
    if (g) return g;
    // 旧服务端没下发 groups 时兜底：按账号列表现算，至少不显示全局数字。
    const fallback = EMPTY_GROUP_STATS();
    for (const a of accountsOf()) {
      if (accountGroupOf(a) !== type) continue;
      fallback.total++;
      if (a.quotaStatus === "dead") fallback.dead++;
      else if (a.quotaStatus === "available") {
        fallback.active++;
        fallback.totalQuota += Math.max(0, quotaNum(a));
      } else if (a.quotaStatus === "limited") fallback.limited++;
      else if (a.quotaStatus === "unchecked") fallback.unchecked++;
      else if (a.quotaStatus === "error") fallback.errored++;
      else fallback.needsRenew++;
      if (typeof a.imageQuota === "number") fallback.checked++;
      fallback.totalSuccess += Number(a.successCalls || 0);
      fallback.totalFail += Number(a.failCalls || 0);
    }
    return fallback;
  }
  function setTypeFilter(type) {
    listState.type = type === "normal" || type === "burner" ? type : "";
    const select = $("poolTypeFilter");
    if (select) select.value = listState.type;
    renderGroupChips();
    renderMeta(accountsOf());
    renderCards();
    renderComposition();
    renderRecoverable();
    renderHint();
    renderDeadGroups();
    renderTable();
    renderBatchBar();
  }
  function renderGroupChips() {
    const host = $("poolGroupChips");
    if (!host) return;
    const accounts = accountsOf();
    const qs = snapshot?.quotaStats || {};
    const normal = groupStatsOf("normal");
    const burner = groupStatsOf("burner");
    const chips = [
      { type: "", label: "全部", stats: qs, total: Number(qs.total ?? accounts.length ?? 0) },
      { type: "normal", label: "普通号", stats: normal, total: Number(normal.total ?? 0) },
      { type: "burner", label: "一次性号", stats: burner, total: Number(burner.total ?? 0) },
    ];
    host.replaceChildren();
    for (const chip of chips) {
      const btn = el("button", "group-chip");
      btn.type = "button";
      btn.dataset.type = chip.type;
      btn.setAttribute("aria-pressed", listState.type === chip.type ? "true" : "false");
      btn.title = chip.type === "normal"
        ? "普通号：正规邮箱/已完成邮箱验证；不参与失败兜底，批量删除默认跳过。点击只看这一组"
        : chip.type === "burner"
          ? "一次性号：批量导入的消耗号。点击只看这一组"
          : "查看全部账号（清除分组筛选）";
      btn.append(el("span", "", chip.label), el("b", "", String(chip.total)));
      const sub = chip.total > 0
        ? `可用 ${Number(chip.stats.active ?? 0)} · 额度 ${Number(chip.stats.totalQuota ?? 0)}`
        : (chip.type === "normal" ? "还没有标成普通号的账号" : chip.type === "burner" ? "没有一次性号" : "");
      if (sub) btn.append(el("span", "group-chip-sub", sub));
      btn.addEventListener("click", () => {
        setTypeFilter(chip.type && listState.type === chip.type ? "" : chip.type);
      });
      host.append(btn);
    }
    // 账号列表的类型下拉同步数量与当前选中值。
    const select = $("poolTypeFilter");
    if (select && select.options.length >= 3) {
      select.options[0].textContent = `全部类型 (${accounts.length})`;
      select.options[1].textContent = `普通号 (${normal.total ?? 0})`;
      select.options[2].textContent = `一次性号 (${burner.total ?? 0})`;
      select.value = listState.type;
    }
  }

  function renderMeta(accounts) {
    const qs = groupStatsOf(listState.type);
    const confirmed = accounts.filter((a) => tokenBadge(a).confirmed).length;
    if (!accounts.length) {
      // 下面紧跟着就是「号池里还没有账号」的空态卡，这里只报事实，不再重复引导语。
      $("overviewMeta").textContent = "号池暂无账号";
      return;
    }
    const scope = listState.type
      ? `${GROUP_LABELS[listState.type]} ${Number(qs.total ?? 0)} 个（共 ${accounts.length} 个账号）`
      : `共 ${accounts.length} 个账号`;
    const parts = [
      scope,
      `Token 已确认 ${confirmed}`,
      `可用 ${Number(qs.active ?? 0)}`,
      `限流 ${Number(qs.limited ?? 0)}`,
      `待检测 ${Number(qs.unchecked ?? 0)}`,
    ];
    if (Number(qs.errored ?? 0) > 0) parts.push(`查询失败 ${qs.errored}`);
    if (Number(qs.needsRenew ?? 0) > 0) parts.push(`需续期 ${qs.needsRenew}`);
    $("overviewMeta").textContent = parts.join(" · ");
  }

  function renderCards() {
    const qs = groupStatsOf(listState.type);
    const totalAccounts = Number(qs.total ?? 0);
    const activeAccounts = Number(qs.active ?? 0);
    const limitedAccounts = Number(qs.limited ?? 0);
    const uncheckedAccounts = Number(qs.unchecked ?? 0);
    const erroredAccounts = Number(qs.errored ?? 0);
    const totalQuota = Number(qs.totalQuota ?? 0);
    $("statTotalAccounts").textContent = String(totalAccounts);
    $("statActiveAccounts").textContent = String(activeAccounts);
    $("statLimitedAccounts").textContent = String(limitedAccounts);
    $("statTotalQuota").textContent = (totalAccounts && qs.checked === 0 && totalQuota === 0)
      ? (erroredAccounts > 0 ? "—" : "待检测")
      : String(totalQuota);
    $("statTotalSuccess").textContent = String(Number(qs.totalSuccess ?? 0));
    $("statTotalFail").textContent = String(Number(qs.totalFail ?? 0));
    $("statQuotaNote").textContent = uncheckedAccounts > 0
      ? `尚有 ${uncheckedAccounts} 个账号未检测额度`
      : erroredAccounts > 0
        ? `其中 ${erroredAccounts} 个账号额度查询失败`
        : "从上游状态接口读取";
  }

  /**
   * 账号构成分段条：把「可用 / 限流 / 待检测 / 待处理 / 失效」放进同一条横条，
   * 比六个孤立数字更容易看出池子的健康结构。
   */
  function renderComposition() {
    const host = $("compositionBar");
    if (!host) return;
    host.replaceChildren();
    const qs = groupStatsOf(listState.type);
    const total = Number(qs.total ?? 0);
    if (!total) {
      host.classList.add("hidden");
      return;
    }
    host.classList.remove("hidden");
    const pending = Number(qs.needsRenew ?? 0) + Number(qs.errored ?? 0);
    const segments = [
      { key: "available", label: "可用", n: Number(qs.active ?? 0) },
      { key: "limited", label: "限流", n: Number(qs.limited ?? 0) },
      { key: "unchecked", label: "待检测", n: Number(qs.unchecked ?? 0) },
      { key: "renew", label: "待处理", n: pending },
      { key: "dead", label: "失效", n: Number(qs.dead ?? 0) },
    ].filter((item) => item.n > 0);

    const bar = el("div", "composition-bar");
    for (const item of segments) {
      const seg = el("div", "composition-seg " + item.key);
      seg.style.flexGrow = String(item.n);
      seg.title = `${item.label} ${item.n} 个 · ${Math.round((item.n / total) * 100)}%`;
      bar.append(seg);
    }
    const legend = el("div", "composition-legend");
    for (const item of segments) {
      const wrap = el("span", "composition-item");
      wrap.title = `${item.label} ${item.n} 个`;
      wrap.append(
        el("i", "composition-dot " + item.key),
        el("span", "", item.label),
        el("b", "", String(item.n)),
      );
      legend.append(wrap);
    }
    host.append(bar, legend);
  }

  /**
   * 可恢复资源：把「还能救回来多少号」直接摆出来。
   * 这是号池复用率最直观的一个数字，也是巡检/慢速复活在做的事。
   */
  function renderRecoverable() {
    const host = $("recoverableLine");
    if (!host) return;
    const qs = groupStatsOf(listState.type);
    const limited = Number(qs.limited ?? 0);
    const renew = Number(qs.needsRenew ?? 0);
    const deadQuota = listState.type
      ? Number(snapshot?.groups?.[listState.type]?.deadBreakdown?.quota ?? 0)
      : Number(snapshot?.deadBreakdown?.quota ?? 0);
    const total = limited + renew + deadQuota;
    if (!accountsOf().length || (listState.type && !Number(qs.total ?? 0))) {
      host.textContent = "";
      return;
    }
    if (!total) {
      host.textContent = "可恢复资源：当前没有待恢复的账号";
      host.title = "额度待重置 / 授权待续期 / 判死待复活 都为 0";
      return;
    }
    host.textContent =
      `可恢复资源 ${total} 个：额度待重置 ${limited} · 授权待续期 ${renew} · 判死待复活 ${deadQuota}`;
    host.title = "额度待重置：等上游额度重置后会被巡检捞回；" +
      "授权待续期：本地 Token 过期，有 refresh_token 的会被巡检自动续期；" +
      "判死待复活：额度连续失败，24 小时后巡检慢速重试。";
  }

  function renderHint() {
    const qs = groupStatsOf(listState.type);
    const accounts = accountsOf();
    const hint = $("statsHint");
    const totalAccounts = Number(qs.total ?? 0);
    const activeAccounts = Number(qs.active ?? 0);
    const limitedAccounts = Number(qs.limited ?? 0);
    const uncheckedAccounts = Number(qs.unchecked ?? 0);
    const erroredAccounts = Number(qs.errored ?? 0);
    if (!accounts.length || !totalAccounts) {
      hint.classList.add("hidden");
      hint.textContent = "";
    } else if (erroredAccounts > 0 && activeAccounts === 0) {
      hint.classList.remove("hidden");
      hint.textContent = "部分或全部账号查询生图额度失败：登录走 auth.openai.com，而生图额度查询需访问 chatgpt.com。请确认本机 HTTP(S) 代理可访问 chatgpt.com 后点「刷新全部额度」。";
    } else if (uncheckedAccounts > 0) {
      hint.classList.remove("hidden");
      hint.textContent = `当前有 ${uncheckedAccounts} 个账号尚未获取 chatgpt.com 生图额度，可点「刷新全部额度」实时检测（不会伪造或估算数值）。`;
    } else if (totalAccounts > 0 && limitedAccounts === totalAccounts) {
      hint.classList.remove("hidden");
      hint.textContent = "上游返回所有账号当前生图剩余额度均为 0（已限流）。请等待官方配额恢复或补充新账号。";
    } else {
      hint.classList.add("hidden");
      hint.textContent = "";
    }
  }

  // ---------- 调用趋势：按日 / 周 / 月 / 年 ----------
  // 柱子高度算的是「生图 + 文本」的总流量，柱顶把成功/失败两个数字标出来，
  // tooltip 里再把两类拆开 —— 只看一根柱的话，文本全成功、生图全失败的日子会显得一切正常。
  // 账本按天记，聚合在前端做：换粒度不用重算，也不用改存储。
  const HISTORY_VIEWS = {
    day: { label: "按日", window: 14, unit: "天" },
    week: { label: "按周", window: 12, unit: "周" },
    month: { label: "按月", window: 12, unit: "个月" },
    // 账本只留 400 天，所以「按年」最多给两年，多画的空柱子是骗人的。
    year: { label: "按年", window: 2, unit: "年" },
  };
  const ymd = (d) => [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-");
  function periodKeyOf(dateStr, period) {
    if (period === "year") return dateStr.slice(0, 4);
    if (period === "month") return dateStr.slice(0, 7);
    if (period !== "week") return dateStr;
    // 周一算一周的开始，和国内习惯一致。
    const d = new Date(dateStr + "T00:00:00");
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return ymd(d);
  }
  function historyBuckets(days, period) {
    const view = HISTORY_VIEWS[period] || HISTORY_VIEWS.day;
    const now = new Date();
    const keys = [];
    for (let i = view.window - 1; i >= 0; i--) {
      let d = new Date(now);
      if (period === "day") d.setDate(d.getDate() - i);
      else if (period === "week") d.setDate(d.getDate() - ((d.getDay() + 6) % 7) - i * 7);
      else if (period === "month") d = new Date(d.getFullYear(), d.getMonth() - i, 1);
      else d = new Date(d.getFullYear() - i, 0, 1);
      keys.push(ymd(d).slice(0, period === "year" ? 4 : period === "month" ? 7 : 10));
    }
    const map = new Map(keys.map((k) => [k, { key: k, success: 0, fail: 0, textSuccess: 0, textFail: 0 }]));
    for (const day of days) {
      const bucket = map.get(periodKeyOf(day.date, period));
      if (!bucket) continue;   // 超出当前窗口的老账，不画
      bucket.success += day.success || 0;
      bucket.fail += day.fail || 0;
      bucket.textSuccess += day.textSuccess || 0;
      bucket.textFail += day.textFail || 0;
    }
    return { view, buckets: [...map.values()] };
  }
  function bucketLabel(key, period) {
    if (period === "year") return key;
    if (period === "month") return key.slice(5) + "月";
    return key.slice(5);   // MM-DD
  }
  function bucketTitle(key, period) {
    if (period === "year") return key + " 年";
    if (period === "month") return key;
    if (period === "week") return key + " 那一周";
    return key;
  }

  function renderHistory(data) {
    const host = $("historyChart");
    const range = $("insightRange");
    const days = Array.isArray(data?.history) ? data.history : [];
    const okOf = (d) => (d.success || 0) + (d.textSuccess || 0);
    const badOf = (d) => (d.fail || 0) + (d.textFail || 0);
    host.replaceChildren();
    if (!days.length) {
      host.append(el("div", "insight-empty", "还没有调用记录"));
      range.textContent = "";
      return;
    }
    const { view, buckets } = historyBuckets(days, historyPeriod);
    // 单柱堆叠：柱高按「成功 + 失败」总量算，柱内两段按各自占比分配。
    // 这样一眼能看出这段时间的总流量，也能看出失败占了多少。
    const max = Math.max(1, ...buckets.map((d) => okOf(d) + badOf(d)));
    for (const bucket of buckets) {
      const wrap = el("div", "history-day");
      const bars = el("div", "history-bars");
      const okCount = okOf(bucket);
      const badCount = badOf(bucket);
      const total = okCount + badCount;
      if (total > 0) {
        const values = el("div", "history-total");
        values.append(el("b", "", formatCount(total)));
        values.title = `${bucketTitle(bucket.key, historyPeriod)} 共 ${total} 次 · 成功 ${okCount} · 失败 ${badCount}`;
        bars.append(values);
      }
      const stack = el("div", "history-stack" + (total > 0 ? "" : " is-empty"));
      stack.style.height = total > 0 ? Math.max(2, Math.round((total / max) * 100)) + "%" : "2px";
      if (okCount > 0) {
        const seg = el("div", "history-seg ok");
        seg.style.flexGrow = String(okCount);
        seg.title = `${bucketTitle(bucket.key, historyPeriod)} 成功 ${okCount} 次（生图 ${bucket.success} · 文本 ${bucket.textSuccess}）`;
        stack.append(seg);
      }
      if (badCount > 0) {
        const seg = el("div", "history-seg fail");
        seg.style.flexGrow = String(badCount);
        seg.title = `${bucketTitle(bucket.key, historyPeriod)} 失败 ${badCount} 次（生图 ${bucket.fail} · 文本 ${bucket.textFail}）`;
        stack.append(seg);
      }
      bars.append(stack);
      wrap.append(bars, el("span", "", bucketLabel(bucket.key, historyPeriod)));
      host.append(wrap);
    }
    const sum = buckets.reduce((acc, b) => {
      acc.ok += okOf(b); acc.bad += badOf(b);
      acc.textOk += b.textSuccess; acc.textBad += b.textFail;
      return acc;
    }, { ok: 0, bad: 0, textOk: 0, textBad: 0 });
    const today = data?.today || {};
    range.textContent =
      `近 ${view.window} ${view.unit} 生图 ${sum.ok - sum.textOk} 成 / ${sum.bad - sum.textBad} 败` +
      ` · 文本 ${sum.textOk} 成 / ${sum.textBad} 败` +
      ` · 今天 ${today.success || 0} / ${today.fail || 0}`;
    range.title = `按${view.label.slice(1)}汇总；今天：生图 ${today.success || 0} 成 / ${today.fail || 0} 败，文本 ${today.textSuccess || 0} 成 / ${today.textFail || 0} 败`;
    host.setAttribute("aria-label", `调用趋势（${view.label}）：近 ${view.window} ${view.unit}`);
  }

  // 失败原因是环形图：SVG 用 createElementNS 画，和整页「只用 textContent 拼 DOM」的约定一致。
  const SVG_NS = "http://www.w3.org/2000/svg";
  function svgEl(tag, attrs = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    return node;
  }

  function renderFailBreakdown(data) {
    const host = $("failBreakdown");
    const totalLabel = $("insightFailTotal");
    host.replaceChildren();
    const all = Object.entries(data?.failBreakdown || {})
      .map(([code, n]) => [code, Number(n)])
      .filter(([, n]) => n > 0)
      .sort((a, b) => b[1] - a[1]);
    const sum = all.reduce((acc, [, n]) => acc + n, 0);
    totalLabel.textContent = sum ? `近 7 天 ${sum} 次` : "";
    if (!all.length) {
      host.append(el("div", "insight-empty", "近 7 天没有失败记录"));
      return;
    }
    // 前 5 类单独成扇区，其余合并成「其他」—— 扇区太多会变成一圈碎色块。
    const top = all.slice(0, 5);
    const rest = all.slice(5);
    const entries = rest.length
      ? [...top, ["__other__", rest.reduce((acc, [, n]) => acc + n, 0)]]
      : top;
    const shown = entries.reduce((acc, [, n]) => acc + n, 0);

    const wrap = el("div", "donut-wrap");
    const svg = svgEl("svg", {
      viewBox: "0 0 168 168",
      class: "donut-svg",
      role: "img",
      "aria-label": `近 7 天失败 ${sum} 次：` + entries.map(([code, n]) =>
        `${code === "__other__" ? "其他" : errorLabel(code)} ${Math.round((n / sum) * 100)}%`).join("、"),
    });
    const r = 60;
    const circumference = 2 * Math.PI * r;
    let offset = 0;
    entries.forEach(([code, n], index) => {
      const length = (n / sum) * circumference;
      const seg = svgEl("circle", {
        cx: 84, cy: 84, r,
        fill: "none",
        "stroke-width": 20,
        "stroke-linecap": "butt",
        "stroke-dasharray": `${length} ${circumference - length}`,
        "stroke-dashoffset": -offset,
        transform: "rotate(-90 84 84)",
        class: `donut-seg c${index}`,
      });
      seg.append(svgEl("title", {}));
      seg.lastChild.textContent = `${code === "__other__" ? "其他失败" : errorLabel(code)}：${n} 次（${Math.round((n / sum) * 100)}%）` +
        (code !== "__other__" && errorHint(code) ? `\n${errorHint(code)}` : "");
      svg.append(seg);
      offset += length;
    });
    const center = el("div", "donut-center");
    center.append(el("strong", "", String(sum)), el("span", "", "次失败"));
    wrap.append(svg, center);

    const legend = el("div", "donut-legend");
    entries.forEach(([code, n], index) => {
      const row = el("div", "donut-item");
      const dot = el("i", `donut-dot c${index}`);
      const label = el("span", "donut-label", code === "__other__" ? "其他" : errorLabel(code));
      if (code !== "__other__") label.title = errorHint(code) ? `${code} — ${errorHint(code)}` : code;
      const pct = Math.round((n / shown) * 100);
      row.append(dot, label, el("b", "donut-num", String(n)), el("span", "donut-pct", `${pct}%`));
      legend.append(row);
    });
    host.append(wrap, legend);
  }

  // ---------- 失效账号分类 ----------
  const DEAD_GROUP_INFO = {
    auth: { title: "登录失效", note: "重新登录连续失败，多半是 MFA 被拦。点「刷新」或「检测额度」通过即可复活。" },
    never: { title: "从未成功", note: "导入后一次都没出过图，多半凭据或账号本身有问题，建议重新导入或删除。" },
    stale: { title: "三天未成功", note: "连续 72 小时没有一次成功，等它自己恢复或人工复检。" },
    marked: { title: "已标记失效", note: "被显式标记为失效。" },
    quota: { title: "额度连续失败", note: "同一个额度错误连续 3 次，重新登录也没恢复。点「刷新」可再试；巡检每 24 小时慢速重试一次。" },
  };

  function renderDeadGroups() {
    const host = $("deadGroups");
    host.replaceChildren();
    const breakdown = listState.type
      ? (snapshot?.groups?.[listState.type]?.deadBreakdown || {})
      : (snapshot?.deadBreakdown || {});
    const accounts = accountsOf();
    const groups = Object.entries(DEAD_GROUP_INFO)
      .map(([key, info]) => ({ key, ...info, count: Number(breakdown[key] || 0) }))
      .filter((g) => g.count > 0);
    if (!groups.length) {
      host.append(el("span", "dead-empty", "当前没有失效账号"));
      return;
    }
    for (const group of groups) {
      const btn = el("button", "dead-chip");
      btn.type = "button";
      btn.setAttribute("aria-pressed", deadFilter === group.key ? "true" : "false");
      btn.title = `${group.note}\n${deadFilter === group.key ? "再点一次取消选择" : "点一下选中这一类的全部账号"}`;
      btn.append(el("b", "", String(group.count)), el("span", "", group.title));
      btn.addEventListener("click", () => {
        deadFilter = deadFilter === group.key ? "" : group.key;
        selectedIds.clear();
        if (deadFilter) {
          for (const a of accounts) {
            if (a.deadReason !== deadFilter || !a.id) continue;
            if (listState.type && accountGroupOf(a) !== listState.type) continue;
            selectedIds.add(a.id);
          }
        }
        renderDeadGroups();
        renderTable();
        renderBatchBar();
      });
      host.append(btn);
    }
  }

  // ---------- 多选 ----------
  function syncSelection() {
    const ids = new Set(accountsOf().map((a) => a.id).filter(Boolean));
    for (const id of [...selectedIds]) {
      if (!ids.has(id)) selectedIds.delete(id);
    }
  }
  function visibleIds() {
    return visibleAccounts(accountsOf()).filter((a) => a.id).map((a) => a.id);
  }
  function togglePickAll(on) {
    const ids = visibleIds();
    if (on) for (const id of ids) selectedIds.add(id);
    else for (const id of ids) selectedIds.delete(id);
    renderTable();
    renderBatchBar();
  }
  function setGroupCollapsed(key, on) {
    if (on) collapsedGroups.add(key);
    else collapsedGroups.delete(key);
    renderTable();
    renderBatchBar();
  }

  // ---------- 统一账号表 ----------
  function errorRow(message) {
    const tr = el("tr");
    const td = el("td", "stats-empty", "无法读取号池：" + message);
    td.colSpan = 8;
    tr.append(td);
    return tr;
  }

  function accountRow(account) {
    const tr = el("tr", "account-row");
    tr.dataset.id = account.id || "";
    const q = quotaBadgeInfo(account);
    const badge = tokenBadge(account);

    const pickTd = el("td", "pick");
    const pick = el("input");
    pick.type = "checkbox";
    pick.checked = selectedIds.has(account.id);
    pick.setAttribute("aria-label", "选择 " + (account.slotLabel || account.email));
    pick.addEventListener("change", () => {
      if (pick.checked) selectedIds.add(account.id);
      else selectedIds.delete(account.id);
      tr.classList.toggle("row-selected", pick.checked);
      renderBatchBar();
    });
    if (pick.checked) tr.classList.add("row-selected");
    pickTd.append(pick);
    tr.append(pickTd);

    const nameTd = el("td");
    const name = el("span", "acct-name", account.slotLabel || account.email);
    name.title = account.slotTag || account.email || "";
    nameTd.append(name);
    const groupKey = accountGroupOf(account);
    const groupPill = el("span", "pill " + (groupKey === "normal" ? "plan" : "neutral"),
      GROUP_LABELS[groupKey]);
    groupPill.title = groupKey === "normal"
      ? "普通号：正规邮箱/已完成邮箱验证；不参与失败兜底，批量删除默认跳过"
      : "一次性号：批量导入的消耗号";
    nameTd.append(groupPill);
    // 导入日期 / 批次：不影响状态，但排查「为什么这批号都在失败」时是第一条线索。
    const batchNote = batchNoteText(account);
    if (batchNote.text) {
      const note = el("span", "cell-sub", batchNote.text);
      if (batchNote.title) note.title = batchNote.title;
      nameTd.append(note);
    }
    tr.append(nameTd);

    const planTd = el("td");
    planTd.append(el("span", "pill " + (account.planType ? "plan" : "neutral"),
      account.planType ? account.planType.toUpperCase() : "未知"));
    tr.append(planTd);

    const statusTd = el("td");
    const statusStack = el("div", "cell-stack");
    const pills = el("div", "cell-pills");
    const tokenPill = el("span", "pill " + badge.cls, badge.text);
    tokenPill.title = badge.title;
    const quotaPill = el("span", "quota-pill " + q.cls, q.pillText);
    if (q.title) quotaPill.title = q.title;
    pills.append(tokenPill, quotaPill);
    const tier = tierPill(account);
    if (tier) pills.append(tier);
    statusStack.append(pills);
    const limitNote = limitNoteText(account);
    if (limitNote) {
      const note = el("span", "cell-sub", limitNote.text);
      note.title = limitNote.title;
      statusStack.append(note);
    }
    if (account.lastErrorCode && (account.failCalls || 0) > 0) {
      const err = el("span", "cell-sub", "上次失败：" + errorLabel(account.lastErrorCode));
      err.title = account.lastErrorCode +
        (account.lastErrorAt ? " · " + formatTime(account.lastErrorAt, "发生在 ") : "") +
        (errorHint(account.lastErrorCode) ? "\n" + errorHint(account.lastErrorCode) : "") +
        upstreamNote(account);
      statusStack.append(err);
    }
    // 额度三振：还没判死时把「连续 N/3 次」摆出来，别让用户等到突然变「已失效」。
    if (Number(account.quotaErrorStreak || 0) > 0 && account.deadReason !== "quota") {
      const streak = el("span", "cell-sub", `额度查询连续失败 ${account.quotaErrorStreak}/3 次`);
      streak.title = (account.quotaErrorCode ? `错误码：${account.quotaErrorCode}\n` : "") +
        "同一个错误连续 3 次会判「额度连续失败」；中间成功一次就清零。";
      statusStack.append(streak);
    }
    statusTd.append(statusStack);
    tr.append(statusTd);

    const quotaTd = el("td", "cell-num", q.quotaCell);
    if (q.title) quotaTd.title = q.title;
    // 文本额度：只有真的从上游 limits 派生出来才显示（默认不配 feature，就是 null）。
    // 这一格的意义在于「画不了图但还能答话」的号终于看得见。
    if (typeof account.textQuota === "number") {
      const textNote = el("div", "cell-sub",
        "文本 " + account.textQuota +
        (account.textLimitedUntil && Date.parse(account.textLimitedUntil) > Date.now() ? " · 限流中" : ""));
      textNote.title = "上游 limits 里按策略指定的 feature 汇总出来的剩余次数" +
        (account.textRestoreAt ? "\n预计 " + formatTime(account.textRestoreAt, "") + " 重置" : "") +
        "\n只影响文本链路的选号，不碰生图额度";
      quotaTd.append(textNote);
    }
    tr.append(quotaTd);

    const callsTd = el("td", "cell-num", (account.successCalls || 0) + " / " + (account.failCalls || 0));
    if (account.lastErrorCode) {
      callsTd.title = "上次失败：" + errorLabel(account.lastErrorCode) +
        "（" + account.lastErrorCode + "）" +
        (errorHint(account.lastErrorCode) ? "\n" + errorHint(account.lastErrorCode) : "") +
        upstreamNote(account);
    }
    tr.append(callsTd);

    const checkedTd = el("td");
    const checkedStack = el("div", "cell-stack");
    const checkedText = account.quotaCheckedAt
      ? formatShortTime(account.quotaCheckedAt)
      : (account.quotaError ? "查询失败" : "尚未检测");
    const checkedSpan = el("span", "cell-muted", checkedText);
    if (account.quotaCheckedAt) checkedSpan.title = formatTime(account.quotaCheckedAt, "检测于 ");
    if (account.quotaError) checkedSpan.title = account.quotaError;
    checkedStack.append(checkedSpan);
    const message = rowMessages.get(account.id);
    if (message) checkedStack.append(el("span", "cell-sub", message));
    checkedTd.append(checkedStack);
    tr.append(checkedTd);

    const actTd = el("td");
    const actions = el("div", "row-actions");

    // 刷新 = 智能刷新：本地 Token 还有效就只查额度（探测内建 401 重登），
    // 本地已过期/未知才走完整验证/续期。这样健康号不会为每次刷新多打一次 /codex/models。
    const refreshBtn = el("button", "btn quiet row-act", "刷新");
    refreshBtn.type = "button";
    refreshBtn.title = account.tokenState === "unexpired_unverified"
      ? "Token 本地仍有效：只查一次生图额度；若上游 401，探测会自动重登一次"
      : "Token 已过期/未知：验证并续期授权（密码 + 2FA），再查一次生图额度";
    refreshBtn.disabled = poolBusy;
    refreshBtn.addEventListener("click", () =>
      withOp(refreshBtn, "刷新中…", () => refreshAccounts(
        account.tokenState === "unexpired_unverified"
          ? { id: account.id, quotaOnly: true }
          : { id: account.id },
      )));

    const checkBtn = el("button", "btn quiet row-act", "仅查额度");
    checkBtn.type = "button";
    checkBtn.title = "只查 chatgpt.com 生图额度，不预验证 Token；探测中被 401 打回时仍会自动重登一次";
    checkBtn.disabled = poolBusy;
    checkBtn.addEventListener("click", () =>
      withOp(checkBtn, "查询中…", () => refreshAccounts({ id: account.id, quotaOnly: true })));

    const removeBtn = el("button", "btn quiet danger-text row-act", "移除");
    removeBtn.type = "button";
    let confirming = false;
    removeBtn.addEventListener("click", async () => {
      if (!confirming) {
        confirming = true;
        removeBtn.classList.add("confirming");
        removeBtn.textContent = "确认移除";
        return;
      }
      removeBtn.disabled = true;
      await withOp(removeBtn, "移除中…", async () => {
        try {
          const removed = await api("remove", { id: account.id });
          rowMessages.delete(account.id);
          selectedIds.delete(account.id);
          await refreshData({ quiet: true });
          if (removed.connectionError)
            notice("账号已移除，但 Magpie 供应商状态同步失败", true);
          else if (removed.providerConnected === false)
            notice("最后一个账号已移除，GPTFree号池已自动断开");
          else
            notice("账号已从本地号池移除，其余账号将继续轮询工作");
        } catch (err) { notice(err.message, true); removeBtn.disabled = false; }
      });
    });

    actions.append(refreshBtn, checkBtn, removeBtn);
    actTd.append(actions);
    tr.append(actTd);
    return tr;
  }

  function groupHeaderRow(group, items) {
    const collapsed = collapsedGroups.has(group.key);
    const tr = el("tr", "group-row");
    tr.dataset.group = group.key;
    tr.setAttribute("aria-expanded", collapsed ? "false" : "true");
    const th = el("th");
    th.colSpan = 8;
    const inner = el("div", "group-inner");

    const toggle = el("button", "group-toggle");
    toggle.type = "button";
    toggle.title = collapsed ? "展开这一组" : "折叠这一组";
    toggle.append(el("span", "group-caret", collapsed ? "▸" : "▾"));
    toggle.append(el("strong", "", group.title));
    toggle.append(el("span", "group-count", String(items.length)));
    toggle.addEventListener("click", () => setGroupCollapsed(group.key, !collapsed));

    const note = el("span", "group-note", group.note);
    if (group.type) {
      const active = items.filter((a) => a.quotaStatus === "available").length;
      const quota = items.reduce((sum, a) => sum + Math.max(0, quotaNum(a)), 0);
      note.textContent = `${group.note} · 可用 ${active} · 额度 ${quota}`;
    }
    const pickGroup = el("button", "group-pick");
    pickGroup.type = "button";
    pickGroup.textContent = "选本组";
    pickGroup.title = "把这一组的 " + items.length + " 个账号加入选择";
    pickGroup.addEventListener("click", () => {
      for (const a of items) if (a.id) selectedIds.add(a.id);
      renderTable();
      renderBatchBar();
    });

    inner.append(toggle, note, pickGroup);
    th.append(inner);
    tr.append(th);
    return tr;
  }

  function renderTable() {
    markSortHeaders();
    const tbody = $("statsRows");
    const accounts = accountsOf();
    const rows = visibleAccounts(accounts);
    const info = $("poolFilterInfo");
    if (info) {
      const parts = [];
      if (listState.type) parts.push(`当前只看：${GROUP_LABELS[listState.type]}`);
      if (accounts.length && rows.length !== accounts.length) parts.push(`筛选出 ${rows.length} / ${accounts.length} 个`);
      const groupDefs = listState.group === "type" ? POOL_TYPE_GROUPS : POOL_GROUPS;
      const collapsed = groupDefs.filter((g) => collapsedGroups.has(g.key)).length;
      if (listState.group !== "none" && collapsed) parts.push(`已折叠 ${collapsed} 组`);
      info.textContent = parts.join(" · ");
    }
    if (!accounts.length) {
      const tr = el("tr");
      const td = el("td", "stats-empty", "号池暂无账号。切到「导入账号」贴一批账号进来，这里就会出现额度明细。");
      td.colSpan = 8;
      tr.append(td);
      tbody.replaceChildren(tr);
      return;
    }
    if (!rows.length) {
      const tr = el("tr");
      const searching = Boolean(listState.query.trim());
      const emptyText = searching
        ? `没有匹配的账号 · 换个关键词试试`
        : listState.type === "normal"
          ? "还没有标成「普通号」的账号 · 导入时在「这批账号归类」里选普通号，或勾选账号后点批量栏的「普通号」"
          : listState.type === "burner"
            ? "还没有一次性号"
            : "没有匹配的账号 · 换个关键词试试";
      const td = el("td", "stats-empty", emptyText);
      td.colSpan = 8;
      tr.append(td);
      tbody.replaceChildren(tr);
      return;
    }
    const nodes = [];
    if (listState.group === "none") {
      for (const account of rows) nodes.push(accountRow(account));
    } else if (listState.group === "type") {
      const buckets = new Map(POOL_TYPE_GROUPS.map((g) => [g.key, []]));
      for (const account of rows) buckets.get("type:" + accountGroupOf(account)).push(account);
      for (const group of POOL_TYPE_GROUPS) {
        const items = buckets.get(group.key);
        if (!items.length) continue;
        nodes.push(groupHeaderRow(group, items));
        const collapsed = collapsedGroups.has(group.key);
        for (const account of items) {
          const tr = accountRow(account);
          if (collapsed) tr.hidden = true;
          nodes.push(tr);
        }
      }
    } else {
      const buckets = new Map(POOL_GROUPS.map((g) => [g.key, []]));
      for (const account of rows) buckets.get(poolGroupKey(account)).push(account);
      for (const group of POOL_GROUPS) {
        const items = buckets.get(group.key);
        if (!items.length) continue;
        nodes.push(groupHeaderRow(group, items));
        const collapsed = collapsedGroups.has(group.key);
        for (const account of items) {
          const tr = accountRow(account);
          if (collapsed) tr.hidden = true;
          nodes.push(tr);
        }
      }
    }
    tbody.replaceChildren(...nodes);
  }

  // ---------- 批量栏与进度 ----------
  // 批量任务进行中时，页头与批量栏都显示「转圈 + 文案 + 已处理/总数」。
  function setPoolTask(next) {
    poolTask = next;
    renderBatchStatus();
  }
  // 一次操作至少亮这么久。快请求（比如只删 1 个号）几十毫秒就回来了，
  // 转圈一闪而过，用户看到的还是"点了没反应"。
  const OP_MIN_MS = 420;
  /**
   * 所有"点一下就等后端"的操作都走这里：
   *   按钮立刻换成「xx中…」并禁用 + 批量栏转圈 + 至少亮 OP_MIN_MS。
   * work 收到的 progress(patch) 可以随时更新文案和进度（批量任务用）。
   */
  async function withOp(btn, runningText, work) {
    const node = typeof btn === "string" ? $(btn) : btn;
    const idle = node ? node.textContent : "";
    const wasDisabled = node ? node.disabled : false;
    const startedAt = Date.now();
    const task = { kind: "op", label: runningText, btnText: runningText, done: 0, total: 0, node, idle };
    const progress = (patch) => { Object.assign(task, patch); renderBatchStatus(); };
    setPoolTask(task);
    try {
      return await work(progress);
    } finally {
      const left = OP_MIN_MS - (Date.now() - startedAt);
      if (left > 0) await sleep(left);
      setPoolTask(null);
      // 文案和可点状态都要自己还原：renderBatchBar 只管批量按钮，
      // 不管「刷新列表」这类普通按钮 —— 漏了它就会点一次永久变灰。
      if (node) {
        node.textContent = idle;
        node.disabled = wasDisabled;
      }
      renderBatchBar();
    }
  }
  function renderBatchStatus() {
    for (const id of ["poolBatchStatus", "batchStatus"]) {
      const host = $(id);
      if (!host) continue;
      host.replaceChildren();
      if (!poolTask) continue;
      const spin = el("span", "spin");
      spin.setAttribute("aria-hidden", "true");
      const progress = poolTask.total ? ` ${poolTask.done} / ${poolTask.total}` : "";
      host.append(spin, el("span", "", poolTask.label + progress));
    }
    // 按钮文案跟着任务走：点完立刻变成「删除中…」，而不是只有变灰。
    // withOp 传了具体按钮时以它为准（普通操作没有固定文案表）。
    if (poolTask?.node) {
      poolTask.node.textContent = poolTask.btnText || poolTask.label;
      poolTask.node.disabled = true;
      return;
    }
    const buttons = {
      poolBatchAuth: ["刷新（授权+额度）", "刷新中…", "auth"],
      poolBatchRemove: ["批量删除", "删除中…", "remove"],
      poolBatchCheck: ["仅查额度", "查询中…", "check"],
    };
    for (const [id, [idle, running, kind]] of Object.entries(buttons)) {
      const btn = $(id);
      if (!btn) continue;
      btn.textContent = poolTask && poolTask.kind === kind ? running : idle;
    }
  }

  function renderBatchBar() {
    const n = selectedIds.size;
    const hidden = listState.group === "none"
      ? 0
      : accountsOf().filter((a) => a.id && selectedIds.has(a.id) && collapsedGroups.has(rowGroupKey(a))).length;
    const label = `已选 ${n} 个` + (hidden ? `（其中 ${hidden} 个在折叠分组内）` : "");
    if ($("poolBatchCount")) $("poolBatchCount").textContent = label;
    const ids = visibleIds();
    const picked = ids.filter((id) => selectedIds.has(id)).length;
    for (const id of ["pickAll", "poolPickAll"]) {
      const box = $(id);
      if (!box) continue;
      box.checked = ids.length > 0 && picked === ids.length;
      box.indeterminate = picked > 0 && !box.checked;
      box.disabled = poolBusy || !ids.length;
    }
    for (const id of ["poolBatchAuth", "poolBatchCheck", "poolBatchRemove", "poolBatchClear"]) {
      const button = $(id);
      if (button) button.disabled = poolBusy || n === 0;
    }
    renderBatchStatus();
  }

  function proxyValue() {
    return ($("poolProxyInput")?.value || $("proxyInput")?.value || "").trim();
  }

  // 按块发请求：一次删/查上百个号会卡很久而且完全没反馈，分块后每块回来就能刷新进度。
  function chunksOf(ids, size = BATCH_CHUNK) {
    const out = [];
    for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
    return out;
  }

  // ---------- 检测 / 刷新 ----------
  function setPoolBusyState(next) {
    poolBusy = next;
    const hasRows = !!$("statsRows")?.querySelector(".account-row");
    $("refreshAllPool").disabled = poolBusy || !hasRows;
    if ($("syncProviders")) $("syncProviders").disabled = poolBusy;
    if ($("refreshStatsQuota")) $("refreshStatsQuota").disabled = poolBusy || !hasRows;
    if ($("poolBatchAuth")) $("poolBatchAuth").disabled = poolBusy || !selectedIds.size;
    // 行内按钮也要跟着走：列表是在 poolBusy=true 时渲染的，
    // 只放开顶部按钮的话，这些「检测/刷新」会一直是灰的。
    for (const btn of document.querySelectorAll(".row-act")) btn.disabled = poolBusy;
    renderBatchBar();
  }
  // 把一批刷新结果并进汇总：分批调用时要累加，不能只看最后一批的返回值。
  function mergeRefreshTotals(totals, res) {
    totals.valid += Number(res?.valid || 0);
    totals.renewed += Number(res?.renewed || 0);
    totals.failed += Number(res?.failed || 0);
    totals.quotaChecked += Number(res?.quotaChecked || 0);
    totals.quotaFailed += Number(res?.quotaFailed || 0);
    if (res?.quotaStats) totals.quotaStats = res.quotaStats;
    if (res?.providerConnected === true) totals.providerConnected = true;
    return totals;
  }
  function applyRefreshRows(items, quotaOnly, state) {
    for (const item of items) {
      if (!item.quotaOk && !state.firstFail) {
        state.firstFail = item.quotaError || item.reason || "";
      }
      if (quotaOnly) {
        if (item.quotaOk) {
          rowMessages.set(item.id, "最新生图额度：剩余 " + (item.imageQuota ?? 0));
        } else {
          rowMessages.set(item.id, "额度查询失败：" + (item.quotaError || item.reason || "请检查代理或网络"));
        }
      } else if (item.status === "valid") {
        rowMessages.set(
          item.id,
          item.quotaOk === true
            ? "上次检测：Token 有效 · 生图额度 " + (item.imageQuota ?? 0)
            : item.quotaOk === false
              ? "Token 有效 · 额度查询失败：" + (item.quotaError || "请检查代理")
              : "上次检测：有效可用",
        );
      } else if (item.status === "renewed") {
        rowMessages.set(
          item.id,
          item.quotaOk === true
            ? "已续期 Token · 生图额度 " + (item.imageQuota ?? 0)
            : item.quotaOk === false
              ? "已续期 Token · 额度查询失败：" + (item.quotaError || "请检查代理")
              : "上次刷新：已重新授权并更新 Token",
        );
      } else {
        rowMessages.set(item.id, "上次刷新失败：" + (item.reason || "请检查网络或账号状态"));
      }
    }
  }
  async function refreshAccounts(payload, progress = null) {
    if (poolBusy || busy) return;
    setPoolBusyState(true);
    const quotaOnly = payload?.quotaOnly === true;
    const force = payload?.force === true;
    try {
      const proxy = proxyValue();
      // 「全部」要前端分批：服务端一次跑完上百个号要好几分钟，中途一个字都不返回，
      // 界面只能干等。分批之后每批回来就能把 12 / 100 刷出来。
      let ids = null;
      if (payload?.all === true) {
        const source = accountsOf();
        ids = source.map((a) => a.id).filter(Boolean);
        if (!ids.length) {
          notice("号池里还没有账号，先导入再检测", true);
          return;
        }
      }
      const totals = {
        valid: 0, renewed: 0, failed: 0, quotaChecked: 0, quotaFailed: 0,
        quotaStats: null, providerConnected: false, firstFail: "",
      };
      if (ids && ids.length > REFRESH_CHUNK) {
        const total = ids.length;
        const label = quotaOnly ? "正在刷新额度…" : "正在检测…";
        let done = 0;
        for (const chunk of chunksOf(ids, REFRESH_CHUNK)) {
          progress?.({ label, done, total });
          const res = await api("accounts/refresh", { ids: chunk, quotaOnly, force, proxy });
          applyRefreshRows(res.results || [], quotaOnly, totals);
          mergeRefreshTotals(totals, res);
          done += chunk.length;
          progress?.({ label, done, total });
        }
      } else {
        const body = ids ? { ids, quotaOnly, force, proxy } : { ...payload, proxy };
        const res = await api("accounts/refresh", body);
        applyRefreshRows(res.results || [], quotaOnly, totals);
        mergeRefreshTotals(totals, res);
      }
      await refreshData({ quiet: true });
      if (quotaOnly) {
        if (totals.failed > 0 && totals.quotaChecked === 0) {
          const detail = totals.firstFail || "请检查代理或账号状态";
          notice("额度检测失败：" + totals.failed + " 个账号查询失败（" + detail + "）", true);
        } else {
          const totalQ = totals.quotaStats?.totalQuota ?? 0;
          notice(`额度检测完成：已更新 ${totals.quotaChecked ?? (totals.valid + totals.renewed)} 个账号 · 当前可用总剩余额度 ${totalQ}${totals.failed ? ` · 失败 ${totals.failed} 个` : ""}`);
        }
      } else if (totals.failed > 0 && totals.renewed === 0 && totals.valid === 0) {
        notice("检测完成：" + totals.failed + " 个账号刷新失败，请检查代理或账号状态", true);
      } else if (totals.quotaFailed > 0) {
        notice(`检测完成：有效 ${totals.valid} · 续期 ${totals.renewed}（其中 ${totals.quotaFailed} 个账号生图额度查询失败，请检查 chatgpt.com 代理连通性）`);
      } else {
        const extra = totals.quotaChecked > 0 ? ` · 生图总剩余额度 ${totals.quotaStats?.totalQuota ?? 0}` : "";
        notice(`检测完成：有效 ${totals.valid} 个 · 续期 ${totals.renewed} 个 · 失败 ${totals.failed} 个${extra}`);
      }
    } catch (err) {
      notice(err.message, true);
    } finally {
      setPoolBusyState(false);
    }
  }
  async function syncProvidersNow() {
    if (poolBusy || busy) return;
    setPoolBusyState(true);
    try {
      const res = await api("sync", {});
      await refreshData({ quiet: true });
      if (res.connected)
        notice(`已同步：号池 ${res.count} 个账号，Magpie 里仍是一条供应商记录，内部按额度轮换`);
      else
        notice("当前号池暂无可用账号，已清理 Providers 中的空号池条目");
    } catch (err) {
      notice(err.message, true);
    } finally {
      setPoolBusyState(false);
    }
  }

  async function batchRefreshQuota() {
    if (poolBusy || !selectedIds.size) return;
    const ids = [...selectedIds];
    const total = ids.length;
    setPoolBusyState(true);
    let done = 0, ok = 0, bad = 0;
    await withOp("poolBatchCheck", "查询中…", async (progress) => {
      try {
        for (const chunk of chunksOf(ids, REFRESH_CHUNK)) {
          progress({ label: "正在查询额度…", done, total });
          const res = await api("accounts/refresh", { ids: chunk, quotaOnly: true, proxy: proxyValue() });
          for (const item of res.results || []) {
            if (item.quotaOk) ok++;
            else bad++;
          }
          done += chunk.length;
          progress({ label: "正在查询额度…", done, total });
        }
        notice(`已查询 ${done} 个账号，其中 ${ok} 个读到了额度${bad ? `，${bad} 个失败` : ""}`);
      } catch (err) {
        notice(`查询中断（已完成 ${done} / ${total}）：${err.message}`, true);
      } finally {
        setPoolBusyState(false);
        await refreshData({ quiet: true });
      }
    });
  }

  /**
   * 批量刷新（授权 + 额度）：按账号状态分流，健康号只探额度，过期号才真正续期。
   * 这样「刷新」的成本接近「仅查额度」，覆盖却等同「刷新授权」。
   */
  async function refreshSmart(selected, btnId, runningText) {
    const ids = selected.map((a) => a.id).filter(Boolean);
    if (!ids.length) return;
    const needAuth = selected
      .filter((a) => a.tokenState !== "unexpired_unverified")
      .map((a) => a.id);
    const healthy = selected
      .filter((a) => a.tokenState === "unexpired_unverified")
      .map((a) => a.id);
    const total = ids.length;
    let done = 0, renewed = 0, ok = 0, bad = 0;
    await withOp(btnId, runningText, async (progress) => {
      // 必须在 withOp 捕获 wasDisabled 之后再置忙：否则按钮会带着「禁用」状态
      // 进入 withOp，结束时又把禁用还原回去，点一次就永久变灰。
      setPoolBusyState(true);
      const run = async (batch, quotaOnly, label) => {
        for (const chunk of chunksOf(batch, REFRESH_CHUNK)) {
          progress({ label, done, total });
          const res = await api("accounts/refresh", {
            ids: chunk,
            ...(quotaOnly ? { quotaOnly: true } : {}),
            proxy: proxyValue(),
          });
          for (const item of res.results || []) {
            if (item.quotaOk) ok++;
            else bad++;
          }
          renewed += Number(res.renewed || 0);
          done += chunk.length;
          progress({ label, done, total });
        }
      };
      try {
        if (needAuth.length) await run(needAuth, false, "正在续期授权并查额度…");
        if (healthy.length) await run(healthy, true, "正在刷新额度…");
        const extra = renewed ? ` · 续期 ${renewed} 个` : "";
        notice(`已刷新 ${done} 个账号：${ok} 个读到额度${bad ? `，${bad} 个失败` : ""}${extra}`);
      } catch (err) {
        notice(`刷新中断（已完成 ${done} / ${total}）：${err.message}`, true);
      } finally {
        setPoolBusyState(false);
        await refreshData({ quiet: true });
      }
    });
  }

  async function batchRefreshAuth() {
    if (poolBusy || !selectedIds.size) return;
    const selected = accountsOf().filter((a) => a.id && selectedIds.has(a.id));
    if (!selected.length) return;
    await refreshSmart(selected, "poolBatchAuth", "刷新中…");
  }

  async function refreshAllSmart() {
    if (poolBusy) return;
    const selected = accountsOf().filter((a) => a.id);
    if (!selected.length) {
      notice("号池里还没有账号，先导入再刷新", true);
      return;
    }
    await refreshSmart(selected, "refreshAllPool", "刷新中…");
  }

  async function batchRemoveAccounts() {
    if (poolBusy || !selectedIds.size) return;
    const ids = [...selectedIds];
    const n = ids.length;
    const sure = await confirmAction({
      title: `删除选中的 ${n} 个账号？`,
      message: "凭据会从本机加密库里删掉，无法恢复；对应条目也会从 Magpie 的供应商列表里移除。",
      confirmText: `删除 ${n} 个`,
    });
    if (!sure) return;
    setPoolBusyState(true);
    let done = 0;
    let skipped = 0;
    await withOp("poolBatchRemove", "删除中…", async (progress) => {
      try {
        for (const chunk of chunksOf(ids)) {
          progress({ label: "正在删除账号…", done, total: n });
          const res = await api("remove", { ids: chunk });
          done += Number(res?.count || 0);
          skipped += Number(res?.skippedNormal || 0);
          const skippedSet = new Set(Array.isArray(res?.skippedIds) ? res.skippedIds : []);
          // 删掉一块就从选择集里摘掉，万一中途失败，剩下的还能直接重试。
          // 被保护的普通号仍留在选择集里，方便用户看到哪些没删。
          for (const id of chunk) if (!skippedSet.has(id)) selectedIds.delete(id);
          progress({ label: "正在删除账号…", done, total: n });
        }
        notice(skipped
          ? `已删除 ${done} 个账号，跳过 ${skipped} 个普通号（受保护；单个移除或关闭保护后可删）`
          : `已删除 ${done} 个账号`);
      } catch (err) {
        notice(`删除中断（已删除 ${done} / ${n}）：${err.message}`, true);
      } finally {
        setPoolBusyState(false);
        await refreshData({ quiet: true });
      }
    });
  }

  // ---------- tab ----------
  // ---------- 图片页 ----------
  const IMAGE_PAGE_SIZE = 20;
  // 服务端单次删除上限（image-store 的 MAX_DELETE_PER_REQUEST），多了要分批。
  const IMAGE_DELETE_CHUNK = 500;
  // 保留天数的候选档位；当前值不在里面时补进去（环境变量可能设成 37）。
  const RETENTION_CHOICES = [1, 3, 7, 14, 30, 60, 90];
  const imageState = {
    offset: 0,
    sort: "time",
    from: "",
    to: "",
    data: null,
    retention: null,
    cleanup: null,
    // 列表 / 网格两种视图。只存内存：面板跑在沙箱 iframe 里，没有可用的本地存储，
    // 而且这属于「一眼偏好」，重开页面回到默认的列表反而更好预期。
    view: "list",
    selection: new Set(),
    // 名字 → { size, mtime }。跨页累积：确认框要算「共多少 MB」，
    // 而选中的图不一定都在当前这一页。
    index: new Map(),
    loading: false,
    dragging: false,
    dragAnchor: "",
    lastClicked: "",
  };

  function imageFileUrl(name) {
    return "api/images/file?name=" + encodeURIComponent(name);
  }
  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + " B";
    if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
    if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB";
    return (n / 1073741824).toFixed(2) + " GB";
  }
  function imageQuery(extra = {}) {
    const params = new URLSearchParams();
    const sort = extra.sort ?? imageState.sort;
    if (sort !== "time") params.set("sort", sort);
    // 注意用 ?? 而不是 ||：清理预览要显式传 from="" 绕开当前筛选。
    const from = extra.from ?? imageState.from;
    const to = extra.to ?? imageState.to;
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    if (extra.namesOnly) params.set("namesOnly", "1");
    if (extra.offset !== undefined) params.set("offset", String(extra.offset));
    if (extra.limit !== undefined) params.set("limit", String(extra.limit));
    const qs = params.toString();
    return "images" + (qs ? "?" + qs : "");
  }
  function rememberImages(items) {
    for (const item of items || []) {
      imageState.index.set(item.name, { size: item.size, mtime: item.mtime });
    }
  }
  function selectedBytes() {
    let sum = 0;
    for (const name of imageState.selection) sum += imageState.index.get(name)?.size || 0;
    return sum;
  }

  async function loadImages({ reset = false, quiet = false } = {}) {
    if (imageState.loading) return;
    imageState.loading = true;
    if (reset) {
      imageState.offset = 0;
      imageState.selection.clear();
    }
    try {
      const data = await api(imageQuery({ offset: imageState.offset, limit: IMAGE_PAGE_SIZE }));
      imageState.data = data;
      imageState.retention = data.retention || imageState.retention;
      imageState.cleanup = data.cleanup || imageState.cleanup;
      rememberImages(data.items);
      renderImages();
      // 设置页的保留天数 / 时段提示也吃这份数据，顺手对齐。
      renderSettings();
      $("imageStatus").textContent = "";
    } catch (err) {
      $("imageStatus").textContent = "图片列表读取失败：" + err.message;
      // quiet：设置页触发的后台刷新不该弹全局提示，那里有自己的状态位。
      if (!quiet) notice(err.message, true);
    } finally {
      imageState.loading = false;
    }
  }

  function renderImages() {
    const data = imageState.data;
    renderImageStats(data);
    renderImageChart(data);
    renderImageCleanup();
    renderImageRetention();
    renderImageList();
    renderImageBatchBar();
    renderImagePager(data);
    $("imageCount").textContent = data ? String(data.allCount ?? data.total ?? 0) : "—";
    const filtering = Boolean(imageState.from || imageState.to);
    $("imageFilterInfo").textContent = filtering
      ? `筛选后 ${data?.total ?? 0} 张 / 全部 ${data?.allCount ?? 0} 张`
      : `全部 ${data?.allCount ?? 0} 张`;
  }

  /** 当前视图该画哪一套。选中状态、拖动框选、分页都共用同一份数据，
   *  所以切视图只是换渲染器，不用重新请求。 */
  function renderImageList() {
    const data = imageState.data;
    const grid = imageState.view === "grid";
    $("imageGrid").hidden = !grid;
    document.querySelector(".image-table").hidden = grid;
    $("imageList").classList.toggle("is-grid", grid);
    for (const [id, on] of [["imageViewList", !grid], ["imageViewGrid", grid]]) {
      const button = $(id);
      if (!button) continue;
      button.classList.toggle("is-on", on);
      button.setAttribute("aria-pressed", on ? "true" : "false");
    }
    if (grid) renderImageGrid(data);
    else renderImageRows(data);
  }

  function setImageView(view) {
    const next = view === "grid" ? "grid" : "list";
    if (imageState.view === next) return;
    imageState.view = next;
    renderImageList();
  }

  function imageStatCard(label, value, note, icon) {
    const card = el("article", "stat-card");
    const head = el("div", "stat-heading");
    head.append(el("span", "", label), el("span", "stat-icon", icon));
    card.append(head, el("strong", "", value), el("span", "stat-note", note));
    return card;
  }

  function renderImageStats(data) {
    const host = $("imageStats");
    host.replaceChildren();
    const stamp = (ms) => (ms ? formatShortTime(new Date(ms).toISOString()) : "—");
    host.append(
      imageStatCard("总张数", data ? String(data.allCount ?? 0) : "—", "图片目录里一共几张", "▦"),
      imageStatCard("总占用", data ? formatBytes(data.totalBytes) : "—", "磁盘占用（全部图片）", "◍"),
      imageStatCard("最早一张", stamp(data?.earliest), "保留期到了会被自动清理", "↤"),
      imageStatCard("最晚一张", stamp(data?.latest), "最近一次生成时间", "↦"),
    );
  }

  function renderImageChart(data) {
    const host = $("imageChart");
    const range = $("imageRange");
    host.replaceChildren();
    const daily = Array.isArray(data?.daily) ? data.daily : [];
    if (!daily.length) {
      host.append(el("div", "insight-empty", "还没有图片"));
      range.textContent = "";
      return;
    }
    const max = Math.max(1, ...daily.map((day) => day.count));
    for (const day of daily) {
      const wrap = el("div", "history-day");
      const bars = el("div", "history-bars");
      if (day.count > 0) {
        const values = el("div", "history-total");
        values.append(el("b", "ok", formatCount(day.count)));
        values.title = `${day.date} 生成 ${day.count} 张`;
        bars.append(values);
      }
      const stack = el("div", "history-stack" + (day.count > 0 ? "" : " is-empty"));
      stack.style.height = day.count > 0
        ? Math.max(2, Math.round((day.count / max) * 100)) + "%"
        : "2px";
      if (day.count > 0) {
        const seg = el("div", "history-seg ok");
        seg.style.flexGrow = "1";
        seg.title = `${day.date} 生成 ${day.count} 张`;
        stack.append(seg);
      }
      bars.append(stack);
      wrap.append(bars, el("span", "", day.date.slice(5)));
      host.append(wrap);
    }
    const sum = daily.reduce((acc, day) => acc + day.count, 0);
    range.textContent = `近 14 天共 ${sum} 张`;
  }

  /** 时段的中文说法：全天 / 02:00–06:00 / 22:00–06:00（跨午夜）。 */
  function cleanupWindowText(info) {
    if (!info) return "";
    if (Number(info.from) === 0 && Number(info.to) === 24) return "全天";
    const pad = (hour) => String(hour).padStart(2, "0") + ":00";
    return `${pad(info.from)}–${pad(info.to)}${Number(info.from) > Number(info.to) ? "（跨午夜）" : ""}`;
  }

  function renderImageCleanup() {
    const info = imageState.cleanup;
    const from = $("settingsCleanupFrom");
    const to = $("settingsCleanupTo");
    if (!from || !to || !info) return;
    if (!from.dataset.built) {
      // 起始 0–23，结束 1–24：24 表示「到当天结束」，也就是全天。
      for (let hour = 0; hour < 24; hour++) {
        const option = document.createElement("option");
        option.value = String(hour);
        option.textContent = `${String(hour).padStart(2, "0")}:00`;
        from.append(option);
      }
      for (let hour = 1; hour <= 24; hour++) {
        const option = document.createElement("option");
        option.value = String(hour);
        option.textContent = `${String(hour).padStart(2, "0")}:00`;
        to.append(option);
      }
      from.dataset.built = "1";
    }
    from.value = String(info.from);
    to.value = String(info.to);
    from.disabled = Boolean(info.locked);
    to.disabled = Boolean(info.locked);
  }

  function renderImageRetention() {
    const select = $("settingsRetention");
    const info = imageState.retention;
    if (!select || !info) return;
    const choices = [...new Set([...RETENTION_CHOICES, Number(info.days)])].sort((a, b) => a - b);
    const key = choices.join(",");
    if (select.dataset.built !== key) {
      select.replaceChildren(...choices.map((days) => {
        const option = document.createElement("option");
        option.value = String(days);
        option.textContent = days + " 天";
        return option;
      }));
      select.dataset.built = key;
    }
    select.value = String(info.days);
    select.disabled = Boolean(info.locked);
    const window = cleanupWindowText(imageState.cleanup);
    $("settingsRetentionHint").textContent = info.locked
      ? `环境变量 MAGPIE_GPTFREE_IMAGE_RETENTION_DAYS=${info.days} 正在强制覆盖，这里改了不生效。`
      : `超过 ${info.days} 天的图片会被自动清理，只在「${window || "全天"}」内跑（每小时最多一次）。改完立刻生效、不用重启；想马上腾地方用下面的「立即清理」。`;
    // 图片页那行提示也带着保留期，两处口径要一致。
    const hint = $("imageRetentionHint");
    if (hint) {
      hint.textContent = `图片由插件生成并落盘，链接由 nginx 的 /img/ 对外提供；这里只管「有多少、占多少、删哪些」。` +
        `自动清理：保留 ${info.days} 天，只在「${window || "全天"}」内跑。`;
    }
  }

  // ---------- 清理日志 ----------
  // 自动清理是默默发生的：图打不开了，用户分不清是被保留期清掉的、自己删的，
  // 还是压根没生成。这份日志就是那条痕迹。
  let cleanupLog = null;
  let cleanupLogLoading = false;

  async function loadCleanupLog() {
    if (cleanupLogLoading) return;
    cleanupLogLoading = true;
    try {
      cleanupLog = await api("images/cleanup-log?limit=100");
      renderCleanupLog();
    } catch (err) {
      $("cleanupLogInfo").textContent = "清理日志读取失败：" + err.message;
    } finally {
      cleanupLogLoading = false;
    }
  }

  const CLEANUP_TRIGGER_TEXT = {
    auto: "自动清理",
    "manual-purge": "手动清理",
    "manual-delete": "删除选中",
  };

  /** 日志里的「参数」列：自动清理说清保留几天 + 时段，手动清理说清早于几天。 */
  function cleanupArgsText(entry) {
    if (entry.trigger === "auto") {
      const parts = [];
      if (entry.days) parts.push(`保留 ${entry.days} 天`);
      if (entry.window) parts.push(`时段 ${cleanupWindowText(entry.window)}`);
      return parts.join(" · ") || "—";
    }
    if (entry.trigger === "manual-purge") {
      return entry.days ? `早于 ${entry.days} 天` : "—";
    }
    return "手动勾选";
  }

  function renderCleanupLog() {
    const body = $("cleanupLogRows");
    if (!body) return;
    body.replaceChildren();
    const items = cleanupLog?.items || [];
    const info = $("cleanupLogInfo");
    if (info) {
      info.textContent = cleanupLog
        ? (items.length < (cleanupLog.total || 0)
          ? `共 ${cleanupLog.total} 条，显示最近 ${items.length} 条`
          : `共 ${items.length} 条 · 只留最近 500 条`)
        : "自动清理与手动删除都会记一条，只留最近 500 条";
    }
    if (!items.length) {
      const row = el("tr", "empty-row");
      const cell = el("td", "", "还没有清理记录。第一次自动清理或手动删除之后，这里会出现一条。");
      cell.colSpan = 6;
      row.append(cell);
      body.append(row);
      return;
    }
    for (const entry of items) {
      const row = el("tr");
      const time = el("td", "log-time", formatShortTime(entry.at));
      time.title = entry.at;
      const trigger = el("td", "");
      const cls = entry.trigger === "auto" ? "neutral" : entry.trigger === "manual-purge" ? "warn" : "bad";
      trigger.append(el("span", "pill " + cls, CLEANUP_TRIGGER_TEXT[entry.trigger] || entry.trigger));
      const deleted = el("td", "log-num" + (entry.deleted ? "" : " zero"), String(entry.deleted ?? 0));
      const bytes = el("td", "log-num" + (entry.bytes ? "" : " zero"), entry.bytes ? formatBytes(entry.bytes) : "—");
      const failed = el("td", "log-num" + (entry.failed ? "" : " zero"), String(entry.failed ?? 0));
      row.append(time, trigger, deleted, bytes, failed, el("td", "log-args", cleanupArgsText(entry)));
      body.append(row);
    }
  }

  async function clearCleanupLog() {
    const sure = await confirmAction({
      title: "清空清理日志",
      message: "只删掉这份记录，不会动图片。清空之后历史清理就查不回来了。",
      confirmText: "清空日志",
    });
    if (!sure) return;
    try {
      const result = await api("images/cleanup-log/clear", {});
      cleanupLog = { total: 0, items: [] };
      renderCleanupLog();
      notice(`已清空 ${result.removed || 0} 条清理记录`);
    } catch (err) {
      notice(err.message, true);
    }
  }

  // ---------- 生图错误日志 ----------
  // 账本每个号只留最后一次失败的原文，同一个号失败第二次就盖掉了。这份是只追加的，
  // 排查「上游只回了文字」这类问题全靠它 —— 上游那句话本身就是全部线索。
  let imageErrorLog = null;
  let imageErrorLogLoading = false;

  async function loadImageErrorLog() {
    if (imageErrorLogLoading) return;
    imageErrorLogLoading = true;
    try {
      imageErrorLog = await api("image-errors?limit=100");
      renderImageErrorLog();
    } catch (err) {
      const info = $("imageErrorLogInfo");
      if (info) info.textContent = "错误日志读取失败：" + err.message;
    } finally {
      imageErrorLogLoading = false;
    }
  }

  /** 槽位号 → 遮罩邮箱。日志里只存了 `s<10hex>`，得靠当前账号表翻成人话。 */
  /**
   * 批次号 → 展示信息。`/api/stats` 只下发一次批次表，这里建个索引。
   * ordinal 按**入库先后**数（最老的是第 1 批），和「第几新」的权重排名是反的 ——
   * 面板上写「第 1 批」应该指最早那批，不然读起来别扭。
   */
  function batchMetaMap() {
    const list = Array.isArray(snapshot?.batches) ? snapshot.batches : [];
    const map = new Map();
    list.forEach((batch, index) => {
      map.set(batch.id, {
        label: batch.label || batch.id,
        importedAt: batch.importedAt || null,
        count: Number(batch.count) || 0,
        ordinal: list.length - index,
        legacy: batch.id === "b00000000000000",
      });
    });
    return map;
  }
  // 账号行副标题：能看出「哪天进来的」就够了，批次全名放 tooltip。
  function batchNoteText(account) {
    const meta = batchMetaMap().get(account?.batchId);
    if (!account?.addedAt) {
      return { text: "入库时间未知", title: (meta?.label || "历史批次") + " · 0.10.x 之前导入，没有记录时间" };
    }
    const d = new Date(account.addedAt);
    if (Number.isNaN(d.getTime())) return { text: "", title: "" };
    const pad = (n) => String(n).padStart(2, "0");
    const date = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const title = meta
      ? `${meta.label} · 第 ${meta.ordinal} 批 · ${d.toLocaleString()} 入库`
      : `${d.toLocaleString()} 入库`;
    return { text: `${date} 入库`, title };
  }

  function slotLabelMap() {
    const map = new Map();
    for (const account of accountsOf()) {
      if (account.slotTag) map.set(account.slotTag, account.slotLabel || account.slotTag);
    }
    return map;
  }

  /** 槽位号 → 账号类型（普通号 / 一次性号），统一日志账号列旁边要显示。 */
  function slotGroupMap() {
    const map = new Map();
    for (const account of accountsOf()) {
      if (account.slotTag) map.set(account.slotTag, accountGroupOf(account));
    }
    return map;
  }

  function accountGroupPill(group) {
    const key = group === "normal" ? "normal" : "burner";
    const pill = el("span", "pill log-group-pill " + (key === "normal" ? "plan" : "neutral"),
      GROUP_LABELS[key]);
    pill.title = key === "normal"
      ? "普通号：正规邮箱 / 已完成邮箱验证"
      : "一次性号：批量导入的消耗号";
    return pill;
  }

  /** 错误码 → pill 颜色：号废了用 bad，临时的（限流/额度/超时/上游回文字）用 warn。 */
  function errorPillClass(code) {
    const value = String(code || "");
    if (/banned|token_invalid|unauthorized|reauth_failed/.test(value)) return "bad";
    // 上游的限流码不止 rate_limited 一种（rate_limit_exceeded / too_many_requests…），
    // 只匹配 rate_limited 会让最常见的 429 掉成灰色 neutral。
    if (/rate_limit|too_many_requests|quota|timeout|text_reply|upstream_error/.test(value)) return "warn";
    return "neutral";
  }

  function renderImageErrorLog() {
    const body = $("imageErrorLogRows");
    if (!body) return;
    body.replaceChildren();
    const items = imageErrorLog?.items || [];
    const info = $("imageErrorLogInfo");
    if (info) {
      info.textContent = imageErrorLog
        ? (items.length < (imageErrorLog.total || 0)
          ? `共 ${imageErrorLog.total} 条，显示最近 ${items.length} 条`
          : `共 ${items.length} 条 · 只留最近 500 条`)
        : "每个账号失败都会记一条，只留最近 500 条";
    }
    if (!items.length) {
      const row = el("tr", "empty-row");
      const cell = el("td", "",
        "还没有失败记录。生图失败（限流、额度用尽、封号、上游只回文字…）之后，这里会出现一条。");
      cell.colSpan = 5;
      row.append(cell);
      body.append(row);
      return;
    }
    const labels = slotLabelMap();
    for (const entry of items) {
      const row = el("tr");
      const time = el("td", "log-time", formatShortTime(entry.at));
      time.title = entry.at;

      // 「整单」那行是请求汇总：试了几个号 / 池子里一共几个号。
      // 池子 20 个、只试了 7 个的时候，「没轮到」必须一眼看得出来，
      // 否则会把一次预算耗尽误读成「全部号都挂了」。
      const acct = el("td");
      if (entry.kind === "request") {
        const tried = Number(entry.attempted ?? 0);
        const pool = Number(entry.poolSize ?? 0);
        const label = pool ? `整单 · 试 ${tried}/${pool}` : "整单";
        const name = el("span", "acct-name", label);
        if (entry.requestId) name.title = "request " + entry.requestId;
        acct.append(name);
        if (Number(entry.skipped) > 0) {
          acct.append(el("div", "cell-sub", `${entry.skipped} 个号没轮到`));
        }
      } else {
        const name = el("span", "acct-name", labels.get(entry.tag) || entry.tag || "—");
        if (entry.tag) name.title = entry.tag;
        acct.append(name);
      }

      const code = el("td");
      const pill = el("span", "pill " + errorPillClass(entry.code),
        errorLabel(entry.code) || entry.code || "—");
      const hint = errorHint(entry.code);
      if (hint) pill.title = hint;
      code.append(pill);

      // 两个状态码并排：左边是我们返回给客户端的，右边小字是上游真实给的。
      // 上游 200 + 一段文字时，只显示 502 会让人以为上游网关挂了。
      const status = el("td", "log-num" + (entry.status ? "" : " zero"),
        entry.status ? String(entry.status) : "—");
      if (entry.upstreamStatus && entry.upstreamStatus !== entry.status) {
        status.append(el("div", "cell-sub", `上游 ${entry.upstreamStatus}`));
        status.title = `我们返回 ${entry.status}，上游实际 ${entry.upstreamStatus}`;
      } else if (entry.upstreamStatus) {
        status.title = `上游实际也是 ${entry.upstreamStatus}`;
      }

      const message = el("td", "log-args", errorLogMessageText(entry));
      if (entry.message) message.title = entry.message;

      row.append(time, acct, code, status, message);
      body.append(row);
    }
  }

  // ---------- 运行日志：四路数据合成一条时间轴 ----------
  // 为什么合并：排查时的问题是「14:34 那一刻发生了什么」，不是「生图错误里有什么」。
  // 四份日志各有各的存储和字段，界面上先归一成 {at, type, who, ok, ms, text}，再按时间
  // 倒序排；原始条目塞进 title，需要细节时悬停就能看全。
  const LOG_SOURCE_TEXT = {
    image: "图片请求", text: "文本请求", pool: "池事件", cleanup: "清理", imageError: "生图错误",
    // 只用于「某一路读取失败」的提示，不是筛选类型。
    requests: "请求",
  };
  const LOG_SOURCE_CLASS = {
    image: "neutral", text: "neutral", pool: "neutral", cleanup: "warn", imageError: "bad",
  };
  const LOG_POOL_TEXT = {
    "sweep.run": "巡检完成",
    "sweep.error": "巡检失败",
    "sweep.guard": "巡检熔断",
    "policy.change": "策略变更",
    "account.parked": "账号被停",
    "account.released": "账号放回",
  };
  let logState = null;
  let logsLoading = false;

  function emptyLogState() {
    return { pool: null, requests: { items: [], seq: 0 }, image: null, cleanup: null };
  }

  async function loadLogs() {
    if (logsLoading) return;
    logsLoading = true;
    const info = $("logsInfo");
    if (info) info.textContent = "正在读取…";
    try {
      const [pool, requests, image, cleanup] = await Promise.all([
        api("logs?limit=200").catch((err) => ({ error: err.message })),
        api("requests?limit=200").catch((err) => ({ error: err.message })),
        api("image-errors?limit=200").catch((err) => ({ error: err.message })),
        api("images/cleanup-log?limit=200").catch((err) => ({ error: err.message })),
      ]);
      logState = {
        pool,
        requests: { ...(requests || {}), items: Array.isArray(requests?.items) ? requests.items.slice() : [] },
        image,
        cleanup,
      };
      renderLogs();
    } finally {
      logsLoading = false;
    }
  }

  /** 实时轮询到的请求增量并进时间轴；按 seq 去重，避免和首次拉取的 200 条重复。 */
  function mergeRequestRows(items) {
    if (!Array.isArray(items) || !items.length) return;
    if (!logState) logState = emptyLogState();
    const current = Array.isArray(logState.requests?.items) ? logState.requests.items : [];
    const seen = new Set(current.map((entry) => entry?.seq).filter((seq) => seq !== undefined));
    const merged = current.slice();
    for (const item of items) {
      if (item?.seq !== undefined && seen.has(item.seq)) continue;
      if (item?.seq !== undefined) seen.add(item.seq);
      merged.push(item);
    }
    merged.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
    logState.requests = { ...(logState.requests || {}), items: merged.slice(0, 300) };
  }

  function poolEventText(event) {
    const head = LOG_POOL_TEXT[event.kind] || event.kind;
    const bits = [];
    if (event.reason) bits.push(event.reason);
    if (typeof event.count === "number") bits.push(`${event.count} 个`);
    if (event.until) bits.push(`停到 ${formatShortTime(event.until)}`);
    if (event.strategy) bits.push(`→ ${event.strategy}`);
    if (Array.isArray(event.keys) && event.keys.length) bits.push(event.keys.join("、"));
    return bits.length ? `${head}：${bits.join(" · ")}` : head;
  }

  /** 四路数据归一成同一种行：什么时候、什么类型、哪个号、成没成、耗时、一句话摘要。 */
  function logRows() {
    const rows = [];
    for (const event of logState?.pool?.events || []) {
      rows.push({
        at: event.at,
        type: "pool",
        who: event.tag || "",
        group: event.group || "",
        // 池事件里只有 *.error / sweep.guard 是失败；其余是「发生了什么」，不算错。
        ok: event.ok !== false && !String(event.kind).endsWith(".error") && event.kind !== "sweep.guard",
        ms: typeof event.ms === "number" ? event.ms : null,
        text: poolEventText(event),
        raw: event,
      });
    }
    for (const entry of logState?.requests?.items || []) {
      const bits = [];
      if (entry.model) bits.push(entry.model);
      if (entry.code) bits.push(entry.code);
      if (entry.status) bits.push(String(entry.status));
      if (entry.reason) bits.push(entry.reason);
      if (entry.attempt && entry.attempt > 1) bits.push(`第 ${entry.attempt} 次`);
      rows.push({
        at: entry.at,
        type: entry.kind === "text" ? "text" : "image",
        who: entry.tag || "",
        group: entry.group || "",
        ok: entry.ok === true,
        ms: typeof entry.ms === "number" ? entry.ms : null,
        text: bits.join(" · ") || "—",
        raw: entry,
      });
    }
    for (const entry of logState?.image?.items || []) {
      const bits = [entry.kind === "request" ? "整单" : "单号"];
      if (entry.code) bits.push(entry.code);
      if (entry.status) bits.push(String(entry.status));
      if (entry.message) bits.push(String(entry.message).slice(0, 120));
      rows.push({
        at: entry.at,
        type: "imageError",
        who: entry.tag || entry.email || "",
        group: entry.group || "",
        ok: false,
        ms: typeof entry.ms === "number" ? entry.ms : null,
        text: bits.join(" · "),
        raw: entry,
      });
    }
    for (const entry of logState?.cleanup?.items || []) {
      rows.push({
        at: entry.at,
        type: "cleanup",
        who: "",
        ok: !(entry.failed > 0),
        ms: null,
        text: `${CLEANUP_TRIGGER_TEXT[entry.trigger] || entry.trigger} · 删除 ${entry.deleted ?? 0}`
          + ` · 释放 ${entry.bytes ? formatBytes(entry.bytes) : "—"}`
          + (entry.failed ? ` · 失败 ${entry.failed}` : ""),
        raw: entry,
      });
    }
    return rows.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  }

  function logDuration(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "—";
    return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
  }

  function logResultText(item) {
    if (item.ok) return item.type === "pool" || item.type === "cleanup" ? "完成" : "成功";
    return item.type === "pool" ? "异常" : "失败";
  }

  function renderLogs() {
    const body = $("logsRows");
    if (!body) return;
    const type = $("logsSource")?.value || "";
    const onlyFail = $("logsOnlyFail")?.checked === true;
    const all = logRows();
    const rows = all.filter((row) => (!type || row.type === type) && (!onlyFail || !row.ok));

    const info = $("logsInfo");
    if (info) {
      const failedSources = [
        ["pool", logState?.pool],
        ["requests", logState?.requests],
        ["imageError", logState?.image],
        ["cleanup", logState?.cleanup],
      ].filter(([, value]) => value?.error).map(([key]) => LOG_SOURCE_TEXT[key] || key);
      const base = rows.length < all.length
        ? `共 ${all.length} 条，筛后 ${rows.length} 条`
        : `共 ${all.length} 条`;
      info.textContent = failedSources.length
        ? `${base} · ${failedSources.join("/")} 读取失败`
        : base;
    }

    body.replaceChildren();
    if (!rows.length) {
      const row = el("tr", "empty-row");
      const cell = el("td", "", all.length
        ? "当前筛选下没有记录。"
        : "还没有日志。等巡检跑一次、或发一个请求之后再来看看。");
      cell.colSpan = 6;
      row.append(cell);
      body.append(row);
      return;
    }
    const groupMap = slotGroupMap();
    for (const item of rows.slice(0, 300)) {
      const row = el("tr");
      const time = el("td", "log-time", formatShortTime(item.at));
      time.title = item.at;
      const typeTd = el("td", "");
      typeTd.append(el("span", "pill " + (LOG_SOURCE_CLASS[item.type] || "neutral"),
        LOG_SOURCE_TEXT[item.type] || item.type));
      const who = el("td", "log-who");
      if (item.who) {
        who.title = item.who;
        const cell = el("span", "log-who-cell");
        cell.append(el("span", "acct-name", item.who));
        const group = item.group || groupMap.get(item.who) || "";
        if (group) cell.append(accountGroupPill(group));
        who.append(cell);
      } else {
        who.textContent = "—";
      }
      const result = el("td", "");
      result.append(el("span", "pill " + (item.ok ? "good" : "bad"), logResultText(item)));
      const ms = el("td", "log-num", logDuration(item.ms));
      const text = el("td", "log-args", item.text);
      text.title = JSON.stringify(item.raw).slice(0, 900);
      row.append(time, typeTd, who, result, ms, text);
      body.append(row);
    }
  }

  /** 原文列：请求汇总那行把耗时和「没轮到」摆在前面，光看错误码看不出这两件事。 */
  function errorLogMessageText(entry) {
    const bits = [];
    if (entry.kind === "request") {
      if (Number(entry.ms) > 0) bits.push(`${(Number(entry.ms) / 1000).toFixed(1)}s`);
      if (Number(entry.skipped) > 0) bits.push(`${entry.skipped} 个号没轮到`);
    }
    if (entry.message) bits.push(entry.message);
    return bits.join(" · ") || "—";
  }

  async function clearImageErrorLog() {
    const sure = await confirmAction({
      title: "清空生图错误日志",
      message: "只删掉这份记录，不会动账号和账本。清空之后历史失败原因就查不回来了。",
      confirmText: "清空日志",
    });
    if (!sure) return;
    try {
      const result = await api("image-errors/clear", {});
      imageErrorLog = { total: 0, items: [] };
      renderImageErrorLog();
      notice(`已清空 ${result.removed || 0} 条错误记录`);
    } catch (err) {
      notice(err.message, true);
    }
  }

  // 设置页的「立即清理」：不受保留天数和时段限制，跟图片页原来的「执行清理」是同一个动作。
  async function purgeFromSettings() {
    const days = Number($("settingsPurgeDays").value);
    if (!Number.isFinite(days) || days < 1) {
      notice("清理天数要填 1 以上", true);
      return;
    }
    const status = $("settingsPurgeStatus");
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    let preview;
    try {
      // 先问服务端「早于 N 天的一共有多少」，确认框里才能写准确数字和总大小。
      preview = await api(imageQuery({ namesOnly: true, from: "", to: cutoff }));
    } catch (err) {
      notice(err.message, true);
      return;
    }
    if (!preview.total) {
      status.textContent = "";
      notice(`没有早于 ${days} 天的图片`);
      return;
    }
    const sure = await confirmAction({
      title: "清理旧图片",
      message: `将删除 ${preview.total} 张早于 ${days} 天的图片，共 ${formatBytes(preview.bytes)}。` +
        "已经发出去的链接会立即 404，无法恢复。这次清理不改全局保留天数。",
      confirmText: "确认删除",
    });
    if (!sure) return;
    status.textContent = "正在清理…";
    try {
      const result = await api("images/purge", { olderThanDays: days });
      const failed = result.failed || [];
      status.textContent = failed.length
        ? `清理了 ${result.deleted} 张，失败 ${failed.length} 张`
        : `已清理 ${result.deleted} 张早于 ${days} 天的图片`;
      // 图片列表和日志都可能变了：列表在后台静默刷一次（用户可能没打开图片页）。
      await Promise.all([loadImages({ reset: true, quiet: true }), loadCleanupLog()]);
    } catch (err) {
      status.textContent = "";
      notice(err.message, true);
    }
  }

  function renderImageRows(data) {
    const body = $("imageRows");
    body.replaceChildren();
    const items = data?.items || [];
    if (!items.length) {
      const row = el("tr", "empty-row");
      const cell = el("td", "", data && data.allCount ? "当前筛选没有图片" : "还没有生成过图片");
      cell.colSpan = 5;
      row.append(cell);
      body.append(row);
      return;
    }
    for (const item of items) {
      const row = el("tr", "image-row");
      row.dataset.name = item.name;
      if (imageState.selection.has(item.name)) row.classList.add("selected");

      const pick = el("td", "pick");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = imageState.selection.has(item.name);
      box.setAttribute("aria-label", "选择 " + item.name);
      box.addEventListener("click", (event) => {
        event.stopPropagation();
        pickImage(item.name, box.checked, event.shiftKey);
      });
      pick.append(box);

      const thumb = el("td", "thumb");
      thumb.append(imageThumb(item.name, 56));

      const nameCell = el("td", "mono image-name", item.name);
      nameCell.title = item.name;
      row.append(
        pick,
        thumb,
        nameCell,
        el("td", "", formatBytes(item.size)),
        el("td", "muted", formatShortTime(new Date(item.mtime).toISOString())),
      );
      body.append(row);
    }
  }

  function imageThumb(name, size) {
    const img = document.createElement("img");
    img.src = imageFileUrl(name);
    // 上千张也只加载看得见的那几屏；缩略图由本地服务透传，不额外缩图。
    img.loading = "lazy";
    img.decoding = "async";
    img.alt = "";
    img.width = size;
    img.height = size;
    return img;
  }

  /** 复选框 / 空格键选中（列表与网格共用）：按住 Shift 时按上次点过的位置连选一段。 */
  function pickImage(name, checked, shiftKey) {
    if (shiftKey && imageState.lastClicked) selectImageRange(imageState.lastClicked, name);
    else toggleImage(name, checked);
    imageState.lastClicked = name;
    renderImageList();
    renderImageBatchBar();
  }

  function renderImageGrid(data) {
    const host = $("imageGrid");
    host.replaceChildren();
    const items = data?.items || [];
    if (!items.length) {
      host.append(el("p", "empty-row", data && data.allCount ? "当前筛选没有图片" : "还没有生成过图片"));
      return;
    }
    for (const item of items) {
      const selected = imageState.selection.has(item.name);
      const stamp = formatShortTime(new Date(item.mtime).toISOString());
      const card = el("article", selected ? "image-card selected" : "image-card");
      card.dataset.name = item.name;
      card.tabIndex = 0;
      card.setAttribute("role", "checkbox");
      card.setAttribute("aria-checked", selected ? "true" : "false");
      card.title = `${item.name}\n${formatBytes(item.size)} · ${stamp}`;

      // 用 span 而不是 label 包复选框：点卡片靠 mousedown 选中，点方框走 checkbox 自己的
      // click，两者不能互相触发，否则一次点击会被算成两次。
      const pick = el("span", "image-card-pick");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = selected;
      box.setAttribute("aria-label", "选择 " + item.name);
      box.addEventListener("click", (event) => {
        event.stopPropagation();
        pickImage(item.name, box.checked, event.shiftKey);
      });
      pick.append(box);

      const meta = el("div", "image-card-meta");
      const name = el("span", "image-card-name mono", item.name);
      name.title = item.name;
      meta.append(name, el("span", "image-card-sub", `${formatBytes(item.size)} · ${stamp}`));

      card.append(pick, imageThumb(item.name, 180), meta);
      // 卡片本身就是 checkbox 角色，空格 / 回车也能选。
      card.addEventListener("keydown", (event) => {
        if (event.key !== " " && event.key !== "Enter") return;
        event.preventDefault();
        pickImage(item.name, !imageState.selection.has(item.name), event.shiftKey);
      });
      host.append(card);
    }
  }

  function renderImageBatchBar() {
    const count = imageState.selection.size;
    $("imageBatchCount").textContent = `已选 ${count} 张`;
    $("imageBatchCount").title = count ? `共 ${formatBytes(selectedBytes())}` : "";
    $("imageDelete").disabled = count === 0;
  }

  function renderImagePager(data) {
    const total = data?.total || 0;
    const page = Math.floor(imageState.offset / IMAGE_PAGE_SIZE) + 1;
    const pages = Math.max(1, Math.ceil(total / IMAGE_PAGE_SIZE));
    $("imagePageInfo").textContent = total
      ? `第 ${page} / ${pages} 页 · 本页 ${(data.items || []).length} 张`
      : "没有图片";
    $("imagePrev").disabled = imageState.offset <= 0;
    $("imageNext").disabled = imageState.offset + IMAGE_PAGE_SIZE >= total;
  }

  function toggleImage(name, checked) {
    if (checked) imageState.selection.add(name);
    else imageState.selection.delete(name);
  }

  /** 选中 anchor→current 这一段。返回是否真的变了 —— 变了才重绘，
   *  否则「重绘 → 鼠标下换了个新节点 → 又触发 mouseover」会死循环。 */
  function selectImageRange(anchor, current) {
    const items = imageState.data?.items || [];
    const a = items.findIndex((item) => item.name === anchor);
    const b = items.findIndex((item) => item.name === current);
    if (a < 0 || b < 0) return false;
    let changed = false;
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) {
      const name = items[i].name;
      if (!imageState.selection.has(name)) {
        imageState.selection.add(name);
        changed = true;
      }
    }
    return changed;
  }

  async function deleteSelectedImages() {
    const names = [...imageState.selection];
    if (!names.length) return;
    const sure = await confirmAction({
      title: "删除图片",
      message: `将删除 ${names.length} 张图片，共 ${formatBytes(selectedBytes())}。` +
        "已经发出去的链接会立即 404，无法恢复。",
      confirmText: "确认删除",
    });
    if (!sure) return;
    await runImageDelete(names);
  }

  async function runImageDelete(names) {
    const status = $("imageBatchStatus");
    status.textContent = `正在删除 ${names.length} 张…`;
    const failed = [];
    let deleted = 0;
    for (let i = 0; i < names.length; i += IMAGE_DELETE_CHUNK) {
      const chunk = names.slice(i, i + IMAGE_DELETE_CHUNK);
      try {
        const result = await api("images/delete", { names: chunk });
        deleted += result.deleted || 0;
        failed.push(...(result.failed || []));
      } catch (err) {
        failed.push({ name: `第 ${i + 1}–${i + chunk.length} 张`, reason: err.message });
      }
    }
    // 删成功的从选择里拿掉；失败的留着，用户可以直接重试。
    const failedNames = new Set(failed.map((item) => item.name));
    for (const name of names) if (!failedNames.has(name)) imageState.selection.delete(name);
    status.textContent = failed.length
      ? `成功 ${deleted} 张，失败 ${failed.length} 张（${failed.slice(0, 3).map((f) => f.reason).join("；")}${failed.length > 3 ? "…" : ""}）`
      : `已删除 ${deleted} 张`;
    await Promise.all([loadImages(), loadCleanupLog()]);
  }

  async function selectAllFilteredImages() {
    try {
      const result = await api(imageQuery({ namesOnly: true }));
      rememberImages(result.items);
      imageState.selection.clear();
      for (const item of result.items) imageState.selection.add(item.name);
      renderImageList();
      renderImageBatchBar();
      $("imageBatchStatus").textContent = `已选中筛选结果 ${result.items.length} 张`;
    } catch (err) {
      notice(err.message, true);
    }
  }

  // ---------- 运行面板（实时） ----------
  // 数据源两个：
  //   /api/dashboard —— 全量快照（容量、15 分钟指标、预测、活跃度）+ 最近 30 条日志
  //   /api/requests  —— 按 seq 游标增量拉取，纯内存，每 2 秒一次
  // 只在「运行」页且勾了「实时」且页面可见时才轮询，切走立刻停，不留后台请求。
  const liveState = {
    seq: 0, rows: [], timer: null, loading: false, polling: false,
    since: null, pid: null, updatedAt: 0, payload: null,
  };
  const LIVE_POLL_MS = 2000;
  const LIVE_ROW_CAP = 150;

  function liveSecs(ms) {
    const n = Number(ms);
    return Number.isFinite(n) && n >= 0 ? (n / 1000).toFixed(1) + "s" : "—";
  }
  // formatDuration 按分钟取整，几十秒的预测会显示成「0 分钟」，这里兜一下。
  function liveEtaText(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return "—";
    if (n < 60_000) return "不到 1 分钟";
    return formatDuration(n);
  }
  function livePct(ratio) {
    return typeof ratio === "number" && Number.isFinite(ratio) ? Math.round(ratio * 100) + "%" : "—";
  }

  function liveStatusText() {
    const bits = [];
    if (liveState.updatedAt) {
      bits.push("更新于 " + new Date(liveState.updatedAt).toLocaleTimeString());
    }
    if (liveState.pid) bits.push("进程 #" + liveState.pid);
    // ring 是进程内的：重启就清空，所以必须把「从什么时候开始记的」写出来，
    // 否则看到 0 条会以为没请求，其实只是刚重启。
    if (liveState.since) bits.push("自 " + formatShortTime(new Date(liveState.since).toISOString()) + " 起");
    if (liveState.seq) bits.push(`累计 ${liveState.seq} 条`);
    return bits.join(" · ");
  }

  function renderLiveCards(data) {
    const host = $("liveCards");
    host.replaceChildren();
    const cap = data?.capacity || {};
    const metrics = data?.metrics || {};
    const util = data?.utilization || {};
    host.append(
      imageStatCard(
        "可用账号",
        `${cap.active ?? 0} / ${cap.total ?? 0}`,
        `限流 ${cap.limited ?? 0} · 失效 ${cap.dead ?? 0} · 未检测 ${cap.unchecked ?? 0}`,
        "◎",
      ),
      imageStatCard(
        "成功率 15 分钟",
        livePct(metrics.successRate),
        `${metrics.ok ?? 0} 成 / ${metrics.fail ?? 0} 败`,
        "✓",
      ),
      imageStatCard(
        "P95 耗时",
        liveSecs(metrics.p95),
        `P50 ${liveSecs(metrics.p50)} · 首字 P95 ${liveSecs(metrics.ttfbP95)}`,
        "⏱",
      ),
      imageStatCard(
        "在飞请求",
        String(metrics.inflight ?? 0),
        "图片链路正在处理中的请求数",
        "⇄",
      ),
      imageStatCard(
        "额度利用率",
        livePct(util.ratio),
        util.atCheck ? `剩 ${util.remaining} / 检测时 ${util.atCheck}` : "还没有额度检测快照",
        "▤",
      ),
      imageStatCard(
        "文本限流",
        String(cap.textLimited ?? 0),
        `文本 ${cap.totalTextSuccess ?? 0} 成 / ${cap.totalTextFail ?? 0} 败`,
        "T",
      ),
    );
  }

  // 预测 / 活跃度都是「一条 = 名称 + 数值 + 备注 + 横条」，共用一个渲染器。
  function liveBarRow({ label, title, value, note, noteTitle, ratio, warn }) {
    const row = el("div", "live-row");
    const name = el("div", "fail-label", label);
    if (title) name.title = title;
    const num = el("div", "live-num", value);
    const tail = el("div", "live-note", note);
    if (noteTitle) tail.title = noteTitle;
    const track = el("div", "live-track");
    const fill = el("div", "live-fill" + (warn ? " warn" : ""));
    fill.style.width = Math.max(4, Math.min(100, Math.round(ratio * 100))) + "%";
    track.append(fill);
    row.append(name, num, tail, track);
    return row;
  }

  function renderLiveForecast(data) {
    const host = $("liveForecast");
    host.replaceChildren();
    const items = Array.isArray(data?.forecast?.items) ? data.forecast.items : [];
    const count = Number(data?.forecast?.count) || 0;
    $("liveForecastInfo").textContent = count ? `${count} 个号有耗尽预测` : "";
    if (!items.length) {
      host.append(el("div", "insight-empty",
        "暂无预测。需要「检测时的额度」和「当前额度」有差值，且近 6 小时内有消耗。"));
      return;
    }
    const labels = slotLabelMap();
    const maxQuota = Math.max(...items.map((item) => Number(item.imageQuota) || 0), 1);
    for (const item of items) {
      const name = labels.get(item.slotTag) || item.slotLabel || item.slotTag || "—";
      host.append(liveBarRow({
        label: name,
        title: item.slotTag,
        value: `剩 ${item.imageQuota}`,
        note: liveEtaText(item.etaExhaustMs),
        noteTitle: `预计 ${formatShortTime(item.etaAt)} 耗尽` +
          (item.burnRatePerHour ? ` · 约 ${item.burnRatePerHour} 次/小时` : ""),
        ratio: (Number(item.imageQuota) || 0) / maxQuota,
        // 一小时以内要打空的标红：这时候该去补号或者调整分流了。
        warn: Number(item.etaExhaustMs) < 3_600_000,
      }));
    }
  }

  function renderLiveActivity(data) {
    const host = $("liveActivity");
    host.replaceChildren();
    const rows = Array.isArray(data?.activity) ? data.activity : [];
    $("liveActivityInfo").textContent = rows.length ? `近 1 小时 · ${rows.length} 个账号` : "";
    if (!rows.length) {
      host.append(el("div", "insight-empty", "近 1 小时没有请求记录（进程重启后计数会清零）。"));
      return;
    }
    const labels = slotLabelMap();
    const top = Math.max(...rows.map((row) => Number(row.count) || 0), 1);
    for (const row of rows) {
      host.append(liveBarRow({
        label: labels.get(row.tag) || row.tag,
        title: row.tag,
        value: String(row.count),
        note: `${row.ok}/${row.count}` + (row.avgMs ? ` · ${liveSecs(row.avgMs)}` : ""),
        noteTitle: `成功 ${row.ok} · 失败 ${row.fail}` +
          (row.avgMs ? ` · 平均 ${row.avgMs}ms` : ""),
        ratio: (Number(row.count) || 0) / top,
        warn: Number(row.fail) > Number(row.ok),
      }));
    }
  }

  function renderLiveBatches(data) {
    const host = $("liveBatches");
    host.replaceChildren();
    const rows = Array.isArray(data?.batches) ? data.batches : [];
    $("liveBatchInfo").textContent = rows.length
      ? `${rows.length} 个批次 · 最新批次权重 ×1.25`
      : "";
    if (!rows.length) {
      host.append(el("div", "insight-empty", "还没有导入批次信息。"));
      return;
    }
    const maxQuota = Math.max(...rows.map((row) => Number(row.quota) || 0), 1);
    for (const row of rows) {
      const rate = typeof row.successRate === "number"
        ? Math.round(row.successRate * 100) + "%"
        : "—";
      host.append(liveBarRow({
        label: row.label,
        title: `导入 ${row.importedAt ? new Date(row.importedAt).toLocaleString() : "时间未知"}` +
          ` · 来源 ${row.source || "未知"} · ${row.id}`,
        value: `${row.accounts} 个`,
        note: `${rate} 成功`,
        noteTitle: `成功 ${row.success} · 失败 ${row.fail} · 可用 ${row.usable}` +
          ` · 限流 ${row.limited} · 失效 ${row.dead} · 剩余额度 ${row.quota}`,
        ratio: (Number(row.quota) || 0) / maxQuota,
        // 成功率低于一半的批次标红：这就是「该不该继续给它权重」的判断信号。
        warn: typeof row.successRate === "number" && row.successRate < 0.5,
      }));
    }
  }

  // 增量合并：reset 表示服务端 seq 比我们的游标还小（进程重启过），整段替换。
  function applyRequestBatch(payload) {
    const items = Array.isArray(payload?.items) ? payload.items : [];
    if (payload?.reset) {
      liveState.rows = items.slice();
      if (logState?.requests) logState.requests.items = items.slice();
    } else if (items.length) {
      liveState.rows = liveState.rows.concat(items);
    }
    if (liveState.rows.length > LIVE_ROW_CAP) {
      liveState.rows = liveState.rows.slice(-LIVE_ROW_CAP);
    }
    const seq = Number(payload?.seq);
    if (Number.isFinite(seq)) liveState.seq = seq;
    if (payload?.since) liveState.since = payload.since;
    if (payload?.pid) liveState.pid = payload.pid;
    // 运行指标与统一日志共用同一份请求增量：只合并一次，不额外打 4 个日志接口。
    mergeRequestRows(items);
    renderLogs();
    $("liveStatus").textContent = liveStatusText();
  }

  async function loadDashboard() {
    const payload = await api("dashboard");
    liveState.payload = payload;
    liveState.updatedAt = Date.now();
    renderLiveCards(payload);
    renderLiveForecast(payload);
    renderLiveActivity(payload);
    renderLiveBatches(payload);
    const recent = payload?.recent || {};
    liveState.rows = Array.isArray(recent.items) ? recent.items.slice() : [];
    liveState.seq = Number(recent.seq) || 0;
    liveState.since = recent.since || null;
    liveState.pid = recent.pid || null;
    mergeRequestRows(liveState.rows);
    renderLogs();
    $("liveStatus").textContent = liveStatusText();
  }

  async function pollLiveRequests() {
    // 全量刷新在跑时先跳过这一拍：否则旧游标拉回来的增量会被全量结果覆盖。
    if (liveState.polling || liveState.loading) return;
    liveState.polling = true;
    try {
      applyRequestBatch(await api(`requests?since=${liveState.seq}&limit=100`));
    } catch (error) {
      // 轮询失败不弹全局错误条：多半是插件服务正在重启，下一次自己会好。
      $("liveStatus").textContent = error.message || "实时日志拉取失败";
    } finally {
      liveState.polling = false;
    }
  }

  // 页面直接落在「运行日志」页时，setup() 先 tab() 再 refreshData()，此时 snapshot 还是
  // null，slotLabelMap() 为空 —— 账号列只能显示 s<sha10> 槽位号。等 /api/stats 回来
  // 后重画一次，把邮箱标签补上；轮询只推新行，不会自己修好预测/活跃度两块。
  function renderLiveLabels() {
    if (!liveState.payload) return;
    renderLiveForecast(liveState.payload);
    renderLiveActivity(liveState.payload);
    renderLiveBatches(liveState.payload);
    renderLogs();
  }

  function stopLive() {
    if (liveState.timer) {
      clearInterval(liveState.timer);
      liveState.timer = null;
    }
  }

  function liveWanted() {
    return activeTab === "runLogs" && $("liveAuto")?.checked === true && !document.hidden;
  }

  // 只负责开/关定时器；数据拉取由 startLive（全量）和 pollLiveRequests（增量）负责。
  function syncLive() {
    stopLive();
    if (!liveWanted()) return;
    liveState.timer = setInterval(pollLiveRequests, LIVE_POLL_MS);
  }

  async function startLive() {
    if (liveState.loading) return;
    liveState.loading = true;
    try {
      await loadDashboard();
    } catch (error) {
      $("liveStatus").textContent = error.message || "运行数据加载失败";
      return;
    } finally {
      liveState.loading = false;
    }
    syncLive();
  }

  function tab(next) {
    activeTab = next;
    document.querySelectorAll(".tab").forEach((button) => {
      const selected = button.dataset.tab === next;
      button.classList.toggle("active", selected);
      button.setAttribute("aria-selected", selected ? "true" : "false");
    });
    hidden("overviewPanel", next !== "stats");
    hidden("importPanel", next !== "import");
    hidden("runLogsPanel", next !== "runLogs");
    hidden("imagesPanel", next !== "images");
    hidden("settingsPanel", next !== "settings");
    // 导入页没有对应的 tab —— 它是导航右侧那个按钮。这里给按钮加个「正在这里」的圈，
    // 否则点进导入页后整排 tab 全是灰的，看着像什么都没选中。
    $("goImport")?.classList.toggle("is-on", next === "import");
    // 图片页 / 设置页的数据量跟账号页无关，切过去才拉
    //（服务端有 30 秒目录缓存，重复切不贵）。
    if (next === "images") loadImages();
    // 运行日志页：运行指标 + 统一时间轴（四路合一）+ 两张明细表，一起拉。
    if (next === "runLogs") {
      void startLive();
      loadLogs();
      loadCleanupLog();
      loadImageErrorLog();
    }
    if (next === "settings") loadPolicy();
    // 运行指标每 2 秒轮询一次，切走必须立刻停，否则会在后台一直打本地服务。
    if (next !== "runLogs") stopLive();
  }

  function setup() {
    // tab：总览 / 图片 / 设置。导入页不占 tab，走导航右侧的「+ 导入账号」。
    // data-tab 沿用 stats / import / images，这样 #action=manage-pool、
    // #action=stats、#action=batch-import 几个深链不用改。
    document.querySelectorAll(".tab").forEach((button) =>
      button.addEventListener("click", () => tab(button.dataset.tab)));
    const openImport = () => {
      tab("import");
      $("pasteAccounts").focus();
    };
    $("goImport").addEventListener("click", openImport);
    $("goImportEmpty")?.addEventListener("click", openImport);
    $("goSettingsFromImages")?.addEventListener("click", () => {
      setSettingsSection("images");
      tab("settings");
    });
    document.querySelectorAll(".settings-nav-btn").forEach((button) =>
      button.addEventListener("click", () => setSettingsSection(button.dataset.settingsSection)));

    // 调度策略：保存按钮 + 批量分级。
    $("policySave")?.addEventListener("click", () => { void savePolicy(); });
    $("policyNormalWeight")?.addEventListener("input", renderGroupWeightPreview);
    $("sweepSave")?.addEventListener("click", () => { void savePolicy(); });
    $("sweepRunNow")?.addEventListener("click", () => { void runSweepNow(); });
    $("sweepApplyRecommend")?.addEventListener("click", applySweepRecommend);
    document.querySelectorAll(".batch-tier").forEach((button) =>
      button.addEventListener("click", () => { void setBatchTier(button.dataset.tier); }));
    document.querySelectorAll(".batch-group").forEach((button) =>
      button.addEventListener("click", () => { void setBatchGroup(button.dataset.group); }));

    // 运行面板：刷新 = 重新拉一次全量快照；实时开关只控制增量轮询。
    $("liveRefresh")?.addEventListener("click", () => { void startLive(); });
    $("liveAuto")?.addEventListener("change", () => syncLive());
    // 页面切到后台就停轮询（iframe 被隐藏时定时器还在跑，白打本地服务）；
    // 回到前台重新拉全量，避免只看到增量、错过这期间的全局变化。
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) stopLive();
      else if (activeTab === "runLogs") void startLive();
    });

    $("checkPaste").addEventListener("click", async () => {
      if (busy) return;
      await previewText($("pasteAccounts").value, "文本框内容");
    });
    $("clearPaste").addEventListener("click", () => {
      if (busy) return;
      $("pasteAccounts").value = "";
      preview = null;
      previewSource = "";
      jobStates.clear();
      hidden("previewBox", true);
      $("fileName").textContent = "文件内容会直接填入下方文本框；若某行格式不对可直接改好后再导入";
      updateLineCounter();
      setBusy(false);
      notice("已清空输入框");
    });
    $("pasteAccounts").addEventListener("input", () => {
      if (!$("pasteAccounts").value.trim()) {
        preview = null;
        previewSource = "";
        hidden("previewBox", true);
      }
      updateLineCounter();
      setBusy(busy);
    });
    $("skipInvalid").addEventListener("change", () => setBusy(busy));

    // ---------- 浏览器 OAuth 登录 ----------
    // 前端只轮询状态、转交粘贴回来的回调；token 从服务端直接进 vault，不经过页面。
    let oauthPoll = null;
    let oauthId = "";
    const OAUTH_STATE_TEXT = {
      waiting: "等待浏览器授权…",
      exchanging: "正在换取 token…",
    };
    function stopOAuthPoll() {
      if (oauthPoll) { clearInterval(oauthPoll); oauthPoll = null; }
    }
    function setOAuthState(text, isError = false) {
      const el = $("oauthState");
      if (!el) return;
      el.textContent = text;
      el.style.color = isError ? "var(--danger)" : "";
    }
    function settleOAuth(ok, message) {
      stopOAuthPoll();
      oauthId = "";
      setOAuthState(message, !ok);
      if (ok) {
        notice(message);
        refreshData({ quiet: true }).catch(() => {});
      }
    }
    function pollOAuth() {
      if (!oauthId) { stopOAuthPoll(); return; }
      api("oauth/status").then((snap) => {
        if (!snap?.active) return;
        if (snap.id && snap.id !== oauthId) return; // 被新的一条授权顶掉了
        const state = snap.state;
        if (OAUTH_STATE_TEXT[state]) { setOAuthState(OAUTH_STATE_TEXT[state]); return; }
        if (state === "done") {
          const label = snap.accountLabel || "账号";
          const plan = snap.planType ? `（${snap.planType}）` : "";
          $("oauthUrl").value = "";
          $("oauthCallback").value = "";
          settleOAuth(true, `已入池：${label}${plan}`);
          hidden("oauthPanel", true);
        } else if (state === "failed") {
          settleOAuth(false, snap.error || "授权失败，请重试");
        } else if (state === "canceled") {
          settleOAuth(false, "已取消授权");
        }
      }).catch(() => {});
    }
    $("oauthLogin").addEventListener("click", async () => {
      const button = $("oauthLogin");
      button.disabled = true;
      hidden("oauthPanel", false);
      setOAuthState("正在生成授权链接…");
      $("oauthUrl").value = "";
      $("oauthCallback").value = "";
      try {
        const res = await api("oauth/start", {
          open: true,
          group: selectedImportGroup(),
          proxy: $("proxyInput").value.trim(),
        });
        oauthId = res.id || "";
        $("oauthUrl").value = res.url || "";
        // 回调监听没起来不是死路：链接照样能用，只是要手动粘回来。
        const blocked = res.callbackBlocked === "busy"
          ? "本机 1455 端口被占用：请复制链接到浏览器打开，再手动粘贴回调"
          : res.callbackBlocked === "reserved"
            ? "系统不允许监听 1455 端口：请复制链接到浏览器打开，再手动粘贴回调"
            : "";
        if (blocked) setOAuthState(blocked, true);
        else if (res.openError) setOAuthState(`没能自动打开浏览器：${res.openError}`, true);
        else setOAuthState(OAUTH_STATE_TEXT.waiting);
        stopOAuthPoll();
        oauthPoll = setInterval(pollOAuth, 1500);
      } catch (err) {
        setOAuthState(err.message, true);
      } finally {
        button.disabled = false;
      }
    });
    $("oauthOpen").addEventListener("click", async () => {
      try {
        await api("oauth/open", {});
      } catch (err) {
        setOAuthState(err.message, true);
      }
    });
    $("oauthCopy").addEventListener("click", async () => {
      const value = $("oauthUrl").value;
      if (!value) return setOAuthState("还没有授权链接，先点「浏览器登录」", true);
      try {
        await navigator.clipboard.writeText(value);
        setOAuthState("授权链接已复制");
      } catch {
        // 沙箱 iframe 里剪贴板可能被拒：退化成选中文本让用户自己复制。
        $("oauthUrl").select();
        setOAuthState("已选中链接，请按 Ctrl/Cmd+C 复制");
      }
    });
    $("oauthSubmit").addEventListener("click", async () => {
      const callback = $("oauthCallback").value.trim();
      if (!callback) return setOAuthState("请先粘贴浏览器跳转后的完整回调链接", true);
      setOAuthState("正在校验回调…");
      try {
        const snap = await api("oauth/callback", { callback });
        if (snap?.state === "done") {
          const label = snap.accountLabel || "账号";
          $("oauthUrl").value = "";
          $("oauthCallback").value = "";
          settleOAuth(true, `已入池：${label}`);
          hidden("oauthPanel", true);
        } else {
          setOAuthState(snap?.error || "回调未被接受，请检查链接是否完整", true);
        }
      } catch (err) {
        setOAuthState(err.message, true);
      }
    });
    $("oauthCancel").addEventListener("click", async () => {
      try { await api("oauth/cancel", {}); } catch {}
      settleOAuth(false, "已取消授权");
      hidden("oauthPanel", true);
    });
    // 导入页和总览页的代理框互相同步：填一次两边都生效。
    $("proxyInput").addEventListener("input", () => {
      $("poolProxyInput").value = $("proxyInput").value;
    });
    $("poolProxyInput").addEventListener("input", () => {
      $("proxyInput").value = $("poolProxyInput").value;
    });
    $("selectFile").addEventListener("click", (event) => {
      event.stopPropagation(); $("fileInput").click();
    });
    $("dropzone").addEventListener("click", (event) => {
      if (!busy && event.target !== $("selectFile")) $("fileInput").click();
    });
    $("dropzone").addEventListener("keydown", (event) => {
      if (!busy && ["Enter", " "].includes(event.key)) { event.preventDefault(); $("fileInput").click(); }
    });
    $("fileInput").addEventListener("change", (event) => {
      loadText(event.target.files?.[0]);
      event.target.value = "";
    });
    $("dropzone").addEventListener("dragover", (event) => {
      event.preventDefault(); $("dropzone").classList.add("dragging");
    });
    $("dropzone").addEventListener("dragleave", () => $("dropzone").classList.remove("dragging"));
    $("dropzone").addEventListener("drop", (event) => {
      event.preventDefault(); $("dropzone").classList.remove("dragging");
      loadText(event.dataTransfer?.files?.[0]);
    });
    $("consent").addEventListener("change", () => setBusy(busy));
    $("startButton").addEventListener("click", begin);
    $("cancelButton").addEventListener("click", cancel);
    $("againButton").addEventListener("click", () => {
      stopPolling(); preview = null; previewSource = ""; jobStates.clear();
      hidden("previewBox", true); hidden("progressBox", true);
      $("fileName").textContent = "文件内容会直接填入下方文本框；若某行格式不对可直接改好后再导入";
      $("pasteAccounts").value = "";
      updateLineCounter();
      $("cancelButton").textContent = "停止导入"; $("cancelButton").disabled = false;
      setBusy(false);
      $("pasteAccounts").focus();
      notice("文本框已清空，可以继续批量追加下一批账号到同一个号池");
    });

    $("refreshAccounts").addEventListener("click", () =>
      withOp("refreshAccounts", "刷新中…", () => refreshData()));
    $("refreshAllPool").addEventListener("click", () => { void refreshAllSmart(); });
    $("syncProviders")?.addEventListener("click", () =>
      withOp("syncProviders", "同步中…", syncProvidersNow));
    $("refreshStatsQuota")?.addEventListener("click", () =>
      withOp("refreshStatsQuota", "刷新中…", (progress) => refreshAccounts({ all: true, quotaOnly: true }, progress)));

    // 全选：表头复选框和批量栏复选框是同一个动作，作用范围都是「当前筛选结果」。
    for (const id of ["pickAll", "poolPickAll"]) {
      $(id)?.addEventListener("change", (event) => {
        deadFilter = "";
        togglePickAll(event.target.checked);
      });
    }
    $("poolBatchAuth")?.addEventListener("click", () => { void batchRefreshAuth(); });
    $("poolBatchCheck")?.addEventListener("click", batchRefreshQuota);
    $("poolBatchRemove")?.addEventListener("click", batchRemoveAccounts);
    $("poolBatchClear")?.addEventListener("click", () => {
      selectedIds.clear();
      deadFilter = "";
      renderDeadGroups();
      renderTable();
      renderBatchBar();
    });

    // 搜索防抖：133 行 × 8 列的节点量，逐字全量重绘会掉帧。
    let searchTimer = null;
    $("poolSearch")?.addEventListener("input", (event) => {
      const value = event.target.value || "";
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        listState.query = value;
        renderTable();
        renderBatchBar();
      }, 120);
    });
    $("poolGroupSelect")?.addEventListener("change", (event) => {
      listState.group = event.target.value === "none"
        ? "none"
        : event.target.value === "type" ? "type" : "status";
      collapsedGroups.clear();
      renderTable();
      renderBatchBar();
    });
    $("poolTypeFilter")?.addEventListener("change", (event) => {
      setTypeFilter(event.target.value);
    });
    document.querySelectorAll('input[name="importGroup"]').forEach((input) =>
      input.addEventListener("change", () => {
        importGroupTouched = true;
        renderImportGroupHint();
      }));
    $("poolSortSelect")?.addEventListener("change", (event) => {
      const preset = SORT_PRESETS[event.target.value] || SORT_PRESETS.default;
      listState.sort = { key: preset.key, dir: preset.dir };
      renderTable();
    });
    for (const button of document.querySelectorAll(".sort-th")) {
      button.addEventListener("click", () => {
        const key = button.dataset.sort;
        if (!SORTS[key]) return;
        listState.sort = listState.sort.key === key
          ? { key, dir: -listState.sort.dir }
          : { key, dir: 1 };
        // 点表头后把下拉同步过去，避免两处状态互相打脸。
        const preset = presetOfSort(listState.sort);
        if ($("poolSortSelect")) $("poolSortSelect").value = preset || "default";
        renderTable();
      });
    }
    $("historyPeriod")?.addEventListener("change", (event) => {
      historyPeriod = HISTORY_VIEWS[event.target.value] ? event.target.value : "day";
      renderHistory(snapshot);
    });
    // 回复格式：写进本机设置文件，立即生效（不用重启插件宿主）。
    $("settingsReplyMode")?.addEventListener("change", async (event) => {
      const select = event.target;
      const previous = snapshot?.imageReply?.mode || "both";
      select.disabled = true;
      try {
        const result = await api("settings", { imageReply: select.value });
        notice(result.message || "回复格式已更新");
        await refreshData({ quiet: true });
      } catch (err) {
        // 写失败就退回原值：下拉停在一个没生效的形态上比报错更误导。
        select.value = previous;
        select.disabled = false;
        notice(err.message, true);
      }
    });

    // ---------- 图片页 ----------
    $("imagesRefresh")?.addEventListener("click", () => {
      $("imageStatus").textContent = "正在刷新…";
      loadImages();
    });
    $("imageSort")?.addEventListener("change", (event) => {
      imageState.sort = event.target.value === "size" ? "size" : "time";
      loadImages({ reset: true });
    });
    for (const id of ["imageFrom", "imageTo"]) {
      $(id)?.addEventListener("change", (event) => {
        imageState[id === "imageFrom" ? "from" : "to"] = event.target.value || "";
        loadImages({ reset: true });
      });
    }
    $("imageFilterClear")?.addEventListener("click", () => {
      imageState.from = "";
      imageState.to = "";
      $("imageFrom").value = "";
      $("imageTo").value = "";
      loadImages({ reset: true });
    });
    $("imagePrev")?.addEventListener("click", () => {
      imageState.offset = Math.max(0, imageState.offset - IMAGE_PAGE_SIZE);
      loadImages();
    });
    $("imageNext")?.addEventListener("click", () => {
      imageState.offset += IMAGE_PAGE_SIZE;
      loadImages();
    });
    $("imageDelete")?.addEventListener("click", deleteSelectedImages);
    $("imageSelectAll")?.addEventListener("click", selectAllFilteredImages);
    $("imageSelectClear")?.addEventListener("click", () => {
      imageState.selection.clear();
      renderImageList();
      renderImageBatchBar();
      $("imageBatchStatus").textContent = "";
    });
    $("imageViewList")?.addEventListener("click", () => setImageView("list"));
    $("imageViewGrid")?.addEventListener("click", () => setImageView("grid"));
    $("imagePickAll")?.addEventListener("change", (event) => {
      const items = imageState.data?.items || [];
      for (const item of items) toggleImage(item.name, event.target.checked);
      renderImageList();
      renderImageBatchBar();
    });

    // ---------- 设置页 ----------
    setSettingsSection(settingsSection);
    $("settingsRefresh")?.addEventListener("click", async () => {
      $("settingsStatus").textContent = "正在刷新…";
      try {
        await refreshData({ quiet: true });
        await Promise.all([loadCleanupLog(), loadImageErrorLog(), loadPolicy()]);
        $("settingsStatus").textContent = "已重新读取设置";
      } catch (err) {
        $("settingsStatus").textContent = "刷新失败：" + err.message;
      }
    });
    $("settingsRetention")?.addEventListener("change", async (event) => {
      const select = event.target;
      select.disabled = true;
      try {
        const result = await api("settings", { imageRetentionDays: Number(select.value) });
        imageState.retention = result.imageRetention || imageState.retention;
        if (snapshot) snapshot.imageRetention = imageState.retention;
        notice(result.message || "保留天数已更新");
      } catch (err) {
        notice(err.message, true);
      }
      renderImageRetention();
    });
    // 清理时段：两个下拉一起读，改哪个都按当前这对值提交。
    // 起止相同会被服务端拒（空时段），这里先拦一道，避免来回弹提示。
    for (const id of ["settingsCleanupFrom", "settingsCleanupTo"]) {
      $(id)?.addEventListener("change", async () => {
        const from = Number($("settingsCleanupFrom").value);
        const to = Number($("settingsCleanupTo").value);
        if (from === to) {
          notice("起止不能是同一个小时", true);
          renderImageCleanup();
          return;
        }
        try {
          const result = await api("settings", { imageCleanupWindow: { from, to } });
          imageState.cleanup = result.imageCleanup || imageState.cleanup;
          if (snapshot) snapshot.imageCleanup = imageState.cleanup;
          notice(result.message || "清理时段已更新");
        } catch (err) {
          notice(err.message, true);
        }
        renderImageCleanup();
        renderImageRetention();   // 提示文案里带着时段
      });
    }
    $("settingsPurge")?.addEventListener("click", purgeFromSettings);
    $("cleanupLogRefresh")?.addEventListener("click", () => {
      $("cleanupLogInfo").textContent = "正在刷新…";
      loadCleanupLog();
    });
    $("cleanupLogClear")?.addEventListener("click", clearCleanupLog);
    $("imageErrorLogRefresh")?.addEventListener("click", () => {
      $("imageErrorLogInfo").textContent = "正在刷新…";
      loadImageErrorLog();
    });
    $("imageErrorLogClear")?.addEventListener("click", clearImageErrorLog);
    // 日志页：时间轴刷新 + 两个筛选（来源 / 只看失败）。筛在本地做，不重新请求 ——
    // 四路数据已经全在手上，切筛选还打一次服务端纯属浪费。
    $("logsRefresh")?.addEventListener("click", () => { void loadLogs(); });
    $("logsSource")?.addEventListener("change", renderLogs);
    $("logsOnlyFail")?.addEventListener("change", renderLogs);
    $("goLogs")?.addEventListener("click", () => tab("runLogs"));
    // 拖动框选：按住某一行（或某张卡片）往下/往上划过一片就连续选中（像文件管理器）。
    // 重绘会换掉鼠标下的节点，所以只在选择真的变了时才重绘，否则会打转。
    // 挂在外层容器上、用 [data-name] 找目标：列表的行和网格的卡片都带这个属性。
    const imageList = $("imageList");
    imageList?.addEventListener("mousedown", (event) => {
      if (event.button !== 0) return;
      const row = event.target.closest("[data-name]");
      if (!row || event.target.tagName === "INPUT") return;
      imageState.dragging = true;
      imageState.dragAnchor = row.dataset.name;
      imageState.lastClicked = row.dataset.name;
      toggleImage(row.dataset.name, !imageState.selection.has(row.dataset.name));
      renderImageList();
      renderImageBatchBar();
      event.preventDefault();   // 别让拖动变成选中文字
    });
    imageList?.addEventListener("mouseover", (event) => {
      if (!imageState.dragging || !imageState.dragAnchor) return;
      const row = event.target.closest("[data-name]");
      if (!row) return;
      if (selectImageRange(imageState.dragAnchor, row.dataset.name)) {
        renderImageList();
        renderImageBatchBar();
      }
    });
    document.addEventListener("mouseup", () => { imageState.dragging = false; });

    window.addEventListener("focus", () => { loadPendingDraft(); });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) loadPendingDraft();
    });
    window.addEventListener("message", (ev) => {
      if (ev.data?.magpie !== 1) return;
      if (ev.data?.event === "visibility" && ev.data?.data?.visible === true) {
        loadPendingDraft();
        return;
      }
      if (ev.data?.event === "action") {
        const id = ev.data?.data?.id;
        if (id === "manage-pool" || id === "stats") tab("stats");
        else if (id === "batch-import") {
          tab("import");
          loadPendingDraft();
          $("pasteAccounts").focus();
        }
      }
    });
    if (location.hash === "#action=manage-pool" || location.hash === "#action=stats") tab("stats");
    else if (location.hash === "#action=batch-import") {
      tab("import");
      $("pasteAccounts").focus();
    } else {
      // 深链：#tab=runLogs / #tab=settings 直接落到对应页，方便排查时收藏。
      // 设置页还可带 section=images|sweep|policy 直达某一组。
      const hashParams = new URLSearchParams(location.hash.replace(/^#/, ""));
      const hashTab = hashParams.get("tab");
      if (["stats", "images", "runLogs", "settings"].includes(hashTab)) {
        tab(hashTab);
        const hashSection = hashParams.get("section");
        if (hashTab === "settings" && hashSection) setSettingsSection(hashSection);
      }
    }
    updateLineCounter();
    setBusy(false);
    tab(activeTab);
    loadPendingDraft();
    refreshData();
    refreshImageCount();
    status();
  }
  /**
   * 导航上「图片」后面的数字。图片列表是懒加载的（切过去才拉），但导航上的数字
   * 一直摆在那儿 —— 不主动问一次的话，号池里明明有图也会显示 0。
   * 只取一页 1 张：服务端返回的 allCount 就是总数，不必把整个列表拉回来。
   */
  async function refreshImageCount() {
    try {
      const data = await api("images?limit=1");
      $("imageCount").textContent = String(data.allCount ?? data.total ?? 0);
    } catch {
      // 拿不到就保持 HTML 里的 0：一个数字而已，不值得为它弹错误。
    }
  }
  setup();
})();
