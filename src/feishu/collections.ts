/**
 * 任务集（第三层）：任务池 → 任务集 → 任务。
 *
 * 设计口径（2026-12-01 用户定）：
 * - 任务池只有两个：临时池 / 版本池；
 * - 任务集挂在某个池下，名字在同一池内唯一，可以整体换池；
 * - 任务（= 一个需求）挂在某个任务集下，可以移动到任意任务集；
 * - 任务集本身不建目录：清单存在 `知识库/需求池/任务集.json`，任务靠 manifest 的 `collection` 字段归属。
 *   这样「空任务集」也能存在（只靠 manifest 聚合做不到这一点）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { debugLog } from "./debug.ts";
import { PLANNING_STAGE_DIR, POOL_VALUES, UNASSIGNED_COLLECTION, type PoolName } from "./pool-types.ts";

/** 任务集清单文件名（放在需求池根目录） */
export const COLLECTION_STORE = "任务集.json";

/** 一个任务集：名字 + 所属池 + 建立时间 */
export type CollectionRecord = {
  name: string;
  pool: PoolName;
  created_at: string;
};

export function collectionsFile(poolRoot: string): string {
  return join(poolRoot, COLLECTION_STORE);
}

/** 读任务集清单；文件不存在或坏 JSON 都按空数组处理（首次使用很正常） */
export function readCollections(poolRoot: string): CollectionRecord[] {
  const file = collectionsFile(poolRoot);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((raw) => {
        const item = (raw ?? {}) as Record<string, unknown>;
        const name = typeof item.name === "string" ? item.name.trim() : "";
        const pool = item.pool as PoolName;
        if (!name || !POOL_VALUES.includes(pool)) return undefined;
        return {
          name,
          pool,
          created_at: typeof item.created_at === "string" ? item.created_at : "",
        } satisfies CollectionRecord;
      })
      .filter((x): x is CollectionRecord => Boolean(x));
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

/** 按名字找任务集（池子上可再过滤） */
export function findCollection(
  poolRoot: string,
  name: string,
  pool?: PoolName,
): CollectionRecord | undefined {
  return readCollections(poolRoot).find((c) => c.name === name && (!pool || c.pool === pool));
}

/** 建任务集：已存在同名（同池）直接返回，不报错 */
export function ensureCollection(
  poolRoot: string,
  name: string,
  pool: PoolName,
  now: Date,
): { ok: boolean; created: boolean; error?: string } {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, created: false, error: "任务集名字不能为空" };
  if (trimmed.length > 30) return { ok: false, created: false, error: "任务集名字最长 30 个字符" };
  const all = readCollections(poolRoot);
  if (all.some((c) => c.name === trimmed && c.pool === pool)) {
    return { ok: true, created: false };
  }
  if (all.some((c) => c.name === trimmed)) {
    // 同一个集不允许同时挂在两个池下：名字全局唯一，要换池请用 /collection-move
    return {
      ok: false,
      created: false,
      error: `任务集「${trimmed}」已存在（属于${all.find((c) => c.name === trimmed)?.pool}），要换池请用 /collection-move`,
    };
  }
  all.push({ name: trimmed, pool, created_at: now.toISOString() });
  try {
    writeCollectionsSafe(poolRoot, all);
  } catch (err) {
    return { ok: false, created: false, error: err instanceof Error ? err.message : String(err) };
  }
  debugLog("feishu.collection.created", { name: trimmed, pool });
  return { ok: true, created: true };
}

/** 任务集清单文案：按池分组，带任务数 */
export function formatCollectionList(
  poolRoot: string,
  tasks: Array<{ collection: string; pool: string }>,
  pool?: PoolName,
): string {
  const all = readCollections(poolRoot).filter((c) => !pool || c.pool === pool);
  // 任务里出现过但清单里没有的集（历史数据）也要显示，避免"看不见但存在"
  const extra = new Set(
    tasks
      .map((t) => t.collection)
      .filter((name) => name && !all.some((c) => c.name === name)),
  );
  if (all.length === 0 && extra.size === 0) {
    return pool ? `${pool} · 还没有任务集。用 /collection-new <名字> 建一个。` : "还没有任务集。用 /collection-new <名字> 建一个。";
  }
  const lines: string[] = [];
  for (const name of POOL_VALUES) {
    if (pool && pool !== name) continue;
    const items = all.filter((c) => c.pool === name);
    // 「未归集」按池分开算：原来放在最后一行合计，容易被误读成单个池的数字；
    // 一个集都没有、只有零散任务的池也要出现，否则这些任务在列表里彻底看不见
    const looseOfPool = tasks.filter((t) => !t.collection && t.pool === name).length;
    if (items.length === 0 && looseOfPool === 0) continue;
    lines.push(`【${name}】`);
    for (const item of items) {
      const count = tasks.filter((t) => t.collection === item.name).length;
      lines.push(`· ${item.name}（${count} 个任务）`);
    }
    if (looseOfPool > 0) {
      lines.push(`· ${UNASSIGNED_COLLECTION}：${looseOfPool} 个任务（用 /task-move <序号|任务ID> <任务集> 归集）`);
    }
  }
  if (extra.size > 0 && !pool) {
    lines.push("【未登记的集（历史数据）】");
    for (const name of extra) {
      const count = tasks.filter((t) => t.collection === name).length;
      lines.push(`· ${name}（${count} 个任务）`);
    }
  }
  // 池名非法的历史任务单独兜一行，别让它们凭空消失
  const looseOther = tasks.filter(
    (t) => !t.collection && !(POOL_VALUES as readonly string[]).includes(t.pool),
  ).length;
  if (looseOther > 0) lines.push(`· ${UNASSIGNED_COLLECTION}：${looseOther} 个任务（池归属异常）`);
  return lines.join("\n");
}

/** 空的池任务占位，仅用于格式统一 */
export const PLANNING_DIR_NAME = PLANNING_STAGE_DIR;
