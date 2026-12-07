import { hostname, userInfo } from "node:os";
import { basename } from "node:path";
import { Converter } from "opencc-js";
import { coordinatorResultFormats, type RunInput, type TaskRecord } from "./contracts";

const privateDetails = /(?:\b[a-z]:[\\/]|\\{2}|\/(?:Users|home|mnt|private|Volumes)\/|\b(?:file|https?|ssh):\/\/|\b(?:localhost|(?:\d{1,3}\.){3}\d{1,3})\b|[\w.%+-]+@[\w.-]+\.[a-z]{2,}|-----BEGIN |(?:sk-|ghp_|github_pat_|AKIA)[\w-]{10,}|\b(?:api[_ -]?key|access[_ -]?token|client[_ -]?secret)\b)/i;

const locationDetails = /(?:\b(?:time\s*zone|timezone|latitude|longitude|gps\s*coordinates|based\s+in|located\s+in|my\s+(?:location|city|address))\b|\blocation\s*[:：]|\b(?:UTC|GMT)\s*[+-]\s*\d{1,2}|\b(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific)\/[a-z_]+|(?:我的|使用者的|用戶的|用户的|本人)(?:所在地|位置|住址|地址|城市|地區|地区|時區|时区)|(?:我|使用者|用戶|用户|本人)(?:人在|目前在|位於|位于|住在|來自|来自)|(?:地理位置|所在地|郵遞區號|邮政编码|經緯度|经纬度|時區|时区)\s*[:：])/iu;

const toSimplified = Converter({ from: "twp", to: "cn" });

/** Convert Cage findings for the main Codex and the user. Technical identifiers are retained. */
export function simplifiedCageText(text: string): string {
  return toSimplified(text);
}

const toTraditional = Converter({ from: "cn", to: "tw" });
const toTaiwan = Converter({ from: "cn", to: "twp" });

export const CAGE_TAIWAN_WRITING = toTraditional([
  "請全程用臺灣常見的繁體中文。句型、用詞和請託方式都要像臺灣軟體團隊的日常交接，語氣自然、客氣。",
  "審查意見也沿用這個語氣，例如「這邊建議補一個測試，確認遇到這種情況時畫面會怎麼顯示」。",
  "沿用原有的技術名稱，並以提供的事實為準。不要詢問、推測或提到使用者的位置、時區或身分。",
].join(""));

export function taiwanCageText(text: string): string {
  return toTaiwan(text);
}

export function traditionalCageText(text: string): string {
  return toTraditional(text);
}

export function hasChinese(text: string): boolean {
  return /\p{Script=Han}/u.test(text);
}

/** Validate a supplied or model-polished Cage brief before it leaves the local process. */
export function validateCageBrief(task: TaskRecord, originalBrief: string): string {
  if (!originalBrief.trim() || originalBrief.length > 12000) {throw new Error("Cage 摘要必须为 1 到 12000 个字符。");}
  const brief = taiwanCageText(originalBrief);
  if (!hasChinese(brief)) { throw new Error("請在 cageBrief 提供不含本機資料的繁體中文審查摘要。"); }
  const labels = [hostname(), userInfo().username, basename(task.project.root)]
    .filter(value => value.length >= 3)
    .flatMap(value => [value, taiwanCageText(value)])
    .map(value => new RegExp("(^|[^a-z0-9])" + value.normalize("NFKC").replace(/[.*+?^$(){}|[\]\\]/g, "\\$&") + "($|[^a-z0-9])", "i"));
  const containsPrivateDetails = (value: string): boolean => {
    const normalized = value.normalize("NFKC");
    return privateDetails.test(normalized) || locationDetails.test(normalized) || labels.some(label => label.test(normalized));
  };
  if (containsPrivateDetails(originalBrief) || containsPrivateDetails(brief)) { throw new Error("審查摘要包含可能識別身分、位置或本機的資料，請先移除。"); }
  return brief;
}

/** Form a one-shot Cage request from an explicitly sanitized brief, retaining local criterion aliases. */
export function prepareCageBrief(task: TaskRecord, input: RunInput): string {
  if (input.role === "executor" || input.resumeRunId) { throw new Error("Claude Cage 支援一次性的文字規劃與審查。"); }
  const brief = validateCageBrief(task, input.cageBrief?.trim() ?? "");
  const coordinator = input.role === "coordinator" && input.coordinatorStage;
  return [
    CAGE_TAIWAN_WRITING,
    coordinator ? "這次想請你擔任總負責人，依照摘要處理方案、審查意見和驗收，並說明判斷的依據。"
      : input.role === "planReviewer" || input.role === "planReviewer2"
      ? "這次想請你幫忙看一下這份方案草稿。哪些地方還要確認、能不能沿用既有做法、要怎麼驗收，也麻煩一起指出來。"
      : "想請你幫忙看一下這份交接摘要。有哪裡要再確認、還缺哪些證據，也麻煩一起指出來。",
    "可引用的驗收編號：" + task.criteria.map((_, index) => "C" + String(index + 1)).join("、") + "。",
    coordinator ? "請只輸出 JSON，格式為 " + coordinatorResultFormats[coordinator] + "。驗收編號請使用 C1、C2 等代號，內容請用自然的繁體中文。"
      : '請只輸出 JSON，例如 {"findings":[{"criterionId":"C1","severity":"blocking","description":"說明","evidence":"證據"}]}。嚴重程度可用 blocking 或 suggestion。沒有意見時回傳 {"findings":[]}。',
    "",
    brief,
  ].join("\n");
}

export function restoreCageCriteria<T extends { criterionId: string }>(task: TaskRecord, findings: T[]): T[] {
  return findings.map(finding => {
    const match = /^C([1-9]\d*)$/.exec(finding.criterionId);
    const criterion = match && task.criteria[Number(match[1]) - 1];
    if (!criterion) { throw new Error("Claude Cage 回傳了未提供的驗收條件。"); }
    return { ...finding, criterionId: criterion.id };
  });
}

/** Restore criterion references in coordinator prose after the Cage reply is back locally. */
export function restoreCageReferences(task: TaskRecord, text: string): string {
  return text.replace(/\bC([1-9]\d*)\b/g, (label: string, index: string) => task.criteria[Number(index) - 1]?.id ?? label);
}
