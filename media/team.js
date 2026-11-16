/* 配置与状态页；执行、审查和交接由官方 Codex 经 MCP 完成。 */
(() => {
  const roles = ["planReviewer", "executor", "reviewer"], tools = ["codex", "claude", "grok", "antigravity"];
  let root = "", revision = 0, dirty = false, busy = false, active = false, forceReload = false, serial = 0, paths = {};
  const capabilities = new Map(), requests = new Map();
  const value = id => byId(id).value.trim();
  const notice = (text, error = false) => { byId("team-notice").textContent = text; byId("team-notice").classList.toggle("error", error); };
  const changed = () => { dirty = true; byId("team-draft").textContent = "有未保存的修改"; };
  const lock = locked => {
    busy = locked; byId("team-fields").disabled = locked;
    for (const id of ["team-save", "team-project", "team-choose-project", "team-refresh"]) byId(id).disabled = locked;
    byId("team-save").textContent = locked ? "正在保存…" : "保存设置并接入 Codex";
  };
  function open(pane) {
    active = pane === "team"; byId("accounts-pane").hidden = active; byId("team-pane").hidden = !active;
    byId("tab-accounts").setAttribute("aria-selected", String(!active)); byId("tab-team").setAttribute("aria-selected", String(active));
    if (active) send("team_ready");
  }
  const pathFor = tool => value(`team-path-${tool}`);
  function applyCapabilities(role) {
    const tool = value(`team-${role}-tool`), model = value(`team-${role}-model`), cap = capabilities.get(`${tool}|${pathFor(tool || "codex")}`);
    const options = byId(`team-${role}-models`), effort = byId(`team-${role}-effort`), previous = effort.value;
    options.replaceChildren();
    for (const entry of cap?.models ?? []) { const option = element("option", "", entry.id); option.value = entry.id; options.append(option); }
    const selected = cap?.models.find(entry => entry.id === model), levels = selected?.efforts ?? [...new Set((cap?.models ?? []).flatMap(entry => entry.efforts))];
    effort.replaceChildren(); const defaultOption = element("option", "", "沿用工具默认"); defaultOption.value = ""; effort.append(defaultOption);
    for (const level of levels) { const option = element("option", "", level); option.value = level; effort.append(option); }
    if (previous && !levels.includes(previous)) { const option = element("option", "", `${previous}（已保存，待核实）`); option.value = previous; effort.append(option); }
    effort.value = previous;
    byId(`team-${role}-capability`).textContent = tool ? cap?.detail ?? "模型与思考等级待读取；可填写已有服务商模型 ID。" : role === "planReviewer" ? "留空沿用代码审查者；两者均未设置时由主 Codex 自行规划。是否互审由 Codex 按需判断，小任务无需互审。" : role === "reviewer" ? "不额外调用审查者，由主 Codex 核对需求和验证结果。" : "选择本次项目的默认执行工具。";
  }
  function probe(tool) {
    if (!tool) return;
    const command = pathFor(tool); if (!command) return;
    const key = `${tool}|${command}`;
    if (capabilities.has(key)) { roles.filter(role => value(`team-${role}-tool`) === tool).forEach(applyCapabilities); return; }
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
    byId("team-reworks").value = settings.limits.reworks; byId("team-run-minutes").value = settings.limits.runMinutes; byId("team-task-minutes").value = settings.limits.taskMinutes;
    byId("team-node").textContent = paths.node ? `独立宿主 Node：${paths.node}` : "未发现原生 Node 22.13+，请设置 codexAccountHelper.nodeExecutable。";
    dirty = false; byId("team-draft").textContent = "设置按项目保存，新对话继续使用。";
    for (const role of roles) probe(value(`team-${role}-tool`)); preview();
  }
  const labels = { active: "进行中", blocked: "已停止，等待处理", succeeded: "已完成", incomplete: "尚未全部验收", cancelled: "已取消", queued: "正在启动", running: "正在运行", failed: "调用失败", needs_input: "需要处理权限或授权", unknown: "结果未知，禁止重复提交" };
  const roleLabels = { planReviewer: "规划互审", executor: "执行", reviewer: "代码审查" };
  function renderTasks(tasks) {
    const target = byId("team-tasks"); target.replaceChildren();
    if (!tasks?.length) { target.append(element("div", "team-empty", "还没有协作任务。保存配置后，照常到 Codex 对话里提需求。")); return; }
    for (const task of tasks) {
      const card = element("article", "team-task"), head = element("div", "team-task-head"); head.append(element("strong", "", task.goal), element("span", `team-status ${task.state}`, labels[task.state] ?? task.state)); card.append(head, element("small", "team-path", `任务 ${task.id}`));
      if (task.run) {
        const run = task.run;
        card.append(element("p", "hint", `${roleLabels[run.role] ?? run.role} · ${run.tool} · ${run.actualModel ?? (run.model ? `${run.model}（实际模型未核实）` : "工具默认，实际模型未核实")} · ${run.effort ?? "默认等级"} · ${labels[run.state] ?? run.state}`));
        if (run.result) { const details = element("details", "team-result"); details.append(element("summary", "", "本轮结果"), element("pre", "", run.result)); card.append(details); }
      }
      if (task.reason) card.append(element("p", "hint", task.reason));
      else if (task.state === "active" && task.run?.state === "succeeded") card.append(element("p", "hint", "本轮结束，后续交接与验收由主 Codex 继续；主会话中断时等待续接。"));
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
    for (const name of ["model", "effort", "instructions"]) byId(`team-${role}-${name}`).onchange = () => { changed(); if (name === "model") applyCapabilities(role); };
    for (const name of ["model", "instructions"]) byId(`team-${role}-${name}`).oninput = changed;
  }
  for (const id of ["team-reworks", "team-run-minutes", "team-task-minutes"]) byId(id).oninput = changed;
  for (const tool of tools) { byId(`team-path-${tool}`).oninput = changed; byId(`team-path-${tool}`).onchange = () => { changed(); probe(tool); }; }
  for (const button of document.querySelectorAll("[data-team-tool]")) button.onclick = () => send("team_pick_tool", { tool: button.dataset.teamTool });
  byId("team-save").onclick = () => {
    if (!root || busy) return;
    const binding = role => { const tool = value(`team-${role}-tool`); return tool ? { tool, model: value(`team-${role}-model`) || null, effort: value(`team-${role}-effort`) || null, instructions: byId(`team-${role}-instructions`).value } : null; };
    const settings = { enabled: byId("team-enabled").checked, planReviewer: binding("planReviewer"), executor: binding("executor"), reviewer: binding("reviewer"), tools: Object.fromEntries(tools.map(tool => [tool, pathFor(tool) || null])), limits: { reworks: Number(byId("team-reworks").value), runMinutes: Number(byId("team-run-minutes").value), taskMinutes: Number(byId("team-task-minutes").value) } };
    if (settings.enabled && !settings.executor) { notice("请先选择执行者，再启用协作。", true); return; }
    lock(true); notice("正在保存配置与项目接入文件…"); send("team_save", { root, settings, expectedRevision: revision });
  };
  window.addEventListener("message", event => {
    const data = event.data;
    if (data?.type === "team_open") { open(data.pane); return; }
    if (data?.type === "team_error") { lock(false); notice(data.message, true); return; }
    if (data?.type === "team_tool_path") { if (data.path && tools.includes(data.tool)) { byId(`team-path-${data.tool}`).value = data.path; changed(); probe(data.tool); } return; }
    if (data?.type === "team_capabilities") {
      const request = requests.get(data.requestId); if (!request) return; requests.delete(data.requestId);
      if (data.error) { for (const role of roles) if (value(`team-${role}-tool`) === request.tool && `${request.tool}|${pathFor(request.tool)}` === request.key) byId(`team-${role}-capability`).textContent = `能力读取失败：${data.error}`; return; }
      capabilities.set(request.key, data.capabilities);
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
    if (!same || !dirty || forceReload) { fill(data.config); forceReload = false; notice(data.message); }
    else if ((data.config?.revision ?? 0) !== revision) notice("其他窗口更新了配置。已保留你的草稿；请先重新加载，避免覆盖。", true);
    byId("team-save").disabled = !root; byId("team-fields").disabled = !root;
  });
  setInterval(() => { if (active && root && !busy && !document.hidden) send("team_refresh"); }, 5000);
  open(document.body.dataset.pane === "team" ? "team" : "accounts");
})();
