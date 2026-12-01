/**
 * 需求草稿：agent 在会话里把聊出来的需求先存成一份草稿，用户发 `/pool-add` 才真正入池。
 *
 * 为什么这么设计（2026-12-01 用户选定方案 A）：
 * - 一边聊一边写池子会把「还在讨论的东西」变成正式任务，之后只能搬目录；
 * - 需求正文通常上千字，塞进一条飞书命令必然被截断，所以必须走「中间文件 → 命令读取」。
 *
 * 防垃圾（用户明确担心「草稿一直存在没人清」）：
 * 1. 单文件覆盖写 —— 任何时刻最多一份草稿，不会堆积多个文件；
 * 2. 入池成功立即删除；
 * 3. 超过 24 小时的草稿在入池卡片上标「可能已过时」；
 * 4. 超过 7 天的草稿由 5 分钟轮询顺手删除，并写 debugLog 留痕。
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { debugLog } from "./debug.ts";

/** 相对工作区的草稿路径（`.pi/feishu` 已在 .gitignore，永不进仓库） */
export const POOL_DRAFT_RELATIVE = join(".pi", "feishu", "pool-draft.json");

/** 超过这个时长就认为草稿可能过时（提示用户再看一眼） */
export const DRAFT_STALE_HOURS = 24;
/** 超过这个时长直接删掉，避免长期躺着误导人 */
export const DRAFT_EXPIRE_DAYS = 7;

export type PoolDraft = {
  /** 任务名（入池时做标题，超长会截断） */
  title: string;
  /** 一句话描述（进 manifest 的 name 与 01-需求.md 的「需求原文」） */
  desc: string;
  /** 完整需求正文（背景/要做的事/验收标准等，可选） */
  doc?: string;
  /** agent 建议的池子；用户可在卡片里改 */
  pool?: string;
  /** agent 建议的任务集；可空 */
  collection?: string;
  /** 写入时间（ISO），用于判断过时与过期 */
  createdAt: string;
};

export function poolDraftPath(cwd: string): string {
  return join(cwd, POOL_DRAFT_RELATIVE);
}

export function readPoolDraft(cwd: string): PoolDraft | undefined {
  const file = poolDraftPath(cwd);
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<PoolDraft>;
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    const desc = typeof raw.desc === "string" ? raw.desc.trim() : "";
    if (!title && !desc) return undefined;
    return {
      title: title || desc.slice(0, 20),
      desc: desc || title,
      doc: typeof raw.doc === "string" && raw.doc.trim() ? raw.doc : undefined,
      pool: typeof raw.pool === "string" ? raw.pool : undefined,
      collection: typeof raw.collection === "string" ? raw.collection : undefined,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date(0).toISOString(),
    };
  } catch (err) {
    // 坏 JSON 不阻断入池流程，但必须留痕，否则「草稿没了」无从查证
    debugLog("feishu.pool_draft.broken", {
      file,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

export type PoolDraftWriteResult = { ok: true } | { ok: false; error: string };

/**
 * 覆盖写草稿。返回结果而不是抛异常：写入点都在命令处理链路上，
 * 抛出去只会变成「飞书里没反应」，不如把失败原因原文回给用户。
 */
export function writePoolDraft(
  cwd: string,
  draft: Omit<PoolDraft, "createdAt"> & { createdAt?: string },
): PoolDraftWriteResult {
  const desc = (draft.desc ?? "").trim();
  // 空描述写进去只会得到一份没法入池的垃圾草稿，直接拒绝
  if (!desc) return { ok: false, error: "desc 不能为空：先写一句话说清这个需求要做什么。" };
  const payload: PoolDraft = {
    ...draft,
    desc,
    title: (draft.title ?? "").trim() || desc.slice(0, 20),
    createdAt: draft.createdAt ?? new Date().toISOString(),
  };
  const file = poolDraftPath(cwd);
  try {
    // 全新工作区里 `.pi/feishu` 可能还不存在（daemon 也没落过任何文件），先建目录再原子写
    mkdirSync(dirname(file), { recursive: true });
    writeFileAtomic(file, `${JSON.stringify(payload, null, 2)}\n`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    debugLog("feishu.pool_draft.write_failed", { file, error: message });
    return { ok: false, error: `写草稿失败：${message}` };
  }
  debugLog("feishu.pool_draft.written", { title: payload.title, hasDoc: Boolean(payload.doc) });
  return { ok: true };
}

export function clearPoolDraft(cwd: string): void {
  const file = poolDraftPath(cwd);
  if (!existsSync(file)) return;
  rmSync(file, { force: true });
  debugLog("feishu.pool_draft.cleared", { file });
}

/** 草稿是否已经放太久（入池卡片上标「可能已过时」） */
export function isDraftStale(draft: PoolDraft, now: Date = new Date()): boolean {
  const created = Date.parse(draft.createdAt);
  if (!Number.isFinite(created)) return true;
  return now.getTime() - created > DRAFT_STALE_HOURS * 3600 * 1000;
}

/** 清理过期草稿；返回 true 表示这次真的删了（供轮询写日志用） */
export function pruneExpiredDraft(cwd: string, now: Date = new Date()): boolean {
  const draft = readPoolDraft(cwd);
  if (!draft) return false;
  const created = Date.parse(draft.createdAt);
  if (Number.isFinite(created) && now.getTime() - created > DRAFT_EXPIRE_DAYS * 24 * 3600 * 1000) {
    clearPoolDraft(cwd);
    debugLog("feishu.pool_draft.expired", { title: draft.title, createdAt: draft.createdAt });
    return true;
  }
  return false;
}

/** 入池卡片上展示的草稿摘要（不带正文，正文太长会撑爆卡片） */
export function formatDraftSummary(draft: PoolDraft, now: Date = new Date()): string {
  const lines = [
    `**草稿：**${draft.title}`,
    "",
    `**描述：**${draft.desc}`,
    "",
    draft.doc ? `**正文：**${draft.doc.replace(/\s+/g, " ").slice(0, 200)}${draft.doc.length > 200 ? "…" : ""}` : "**正文：**（无，只有一句话描述）",
  ];
  if (isDraftStale(draft, now)) {
    lines.push("", `> ⚠️ 这份草稿创建于 ${draft.createdAt.slice(0, 10)}，可能已过时，落库前先看一眼。`);
  }
  return lines.join("\n");
}
