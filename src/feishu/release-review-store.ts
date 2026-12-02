/**
 * 版本审查进度存储：`知识库/需求池/版本审查.json`。
 *
 * 为什么单独一个文件而不是写进 manifest：审查状态属于「版本 × 审查口径」，既不属于某条需求，
 * 也不属于版本登记表（版本表是给人看的状态，不该被跑批状态污染）。形状：
 * `{ "v1.4.0": { "experience": { chat_id, rounds, status, ... } } }`
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";

export const REVIEW_STORE_FILE = "版本审查.json";

/** 一轮审查的状态：running 表示正在跑（用来判僵尸），done/failed 是终态 */
export type ReviewRunStatus = "running" | "done" | "failed";

/** 某版本某口径的审查群状态 */
export type ReviewGroupState = {
  /** 审查群 chat_id；建过一次就复用，不重复建群 */
  chat_id?: string;
  /** 已经跑过几轮（群名不变，轮次只用于会话 key 与播报文案） */
  rounds: number;
  status?: ReviewRunStatus;
  started_at?: string;
  last_run_at?: string;
  last_error?: string;
};

export type VersionReviewStore = Record<string, Record<string, ReviewGroupState>>;

/** 读整张表；文件缺失/坏 JSON 一律返回空表（审查不是关键路径，坏了不能把面板拖挂） */
export function readReviewGroups(poolRoot: string): VersionReviewStore {
  const file = join(poolRoot, REVIEW_STORE_FILE);
  if (!existsSync(file)) return {};
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!data || typeof data !== "object") return {};
    const out: VersionReviewStore = {};
    for (const [version, kinds] of Object.entries(data as Record<string, unknown>)) {
      if (!kinds || typeof kinds !== "object") continue;
      const perKind: Record<string, ReviewGroupState> = {};
      for (const [kind, raw] of Object.entries(kinds as Record<string, unknown>)) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Record<string, unknown>;
        perKind[kind] = {
          rounds: typeof item.rounds === "number" ? item.rounds : 0,
          ...(typeof item.chat_id === "string" && item.chat_id ? { chat_id: item.chat_id } : {}),
          ...(item.status === "running" || item.status === "done" || item.status === "failed"
            ? { status: item.status }
            : {}),
          ...(typeof item.started_at === "string" ? { started_at: item.started_at } : {}),
          ...(typeof item.last_run_at === "string" ? { last_run_at: item.last_run_at } : {}),
          ...(typeof item.last_error === "string" && item.last_error ? { last_error: item.last_error } : {}),
        };
      }
      out[version] = perKind;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeReviewGroups(poolRoot: string, store: VersionReviewStore): void {
  const file = join(poolRoot, REVIEW_STORE_FILE);
  mkdirSync(dirname(file), { recursive: true });
  writeFileAtomic(file, `${JSON.stringify(store, null, 2)}\n`);
}

export function getReviewGroupState(
  poolRoot: string,
  version: string,
  kind: string,
): ReviewGroupState | undefined {
  return readReviewGroups(poolRoot)[version]?.[kind];
}

/** 只改一个格子：读-改-写整表，避免并发写丢别人的字段 */
export function patchReviewGroupState(
  poolRoot: string,
  version: string,
  kind: string,
  patch: Partial<ReviewGroupState>,
): ReviewGroupState {
  const store = readReviewGroups(poolRoot);
  const perVersion = store[version] ?? {};
  const merged: ReviewGroupState = { rounds: 0, ...perVersion[kind], ...patch };
  perVersion[kind] = merged;
  store[version] = perVersion;
  writeReviewGroups(poolRoot, store);
  return merged;
}
