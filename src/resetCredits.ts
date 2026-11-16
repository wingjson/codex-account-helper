import { record, type ResetCredit, type ResetCredits } from "./models";
import { z } from "zod";

const isoDate = z.iso.datetime({ offset: true });

/** 读取官方 ISO 时间；输入原始字段；返回 Unix 秒；无效或非字符串日期抛 Error。 */
function timestamp(value: unknown): number {
  const parsed = isoDate.safeParse(value);
  if (!parsed.success) {
    throw new Error("官方重置卡返回了无效时间。");
  }
  const milliseconds = Date.parse(parsed.data);
  if (!Number.isFinite(milliseconds)) {throw new Error("官方重置卡返回了无效时间。");}
  return milliseconds / 1000;
}

/** 校验单张官方卡片；输入未知行；返回保留未知类型和状态的展示数据；缺少身份、类型、状态或时间无效时抛 Error。 */
function credit(value: unknown): ResetCredit {
  const row = record(value);
  if (!row || typeof row["id"] !== "string" || !row["id"].trim()
    || typeof row["reset_type"] !== "string" || !row["reset_type"].trim()
    || typeof row["status"] !== "string" || !row["status"].trim()) {
    throw new Error("官方重置卡返回了无效卡片信息。");
  }
  const result: ResetCredit = { id: row["id"], resetType: row["reset_type"], status: row["status"] };
  if (row["granted_at"] !== undefined) {result.grantedAt = timestamp(row["granted_at"]);}
  if (row["expires_at"] !== undefined) {result.expiresAt = row["expires_at"] === null ? null : timestamp(row["expires_at"]);}
  if (row["title"] !== undefined && row["title"] !== null) {
    if (typeof row["title"] !== "string") {throw new Error("官方重置卡返回了无效标题。");}
    result.title = row["title"];
  }
  return result;
}

/** 解析官方卡片详情；输入未知 JSON；返回官方数量、独立明细及本地查询时间；格式无效抛 Error，不以 0 掩盖未知。 */
export function parseResetCredits(value: unknown): ResetCredits {
  const data = record(value), count = data?.["available_count"], rows = data?.["credits"];
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || !Array.isArray(rows)) {
    throw new Error("官方重置卡返回了无效数量或明细。");
  }
  return { availableCount: count, credits: rows.map(credit), checkedAt: Date.now() };
}
