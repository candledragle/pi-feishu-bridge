/**
 * feedback 机器人 → 版本池 的入池通道。
 *
 * feedback 机器人的数据在飞书多维表格里（不是本仓的文件），所以这里做「拉表 → 转任务」：
 * - 只处理还没入过池的记录（用 manifest 外的账本 `feedback-intake.json` 记 record_id）；
 * - 入池默认 `版本池` + `规划中`，产品再评估是否推进到当前版本；
 * - 缺少 `bitable:app:readonly` 权限时给出可执行的提示，不做假成功。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { debugLog } from "./debug.ts";
import { createPlannedTask } from "./requirement-pool.ts";
import type { FeishuTransport } from "./transport.ts";

/** feedback 机器人用的多维表格（工作区 ~/Desktop/产品问题收集 的桥接写的就是这张表） */
export const FEEDBACK_BITABLE = {
  appToken: "MbonbeQihaREwUsfP2kcZlxhnGJ",
  tableId: "tblRngY1Iy8KJJdu",
} as const;

export type FeedbackRecord = {
  recordId: string;
  desc: string;
  type?: string;
  progress?: string;
  reportedAt?: string;
};

/** 单次最多处理多少条，避免一条命令刷出几百个目录 */
const MAX_PER_SYNC = 20;

/** 飞书多维表格一个字段可能是字符串、数字、数组（富文本/人员/附件），统一压成字符串 */
function flattenField(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") return part;
        const obj = part as Record<string, unknown>;
        if (typeof obj.text === "string") return obj.text;
        if (typeof obj.name === "string") return obj.name;
        if (typeof obj.link === "string") return obj.link;
        return "";
      })
      .join(" ")
      .trim();
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.text === "string") return obj.text.trim();
  return "";
}

/** 时间戳兜底：数字 / 纯数字串 → ISO；其它原样返回 */
function normalizeTimestamp(value: unknown): string | undefined {
  if (typeof value === "number") return new Date(value).toISOString();
  const text = flattenField(value);
  if (!text) return undefined;
  return /^\d{10,13}$/.test(text) ? new Date(Number(text)).toISOString() : text;
}

/** 解析 search 接口返回的 items（字段名是中文，直接按名取） */
export function parseFeedbackRecords(raw: unknown): FeedbackRecord[] {
  const items = (raw as { data?: { items?: unknown } })?.data?.items;
  if (!Array.isArray(items)) return [];
  const out: FeedbackRecord[] = [];
  for (const item of items) {
    const rec = item as { record_id?: string; fields?: Record<string, unknown> };
    const recordId = rec.record_id;
    if (!recordId) continue;
    const fields = rec.fields ?? {};
    const desc = flattenField(fields["问题描述"]) || "未填写问题描述";
    const ts = fields["反馈时间"];
    // 实测「反馈时间」返回的是字符串形式的时间戳（"1791447120000"），数字与数字串都要认
    out.push({
      recordId,
      desc,
      type: flattenField(fields["类型"]) || undefined,
      progress: flattenField(fields["进展"]) || undefined,
      reportedAt: normalizeTimestamp(ts),
    });
  }
  return out;
}

export async function fetchFeedbackRecords(
  transport: FeishuTransport,
): Promise<{ ok: boolean; records?: FeedbackRecord[]; error?: string }> {
  try {
    const res = await transport.requestApi<unknown>({
      url: `/open-apis/bitable/v1/apps/${FEEDBACK_BITABLE.appToken}/tables/${FEEDBACK_BITABLE.tableId}/records/search`,
      method: "POST",
      params: { page_size: 100 },
      data: {},
    });
    return { ok: true, records: parseFeedbackRecords(res) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const hint = /99991672|permission|Forbidden|Access denied/i.test(message)
      ? "（需要先在开发者后台给 KK 开通 bitable:app:readonly 并发布版本）"
      : "";
    return { ok: false, error: `读取 feedback 多维表格失败：${message}${hint}` };
  }
}

function ledgerPath(cwd: string): string {
  return join(cwd, ".pi", "feishu", "feedback-intake.json");
}

function readLedger(cwd: string): Set<string> {
  const file = ledgerPath(cwd);
  if (!existsSync(file)) return new Set();
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as { ingested?: string[] };
    return new Set(Array.isArray(data.ingested) ? data.ingested : []);
  } catch (err) {
    debugLog("feishu.pool.ledger_broken", { error: err instanceof Error ? err.message : String(err) });
    return new Set();
  }
}

function writeLedger(cwd: string, ids: Set<string>): void {
  const file = ledgerPath(cwd);
  mkdirSync(dirname(file), { recursive: true });
  // 账本只留最近 500 条，避免无限增长
  const list = [...ids].slice(-500);
  writeFileSync(file, `${JSON.stringify({ ingested: list }, null, 2)}\n`, "utf8");
}

/** 拉表并把新记录入「版本池」，返回给用户的一行一句话 */
export async function syncFeedbackToPool(
  transport: FeishuTransport,
  cwd: string,
  poolRoot: string,
): Promise<string> {
  const fetched = await fetchFeedbackRecords(transport);
  if (!fetched.ok) return fetched.error;
  const ledger = readLedger(cwd);
  const fresh = fetched.records.filter((r) => !ledger.has(r.recordId));
  if (fresh.length === 0) return `feedback 表里没有新记录（已入池 ${ledger.size} 条）。`;

  const batch = fresh.slice(0, MAX_PER_SYNC);
  const created: string[] = [];
  const failed: string[] = [];
  for (const rec of batch) {
    const desc = rec.type ? `[${rec.type}] ${rec.desc}` : rec.desc;
    const task = createPlannedTask(poolRoot, { desc, pool: "版本池", now: new Date() });
    if (task.ok) {
      created.push(task.id);
      ledger.add(rec.recordId);
    } else {
      failed.push(`${rec.recordId}：${task.error}`);
    }
  }
  writeLedger(cwd, ledger);
  debugLog("feishu.pool.sync", { total: fresh.length, created: created.length, failed: failed.length });

  const lines = [`已从 feedback 入池 ${created.length} 条（版本池 · 规划中）：${created.join("、") || "无"}`];
  if (fresh.length > batch.length) lines.push(`本次只处理前 ${MAX_PER_SYNC} 条，还剩 ${fresh.length - batch.length} 条，再执行一次 /pool-sync。`);
  for (const f of failed) lines.push(`✗ ${f}`);
  return lines.join("\n");
}
