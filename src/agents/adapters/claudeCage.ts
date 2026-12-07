import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { readFile } from "node:fs/promises";
import { matchesCageExit } from "./cageExit";
import { z } from "zod";
import { record } from "../../models";
import { CAGE_TAIWAN_WRITING, hasChinese, simplifiedCageText, traditionalCageText } from "../cageBrief";
import { cageAllowance, cageDefaultAccount, cageStreamReachedReserve } from "./cageQuota";
import type { Capabilities, ToolProfile, WorkerAdapter, WorkerEvent, WorkerHandle, WorkerRequest } from "../contracts";
import { checkExecutable, event, field, jsonWorker, launch, metadata, stopProcess, type Launcher } from "./process";

const models = ["haiku", "sonnet", "opus"];
const efforts = ["low", "medium", "high", "xhigh", "max"];
const startMarker = "CAGE_CLAUDE_JSONL_V1";
const isolatedClaude = String.raw`set -eu
exe=$(readlink -f -- "$(command -v claude)")
credential=$HOME/.claude/.credentials.json
test -f "$credential"
set -- /opt/claude "$@"
for file in /etc/resolv.conf /etc/hosts /etc/nsswitch.conf /etc/ld.so.cache /etc/ssl/certs /etc/ca-certificates.conf /etc/localtime /etc/os-release /etc/claude-code; do
  if [ -e "$file" ]; then set -- --ro-bind "$file" "$file" "$@"; fi
done
exec /usr/bin/bwrap --unshare-user --unshare-pid --unshare-ipc --unshare-uts --hostname cage \
  --disable-userns --cap-drop ALL --die-with-parent --clearenv \
  --setenv HOME /home/reviewer --setenv PATH /usr/bin:/bin --setenv LANG C.UTF-8 --setenv LC_ALL C.UTF-8 --setenv TZ UTC \
  --setenv CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC 1 --setenv CLAUDE_CODE_DISABLE_AUTO_MEMORY 1 \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --proc /proc --dev /dev --tmpfs /tmp --dir /work --chdir /work --dir /home/reviewer/.claude \
  --bind "$credential" /home/reviewer/.claude/.credentials.json --ro-bind "$exe" /opt/claude "$@"`;

const runScript = [
  "set -eu",
  'run_dir=$1; shift; umask 077; mkdir -- "$run_dir"; cd -- "$run_dir"',
  "trap 'rm -f -- pid; rmdir -- \"$run_dir\" 2>/dev/null || true' EXIT",
  "unset ANTHROPIC_BASE_URL ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN",
  "export LANG=C.UTF-8 LC_ALL=C.UTF-8 TZ=UTC CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1",
  "exec 3<&0",
  "printf '%s\\n' " + startMarker,
  "setsid sh -c '\"$@\" <&3 & child=$!; wait \"$child\"' cage-review-group \"$@\" <&3 &",
  'child=$!; printf "%s\\n" "$child" > pid',
  'wait "$child"',
].join("\n");
const stopScript = [
  "set -eu",
  'run_dir=$1; allow_absent=$2',
  'if [ ! -d "$run_dir" ]; then [ "$allow_absent" = yes ]; exit; fi',
  'IFS= read -r child < "$run_dir/pid"',
  'case "$child" in ""|0|1|*[!0-9]*) exit 2;; esac',
  'if ! /bin/kill -0 -- "-$child" 2>/dev/null; then exit 0; fi',
  '[ "$(readlink "/proc/$child/cwd")" = "$run_dir" ]',
  '/bin/kill -TERM -- "-$child"',
  'for pause in 1 2 3 4 5; do /bin/kill -0 -- "-$child" 2>/dev/null || exit 0; sleep 0.2; done',
  '/bin/kill -KILL -- "-$child"',
  'for pause in 1 2 3 4 5; do /bin/kill -0 -- "-$child" 2>/dev/null || exit 0; sleep 0.2; done',
  "exit 3",
].join("\n");

function guestDirectory(runId: string): string {
  return "/tmp/cage-brief-" + z.string().uuid().parse(runId);
}

function cageEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["SYSTEMROOT", "WINDIR", "PATH", "PATHEXT", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PROGRAMDATA", "TEMP", "TMP", "HOMEDRIVE", "HOMEPATH"]) {
    if (process.env[key] !== undefined) { env[key] = process.env[key]; }
  }
  return env;
}

export class ClaudeCageAdapter implements WorkerAdapter {
  private active = false;

  constructor(private readonly launcher: Launcher = launch) {}

  private async isOnline(profile: ToolProfile): Promise<boolean> {
    await checkExecutable(profile.command);
    try {
      const pinFile = join(homedir(), ".codex-account-helper", "cage-tw-exit.sha256");
      const query = async (operation: string): Promise<unknown> => JSON.parse(await metadata(
        profile.command, ["agent", "call", operation], dirname(profile.command), this.launcher, cageEnvironment()));
      const [pin, proxy, status, settings] = await Promise.all([
        readFile(pinFile, "utf8"), query("proxy.status"), query("status"), query("settings.get"),
      ]);
      return matchesCageExit(pin.trim(), proxy, status, settings);
    } catch { return false; }
  }

  async probe(profile: ToolProfile): Promise<Capabilities> {
    const online = await this.isOnline(profile);
    return {
      tool: "claude-cage", command: profile.command, available: online, reviewSupported: true,
      models: models.map(id => ({ id, efforts })), cliEfforts: efforts,
      detail: online ? "只傳繁體中文審查摘要。五小時或週額度剩 20% 即停止。" : "尚未確認原本的台灣出口，Cage 審查暫停。",
    };
  }

  private async checkQuota(profile: ToolProfile): Promise<void> {
    const cwd = dirname(profile.command);
    const env = cageEnvironment();
    const raw = await metadata(profile.command, ["agent", "call", "claude-accounts.get"], cwd, this.launcher, env);
    const reply: unknown = JSON.parse(raw);
    let allowance = cageAllowance(reply);
    const accountId = cageDefaultAccount(reply)?.["id"];
    if (allowance === "unknown" && typeof accountId === "string" && accountId) {
      const updated = await metadata(profile.command, ["agent", "call", "claude-accounts.change", "--input", "-"], cwd, this.launcher,
        env, JSON.stringify({ action: "refresh", id: accountId })).catch(() => "");
      if (updated) { allowance = cageAllowance(JSON.parse(updated)); }
    }
    if (allowance === "reserved") { throw new Error("Cage 的五小時或週額度已剩 20% 或更少，已停用 Cage 呼叫。"); }
    if (allowance === "unknown") { throw new Error("無法驗證 Cage 的五小時和週額度，已暫停 Cage 呼叫。"); }
  }

  private async stopGuest(profile: ToolProfile, runId: string, allowAbsent: boolean): Promise<void> {
    await metadata(profile.command, ["run", "sh", "-c", stopScript, "cage-stop-review", guestDirectory(runId), allowAbsent ? "yes" : "no"],
      dirname(profile.command), this.launcher, cageEnvironment());
  }

  async reconcile(profile: ToolProfile, runId: string): Promise<void> {
    await this.stopGuest(profile, runId, true);
  }

  async start(request: WorkerRequest, emit: (item: WorkerEvent) => void): Promise<WorkerHandle> {
    if (this.active) { throw new Error("已有 Cage 審查在執行，等待完成後才能再次檢查額度。"); }
    this.active = true;
    try {
      const handle = await this.startReview(request, emit);
      return { ...handle, done: handle.done.finally(() => { this.active = false; }) };
    } catch (error) {
      this.active = false;
      throw error;
    }
  }

