// 仅在隔离 VS Code 验收配置中运行；不导入真实认证、不发送模型请求。
const vscode = require("vscode");
const fs = require("node:fs/promises");
const path = require("node:path");
const assert = require("node:assert/strict");

exports.activate = async () => {
  const root = process.env.CODEX_HELPER_PARTICIPATION_ROOT;
  if (!root?.includes("codex-participation-pre9") || process.env.CODEX_HOME !== path.join(root, "home")) {
    throw new Error("Participation driver requires its isolated empty Codex home");
  }
  const events = [];
  try {
    const helper = vscode.extensions.getExtension("local-tools.codex-account-helper");
    assert.equal(helper.packageJSON.version, "1.5.9-pre.9");
    assert.equal(vscode.extensions.getExtension("openai.chatgpt").packageJSON.version, "26.1007.21434");
    const runtime = await helper.activate();
    clearInterval(runtime.timer);
    runtime.initializing = false;
    await runtime.store.update(() => ({ accounts: [], generation: "new", activeId: "new" }));
    runtime.activeId = async () => "new";
    runtime.currentId = "old";
    runtime.seenGeneration = "old";
    let reloadRequests = 0;
    const actualReload = runtime.reload.bind(runtime);
    runtime.reload = async () => { reloadRequests++; };
    await vscode.workspace.getConfiguration("codexAccountHelper").update("autoResumeEnabled", true, vscode.ConfigurationTarget.Global);

    assert.equal(await runtime.views.inUse(), false);
    await runtime.tick();
    assert.equal(reloadRequests, 0);
    assert.equal(runtime.seenGeneration, "old");
    events.push("ordinary window skipped monitoring and account-change reload");
    await vscode.commands.executeCommand("codexAccountHelper.open");
    assert.equal(await runtime.views.inUse(), false);
    events.push("helper management page alone does not count as Codex");

    async function expectUsage(expected) {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        if (await runtime.views.inUse() === expected) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.equal(await runtime.views.inUse(), expected);
    }
    await vscode.commands.executeCommand("chatgpt.openSidebar");
    await expectUsage(true);
    await runtime.tick();
    assert.equal(reloadRequests, 1);
    events.push("visible official sidebar participates and catches missed account change");
    await vscode.commands.executeCommand("workbench.action.closeSidebar");
    await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
    await expectUsage(false);
    events.push("hidden cached sidebar does not participate");

    await vscode.commands.executeCommand("chatgpt.newCodexPanel");
    await expectUsage(true);
    await vscode.commands.executeCommand("codexAccountHelper.open");
    assert.equal(await runtime.views.inUse(), true);
    events.push("official Codex editor tab participates even behind helper tab");
    const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => tab.input?.viewType === "chatgpt.conversationEditor");
    assert(tabs.length > 0);
    assert.equal(await vscode.window.tabGroups.close(tabs, true), true);
    await expectUsage(false);
    runtime.reload = actualReload;
    await runtime.reload();
    assert.equal(runtime.reloading, false);
    events.push("closing last Codex page makes actual reload request skip the window");
    const result = { passed: true, helperVersion: helper.packageJSON.version, officialVersion: "26.1007.21434", credentialImports: 0, modelRequests: 0, interceptedReloadRequests: reloadRequests, events };
    await fs.writeFile(path.join(root, "result.json"), JSON.stringify(result, null, 2));
  } catch (error) {
    await fs.writeFile(path.join(root, "result.json"), JSON.stringify({ passed: false, error: String(error), stack: error.stack, events }, null, 2));
  }
};
