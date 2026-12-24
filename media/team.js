/* 配置与状态页；执行、审查和交接由官方 Codex 经 MCP 完成。 */
(() => {
  const roles = ["coordinator", "planReviewer", "planReviewer2", "executor", "scriptExecutor", "reviewer", "reviewer2", "cageEditor"], tools = ["codex", "claude", "grok", "antigravity", "claude-cage"];
  let root = "", revision = 0, dirty = false, busy = false, active = false, forceReload = false, serial = 0, paths = {};
  const capabilities = new Map(), requests = new Map();
  const value = id => byId(id).value.trim();
  const reworks = byId("team-reworks"), unlimited = byId("team-unlimited-reworks");
  const validReworks = () => reworks.value !== "" && Number.isSafeInteger(Number(reworks.value)) && Number(reworks.value) >= 0;
  const notice = (text, error = false) => { byId("team-notice").textContent = text; byId("team-notice").classList.toggle("error", error); };
  const changed = () => { dirty = true; byId("team-draft").textContent = "有未保存的修改"; };
  const lock = locked => {
    busy = locked; byId("team-fields").disabled = locked;
    for (const id of ["team-save", "team-project", "team-choose-project", "team-refresh"]) byId(id).disabled = locked;
    byId("team-save").textContent = locked ? "正在保存…" : "保存协作设置";
  };
  function open(pane) {
    active = pane === "team"; byId("accounts-pane").hidden = active; byId("team-pane").hidden = !active;
    byId("tab-accounts").setAttribute("aria-selected", String(!active)); byId("tab-team").setAttribute("aria-selected", String(active));
    if (active) {
      capabilities.clear(); requests.clear();
      if (root) for (const role of roles) { applyCapabilities(role); probe(value("team-" + role + "-tool")); }
      send("team_ready");
    }
  }
  const pathFor = tool => value(`team-path-${tool}`);
  const neonModel = new RegExp(byId("team-pane").dataset.neonPattern, "i");
  const effortLabels = { none: "关闭", minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "很高", max: "最大", ultra: "超高" };
  function roleCapabilities(role) {
    const tool = value(`team-${role}-tool`), model = value(`team-${role}-model`);
    const cap = capabilities.get(tool + "|" + pathFor(tool || "codex"));
    const models = cap?.models ?? [];
    let selected = models.find(entry => entry.id === (model || cap?.defaultModel));
    const legacyNeon = role === "cageEditor" && tool === "antigravity" && model === "neon" && !selected;
    if (legacyNeon) {
      const neonModels = models.filter(entry => neonModel.test(entry.id));
      selected = neonModels.find(entry => entry.id === cap?.defaultModel) ?? (neonModels.length === 1 ? neonModels[0] : undefined);
    }
    // agy models 也可返回带等级的 ID，面板使用原生会话里的模型和独立等级。
    let suffixEffort;
    if (tool === "antigravity" && model && !selected) {
      selected = models.find(entry => entry.efforts.some(level => model === entry.id + "-" + level));
      if (selected) suffixEffort = model.slice(selected.id.length + 1);
    }
    return { tool, model, cap, models, legacyNeon, selected, suffixEffort, levels: selected?.efforts ?? cap?.cliEfforts };
  }
  function applyCapabilities(role, modelChanged = false) {
    const { tool, model, cap, models, legacyNeon, selected, suffixEffort, levels } = roleCapabilities(role);
    const options = byId(`team-${role}-models`), effort = byId(`team-${role}-effort`);
    const previous = (modelChanged && suffixEffort) || effort.value || suffixEffort;
    if (selected && (legacyNeon || suffixEffort)) byId(`team-${role}-model`).value = selected.id;
    options.replaceChildren();
    const browse = element("option", "", "选择模型…"); browse.value = ""; options.append(browse);
    for (const entry of models) {
      let label = entry.id;
      if (tool === "claude-cage" || tool === "claude") {
        const match = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d+))?(?:-\d{8})?$/.exec(entry.id);
        if (match) {
          const [, family, major, minor] = match;
          label = "Claude " + family[0].toUpperCase() + family.slice(1) + " " + major + (minor ? "." + minor : "");
          if (family === "mythos") label += "（需单独授权）";
        }
      }
      const option = element("option", "", label); option.value = entry.id; options.append(option);
    }
    options.value = "";
    options.disabled = !models.length;
    effort.replaceChildren(); const defaultOption = element("option", "", "沿用工具默认"); defaultOption.value = ""; effort.append(defaultOption);
    for (const level of levels ?? []) {
      const label = Object.hasOwn(effortLabels, level) ? level + " · " + effortLabels[level] : level;
      const option = element("option", "", label); option.value = level; effort.append(option);
    }
    let kept = previous;
    if (previous && !levels?.includes(previous)) {
      if (modelChanged) kept = "";
      else {
        const status = levels ? "当前模型不支持" : cap?.error ? "读取失败" : cap ? "未匹配到模型" : pathFor(tool) ? "正在读取等级" : "未配置工具路径";
        const option = element("option", "", previous + "（" + status + "）");
        option.value = previous; option.disabled = true; effort.append(option);
      }
    }
    effort.value = kept || "";
    byId(`team-${role}-capability`).textContent = tool ? cap?.detail ?? "模型与思考等级待读取；可填写已有服务商模型 ID。" : role === "coordinator" ? "选择工具后，由它负责方案、定稿和最终验收。留空沿用当前对话。" : role === "cageEditor" ? "默认由 Codex 润色。也可选择 Antigravity 的模型，每次发送 Cage 前都会运行并检查脱敏内容。" : role === "planReviewer" ? "两位规划审查者都留空时沿用代码审查者；都未配置时由总负责人自行规划。是否互审按任务需要判断。" : role === "planReviewer2" ? "可选。独立审查同一份草案，由总负责人综合意见。" : (role === "reviewer" || role === "reviewer2") ? "可选。每位审查者独立给出意见，由总负责人验收。" : role === "scriptExecutor" ? "可选。只负责已指派的脚本运行。" : "选择本次项目的默认执行工具。";
    if (cap?.error) byId(`team-${role}-capability`).textContent = "能力读取失败：" + cap.error;
    else if (cap && !levels) byId(`team-${role}-capability`).textContent += " 选择列表中的模型可查看可用强度。";
    else if (cap && levels?.length === 0) byId(`team-${role}-capability`).textContent += " 当前模型没有可核实的独立强度选项。";
    else if (!model && cap?.defaultModel) byId(`team-${role}-capability`).textContent += " 当前默认模型：" + cap.defaultModel + "。";
  }
  function probe(tool) {
    if (!tool) return;
    const command = pathFor(tool); if (!command) return;
    const key = `${tool}|${command}`;
    if (capabilities.has(key)) { roles.filter(role => value(`team-${role}-tool`) === tool).forEach(role => applyCapabilities(role)); return; }
    if ([...requests.values()].some(request => request.key === key)) return;
    const requestId = `cap-${++serial}`; requests.set(requestId, { tool, key }); send("team_capabilities", { tool, command, requestId });
  }
  function preview() { if (root) send("team_preview", { root, enabled: byId("team-enabled").checked }); }
  function fill(config) {
    const settings = config?.settings ?? { enabled: false, planReviewer: null, executor: null, reviewer: null, tools: {}, limits: { reworks: 2, runMinutes: 0, taskMinutes: 0 } };
    revision = config?.revision ?? 0; byId("team-enabled").checked = settings.enabled;
    for (const tool of tools) byId(`team-path-${tool}`).value = settings.tools[tool] ?? paths[tool] ?? "";
    for (const role of roles) {
      const binding = settings[role]; byId(`team-${role}-tool`).value = binding?.tool ?? ""; byId(`team-${role}-model`).value = binding?.model ?? "";
      const effort = byId(`team-${role}-effort`); effort.replaceChildren(); const option = element("option", "", binding?.effort ?? "沿用工具默认"); option.value = binding?.effort ?? ""; effort.append(option);
      byId(`team-${role}-instructions`).value = binding?.instructions ?? ""; applyCapabilities(role);
    }
    reworks.defaultValue = reworks.value = String(settings.limits.reworks);
    unlimited.checked = settings.limits.unlimitedReworks === true;
    reworks.disabled = unlimited.checked;
    byId("team-run-minutes").value = settings.limits.runMinutes; byId("team-task-minutes").value = settings.limits.taskMinutes;
    byId("team-node").textContent = paths.node ? `独立宿主 Node：${paths.node}` : "未发现原生 Node 22.13+，请设置 codexAccountHelper.nodeExecutable。";
    dirty = false; byId("team-draft").textContent = "设置按项目保存，新对话继续使用。";
    for (const role of roles) probe(value(`team-${role}-tool`)); preview();
  }
  const labels = { active: "进行中", blocked: "已停止，等待处理", succeeded: "已完成", incomplete: "尚未全部验收", cancelled: "已取消", queued: "正在启动", running: "正在运行", failed: "调用失败", needs_input: "需要处理权限或授权", unknown: "结果未知，禁止重复提交" };
  const roleLabels = { coordinator: "总负责人", cageEditor: "Cage 话术润色", planReviewer: "规划互审一", planReviewer2: "规划互审二", executor: "执行", scriptExecutor: "脚本执行者", reviewer: "審查者一", reviewer2: "審查者二" };
  function renderTasks(tasks) {
    const target = byId("team-tasks"); target.replaceChildren();
    if (!tasks?.length) { target.append(element("div", "team-empty", "还没有协作任务。保存配置后，照常到 Codex 对话里提需求。")); return; }
    for (const task of tasks) {
      const card = element("article", "team-task"), head = element("div", "team-task-head"); head.append(element("strong", "", task.goal), element("span", `team-status ${task.state}`, labels[task.state] ?? task.state)); card.append(head, element("small", "team-path", `任务 ${task.id}`));
      if (task.run) {
        const run = task.run;
        card.append(element("p", "hint", `${roleLabels[run.role] ?? run.role} · ${run.tool} · ${run.actualModel ?? (run.model ? `${run.model}（实际模型未核实）` : "工具默认，实际模型未核实")} · ${run.effort ?? "默认等级"} · ${labels[run.state] ?? run.state}`));
        if (run.coordinatorStage) card.append(element("p", "hint", { plan: "总负责人正在处理方案", finalize: "总负责人正在处理定稿", accept: "总负责人正在处理验收" }[run.coordinatorStage] ?? run.coordinatorStage));
        if (run.cagePolish) card.append(element("p", "hint", `Cage 话术润色 · ${run.cagePolish.tool} · ${labels[run.cagePolish.state] ?? run.cagePolish.state}`));
        if (run.result) { const details = element("details", "team-result"); details.append(element("summary", "", "本轮结果"), element("pre", "", run.result)); card.append(details); }
      }
      if (task.reason) card.append(element("p", "hint", task.reason));
      else if (task.state === "active" && task.run?.state === "succeeded") card.append(element("p", "hint", "本轮结束，后续交接与验收由总负责人 继续；主会话中断时等待续接。"));
      if (task.run?.state === "unknown") { const button=element("button","secondary","核实并停止遗留任务");button.onclick=()=>{button.disabled=true;send("team_reconcile",{taskId:task.id,runId:task.run.id});};card.append(element("p","hint","按原运行标识停止其进程树，保留未完成结论；不会重新执行。"),button); }
      else if (["active", "blocked"].includes(task.state)) { const button = element("button", "secondary", "取消此任务"); button.onclick = () => { button.disabled = true; send("team_cancel", { taskId: task.id }); }; card.append(button); }
      target.append(card);
    }
  }
  byId("tab-accounts").onclick = () => open("accounts"); byId("tab-team").onclick = () => open("team");
  byId("team-project").onchange = () => { dirty = false; forceReload = true; send("team_select", { root: value("team-project") }); };
  byId("team-choose-project").onclick = () => { forceReload = true; send("team_choose_project"); };
  byId("team-refresh").onclick = () => { capabilities.clear(); requests.clear(); forceReload = true; send("team_refresh"); };
  byId("team-enabled").onchange = () => { changed(); preview(); };
  for (const role of roles) {
    byId(`team-${role}-tool`).onchange = () => { byId(`team-${role}-model`).value = ""; byId(`team-${role}-effort`).replaceChildren(); changed(); applyCapabilities(role); probe(value(`team-${role}-tool`)); };
    byId("team-" + role + "-models").onchange = event => {
      const selected = event.currentTarget.value;
      if (!selected) return;
      byId("team-" + role + "-model").value = selected;
      changed(); applyCapabilities(role, true);
    };
    for (const name of ["model", "effort", "instructions"]) byId(`team-${role}-${name}`).onchange = () => { changed(); if (name === "model") applyCapabilities(role, true); };
    for (const name of ["model", "instructions"]) byId(`team-${role}-${name}`).oninput = changed;
  }
  for (const id of ["team-reworks", "team-run-minutes", "team-task-minutes"]) byId(id).oninput = changed;
  unlimited.onchange = () => {
    if (unlimited.checked && !validReworks()) reworks.value = reworks.defaultValue;
    reworks.disabled = unlimited.checked;
    changed();
  };
  for (const tool of tools) { byId(`team-path-${tool}`).oninput = changed; byId(`team-path-${tool}`).onchange = () => { changed(); probe(tool); }; }
  for (const button of document.querySelectorAll("[data-team-tool]")) button.onclick = () => send("team_pick_tool", { tool: button.dataset.teamTool });
  byId("team-save").onclick = () => {
    if (!root || busy) return;
    if (!validReworks()) { notice("返工轮数请填写 0 或正整数，或勾选不限返工次数。", true); reworks.focus(); return; }
    const binding = role => { const tool = value(`team-${role}-tool`); return tool ? { tool, model: value(`team-${role}-model`) || null, effort: value(`team-${role}-effort`) || null, instructions: byId(`team-${role}-instructions`).value } : null; };
    const settings = { enabled: byId("team-enabled").checked, coordinator: binding("coordinator"), cageEditor: binding("cageEditor"), planReviewer: binding("planReviewer"), planReviewer2: binding("planReviewer2"), executor: binding("executor"), scriptExecutor: binding("scriptExecutor"), reviewer: binding("reviewer"), reviewer2: binding("reviewer2"), tools: Object.fromEntries(tools.map(tool => [tool, pathFor(tool) || null])), limits: { reworks: Number(reworks.value), ...(unlimited.checked ? { unlimitedReworks: true } : {}), runMinutes: Number(byId("team-run-minutes").value), taskMinutes: Number(byId("team-task-minutes").value) } };
    if (settings.enabled && !settings.executor) { notice("请先选择执行者，再启用协作。", true); return; }
    for (const role of roles) {
      const { levels } = roleCapabilities(role), selectedEffort = settings[role]?.effort;
      if (selectedEffort && levels && !levels.includes(selectedEffort)) {
        notice("「" + roleLabels[role] + "」的模型不支持 " + selectedEffort + "，请重新选择思考强度。", true); return;
      }
    }
    lock(true); notice("正在保存配置与项目接入文件…"); send("team_save", { root, settings, expectedRevision: revision });
  };
  window.addEventListener("message", event => {
    const data = event.data;
    if (data?.type === "team_open") { open(data.pane); return; }
    if (data?.type === "team_error") { lock(false); notice(data.message, true); return; }
    if (data?.type === "team_tool_path") { if (data.path && tools.includes(data.tool)) { byId(`team-path-${data.tool}`).value = data.path; changed(); probe(data.tool); } return; }
    if (data?.type === "team_capabilities") {
      const request = requests.get(data.requestId); if (!request) return; requests.delete(data.requestId);
      capabilities.set(request.key, data.error ? { error: data.error } : data.capabilities);
      for (const role of roles) if (value(`team-${role}-tool`) === request.tool && `${request.tool}|${pathFor(request.tool)}` === request.key) applyCapabilities(role); return;
    }
    if (data?.type === "team_preview") {
      if (data.root !== root) return; const target = byId("team-preview"); target.replaceChildren();
      for (const change of data.changes ?? []) target.append(element("strong", "team-path", `${change.operation} · ${change.path}`), element("pre", "", change.preview));
      if (!data.changes?.length) target.append(element("p", "hint", "项目接入文件无需变化。")); return;
    }
    if (data?.type !== "team_state" && data?.type !== "team_saved") return;
    renderTasks(data.tasks); if (busy && data.type !== "team_saved") return;
    if (data.type === "team_saved") { lock(false); dirty = false; forceReload = true; }
    const project = byId("team-project"); project.replaceChildren(); const blank = element("option", "", "选择项目目录"); blank.value = ""; project.append(blank);
    for (const item of data.roots ?? []) { const option = element("option", "", item.label); option.value = item.root; project.append(option); }
    project.value = data.root; byId("team-project-path").textContent = data.root || "多项目工作区请明确选择目录；不同 worktree 独立保存。";
    const same = root === data.root; root = data.root; paths = data.paths ?? {};
    if (!same || forceReload || (!dirty && (data.config?.revision ?? 0) !== revision)) { fill(data.config); forceReload = false; notice(data.message); }
    else if ((data.config?.revision ?? 0) !== revision) notice("其他窗口更新了配置。已保留你的草稿；请先重新加载，避免覆盖。", true);
    byId("team-save").disabled = !root; byId("team-fields").disabled = !root;
  });
  setInterval(() => { if (active && root && !busy && !document.hidden) send("team_refresh"); }, 5000);
  open(document.body.dataset.pane === "team" ? "team" : "accounts");
})();
