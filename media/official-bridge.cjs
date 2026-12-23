// 本机页面定位和官方登录刷新适配。只返回路由及脱敏登录状态，不返回认证令牌或对话正文。
exports.summaryPrompt = "当前对话首次压缩后需要交接到全新对话。此轮仅生成交接摘要，不调用工具、不修改文件、不提交推送、不派发或重复执行任务。按以下项目整理当前有效状态：1.用户目标、授权范围和最新纠正；2.禁止事项、已否决或已撤回方案及其原因；3.准确工作区/分支和已改文件；4.已有工具证据支持的验证结果，与未验证内容、前助手判断分开；5.未完成步骤、阻塞及下一步。用户后来的纠正覆盖早先方案，不能把助手自行提出的设计或声称完成当作用户确认或已验证事实。此轮不能重新验证代码，只如实转述已有证据并标出不确定内容。保留已有协作 taskId/runId/stepKey/cursor，标明在跑任务，禁止重新派发。不要包含密钥、令牌、认证文件内容或完整历史。若原任务已完成 status=complete；仍有已授权且无阻塞的工作 status=continue；等待权限/输入或已停止则用 blocked/paused。输出严格 JSON：{\"status\":\"continue|complete|blocked|paused\",\"summary\":\"不超过12000字符的完整交接摘要\"}。";
const COMMAND = "codexAccountHelper.bridge";
exports.recoveryPrompt = "继续刚才中断的任务。先核对已有进度，仅完成尚未完成的部分。";
// 普通对话与压缩续接共用。提示只匹配用户配置的别名，不把消息正文拼到标题里。
exports.projectTitle = (title, cwd, aliases, hints = []) => {
  let topic = title.replace(/\s+/g, " ").trim();
  const path = require("node:path").win32;
  const folder = path.parse(cwd.split(/[\\/]\.worktrees[\\/]/i)[0]).base;
  const names = new Map();
  for (const [key, value] of Object.entries(aliases ?? {})) {
    if (!key.trim() || typeof value !== "string" || !value.trim()) continue;
    const label = value.replace(/\s+/g, " ").trim();
    names.set(key.trim().toLowerCase(), label);
    names.set(label.toLowerCase(), label);
  }
  // 续接时若先前只识别到工作目录，允许这次的任务线索替换该前缀。
  if (folder && topic.toLowerCase().startsWith(folder.toLowerCase() + " — ")) topic = topic.slice(folder.length + 3);
  let project, prefix;
  for (const text of [topic, ...hints]) {
    const lower = text.toLowerCase();
    let first = Infinity;
    for (const [keyword, label] of names) {
      for (let index = lower.indexOf(keyword); index >= 0 && index < first; index = lower.indexOf(keyword, index + 1)) {
        if (/^[a-z0-9]/.test(keyword) && /[a-z0-9]/.test(lower.charAt(index - 1))) continue;
        if (/[a-z0-9]$/.test(keyword) && /[a-z0-9]/.test(lower.charAt(index + keyword.length))) continue;
        project = label;
        first = index;
        if (text === topic && index === 0) prefix = keyword;
        break;
      }
    }
    if (project) break;
  }
  project ??= names.get(folder.toLowerCase()) ?? folder;
  if (!project) return topic;
  prefix ??= project.toLowerCase();
  const rest = topic.toLowerCase().startsWith(prefix) && !(/[a-z0-9]$/i.test(prefix) && /^[a-z0-9]/i.test(topic.slice(prefix.length)))
    ? topic.slice(prefix.length).replace(/^\s*(?:—|·|:|：|-)?\s*/, "") : topic;
  return rest ? project + " — " + rest : project;
};
// 两个扩展使用同一窗口键。扩展名是日志目录的最后一级，不参与计算。
exports.recoveryWorkspaceKey = (home, logDirectory, workspaceFile, folders) => {
  const { dirname } = require("node:path");
  const value = [home, dirname(dirname(logDirectory)), workspaceFile, ...folders].join("|");
  return require("node:crypto").createHash("sha256").update(process.platform === "win32" ? value.toLowerCase() : value).digest("hex").slice(0, 24);
};
exports.install = (provider, vscode, context, verifyProvider = false) => {
  if (verifyProvider && (!(provider?.sidebarViews instanceof Set) || !(provider.editorPanels instanceof Map) ||
    typeof provider.authTokenProvider?.getAuthStatus !== "function" ||
    typeof provider.codexMcpConnection?.registerProvider !== "function" || typeof provider.codexMcpConnection?.sendRequest !== "function" ||
    !["handleMessage", "resolveCustomEditor", "removePanel", "getWebviewForPanel", "postMessageToWebview", "sendMessageToPanel"]
      .every(method => typeof provider[method] === "function"))) return;
  const waiters = new Map();
  const routes = new WeakMap();
  const mounted = new WeakSet();
  const original = provider.handleMessage;
  const originalResolve = provider.resolveCustomEditor;
  const originalRegister = provider.registerClientCoordinationForWebview;
  const contextRequests = new Map();
  const freshThreads = new Map();
  const pendingTitles = new Map();
  let contextProvider;
  let contextConnection;
  let disposed = false;
  // 官方队列保留原消息和顺序；助手只暂缓该会话的自动派发。
  const queue = provider.hostedManager?.manager?.getTurnCoordinator?.();
  const queueHolds = new Map();
  const autoResume = () => vscode.workspace?.getConfiguration("codexAccountHelper").get("autoResumeEnabled", true);
  function releaseQueue(id) {
    const held = queueHolds.get(id);
    if (held) {queueHolds.delete(id); held.lease.unsubscribe();}
  }
  function holdQueue(id, turnId) {
    if (!queue) return;
    if (queueHolds.get(id)?.turnId === turnId) return;
    const lease = queue.deferAutomaticTurns(id);
    releaseQueue(id);
    queueHolds.set(id, { turnId, lease });
  }
  function finishQueue(id, held) {
    if (!held.accepted || held.accepted !== held.finished || held.releasing) return;
    if (held.status === "interrupted" || held.status === "failed") {releaseQueue(id); return;}
    if (held.status !== "completed") return;
    held.releasing = true;
    // 用户主动停止续接时沿用官方暂停语义。只有续接完成后才唤醒排队的新消息。
    Promise.resolve().then(async () => {
      if (queueHolds.get(id) !== held) return;
      if (queue.readMessages(id)?.length !== 0) await queue.resumeInterruptedQueuedMessages(id);
      if (queueHolds.get(id) === held) releaseQueue(id);
    }).catch(() => {
      held.releasing = false; // 下一次读取准确轮次时继续尝试唤醒，不重发旧任务。
      console.warn("AI账号助手已继续原任务，排队消息仍在等待官方队列就绪。");
    });
  }
  // 在页面获准回放队列之前接回上一个进程已确认暂停的会话。
  if (queue && context.logUri && context.globalStorageUri && autoResume()) {
    const path = require("node:path");
    const home = path.resolve(process.env.CODEX_HOME?.trim().replace(/^['"]|['"]$/g, "") ?? path.join(require("node:os").homedir(), ".codex"));
    const key = exports.recoveryWorkspaceKey(home, context.logUri.fsPath, vscode.workspace.workspaceFile?.toString() ?? "",
      (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath));
    try {
      const file = path.join(path.dirname(context.globalStorageUri.fsPath), "local-tools.codex-account-helper", "recovery-" + key + ".json");
      for (const item of JSON.parse(require("node:fs").readFileSync(file, "utf8"))) {
        if (item.workspace === key && item.pausedByHelper && item.phase !== "confirmed" && typeof item.turnId === "string" &&
          /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(item.id)) holdQueue(item.id, item.turnId);
      }
    } catch (error) {
      if (error.code !== "ENOENT") console.warn("AI账号助手未能读取本窗口的队列恢复记录。");
    }
  }
  // 复用原官方进程，仅提供经身份和轮次核对的固定操作，不提供任意 RPC。
  async function createContextThread(settings) {
    const allowed = new Set(["cwd", "model", "modelProvider", "effort", "approvalPolicy", "approvalsReviewer", "sandboxPolicy", "permissions", "disabledPluginIds", "summary", "serviceTier"]);
    const policy = settings?.sandboxPolicy;
    const mode = { readOnly: "read-only", workspaceWrite: "workspace-write", dangerFullAccess: "danger-full-access" }[policy?.type];
    if (!settings || Object.keys(settings).some(key => !allowed.has(key)) ||
      typeof settings.cwd !== "string" || !require("node:path").isAbsolute(settings.cwd) ||
      typeof settings.model !== "string" || !settings.model.trim() ||
      !(typeof settings.effort === "string" || settings.effort === null) || !mode ||
      !(typeof settings.approvalPolicy === "string" || (settings.approvalPolicy && typeof settings.approvalPolicy === "object"))) {
      throw new Error("新会话交接设置无效，未创建。");
    }
    const config = { model_reasoning_effort: settings.effort };
    if (settings.permissions !== undefined && (settings.permissions !== ":workspace" || mode !== "workspace-write" ||
      policy.networkAccess !== false || !Array.isArray(policy.writableRoots) || policy.writableRoots.length ||
      policy.excludeTmpdirEnvVar || policy.excludeSlashTmp)) throw new Error("工作区权限无法核对，未创建。");
    if (!settings.permissions && policy.type === "workspaceWrite") {
      config["sandbox_workspace_write.writable_roots"] = policy.writableRoots;
      config["sandbox_workspace_write.network_access"] = policy.networkAccess;
      if (policy.excludeTmpdirEnvVar !== undefined) config["sandbox_workspace_write.exclude_tmpdir_env_var"] = policy.excludeTmpdirEnvVar;
      if (policy.excludeSlashTmp !== undefined) config["sandbox_workspace_write.exclude_slash_tmp"] = policy.excludeSlashTmp;
    }
    return contextRequest("thread/start", {
      cwd: settings.cwd, model: settings.model, config,
      approvalPolicy: settings.approvalPolicy,
      ...(settings.permissions ? { permissions: settings.permissions, runtimeWorkspaceRoots: [settings.cwd] } : { sandbox: mode }),
      ...(settings.modelProvider ? { modelProvider: settings.modelProvider } : {}),
      ...(settings.approvalsReviewer ? { approvalsReviewer: settings.approvalsReviewer } : {}),
      ...(settings.serviceTier ? { serviceTier: settings.serviceTier } : {}),
    }, settings);
  }
  // 只读当前窗口的准确状态；未加载的历史不能证明本窗口拥有该对话。
  async function readThread(id) {
    if (typeof id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return undefined;
    const { thread } = await contextRequest("thread/read", { threadId: id, includeTurns: false });
    if (thread?.id === id && typeof thread.path === "string") return thread;
  }
  async function latestTurn(id) {
    const latest = await contextRequest("thread/turns/list", { threadId: id, limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
    return latest?.data?.[0];
  }
  async function contextThreadStatus(id) {
    const thread = await readThread(id);
    const type = thread?.status?.type;
    if (type !== "active" && type !== "idle" &&
      !(type === "systemError" && (await latestTurn(id))?.status === "failed")) return undefined;
    return { id, path: thread.path, running: type === "active" };
  }
  // 官方分页接口只读最近轮次，避免长工具输出把 task_started 挤出日志尾部。
  async function recoveryThreadStatus(id, terminalTurnId) {
    const thread = await readThread(id);
    const type = thread?.status?.type;
    if (!["active", "idle", "systemError"].includes(type) &&
      !(type === "notLoaded" && typeof terminalTurnId === "string" && terminalTurnId)) return undefined;
    const turn = await latestTurn(id);
    if (typeof turn?.id !== "string" || !["inProgress", "interrupted", "completed", "failed"].includes(turn.status)) return undefined;
    if (type === "systemError" && turn.status !== "failed") return undefined;
    const state = { id, path: thread.path, running: type === "active" };
    // 未加载的历史只能用于核对已结束的原轮次，不能授权暂停、续做或释放队列。
    if (type === "notLoaded") {
      if (turn.id !== terminalTurnId || turn.status === "inProgress") return undefined;
      return { ...state, turnId: turn.id, turnStatus: turn.status, historyOnly: true };
    }
    const held = queueHolds.get(id);
    if (held && !state.running && held.accepted === turn.id) {
      held.finished = turn.id; held.status = turn.status; finishQueue(id, held);
    } else if (held && !held.starting && turn.id !== held.turnId) releaseQueue(id);
    return { ...state, turnId: turn.id, turnStatus: turn.status };
  }
  // 先核对本窗口、日志和确切旧轮次；检查失败明确未提交，提交后的异常不能重试。
  async function recoveryTurn(action, request) {
    const { id, expectedTurnId, rolloutPath } = request;
    const path = require("node:path");
    let state;
    try {
      if (typeof expectedTurnId !== "string" || !expectedTurnId || typeof rolloutPath !== "string" || !path.isAbsolute(rolloutPath) ||
        !(await snapshot()).views.some(view => view.path === "/local/" + id)) return { notSent: true };
      state = await recoveryThreadStatus(id);
      if (!state || state.turnId !== expectedTurnId || path.relative(path.toNamespacedPath(rolloutPath), path.toNamespacedPath(state.path)) !== "") return { notSent: true };
      if (action === "pause-recovery-turn" ? !state.running || state.turnStatus !== "inProgress" : state.running || !["interrupted", "failed"].includes(state.turnStatus)) return { notSent: true };
    } catch { return { notSent: true }; }
    if (action === "pause-recovery-turn") {
      holdQueue(id, expectedTurnId);
      if (request.pauseGoal === true) await contextRequest("thread/goal/set", { threadId: id, status: "paused" });
      await contextRequest("turn/interrupt", { threadId: id, turnId: expectedTurnId });
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const after = await recoveryThreadStatus(id);
        if (after?.turnId !== expectedTurnId) throw new Error("原任务轮次已变化，暂停结果未确认。");
        if (!after.running && after.turnStatus !== "inProgress") {
          if (after.turnStatus === "completed") releaseQueue(id);
          return { paused: after.turnStatus !== "completed", settled: after.turnStatus === "completed" };
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error("官方尚未确认原任务暂停，记录已保留。");
    }
    if (request.resumeGoal === true) {
      // 只恢复由助手暂停且仍处于暂停状态的目标，保留已完成或用户后续改变的目标。
      const { goal } = await contextRequest("thread/goal/get", { threadId: id });
      if (goal?.status !== "paused") return { notSent: true };
      await contextRequest("thread/goal/set", { threadId: id, status: "active" });
    }
    const held = queueHolds.get(id);
    if (held) held.starting = true;
    const result = await contextRequest("turn/start", { threadId: id, input: request.resumeGoal === true ? [] :
      [{ type: "text", text: exports.recoveryPrompt, text_elements: [] }] });
    if (held && typeof result?.turn?.id === "string") {
      held.accepted = result.turn.id;
      finishQueue(id, held);
    }
    return result;
  }
  async function startContextSummary(id, expectedTurnId, rolloutPath) {
    const path = require("node:path");
    if (typeof expectedTurnId !== "string" || !expectedTurnId || typeof rolloutPath !== "string" || !path.isAbsolute(rolloutPath)) return { notSent: true };
    try {
      if (!(await snapshot()).views.some(view => view.path === "/local/" + id)) return { notSent: true };
      const state = await contextThreadStatus(id);
      if (!state || state.running || path.relative(path.toNamespacedPath(rolloutPath), path.toNamespacedPath(state.path)) !== "") return { notSent: true };
      const latest = await contextRequest("thread/turns/list", { threadId: id, limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
      const turn = latest?.data?.[0];
      if (turn?.id !== expectedTurnId || turn.status !== "completed" || turn.error) return { notSent: true };
    } catch { return { notSent: true }; }
    // 原对话已持有模型与权限；发送后的异常必须保留为结果未知。
    return contextRequest("turn/start", { threadId: id, input: [{ type: "text", text: exports.summaryPrompt, text_elements: [] }],
      outputSchema: { type: "object", additionalProperties: false, required: ["status", "summary"], properties: {
        status: { type: "string", enum: ["continue", "complete", "blocked", "paused"] }, summary: { type: "string", minLength: 1, maxLength: 12000 },
      } } });
  }
  async function startContextTurn(id, text) {
    const entry = freshThreads.get(id);
    if (!entry || entry.connection !== provider.codexMcpConnection || disposed || typeof text !== "string" || !text.trim() || text.length > 64000) {
      freshThreads.delete(id);
      throw new Error("未确认由当前官方进程新建的空对话，未发送续接。");
    }
    const { settings } = entry;
    pendingTitles.delete(id);
    // 首轮尚无日志和页面 owner；只允许创建本目标的同一连接提交一次，未知结果也不重发。
    freshThreads.delete(id);
    return contextRequest("turn/start", {
      threadId: id, input: [{ type: "text", text, text_elements: [] }],
      cwd: settings.cwd, model: settings.model, effort: settings.effort,
      approvalPolicy: settings.approvalPolicy,
      ...(settings.permissions ? {} : { sandboxPolicy: settings.sandboxPolicy }),
      disabledPluginIds: settings.disabledPluginIds,
      ...(settings.approvalsReviewer ? { approvalsReviewer: settings.approvalsReviewer } : {}),
      ...(settings.summary !== undefined ? { summary: settings.summary } : {}),
      ...(settings.serviceTier ? { serviceTier: settings.serviceTier } : {}),
    });
  }
  // 只处理本窗口新建、尚未命名的主对话。等官方生成标题后再加项目名，避免打断标题生成。
  function observeTitle({ method, params }) {
    if (method === "thread/started") {
      const thread = params?.thread;
      if (thread?.source === "vscode" && typeof thread.id === "string" && typeof thread.cwd === "string" &&
        (thread.threadSource == null || thread.threadSource === "user") && !thread.archived && !thread.ephemeral &&
        !thread.forkedFromId && !thread.parentThreadId && !thread.attachedToThreadId &&
        !thread.name && !thread.preview && !thread.turns?.length &&
        !freshThreads.has(thread.id)) pendingTitles.set(thread.id, thread.cwd);
      return;
    }
    const id = params?.threadId;
    if (method === "thread/archived" || method === "thread/deleted") {pendingTitles.delete(id); return;}
    if (method !== "thread/name/updated" || !pendingTitles.has(id)) return;
    const expected = params.threadName;
    if (typeof expected !== "string" || !expected.trim()) return;
    const cwd = pendingTitles.get(id);
    pendingTitles.delete(id);
    // 同一通知也由官方会话列表处理。仅尝试一次，沿用官方手动命名保护和服务器原名核对。
    Promise.resolve().then(async () => {
      const manager = provider.hostedManager?.manager;
      if (disposed || typeof manager?.setThreadTitleWithResult !== "function") return;
      const input = manager.getConversationTitleInput?.(id)?.input ?? [];
      const hints = input.filter(item => item.type === "text" && typeof item.text === "string").map(item => item.text);
      const aliases = vscode.workspace.getConfiguration("codexAccountHelper").get("projectTitleAliases", {});
      const title = exports.projectTitle(expected, cwd, aliases, hints).slice(0, 160).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
      if (title && title !== expected) {
        await manager.setThreadTitleWithResult(id, title, {
          expectedTitle: expected, expectedServerTitles: [expected], requireAcknowledgement: true,
        });
      }
    }).catch(() => console.warn("AI账号助手未能给新对话添加项目名。"));
  }
  function ensureContextProvider() {
    const connection = provider.codexMcpConnection;
    if (typeof connection?.registerProvider !== "function" || typeof connection?.sendRequest !== "function") {
      throw new Error("当前官方版本没有可核对的新会话入口，未创建。");
    }
    if (!contextProvider) {
      contextConnection = connection;
      contextProvider = connection.registerProvider("codex-account-helper-context", {
        onNotification(notification) {
          if (!disposed) observeTitle(notification);
          const thread = notification.params?.threadId, turn = notification.params?.turn?.id;
          const held = queueHolds.get(thread);
          if (held && notification.method === "turn/completed" && turn && turn !== held.turnId) {
            if (held.starting && (!held.accepted || held.accepted === turn)) {
              held.finished = turn; held.status = notification.params.turn.status; finishQueue(thread, held);
            }
          }
          if (notification.method === "turn/started") {
            const id = notification.params?.threadId;
            if (held && !held.starting && turn && turn !== held.turnId) releaseQueue(id);
            freshThreads.delete(id);
            for (const pending of contextRequests.values()) pending.startedThreads?.add(id);
            if (!disposed && autoResume() && typeof id === "string" && typeof turn === "string") {
              Promise.resolve(vscode.commands.executeCommand("codexAccountHelper.captureStarted", id, turn, Date.now()))
                .catch(() => console.warn("AI账号助手未能记录刚启动的原任务。"));
            }
          }
        },
        onResult(response) {
          const pending = contextRequests.get(String(response.id));
          if (!pending) return;
          contextRequests.delete(String(response.id)); clearTimeout(pending.timer);
          if (response.error || !response.result) pending.reject(new Error("官方新会话创建结果未确认，停止自动重试。"));
          else {
            const thread = response.result.thread;
            // 在 resolve 前同步登记，避免同批 turn/started 通知先失效、后又恢复首轮许可。
            if (pending.freshSettings && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(thread?.id ?? "") &&
              Array.isArray(thread.turns) && thread.turns.length === 0 && thread.archived !== true && thread.status?.type !== "active" &&
              !pending.startedThreads.has(thread.id)) {
              pendingTitles.delete(thread.id);
              freshThreads.set(thread.id, { settings: pending.freshSettings, connection });
            }
            pending.resolve(response.result);
          }
        },
      });
      context.subscriptions.push(contextProvider);
    }
    if (connection !== contextConnection || disposed) {
      freshThreads.clear();
      throw new Error("官方交接连接已变化，未提交新请求。");
    }
    return connection;
  }
  function watchTurns() {
    if (contextProvider) return;
    try { ensureContextProvider(); }
    catch { /* 官方连接可能还在初始化；窗口检查时会再次接入。 */ }
  }
  function contextRequest(method, params, freshSettings) {
    const connection = ensureContextProvider();
    const requestId = require("node:crypto").randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        contextRequests.delete(requestId);
        reject(new Error("官方新会话创建结果未确认，停止自动重试。"));
      }, 30000);
      contextRequests.set(requestId, { resolve, reject, timer,
        ...(freshSettings ? { freshSettings: JSON.parse(JSON.stringify(freshSettings)), startedThreads: new Set() } : {}) });
      try {
        connection.sendRequest("codex-account-helper-context", requestId, method, params);
      } catch {
        clearTimeout(timer); contextRequests.delete(requestId);
        reject(new Error("官方新会话创建结果未确认，停止自动重试。"));
      }
    });
  }
  if (typeof originalRegister === "function") {
    provider.registerClientCoordinationForWebview = function (panel, startup, ...rest) {
      const result = originalRegister.call(this, panel, startup, ...rest);
      // VS Code 重载时会恢复隐藏的聊天标签，但可能直到显示时才加载网页。
      // 只接入已识别的官方计时器，保留它的就绪判断、超时时长和报错。
      if (this.editorPanels.get(panel)?.isChat !== true || typeof panel.visible !== "boolean" ||
          typeof panel.onDidChangeViewState !== "function" || startup?.disposed !== false ||
          !Object.hasOwn(startup, "timeout") || startup.timeout != null ||
          !["start", "dispose", "onTimeout", "handleStartupPhase"].every(key => typeof startup[key] === "function")) return result;
      const { start, dispose, onTimeout } = startup;
      let listener;
      const sync = () => {
        if (panel.visible) start.call(startup);
        else if (startup.timeout != null) {
          clearTimeout(startup.timeout);
          startup.timeout = undefined;
        }
      };
      // 由官方写入 HTML 后首次调用 start，不能在注册期间提前计时。
      startup.start = () => {
        if (listener || startup.disposed) return;
        listener = panel.onDidChangeViewState(sync);
        sync();
      };
      startup.dispose = () => { listener?.dispose(); return dispose.call(startup); };
      startup.onTimeout = details => { listener?.dispose(); return onTimeout.call(startup, details); };
      return result;
    };
  }
  if (typeof originalResolve === "function") {
    provider.resolveCustomEditor = async function (document, panel, token) {
      // 官方先异步读取摘要，稍后才注册关闭监听；在此期间关闭会留下已失效面板。
      let disposed = false;
      const listener = panel.onDidDispose(() => {
        disposed = true;
        provider.removePanel(panel);
      });
      context.subscriptions.push(listener);
      try {
        return await originalResolve.call(this, document, panel, token);
      } finally {
        if (disposed) {
          provider.removePanel(panel);
          listener.dispose();
        }
      }
    };
  }
  provider.handleMessage = function (view, message) {
    if (message?.type === "codex-helper-view-route") {
      const path = message.path;
      const pending = waiters.get(message.requestId);
      if (
        pending?.view === view &&
        typeof path === "string" &&
        path.length < 160 &&
        /^\/(?:local\/[a-f0-9-]{36}|first-run|extension\/panel\/new)?$/i.test(
          path,
        )
      ) {
        routes.set(view, path);
        if (message.shellReady === true) mounted.add(view);
        pending.finish({
          path,
          visible: message.visible === true,
          composerReady: message.composerReady === true,
        });
      }
      return;
    }
    return original.call(this, view, message);
  };
  async function snapshot() {
    const views = [];
    for (const side of provider.sidebarViews) {
      views.push({
        view: side.webview,
        surface: "sidebar",
        column: 0,
        active: provider.focusedView?.kind === "sidebar",
      });
    }
    for (const [panel] of provider.editorPanels) {
      const view = provider.getWebviewForPanel(panel);
      if (view)
        views.push({
          view,
          panel,
          surface: "editor",
          column: panel.viewColumn ?? 1,
          active: panel.active,
        });
    }
    const replies = await Promise.all(
      views.map(
        ({ view }) =>
          new Promise((resolve) => {
            routes.delete(view);
            mounted.delete(view);
            const id = require("node:crypto").randomUUID();
            const finish = (result) => {
              clearTimeout(timer);
              waiters.delete(id);
              resolve(result);
            };
            const timer = setTimeout(() => finish(undefined), 1500);
            waiters.set(id, { view, finish });
            provider.postMessageToWebview(view, {
              type: "codex-helper-probe",
              requestId: id,
            });
          }),
      ),
    );
    return {
      version: 2,
      views: views.map(({ view, panel, ...item }, index) => {
        let reply = replies[index];
        const metadata = panel && provider.editorPanels.get(panel);
        // 官方尚未加载的 UUID 编辑器已有准确身份；只保存身份，不宣称页面已就绪。
        // 探测完成后再核对 ready，已加载却不回应的页面仍须阻止自动切号。
        if (!disposed && !reply && metadata?.ready === false &&
          typeof metadata.initialRoute === "string" &&
          /^\/local\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(metadata.initialRoute)) {
          reply = { path: metadata.initialRoute, composerReady: false };
        }
        return { ...item, ...reply };
      }),
    };
  }
  context.subscriptions.push(
    vscode.commands.registerCommand(COMMAND, async (request) => {
      if (request?.action === "context-thread-status") return contextThreadStatus(request.id);
      if (request?.action === "recovery-thread-status") return recoveryThreadStatus(request.id, request.terminalTurnId);
      if (["pause-recovery-turn", "resume-recovery-turn"].includes(request?.action)) return recoveryTurn(request.action, request);
      if (request?.action === "start-context-summary") return startContextSummary(request.id, request.expectedTurnId, request.rolloutPath);
      if (request?.action === "create-context-thread") return createContextThread(request.settings);
      if (request?.action === "start-context-turn") return startContextTurn(request.id, request.text);
      if (request?.action === "rename-context-thread" &&
        typeof request.id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(request.id) &&
        typeof request.title === "string" && request.title.trim() && request.title.length <= 160 && !/[\r\n]/.test(request.title)) {
        await contextRequest("thread/name/set", { threadId: request.id, name: request.title });
        return { named: true };
      }
      if (request?.action === "complete-context-handoff" &&
        typeof request.source === "string" && typeof request.target === "string" && request.source !== request.target &&
        [request.source, request.target].every(id => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))) {
        const targetRoute = `/local/${request.target}`;
        const sourceRoute = `/local/${request.source}`;
        const before = await snapshot();
        if (!before.views.some(view => view.path === targetRoute && view.active && view.composerReady)) {
          throw new Error("新对话尚未激活，保留旧对话标签。");
        }
        // 同一对话也可能留在侧边栏。只导航已确认的原页面，保留当前编辑器焦点。
        const sourceSides = [...provider.sidebarViews].filter(side => routes.get(side.webview) === sourceRoute);
        for (const side of sourceSides) {
          provider.postMessageToWebview(side.webview, { type: "navigate-to-route", path: targetRoute });
        }
        for (const [panel] of provider.editorPanels) {
          if (routes.get(provider.getWebviewForPanel(panel)) === sourceRoute) panel.dispose();
        }
        const after = await snapshot();
        const activeTarget = after.views.some(view => view.path === targetRoute && view.active && view.composerReady);
        const sourceClosed = !after.views.some(view => view.path === sourceRoute) &&
          sourceSides.every(side => routes.get(side.webview) === targetRoute);
        if (!activeTarget || !sourceClosed) throw new Error("对话页面切换尚未完成，交接记录已保留。");
        return { activeTarget, sourceClosed };
      }
      if (request?.action === "refresh-auth") {
        try {
          const status = await provider.authTokenProvider.getAuthStatus({ refreshToken: true });
          return status?.authToken
            ? { version: 2, refreshed: true }
            : { version: 2, refreshed: false, reauthenticate: true };
        } catch {throw new Error("官方 Codex 登录刷新暂未完成，请检查现有网络和登录状态。");}
      }
      if (request?.action === "usage") {
        watchTurns();
        return {
          version: 2,
          inUse:
            [...provider.sidebarViews].some((side) => side.visible) ||
            provider.editorPanels.size > 0,
        };
      }
      if (request?.action === "snapshot") return snapshot();
      if (
        request?.action === "editor" &&
        typeof request.id === "string" &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(request.id) &&
        Number.isInteger(request.column) &&
        request.column >= 1 &&
        request.column <= 9
      ) {
        const route = `/local/${request.id}`;
        await snapshot();
        const panels = [...provider.editorPanels.entries()];
        const found =
          panels.find(
            ([panel]) =>
              routes.get(provider.getWebviewForPanel(panel)) === route,
          ) ??
          panels.find(([panel, metadata]) => {
            // 重载初期尚未就绪的原 UUID 页面可以排队导航；已确认其它路由时绝不使用初始值。
            const view = provider.getWebviewForPanel(panel);
            return view && !routes.has(view) && metadata.initialRoute === route;
          });
        if (!found) return false;
        const panel = found[0];
        panel.reveal(request.column, false);
        provider.sendMessageToPanel(panel, {
          type: "navigate-to-route",
          path: route,
        });
        return true;
      }
      if (
        request?.action === "sidebar" &&
        typeof request.id === "string" &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(request.id)
      ) {
        await vscode.commands.executeCommand("chatgpt.openSidebar");
        // 等实际 Router 已挂载再导航；ready 消息早于 Router，启动时排队导航可能被首页覆盖。
        const deadline = Date.now() + 120000;
        let target;
        while (Date.now() < deadline) {
          await snapshot();
          target =
            [...provider.sidebarViews].find(
              (side) => side.visible && mounted.has(side.webview),
            ) ??
            [...provider.sidebarViews].find((side) =>
              mounted.has(side.webview),
            );
          if (target) break;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        if (!target)
          throw new Error("Codex 侧边栏尚未完成启动，原对话记录已保留。");
        provider.postMessageToWebview(target.webview, {
          type: "navigate-to-route",
          path: `/local/${request.id}`,
        });
        return true;
      }
      throw new Error("本机页面适配请求无效。");
    }),
  );
  watchTurns();
  context.subscriptions.push({
    dispose() {
      disposed = true;
      pendingTitles.clear();
      freshThreads.clear();
      queueHolds.clear();
      for (const pending of contextRequests.values()) {
        clearTimeout(pending.timer); pending.reject(new Error("交接入口已关闭，提交结果未确认。"));
      }
      contextRequests.clear();
      for (const pending of waiters.values()) pending.finish(undefined);
      provider.handleMessage = original;
      if (originalResolve) provider.resolveCustomEditor = originalResolve;
      if (originalRegister) provider.registerClientCoordinationForWebview = originalRegister;
    },
  });
};
