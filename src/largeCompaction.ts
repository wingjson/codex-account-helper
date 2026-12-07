import Parser from "stream-json/Parser";

/** 大压缩行可包含整个旧上下文。逐块校验 JSON，只收集根对象的类型、时间和 payload 形状。 */
export class LargeCompaction {
  private readonly parser = new Parser({ packValues: false });
  private depth = 0;
  private rootObject = false;
  private key = "";
  private scalar = "";
  private type?: string;
  private timestamp?: string;
  private hasPayload = false;

  /** 创建单行解析器；无参数和返回值，流错误通过 write 报告。 */
  constructor() {
    this.parser.on("data", (token: { name: string; value?: string }) => this.token(token.name, token.value));
    // Node 同时通过回调和 error 事件报告解析失败；调用方等待写入回调。
    this.parser.on("error", () => {});
  }

  /** 输入解析器的符号名及可选值；只更新根字段，嵌套内容立即丢弃；无返回或约定异常。 */
  private token(name: string, value?: string): void {
    if (name === "startObject" || name === "startArray") {
      if (this.depth === 0) {this.rootObject = name === "startObject";}
      if (this.depth === 1 && this.key === "payload") {this.hasPayload = name === "startObject";}
      this.depth++;
    } else if (name === "endObject" || name === "endArray") {
      this.depth--;
    } else if (this.depth === 1) {
      if (name === "startKey" || name === "startString") {this.scalar = "";}
      if (name === "stringChunk" && this.scalar.length <= 128) {this.scalar += (value ?? "").slice(0, 129);}
      if (name === "endKey") {
        this.key = this.scalar;
        if (this.key === "type") {this.type = undefined;}
        if (this.key === "timestamp") {this.timestamp = undefined;}
        if (this.key === "payload") {this.hasPayload = false;}
      } else if (name === "endString") {
        if (this.key === "type") {this.type = this.scalar;}
        if (this.key === "timestamp" && this.scalar.length <= 128) {this.timestamp = this.scalar;}
      }
    }
  }

  /** 输入当前字节及行结束标志；完整压缩返回等价的小记录；损坏或其它超大行抛 Error。 */
  async write(bytes: Buffer, complete: boolean): Promise<string | undefined> {
    await new Promise<void>((resolve, reject) => {
      const done = (error?: Error | null) => error ? reject(new Error("原会话日志存在无法核对的完整行，未自动交接。")) : resolve();
      if (complete) {this.parser.end(bytes, done);} else {this.parser.write(bytes, done);}
    });
    if (!complete) {return undefined;}
    if (!this.rootObject || this.depth !== 0 || this.type !== "compacted" || !this.hasPayload) {
      throw new Error("原会话日志单行过大或无效，未自动交接。");
    }
    return JSON.stringify({ type: "compacted", timestamp: this.timestamp, payload: {} });
  }
}
