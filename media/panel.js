/* 面板只接收展示元数据；用户内容统一通过 textContent 输出。 */
const vscode = acquireVsCodeApi();
const byId = (id) => document.getElementById(id);
const send = (type, extra = {}) => vscode.postMessage({ type, ...extra });
const percentage = (value) =>
  typeof value === "number" ? `${Math.round(value * 10) / 10}%` : "未知";
const time = (value) =>
  typeof value === "number"
    ? `${new Date(value * 1000).toLocaleString("zh-CN", {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
        timeZone: "Asia/Shanghai",
      })}（北京时间）`
    : "未知";
const element = (tag, className, text) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
};
function quotaItem(label, value, reset, amount) {
  const item = element("div", "quota");
  const line = element("div", "quota-label");
  line.append(
    element("span", "", label),
    element("strong", "", amount === undefined ? percentage(value) : `${amount} 次`),
  );
  item.append(line);
  if (amount === undefined) {
    const bar = element("progress", value !== undefined && value <= 5 ? "low" : "");
    bar.max = 100;
    bar.value = value ?? 0;
    bar.setAttribute("aria-label", `${label}剩余${percentage(value)}`);
    item.append(bar);
  }
  item.append(element("small", "", `重置 ${time(reset)}`));
  return item;
}
/** 将毫秒时间格式化为完整北京时间（UTC+8）；缺失或无效值返回 undefined。 */
function resetTime(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  return `${date.toLocaleString("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Shanghai",
  })}（北京时间）`;
}
/** 显示 Codex 的当前订阅周期和续费状态，保留查询失败前的日期。 */
function subscriptionLine(account) {
  const subscription = account.subscription;
  const end = resetTime(subscription?.periodEnd);
  if (!end) {
    const status = !subscription ? "尚未查询" : subscription.unavailable ? "查询失败" : "官方未提供";
    return `订阅到期日 · ${status}`;
  }
  const renewal = subscription.willRenew === true ? " · 自动续费" : subscription.willRenew === false ? " · 不自动续费" : "";
  return `${subscription.unavailable ? "上次查到的到期日" : "本期到期"} ${end}${renewal}`;
}

