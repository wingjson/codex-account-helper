import { createDecipheriv } from "node:crypto";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { claims, parseAuth } from "./accounts";
import type { Account, AuthFile } from "./models";
import { record } from "./models";

const jsonLimit = 1024 * 1024;
const keyLimit = 4096;

/** 检查进程是否仍在运行；pid 为已校验的正整数；返回是否存在；ESRCH 返回 false，其他探测错误向读取边界传播并脱敏。 */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    if (record(error)?.["code"] === "ESRCH") {
      return false;
    }
    throw error;
  }
}

/** 解析外部 JSON；content 为有界 UTF-8 文本，可带 BOM；返回对象；无效 JSON 或非对象抛 Error，由调用边界脱敏。 */
function jsonRecord(content: string): Record<string, unknown> {
  const value = record(JSON.parse(content.replace(/^\uFEFF/, "")));
  if (!value) {
    throw new Error("Invalid Cockpit JSON object");
  }
  return value;
}

/** 严格解码标准 Base64；value 为外部编码，允许首尾空白；返回字节；编码不完整或非字符串抛 Error，由读取边界脱敏。 */
function base64(value: unknown): Buffer {
  if (typeof value !== "string") {
    throw new Error("Invalid Cockpit Base64");
  }
  const normalized = value.trim();
  const decoded = Buffer.from(normalized, "base64");
  if (decoded.toString("base64") !== normalized) {
    throw new Error("Invalid Cockpit Base64");
  }
  return decoded;
}

/** 从外部所有者读取的凭据及续期责任。 */
export interface OwnedCredential {
  /** 经过身份校验的官方 ChatGPT 凭据，仅供安全存储与运行时使用。 */ auth: AuthFile;
  /** 外部所有者已启用并运行托管续期时为 true。 */ renewalManaged: boolean;
}

/** 只读取已有 Cockpit 凭据，不触发续期或写入。 */
export class CockpitCredentials {
  /**
   * 构造只读读取器，不创建目录、密钥或账号文件。
   * - args: directory 为 Cockpit 数据目录，默认用户目录下 .cockpit_tools；isAlive 为已校验 PID 的探测函数，默认只发送信号 0。
   * - return: 无返回值。
   * - raise: 无约定异常。
   */
  constructor(
    private readonly directory = join(homedir(), ".cockpit_tools"),
    private readonly isAlive: (pid: number) => boolean = processAlive,
  ) {}

  /**
   * 从现有加密账号文件读取指定助手身份，完整匹配邮箱、工作区和组织后才返回凭据。
   * - args: account 为助手本地身份哈希和邮箱，仅同邮箱索引项参与读取。
   * - return: 返回规范官方凭据及续期责任；目录、索引或完整身份没有匹配项时返回 undefined。
   * - raise: 匹配候选缺失、不可读、损坏，或相关现有元数据无效时抛脱敏 Error；不传播原始路径、令牌或底层异常。
   */
  async load(account: Pick<Account, "id" | "email">): Promise<OwnedCredential | undefined> {
    try {
      const content = await this.readText(join(this.directory, "codex_accounts.json"), jsonLimit, true);
      if (content === undefined) {
        return undefined;
      }
      const entries: unknown = jsonRecord(content)["accounts"];
      if (!Array.isArray(entries)) {
        throw new Error("Invalid Cockpit account index");
      }
      for (const entry of entries) {
        const summary = record(entry);
        if (!summary || typeof summary["email"] !== "string") {
          throw new Error("Invalid Cockpit account index entry");
        }
        if (summary["email"] !== account.email) {
          continue;
        }
        const id = summary["id"];
        if (typeof id !== "string" || !/^codex_[a-f0-9]{32}$/.test(id)) {
          throw new Error("Invalid Cockpit account id");
        }
        const detail = await this.readDetail(id);
        const updatedAt = detail["token_updated_at"];
        const organization = detail["organization_id"];
        // Cockpit 的 CodexAuthMode::OAuth 以 oauth 序列化，官方 auth.json 则使用 chatgpt。
        if (
          detail["id"] !== id || detail["email"] !== summary["email"] ||
          detail["auth_mode"] !== "oauth" ||
          typeof detail["account_id"] !== "string" || !detail["account_id"].trim() ||
          (organization !== undefined && organization !== null && typeof organization !== "string") ||
          typeof updatedAt !== "number" || !Number.isFinite(updatedAt) || updatedAt < 0
        ) {
          throw new Error("Invalid Cockpit account detail");
        }
        const parsed = parseAuth({
          auth_mode: "chatgpt", OPENAI_API_KEY: null,
          tokens: { ...record(detail["tokens"]), account_id: detail["account_id"] },
          last_refresh: new Date(updatedAt * 1000).toISOString(),
        });
        const idClaims = claims(parsed.auth.tokens.id_token);
        let accessClaims: Record<string, unknown> | undefined;
        try {
          accessClaims = claims(parsed.auth.tokens.access_token);
        } catch {
          /* 官方 access token 可以是不透明字符串；仅校验确实存在的 JWT 工作区声明。 */
        }
        for (const payload of [idClaims, accessClaims]) {
          const authClaims = record(payload?.["https://api.openai.com/auth"]);
          for (const field of ["chatgpt_account_id", "account_id"]) {
            const tokenAccount = authClaims?.[field];
            if (tokenAccount !== undefined && tokenAccount !== parsed.auth.tokens.account_id) {
              throw new Error("Inconsistent Cockpit token workspace");
            }
          }
        }
        if (
          parsed.account.email !== detail["email"] ||
          (typeof organization === "string" && organization !== "" &&
            parsed.account.organizationId !== undefined && parsed.account.organizationId !== "" &&
            parsed.account.organizationId !== organization)
        ) {
          throw new Error("Inconsistent Cockpit account identity");
        }
        if (parsed.account.id !== account.id) {
          continue;
        }
        return { auth: parsed.auth, renewalManaged: await this.managed(detail["token_source_mode"]) };
      }
      return undefined;
    } catch {
      throw new Error("无法读取 Cockpit 账号凭据，请检查本地账号和托管服务状态。");
    }
  }