  private async startReview(request: WorkerRequest, emit: (item: WorkerEvent) => void): Promise<WorkerHandle> {
    const { run, profile } = request;
    const { model, effort } = run.binding;
    if (run.role === "executor" || request.resumeSession || !hasChinese(run.prompt) || run.prompt !== traditionalCageText(run.prompt)) { throw new Error("Claude Cage 僅接受一次性的繁體中文文字審查。"); }
    if (model && !models.includes(model)) { throw new Error("Claude Cage 請使用預設模型或選擇 Haiku、Sonnet、Opus。"); }
    if (effort && !efforts.includes(effort)) { throw new Error("Claude Cage 不支援這個思考強度。"); }
    if (!await this.isOnline(profile)) { throw new Error("無法確認原本的台灣出口，已擋下請求。"); }
    await this.checkQuota(profile);
    if (!await this.isOnline(profile)) { throw new Error("無法確認原本的台灣出口，已擋下請求。"); }
    const args = ["run", "sh", "-c", runScript, "cage-review", guestDirectory(run.id), "sh", "-c", isolatedClaude, "cage-private-claude",
      "-p", "--output-format", "stream-json", "--verbose", "--tools", "", "--strict-mcp-config",
      "--mcp-config", '{"mcpServers":{}}', "--setting-sources", "", "--disable-slash-commands",
      "--settings", '{"disableClaudeAiConnectors":true,"disableAllHooks":true}', "--no-session-persistence", "--permission-mode", "dontAsk",
      "--system-prompt", CAGE_TAIWAN_WRITING + "僅審查提供的摘要，勿呼叫工具，勿要求私人資料。"];
    if (model) { args.push("--model", model); }
    if (effort) { args.push("--effort", effort); }
    let stopReason = "";
    let finished = false;
    const stopReview = (reason: string): void => {
      if (!stopReason && !finished) {
        stopReason = reason;
        void handle.cancel();
      }
    };
    const handle = await jsonWorker(request, args, (value, progress) => {
      if (cageStreamReachedReserve(value)) {
        stopReview("Cage 額度已到 20% 保留線，已停止呼叫。");
        return;
      }
      if (field(value, "type") === "system" && field(value, "subtype") === "init") {
        const actualModel = field(value, "model");
        if (actualModel) { event(emit, "model", actualModel); }
      }
      if (field(value, "type") !== "result") { return; }
      const message = field(value, "result") ?? "";
      if (record(value)?.["is_error"] === true || field(value, "subtype") !== "success") {
        const auth = /\b(?:401|403|auth|login|unauthorized)\b/i.test(message);
        progress.terminal = { state: auth ? "needs_input" : "failed", text: "", reason: auth ? "請在 Cage 裡確認 Claude 已登入。" : "Cage 內的 Claude 呼叫失敗。" };
      } else if (!message || (!hasChinese(message) && !/"findings"\s*:\s*\[\s*\]/.test(message))) {
        progress.terminal = { state: "failed", text: "", reason: "Claude 沒有回傳審查結果。" };
      } else {
        progress.terminal = { state: "succeeded", text: simplifiedCageText(message), reason: "" };
      }
    }, this.launcher, {
      cwd: dirname(profile.command),
      env: cageEnvironment(),
      startMarker,
      stop: async child => {
        if (child.exitCode === 0) { return true; }
        const guestStopped = await this.stopGuest(profile, run.id, false).then(() => true, () => false);
        const hostStopped = await stopProcess(child);
        return guestStopped && hostStopped;
      },
    });
    if (stopReason) { void handle.cancel(); }
    let timer: ReturnType<typeof setTimeout>;
    let networkTimer: ReturnType<typeof setTimeout>;
    const watchNetwork = async (): Promise<void> => {
      const verified = await this.isOnline(profile).catch(() => false);
      if (finished || stopReason) { return; }
      if (!verified) { stopReview("無法確認原本的台灣出口，已停止這次審查。"); return; }
      networkTimer = setTimeout(() => { void watchNetwork(); }, 5000);
    };
    networkTimer = setTimeout(() => { void watchNetwork(); }, 5000);
    const watch = async (): Promise<void> => {
      try {
        await this.checkQuota(profile);
        if (!finished && !stopReason) { timer = setTimeout(() => { void watch(); }, 15000); }
      } catch (error) {
        stopReview(error instanceof Error && error.message.includes("20%") ? error.message : "無法取得 Cage 額度，已停止呼叫。");
      }
    };
    timer = setTimeout(() => { void watch(); }, 15000);
    return {
      ...handle,
      done: handle.done.then(result => stopReason && result.state !== "unknown" ? { state: "needs_input" as const, text: "", reason: stopReason } : result)
        .finally(() => { finished = true; clearTimeout(timer); clearTimeout(networkTimer); }),
    };
  }
}
