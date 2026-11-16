// 本机页面定位和官方登录刷新适配。只返回路由及脱敏登录状态，不返回认证令牌或对话正文。
const COMMAND = "codexAccountHelper.bridge";
exports.install = (provider, vscode, context) => {
  const waiters = new Map();
  const routes = new WeakMap();
  const mounted = new WeakSet();
  const original = provider.handleMessage;
  const originalResolve = provider.resolveCustomEditor;
  const contextRequests = new Map();
  let contextProvider;
  let disposed = false;
  // 复用原官方进程，仅创建新 thread；不提供任意 RPC 或第二个写入宿主。
  function createContextThread(settings) {
    const allowed = new Set(["cwd", "model", "modelProvider", "effort", "approvalPolicy", "approvalsReviewer", "sandboxPolicy", "disabledPluginIds", "summary", "serviceTier"]);
    const policy = settings?.sandboxPolicy;
    const mode = { readOnly: "read-only", workspaceWrite: "workspace-write", dangerFullAccess: "danger-full-access" }[policy?.type];
    if (!settings || Object.keys(settings).some(key => !allowed.has(key)) ||
      typeof settings.cwd !== "string" || !require("node:path").isAbsolute(settings.cwd) ||
      typeof settings.model !== "string" || !settings.model.trim() ||
      !(typeof settings.effort === "string" || settings.effort === null) || !mode ||
      !(typeof settings.approvalPolicy === "string" || (settings.approvalPolicy && typeof settings.approvalPolicy === "object"))) {
      throw new Error("新会话交接设置无效，未创建。");
    }
    const connection = provider.codexMcpConnection;
    if (typeof connection?.registerProvider !== "function" || typeof connection?.sendRequest !== "function") {
      throw new Error("当前官方版本没有可核对的新会话入口，未创建。");
    }
    if (!contextProvider) {
      contextProvider = connection.registerProvider("codex-account-helper-context", {
        onResult(response) {
          const pending = contextRequests.get(String(response.id));
          if (!pending) return;
          contextRequests.delete(String(response.id)); clearTimeout(pending.timer);
          if (response.error || !response.result) pending.reject(new Error("官方新会话创建结果未确认，停止自动重试。"));
          else pending.resolve(response.result);
        },
      });
      context.subscriptions.push(contextProvider);
    }
    const requestId = require("node:crypto").randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        contextRequests.delete(requestId);
        reject(new Error("官方新会话创建结果未确认，停止自动重试。"));
      }, 30000);
      contextRequests.set(requestId, { resolve, reject, timer });
      const config = { model_reasoning_effort: settings.effort };
      if (policy.type === "workspaceWrite") {
        config["sandbox_workspace_write.writable_roots"] = policy.writableRoots;
        config["sandbox_workspace_write.network_access"] = policy.networkAccess;
        if (policy.excludeTmpdirEnvVar !== undefined) config["sandbox_workspace_write.exclude_tmpdir_env_var"] = policy.excludeTmpdirEnvVar;
        if (policy.excludeSlashTmp !== undefined) config["sandbox_workspace_write.exclude_slash_tmp"] = policy.excludeSlashTmp;
      }
      try {
        connection.sendRequest("codex-account-helper-context", requestId, "thread/start", {
          cwd: settings.cwd, model: settings.model, config,
          approvalPolicy: settings.approvalPolicy, sandbox: mode,
          ...(settings.modelProvider ? { modelProvider: settings.modelProvider } : {}),
          ...(settings.approvalsReviewer ? { approvalsReviewer: settings.approvalsReviewer } : {}),
          ...(settings.serviceTier ? { serviceTier: settings.serviceTier } : {}),
        });
      } catch {
        clearTimeout(timer); contextRequests.delete(requestId);
        reject(new Error("官方新会话创建结果未确认，停止自动重试。"));
      }
    });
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
      if (request?.action === "create-context-thread") return createContextThread(request.settings);
      if (request?.action === "refresh-auth") {
        try {
          const status = await provider.authTokenProvider.getAuthStatus({ refreshToken: true });
          return status?.authToken
            ? { version: 2, refreshed: true }
            : { version: 2, refreshed: false, reauthenticate: true };
        } catch {throw new Error("官方 Codex 登录刷新暂未完成，请检查现有网络和登录状态。");}
      }
      if (request?.action === "usage") {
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
  context.subscriptions.push({
    dispose() {
      disposed = true;
      for (const pending of contextRequests.values()) {
        clearTimeout(pending.timer); pending.reject(new Error("交接入口已关闭，提交结果未确认。"));
      }
      contextRequests.clear();
      for (const pending of waiters.values()) pending.finish(undefined);
      provider.handleMessage = original;
      if (originalResolve) provider.resolveCustomEditor = originalResolve;
    },
  });
};
