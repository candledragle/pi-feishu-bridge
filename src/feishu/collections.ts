/**
 * 任务集：与任务池并列的独立概念。
 *
 * 设计口径（2026-12-03 用户定，替换 2026-12-01 的「池 → 集 → 任务」三层）：
 * - 任务池只有两个：临时池 / 版本池，池里有该池的全部任务；
 * - 任务集**不属于任何池**，是独立分组：可以把任意池的任务加进同一个集；
 * - 一个任务同一时刻只属于一个任务集（manifest 的 `collection` 单值）；
 * - 系统允许多个任务集，名字全局唯一；
 * - 任务集本身不建目录：清单存在 `知识库/需求池/任务集.json`，任务靠 manifest 的 `collection` 字段归属。
 *   这样「空任务集」也能存在（只靠 manifest 聚合做不到这一点）。
 *
 * 存量兼容：旧清单里每个集带 `pool` 字段。读取时忽略该字段（不报错、不迁移写回），
 * 下一次写入自然只保留 name / created_at；旧的 `manifest.collection` 值照常可用。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { debugLog } from "./debug.ts";
import { PLANNING_STAGE_DIR } from "./pool-types.ts";

/** 任务集清单文件名（放在需求池根目录） */
export const COLLECTION_STORE = "任务集.json";

/** 一个任务集：只有名字与建立时间，不再有「所属池」 */
export type CollectionRecord = {
  name: string;
  created_at: string;
};

export function collectionsFile(poolRoot: string): string {
  return join(poolRoot, COLLECTION_STORE);
}

/**
 * 读任务集清单；文件不存在或坏 JSON 都按空数组处理（首次使用很正常）。
 * 旧数据的 `pool` 字段直接丢弃 —— 任务集已与池解耦，保留它只会让后续判断重新带上池归属。
 */
export function readCollections(poolRoot: string): CollectionRecord[] {
  const file = collectionsFile(poolRoot);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const items: CollectionRecord[] = [];
    for (const raw of parsed) {
      const item = (raw ?? {}) as Record<string, unknown>;
      const name = typeof item.name === "string" ? item.name.trim() : "";
      // 名字为空的记录没有意义；重名只保留第一条，避免面板出现两个同名集
      if (!name || seen.has(name)) continue;
      seen.add(name);
      items.push({
        name,
        created_at: typeof item.created_at === "string" ? item.created_at : "",
      });
    }
    return items;
  } catch (err) {
    debugLog("feishu.collection.read_failed", { error: err instanceof Error ? err.message : String(err) });
    return [];
  }
}

/** 写任务集清单（调用方保证顺序与去重） */
export function writeCollectionsSafe(poolRoot: string, items: CollectionRecord[]): void {
  const file = collectionsFile(poolRoot);
  const tmp = `${file}.tmp`;
  try {
    // 全新工作区里 知识库/需求池 可能还不存在（第一次执行 /collection-new 就是这种场景），
    // 不补目录会抛 ENOENT，命令直接失败（2026-12-01 实测）
    mkdirSync(poolRoot, { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(items, null, 2)}\n`, "utf8");
    renameSync(tmp, file);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 清理失败不影响主流程 */
    }
    throw err;
  }
}

/** 按名字找任务集（名字全局唯一，不再按池过滤） */
export function findCollection(poolRoot: string, name: string): CollectionRecord | undefined {
  return readCollections(poolRoot).find((c) => c.name === name);
}

/** 建任务集：已存在同名直接返回，不报错 */
export function ensureCollection(
  poolRoot: string,
  name: string,
  now: Date,
): { ok: boolean; created: boolean; error?: string } {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, created: false, error: "任务集名字不能为空" };
  if (trimmed.length > 30) return { ok: false, created: false, error: "任务集名字最长 30 个字符" };
  const all = readCollections(poolRoot);
  if (all.some((c) => c.name === trimmed)) {
    return { ok: true, created: false };
  }
  all.push({ name: trimmed, created_at: now.toISOString() });
  try {
    writeCollectionsSafe(poolRoot, all);
  } catch (err) {
    return { ok: false, created: false, error: err instanceof Error ? err.message : String(err) };
  }
  debugLog("feishu.collection.created", { name: trimmed });
  return { ok: true, created: true };
}

/**
 * 任务集清单文案：平铺列出所有集与任务数（不再按池分组 —— 集不属于池）。
 * 任务里出现过但清单里没有的集（历史数据）单独兜一行，避免「看不见但存在」。
 */
export function formatCollectionList(
  poolRoot: string,
  tasks: Array<{ collection: string; pool: string }>,
): string {
  const all = readCollections(poolRoot);
  const countOf = (name: string) => tasks.filter((t) => t.collection === name).length;
  const extra = [
    ...new Set(
      tasks
        .map((t) => t.collection)
        .filter((name) => name && !all.some((c) => c.name === name)),
    ),
  ];
  if (all.length === 0 && extra.length === 0 && tasks.every((t) => !t.collection)) {
    return "还没有任务集。用 /collection-new <名字> 建一个。";
  }
  const lines: string[] = [`任务集 · 共 ${all.length + extra.length} 个`];
  for (const item of all) {
    lines.push(`· ${item.name}（${countOf(item.name)} 个任务）`);
  }
  if (extra.length > 0) {
    lines.push("【未登记的集（历史数据）】");
    for (const name of extra) {
      lines.push(`· ${name}（${countOf(name)} 个任务）`);
    }
  }
  const loose = tasks.filter((t) => !t.collection).length;
  if (loose > 0) {
    lines.push(`未归集：${loose} 个任务（用 /task-move <序号|任务ID> <任务集> 归集）`);
  }
  return lines.join("\n");
}

/** 空的池任务占位，仅用于格式统一 */
export const PLANNING_DIR_NAME = PLANNING_STAGE_DIR;