/** 展示官方到期秒数，null 表示明确无到期日；缺失或无效值保持未知。 */
function resetExpiry(value) {
  if (value === null) return "无到期日";
  const formatted = typeof value === "number" ? resetTime(value * 1000) : undefined;
  return formatted ? `到期 ${formatted}` : "到期时间未提供";
}
/** 根据本账号只读快照展示卡片；只发人工请求消息，实际确认与使用由宿主处理。 */
function resetCards(account) {
  const section = element("section", "reset-cards");
  section.setAttribute("aria-label", `${account.email} 的重置卡`);
  const snapshot = account.resetCredits;
  const count = Number.isInteger(snapshot?.availableCount) && snapshot.availableCount >= 0 ? snapshot.availableCount : undefined;
  const credits = snapshot?.credits ?? [];
  const attempts = account.resetAttempts ?? [];
  const uncertain = attempts.some(attempt => attempt.state === "unknown");
  const pending = attempts.some(attempt => attempt.state === "pending");
  const heading = element("div", "reset-heading");
  const title = element("div", "reset-title");
  title.append(element("strong", "", "额度重置卡"), element("span", "reset-count", count === undefined ? "数量未知" : `可用 ${count} 张`));
  const refresh = element("button", "secondary reset-refresh", "查询重置卡");
  refresh.setAttribute("aria-label", `查询 ${account.email} 的重置卡`);
  refresh.onclick = () => {
    if (refresh.disabled) return;
    refresh.disabled = true;
    send("refresh_resets", { id: account.id });
  };
  heading.append(title, refresh); section.append(heading);
  if (account.resetCreditsError) section.append(element("p", "error reset-query-error", `${snapshot ? "上次查询结果 · " : ""}${account.resetCreditsError}`));
  if (uncertain || pending) section.append(element("p", "reset-warning", uncertain ? "使用结果待核实，请先查询；暂不允许继续使用。" : "有重置卡正在处理，请等待结果。"));
  const lastManual = attempts.filter(attempt => attempt.automatic !== true).at(-1);
  if (lastManual?.state === "finished" && lastManual.outcome) {
    const outcomes = {
      reset: "已重置额度，消耗 1 张重置卡。",
      already_redeemed: "官方确认这次操作此前已完成，没有重复使用。",
      no_credit: "官方本次未执行重置：没有可用卡，未消耗重置卡。",
      nothing_to_reset: "官方本次未执行重置，未消耗重置卡。",
    };
    const description = outcomes[lastManual.outcome];
    if (description) {
      const result = element("p", "reset-manual-result", `最近使用结果：${description}`);
      result.setAttribute("role", "status");
      section.append(result);
    }
  }
  if (count !== undefined && count > credits.filter(credit => credit.status === "available").length) section.append(element("p", "hint", "明细可能未全部提供；未提供的卡片到期时间未知。"));
  if (credits.length) {
    const list = element("ul", "reset-list");
    for (const credit of credits) {
      const expired = typeof credit.expiresAt === "number" && credit.expiresAt * 1000 <= Date.now();
      const used = attempts.some(attempt => attempt.creditId === credit.id && (attempt.observedRedeemed === true || attempt.state === "finished" && ["reset", "already_redeemed"].includes(attempt.outcome)));
      const statusLabels = { available: "可用", redeemed: "已使用", used: "已使用", expired: "已过期", pending: "处理中", redeeming: "处理中" };
      const officialStatus = Object.hasOwn(statusLabels, credit.status) ? statusLabels[credit.status] : `状态：${credit.status}`;
      const status = used ? "已使用" : expired && credit.status === "available" ? "已过期" : officialStatus;
      const row = element("li", "reset-credit");
      const detail = element("div", "reset-detail");
      const name = element("div", "reset-name");
      name.append(element("span", "", credit.title || "额度重置卡"), element("small", `reset-status${expired || used ? " unavailable" : ""}`, status));
      detail.append(name, element("small", "reset-expiry", resetExpiry(credit.expiresAt)));
      if (credit.resetType !== "codex_rate_limits") detail.append(element("small", "reset-expiry", "当前类型不支持在助手中使用"));
      row.append(detail);
      const validExpiry = credit.expiresAt === null || typeof credit.expiresAt === "number" && Number.isFinite(new Date(credit.expiresAt * 1000).getTime()) && credit.expiresAt * 1000 > Date.now();
      if (count > 0 && credit.resetType === "codex_rate_limits" && credit.status === "available" && validExpiry && !used && !uncertain && !pending && !account.resetCreditsError) {
        const use = element("button", "secondary reset-use", "使用这张重置卡");
        use.setAttribute("aria-label", `使用 ${account.email} 的${credit.title || "额度重置卡"}`);
        use.onclick = () => {
          if (use.disabled) return;
          use.disabled = true;
          use.textContent = "正在核对卡片…";
          send("use_reset", { id: account.id, creditId: credit.id });
        };
        row.append(use);
      }
      list.append(row);
    }
    section.append(list);
  } else {
    section.append(element("p", "hint", count === 0 ? "没有可用的重置卡。" : count === undefined ? "查询后显示官方数量和到期时间。" : "官方未提供卡片明细，无法选择使用。"));
  }
  const automation = element("div", "reset-automation");
  const autoLabel = element("label", "reset-auto");
  const autoToggle = element("input"); autoToggle.type = "checkbox";
  autoToggle.checked = account.autoResetBeforeExpiry === true;
  autoToggle.setAttribute("aria-label", `${account.email}：到期前 1 小时自动使用`);
  autoToggle.onchange = () => {
    if (autoToggle.disabled) return;
    autoToggle.disabled = true;
    send("auto_reset", { id: account.id, enabled: autoToggle.checked });
  };
  autoLabel.append(autoToggle, "到期前 1 小时自动使用"); automation.append(autoLabel);
  automation.append(element("p", "reset-note", "每个账号单独开启，默认关闭；需 VS Code 保持运行，官方允许时优先使用最早到期的卡。"));
  const checked = resetTime(account.autoResetCheckedAt);
  automation.append(element("p", "reset-auto-result", checked ? `最近自动检查：${checked}` : "尚未自动检查"));
  if (account.autoResetMessage) automation.append(element("p", "reset-auto-result", account.autoResetMessage));
  section.append(automation, element("p", "reset-note", "手动使用仍需再次确认；自动使用只在本账号单独开启后生效。"));
  return section;
}
/** 仅发送账号标识，宿主按本机记录显示删除确认框。 */
function deleteAccountButton(account, type, pending = false) {
  const button = element("button", "secondary delete-account", "删除账号");
  button.setAttribute("aria-label", `从助手删除账号 ${account.email}`);
  button.title = pending ? "请先重载窗口确认切换" : "仅删除助手保存的本地账号和凭据";
  button.disabled = pending;
  button.onclick = () => {
    if (button.disabled) return;
    button.disabled = true;
    send(type, { id: account.id });
  };
  return button;
}

