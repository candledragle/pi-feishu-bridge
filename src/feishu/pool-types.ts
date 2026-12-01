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