  /**
   * 有界读取现有普通文件，不创建或改写任何文件。
   * - args: path 为内部构造的文件路径；limit 为最多读取的字节数；optional 允许文件缺失，默认不允许。
   * - return: 返回 UTF-8 文本；optional 且路径缺失时返回 undefined。
   * - raise: 文件过大、非普通文件或读操作失败时抛 Error；调用方统一脱敏。
   */
  private async readText(path: string, limit: number, optional = false): Promise<string | undefined> {
    const file = await open(path, "r").catch((error: unknown) => {
      if (optional && record(error)?.["code"] === "ENOENT") {
        return undefined;
      }
      throw error;
    });
    if (!file) {
      return undefined;
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > limit) {
        throw new Error("Invalid Cockpit file size or kind");
      }
      const buffer = Buffer.alloc(limit);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, null);
        if (!bytesRead) {
          break;
        }
        offset += bytesRead;
      }
      if ((await file.stat()).size > limit) {
        throw new Error("Cockpit file exceeds read limit");
      }
      return buffer.subarray(0, offset).toString("utf8");
    } finally {
      await file.close();
    }
  }

  /**
   * 解密当前版本的 Cockpit Codex 账号快照，不支持明文或其他加密协议。
   * - args: id 为已校验的 codex_ 加 32 位小写十六进制存储标识。
   * - return: 返回已验证 AES-256-GCM 完整性后的 JSON 对象。
   * - raise: 文件、密钥、协议字段、认证标签或明文 JSON 无效时抛 Error；调用方统一脱敏。
   */
  private async readDetail(id: string): Promise<Record<string, unknown>> {
    const content = await this.readText(join(this.directory, "codex_accounts", `${id}.json`), jsonLimit);
    const envelope = jsonRecord(content ?? "");
    if (
      envelope["version"] !== 1 || envelope["kind"] !== "codex" ||
      envelope["algorithm"] !== "AES-256-GCM" || envelope["key_id"] !== "local-secure-account-storage-v1" ||
      typeof envelope["encrypted_at"] !== "number" || !Number.isFinite(envelope["encrypted_at"])
    ) {
      throw new Error("Unsupported Cockpit account envelope");
    }
    const key = base64(await this.readText(join(this.directory, "secure-account-storage.key"), keyLimit));
    const nonce = base64(envelope["nonce"]);
    const ciphertext = base64(envelope["ciphertext"]);
    if (key.length !== 32 || nonce.length !== 12 || ciphertext.length < 16) {
      throw new Error("Invalid Cockpit encrypted account data");
    }
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(ciphertext.subarray(-16));
    const plaintext = Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
    return jsonRecord(plaintext.toString("utf8"));
  }

  /**
   * 根据来源声明、现有配置和存活进程确定续期是否由 Cockpit 托管。
   * - args: source 为账号文件内 token_source_mode 原始值，只有 managed 可取得责任。
   * - return: 三项条件都成立时返回 true；配置或服务文件缺失、停用或进程停止时返回 false。
   * - raise: 已存在的配置或服务 JSON 损坏、字段类型无效，或注入的探测器失败时抛 Error；调用方统一脱敏。
   */
  private async managed(source: unknown): Promise<boolean> {
    const configText = await this.readText(join(this.directory, "config.json"), jsonLimit, true);
    const serverText = await this.readText(join(this.directory, "server.json"), jsonLimit, true);
    const config = configText === undefined ? undefined : jsonRecord(configText);
    const server = serverText === undefined ? undefined : jsonRecord(serverText);
    const enabled = config?.["token_keeper_enabled"];
    const pid = server?.["pid"];
    if (
      (enabled !== undefined && typeof enabled !== "boolean") ||
      (server !== undefined && (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0))
    ) {
      throw new Error("Invalid Cockpit keeper metadata");
    }
    return source === "managed" && enabled === true && typeof pid === "number" && this.isAlive(pid);
  }
}