/** 生成两个账号列表共用的邮箱、套餐和状态区域。 */
function accountIdentity(account, index, current, plan, status, pro = false) {
  const identity = element("div", "account-identity");
  const title = element("div", "identity-text");
  title.append(
    element("h3", "", account.email),
    element("span", `plan-badge${pro ? " pro" : ""}`, plan ?? "套餐待识别"),
    element("span", `account-state${current ? " active" : ""}`, status),
  );
  identity.append(element("span", "sequence", String(index + 1)), title);
  return identity;
}

/** 用相同的卡片和额度条呈现 Antigravity 账户，显示本次或上次查询的时间。 */
function renderAntigravity(view) {
  const container = byId("antigravity-accounts");
  container.replaceChildren();
  const accounts = view?.accounts ?? [];
  byId("antigravity-add").disabled = !!view?.pendingId;
  if (!accounts.length) container.append(element("p", "grid-note hint", "先保存当前已登录的账号，再添加另一个 Google 账号。"));
  if (view?.pendingId) container.append(element("p", "grid-note hint", "切换待重载确认，可在重载后刷新当前额度。"));
  accounts.forEach((account, index) => {
    const current = account.id === view.currentId;
    const card = element("article", `account antigravity-account${current ? " current" : ""}`);
    const head = element("div", "account-head");
    head.append(accountIdentity(account, index, current, account.plan,
      current ? "正在使用" : account.id === view.pendingId ? "切换待确认" : "备用账号", /\bpro\b/i.test(account.plan ?? "")));
    head.append(deleteAccountButton(account, "antigravity_delete", account.id === view.pendingId));
    card.append(head);
    const quota = account.quota;
    const groups = element("div", "model-quotas");
    for (const group of quota?.groups ?? []) {
      const section = element("section", "quota-group");
      const quotas = element("div", "quotas");
      for (const bucket of group.buckets) {
        quotas.append(quotaItem(bucket.label, bucket.remaining, bucket.resetAt, bucket.amount));
      }
      section.append(element("h4", "", group.name), quotas);
      groups.append(section);
    }
    if (quota) card.append(groups);
    const checked = resetTime(quota?.checkedAt);
    const quotaStatus = account.quotaUnavailable ? "额度查询失败" : "";
    const timeStatus = checked ? `${current && !quotaStatus ? "更新于" : "上次更新"} ${checked}` : "尚无额度记录";
    card.append(element("p", quotaStatus ? "error" : "hint", [quotaStatus, timeStatus].filter(Boolean).join(" · ")));
    const actions = element("div", "actions");
    const switchAccount = element("button", `antigravity-switch ${current ? "current-button" : "secondary"}`, current ? "当前账号" : "切换账号");
    switchAccount.disabled = current || !!view.pendingId;
    switchAccount.onclick = () => {
      switchAccount.disabled = true;
      send("antigravity_switch", { id: account.id });
    };
    actions.append(switchAccount);
    card.append(actions);
    container.append(card);
  });
}
byId("antigravity-capture").onclick = () => send("antigravity_capture");
byId("antigravity-add").onclick = () => send("antigravity_add");
byId("antigravity-refresh").onclick = () => send("antigravity_refresh");
for (const id of ["import", "export", "refresh", "recover"])
  byId(id).onclick = () => send(id);
byId("refresh-login").onclick = () => send("refresh_login");
for (const key of [
  "autoSwitchEnabled",
  "autoResumeEnabled",
  "hourlyThreshold",
  "weeklyThreshold",
  "refreshMinutes",
  "currentRefreshSeconds",
])
  byId(key).onchange = (event) =>
    send("setting", {
      key,
      value:
        event.target.type === "checkbox"
          ? event.target.checked
          : Number(event.target.value),
    });
