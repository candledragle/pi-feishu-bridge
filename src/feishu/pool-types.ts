/**
 * 任务池的共享常量与类型（单独放一个文件，避免 requirement-pool 与 collections 互相 import 造成循环依赖）。
 */

/** 任务池只有两个，名字必须与用户口径完全一致（面板、卡片、manifest 都用它） */
export const POOL_VALUES = ["临时池", "版本池"] as const;
export type PoolName = (typeof POOL_VALUES)[number];

/** 池任务所在阶段目录：规划中的任务都躺在这里 */
export const PLANNING_STAGE_DIR = "规划中";

/** manifest 缺 pool 字段时的展示值（存量需求都没有这个字段） */
export const UNASSIGNED_POOL = "未入池";

/** manifest 缺 collection 字段时的展示值 */
export const UNASSIGNED_COLLECTION = "未归集";

/**
 * 池的展示口径（2026-12-06 用户确认「口径收口」）。
 *
 * 池 = 「进版本节奏之前的收纳箱」，只有 `stage=规划中` 的任务**属于**某个池。
 * 推进之后 manifest 仍留着 `pool` 字段，但它只是「退回规划中时落回哪个池」的期望值，
 * 不代表任务当前属于该池 —— 按池列任务的唯一入口 `readPoolTasks` 只扫「规划中」目录，
 * 推进后的任务在任何池清单里都不会出现。界面上也不再给已推进任务显示池名，
 * 免得出现「池=版本池 + 阶段=开发中」这种无从解释的组合。
 */

/** 任务当前属于哪个池：只有规划中才有池，其它阶段返回空串 */
export function poolOfStage(pool: string, stage: string): string {
  return stage === PLANNING_STAGE_DIR ? pool || UNASSIGNED_POOL : "";
}

/**
 * 详情页 / 删除确认页用的池文案：规划中给池名，已推进给「—」并说明退回落点。
 * 2026-12-06 起已推进任务的 pool 字段已清空（`.pi/scripts/cleanup_promoted_pool.py`），
 * 这时不能显示「退回落点：未入池」（读起来像 bug），要直说退回时需重新选池。
 */
export function poolDetailLabel(pool: string, stage: string): string {
  if (stage === PLANNING_STAGE_DIR) return pool || UNASSIGNED_POOL;
  // 注意：上层读 manifest 时会把空 pool 兜底成「未入池」，这里要一并当「没有池」
  if (!pool || pool === UNASSIGNED_POOL) {
    return "—（已推进，不属于任何池；退回规划中时需要重新选池）";
  }
  return `—（已推进，池只在退回规划中时生效；退回落点：${pool}）`;
}

/** 紧凑列表（任务集详情、清单行）用的池文案：已推进一律「—」 */
export function poolCompactLabel(pool: string, stage: string): string {
  return poolOfStage(pool, stage) || "—";
}
