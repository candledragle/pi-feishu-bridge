/**
 * 归集执行层的文件级帮手：读/写 manifest、回滚推进、发群说明、换版本改群名。
 *
 * 从 `collection-provision.ts` 拆出来只为行数（那边一度 501 行，硬上限 500）；
 * 这里的函数都只碰一个任务目录，不参与「八动作怎么选」的判定，也不做批量循环。
 */
import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { debugLog } from "./debug.ts";
import { buildGroupName, renameGroup, sendGroupAnnouncement } from "./group-provision.ts";
import type { FeishuTransport } from "./transport.ts";

export type Manifest = Record<string, unknown>;


export function readManifestFile(dir: string): Manifest | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
  } catch (err) {
    debugLog("feishu.collection.manifest_read_failed", {
      dir,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/** 写字段：先重读再合并，避免把并发写进 manifest 的其它键覆盖掉 */
export function writeFields(dir: string, patch: Record<string, unknown>, now: Date): void {
  const data = readManifestFile(dir);
  // 读不到就抛：拿 {} 兜底会把 id/name/stage 全写没，任务直接从清单里消失
  if (!data) throw new Error("manifest.json 不是合法 JSON");
  Object.assign(data, patch, { updated_at: now.toISOString() });
  writeFileAtomic(join(dir, "manifest.json"), `${JSON.stringify(data, null, 2)}\n`);
}

/**
 * 批量写字段的隔离包装：一条写失败不能让整批中断在「集名已改/已删」之后，
 * 否则剩余任务会指向一个已经不存在的集名（这就是最难受的半成品状态）。
 */
export function safeWrite(dir: string, patch: Record<string, unknown>, now: Date): string | undefined {
  try {
    writeFields(dir, patch, now);
    return undefined;
  } catch (error) {
    debugLog("feishu.collection.write_failed", { dir, error: String(error) });
    return String(error);
  }
}

export function groupChatIdOf(dir: string): string {
  const data = readManifestFile(dir);
  return typeof data?.group_chat_id === "string" ? data.group_chat_id : "";
}

/**
 * 建群失败时把任务退回「规划中」。
 *
 * 为什么必须回滚而不是只记 group_error：设计 D10 与验收口径都是「推进与建群要么都成、要么都不成」，
 * 留在「分析中 + version 已写 + 无群」会让版本台账里多一条用户看不见的任务，事后只能靠人肉清理。
 */
export function rollbackPromotion(root: string, id: string, now: Date): { ok: boolean; error?: string } {
  const from = join(root, "分析中", id);
  const to = join(root, "规划中", id);
  if (!existsSync(from)) return { ok: false, error: `分析中/${id} 不存在，无法回滚` };
  if (existsSync(to)) return { ok: false, error: `规划中/${id} 已存在，无法回滚` };
  try {
    // 先清字段再搬目录：搬到规划中后 stage 必须是「规划中」，否则下次读池会当成脏数据
    writeFields(from, { stage: "规划中", version: "", plan_at: "" }, now);
    renameSync(from, to);
    debugLog("feishu.collection.promotion_rolled_back", { id });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function taskNameOf(dir: string, id: string): string {
  const data = readManifestFile(dir);
  const name = typeof data?.name === "string" ? data.name.trim() : "";
  return name || id;
}

/** 发群说明（群号为空就跳过，不算失败）：群是历史凭证，移出/改名后不删群 */
export async function announce(
  transport: FeishuTransport,
  dir: string,
  id: string,
  text: string,
): Promise<string | undefined> {
  const chatId = groupChatIdOf(dir);
  if (!chatId) return undefined;
  const sent = await sendGroupAnnouncement(transport, chatId, text);
  if (sent.ok) return undefined;
  debugLog("feishu.collection.announce_failed", { id, error: sent.error });
  return `（${id} 群说明发送失败：${sent.error ?? "未知原因"}）`;
}

/** 换版本时同步群名：群名里带版本号，不改名会和台账分叉 */
export async function renameTaskGroup(
  transport: FeishuTransport,
  dir: string,
  id: string,
  version: string,
  /** 改名前（写字段前）的版本号：换版本是先写新值再改名，事后读盘只能读到新值 */
  previousVersion = "",
): Promise<string | undefined> {
  const chatId = groupChatIdOf(dir);
  if (!chatId) return undefined;
  const renamed = await renameGroup(transport, chatId, buildGroupName(version, { id, name: taskNameOf(dir, id) }));
  if (renamed.ok) return undefined;
  // 规则 5 要求报失败原因与「原群名」；调用方传改前版本，读不到就直说未知
  const before = previousVersion.trim() || String(readManifestFile(dir)?.version ?? "").trim();
  const previousName = before ? buildGroupName(before, { id, name: taskNameOf(dir, id) }) : "（未知）";
  return `（${id} 群改名失败：${renamed.error ?? "未知原因"}，群名仍是「${previousName}」）`;
}
