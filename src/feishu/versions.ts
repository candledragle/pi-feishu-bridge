/**
 * 版本登记表（任务池第四个小功能，2026-12-01 用户要求「版本管理：建/关版本」）。
 *
 * 口径：
 * - 版本不是表结构，只是 `知识库/需求池/版本.json` 里的一条记录（名字 + 状态 + 时间）；
 * - 推进到某个版本时，版本若不存在就自动登记成「进行中」；被关掉的版本不允许再推进；
 * - 「版本下有几条任务」不写死在这里，每次从各阶段 manifest 的 `version` 字段现算，
 *   避免两份数据打架（历史教训：任务被撤销/换版本后登记表不同步）。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { debugLog } from "./debug.ts";

/** 版本登记表文件名（放在需求池根目录） */
export const VERSION_STORE = "版本.json";

export type VersionState = "进行中" | "已关闭";

export type VersionRecord = {
  name: string;
  state: VersionState;
  created_at: string;
  closed_at?: string;
  /** 关闭人 open_id（版本完结功能要求可追溯，2026-12-02） */
  closed_by?: string;
  /** 关闭人姓名（给人看，open_id 认不出是谁） */
  closed_by_name?: string;
  /** 关闭原因；`--force` 关空版本时必填 */
  closed_reason?: string;
};

/** 关闭版本时附带的追溯信息 */
export type VersionCloseInfo = {
  closedBy?: string;
  closedByName?: string;
  closedReason?: string;
};

export function versionsFile(poolRoot: string): string {
  return join(poolRoot, VERSION_STORE);
}

/** 读登记表；文件不存在或坏 JSON 都按空数组处理（首次使用很正常） */
export function readVersions(poolRoot: string): VersionRecord[] {
  const file = versionsFile(poolRoot);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((raw) => {
        const item = (raw ?? {}) as Record<string, unknown>;
        const name = typeof item.name === "string" ? item.name.trim() : "";
        if (!name) return undefined;
        const state: VersionState = item.state === "已关闭" ? "已关闭" : "进行中";
        const record: VersionRecord = {
          name,
          state,
          created_at: typeof item.created_at === "string" ? item.created_at : "",
        };
        if (typeof item.closed_at === "string") record.closed_at = item.closed_at;
        // 新增字段必须在这里映射，否则读回即丢（readVersions 是白名单重建，不是透传）
        if (typeof item.closed_by === "string") record.closed_by = item.closed_by;
        if (typeof item.closed_by_name === "string") record.closed_by_name = item.closed_by_name;
        if (typeof item.closed_reason === "string") record.closed_reason = item.closed_reason;
        return record;
      })
      .filter((x): x is VersionRecord => Boolean(x));
  } catch (err) {
    debugLog("feishu.version.read_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

/** 写登记表（原子写，避免并发读到半截文件） */
export function writeVersionsSafe(poolRoot: string, items: VersionRecord[]): void {
  writeFileAtomic(versionsFile(poolRoot), `${JSON.stringify(items, null, 2)}\n`);
}

export function findVersion(poolRoot: string, name: string): VersionRecord | undefined {
  const target = name.trim();
  if (!target) return undefined;
  return readVersions(poolRoot).find((item) => item.name === target);
}

/**
 * 版本名归一：去空白、去前导 `v`。
 * 与 `release-tasks.ts` 的 `normalizeVersion` 同口径（那边是纯函数比对用，这里给登记表匹配用）。
 */
export function normalizeVersionName(raw: string): string {
  return raw.trim().replace(/^[vV]/, "");
}

/**
 * 按「归一后相等」在登记表里找已有版本，返回登记表里的原始名字。
 *
 * 为什么需要它：`ensureVersion` 只做精确匹配，`1.3.6` 与 `v1.3.6` 会被登记成两个版本；
 * 自然语言卡片识别出的版本号未必带 `v`，推进前必须先用它对齐已登记的写法。
 * 已关闭的版本同样会命中 —— 保留原名才能让 `isVersionClosed` 拦住推进。
 */
export function matchExistingVersion(poolRoot: string, raw: string): string | undefined {
  const target = normalizeVersionName(raw);
  if (!target) return undefined;
  return readVersions(poolRoot).find((item) => normalizeVersionName(item.name) === target)?.name;
}

/** 版本是否已关闭（未登记的版本视为可推进，首次推进会自动登记） */
export function isVersionClosed(poolRoot: string, name: string): boolean {
  return findVersion(poolRoot, name)?.state === "已关闭";
}

/**
 * 进行中的版本名，按登记时间从新到旧（推进卡片的下拉与预选就用它，调用方不要自己排序）。
 * created_at 缺失的排最后；同一时间按名字升序，保证每次生成卡片的默认项稳定。
 */
export function openVersionNames(poolRoot: string): string[] {
  return readVersions(poolRoot)
    .filter((item) => item.state === "进行中")
    .sort((a, b) => {
      if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
      return a.name.localeCompare(b.name);
    })
    .map((item) => item.name);
}

/**
 * 登记一个版本（已存在则原样返回）。
 * 已关闭的同名版本不允许复活：复用旧版本号是发布事故的常见来源，让用户换个名字或显式重开。
 */
export function ensureVersion(
  poolRoot: string,
  name: string,
  now: Date,
): { ok: boolean; created?: boolean; error?: string } {
  const target = name.trim();
  if (!target) return { ok: false, error: "缺少版本号" };
  const existing = findVersion(poolRoot, target);
  if (existing) {
    if (existing.state === "已关闭") {
      return {
        ok: false,
        error: `版本 ${target} 已关闭，不能再推进；请用 /version-new 起一个新版本号。`,
      };
    }
    return { ok: true, created: false };
  }
  const items = readVersions(poolRoot);
  items.push({ name: target, state: "进行中", created_at: now.toISOString() });
  writeVersionsSafe(poolRoot, items);
  debugLog("feishu.version.created", { name: target });
  return { ok: true, created: true };
}

/** 关掉一个版本；已关闭的重复关返回幂等成功 */
export function closeVersion(
  poolRoot: string,
  name: string,
  now: Date,
  info: VersionCloseInfo = {},
): { ok: boolean; already?: boolean; error?: string } {
  const target = name.trim();
  if (!target) return { ok: false, error: "缺少版本号" };
  const items = readVersions(poolRoot);
  const index = items.findIndex((item) => item.name === target);
  if (index < 0) {
    return { ok: false, error: `没有登记过版本 ${target}；用 /version-new ${target} 先建一个。` };
  }
  if (items[index].state === "已关闭") return { ok: true, already: true };
  items[index] = {
    ...items[index],
    state: "已关闭",
    closed_at: now.toISOString(),
    ...(info.closedBy ? { closed_by: info.closedBy } : {}),
    ...(info.closedByName ? { closed_by_name: info.closedByName } : {}),
    ...(info.closedReason ? { closed_reason: info.closedReason } : {}),
  };
  writeVersionsSafe(poolRoot, items);
  debugLog("feishu.version.closed", { name: target });
  return { ok: true };
}