window.addEventListener("message", (event) => {
  const state = event.data;
  if (state?.type !== "state") return;
  renderAntigravity(state.antigravity);
  byId("notice").textContent =
    state.message + (state.pending ? ` · 待确认恢复 ${state.pending} 项` : "");
  byId("count").textContent = String(state.accounts.length);
  const order = state.accounts.flatMap((account, index) =>
    account.enabled ? [String(index + 1)] : [],
  );
  byId("queue-path").textContent =
    order.length > 1
      ? [
          ...order.slice(0, 6),
          ...(order.length > 6 ? ["…"] : []),
          order[0],
        ].join(" → ")
      : "";
  const keys = {
    autoSwitchEnabled: "autoSwitch",
    autoResumeEnabled: "autoResume",
    hourlyThreshold: "hourly",
    weeklyThreshold: "weekly",
    refreshMinutes: "refreshMinutes",
    currentRefreshSeconds: "currentRefreshSeconds",
  };
  for (const [id, key] of Object.entries(keys)) {
    const input = byId(id);
    if (document.activeElement === input) continue;
    if (input.type === "checkbox") input.checked = state.settings[key];
    else input.value = state.settings[key];
  }
  const currentIndex = state.accounts.findIndex((a) => a.id === state.activeId);
  const current = state.accounts[currentIndex];
  byId("current-email").textContent = current?.email ?? "尚未导入当前账号";
  byId("current-plan").textContent = current?.planLabel ?? "套餐待识别";
  byId("current-plan").className = `plan-badge${current?.isPro ? " pro" : ""}`;
  byId("current-subscription").textContent = current ? subscriptionLine(current) : "";
  byId("current-order").textContent = current
    ? `队列 ${currentIndex + 1} / ${state.accounts.length}`
    : "等待导入";
  byId("current-quota").classList.toggle("single-window", current?.isPro);
  byId("current-quota").replaceChildren(
    ...(current?.isPro
      ? []
      : [
          quotaItem(
            "五小时剩余",
            current?.quota?.hourly,
            current?.quota?.hourlyReset,
          ),
        ]),
    quotaItem("每周剩余", current?.quota?.weekly, current?.quota?.weeklyReset),
  );
  byId("updated").textContent = current?.error
    ? `查询失败 · ${current.error}`
    : current?.quota
      ? `更新于 ${time(current.quota.checkedAt / 1000)}`
      : "导入当前账号后查询官方额度";
  const container = byId("accounts");
  container.replaceChildren();
  if (!state.accounts.length) {
    const empty = element("div", "empty");
    empty.append(
      element("span", "empty-icon", "＋"),
      element("h3", "", "添加你的第一个账号"),
      element("p", "", "导入 Codex auth.json，支持一次选择多个文件。"),
    );
    container.append(empty);
  }
  state.accounts.forEach((account, index) => {
    const isCurrent = account.id === state.activeId;
    const card = element(
      "article",
      `account${isCurrent ? " current" : ""}${!account.enabled ? " disabled" : ""}`,
    );
    const head = element("div", "account-head");
    head.append(accountIdentity(account, index, isCurrent, account.planLabel,
      isCurrent ? "正在使用" : account.enabled ? "参与轮换" : "已停用", account.isPro));
    const sort = element("div", "sort");
    for (const [direction, offset, label] of [
      ["↑", -1, "上移"],
      ["↓", 1, "下移"],
    ]) {
      const button = element("button", "icon-button", direction);
      button.title = `${label} ${account.email}`;
      button.setAttribute("aria-label", `${label}账号 ${index + 1}`);
      button.disabled =
        index + offset < 0 || index + offset >= state.accounts.length;
      button.onclick = () =>
        send("move", { id: account.id, position: index + offset });
      sort.append(button);
    }
    head.append(sort, deleteAccountButton(account, "delete"));
    card.append(head, element("p", "subscription", subscriptionLine(account)));
    const quotas = element(
      "div",
      `quotas${account.isPro ? " single-window" : ""}`,
    );
    quotas.append(
      ...(account.isPro
        ? []
        : [
            quotaItem(
              "五小时",
              account.quota?.hourly,
              account.quota?.hourlyReset,
            ),
          ]),
      quotaItem("每周", account.quota?.weekly, account.quota?.weeklyReset),
    );
    card.append(quotas);
    if (account.error) card.append(element("p", "error", account.error));
    if (account.authRefreshFailure) card.append(element("p", "error", `登录续期受阻：${account.authRefreshFailure.message}`));
    card.append(resetCards(account));
    const actions = element("div", "actions");
    const toggle = element("label", "participation");
    const checkbox = element("input");
    checkbox.type = "checkbox";
    checkbox.checked = account.enabled;
    checkbox.onchange = () =>
      send("enable", { id: account.id, enabled: checkbox.checked });
    toggle.append(checkbox, "参与轮换");
    actions.append(toggle);
    const switchButton = element(
      "button",
      isCurrent ? "current-button" : "secondary",
      isCurrent ? "当前账号" : "切换账号 →",
    );
    switchButton.disabled = isCurrent || !account.enabled;
    switchButton.onclick = () => {
      switchButton.disabled = true;
      forceButton.disabled = true;
      send("switch", { id: account.id });
    };
    const forceButton = element("button", "secondary", "强制切换");
    forceButton.disabled = !account.enabled;
    forceButton.title = "保留已保存的对话记录，强制切换账号并重载当前窗口";
    forceButton.onclick = () => {
      forceButton.disabled = true;
      switchButton.disabled = true;
      send("switch", { id: account.id, force: true });
    };
    actions.append(switchButton);
    if (!isCurrent) actions.append(forceButton);
    card.append(actions);
    container.append(card);
  });
});
send("ready");
