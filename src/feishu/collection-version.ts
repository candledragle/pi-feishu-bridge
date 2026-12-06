/**
 * 任务集归集的纯判定层（R-20261206 版本集入集自动推进）。
 *
 * 只回答「这条任务归到目标集时该做什么」，不读盘、不建群、不写字段 —— 执行层在
 * `collection-provision.ts`。判定必须零 IO：八个动作分支的单测都要零依赖跑，
 * 否则每个分支都得造需求池目录与飞书桩，覆盖不全时线上会走错分支。
 *
 * 判定顺序是需求口径（设计 D9），调用方不得自行重排：
 * 1. 目标非版本集：已发生产 → 拒绝；原本在版本集（或有 version）→ 阶段门 → 退出集；否则普通归集。
 * 2. 目标版本集：已关闭 → 拒绝；已发生产 → 拒绝；同版本且已推进 → 无需重复；
 *    阶段门 → 拒绝；规划中 → 推进；否则换版本。
 */
/**
 * 版本号形态：允许 `1.3.7` / `v1.3.7`；`v1.3`、`2026.11`、`V1.3.7`（大写 V）都不算。
 * 定义放在本文件（零依赖），`release-tasks.ts` 从这里 re-export，保证全仓只有一份口径。
 */
export const VERSION_NAME_PATTERN = /^v?\d+\.\d+\.\d+$/;

/** 集名是版本号形态（`1.3.7` / `v1.3.7`）即视为版本集 */
export function isVersionCollection(name: string): boolean {
  return VERSION_NAME_PATTERN.test(name.trim());
}

/** 归集判定的输入：调用方先读盘，把现状摊平传进来 */
export type CollectionMoveInput = {
  /** 目标集名，空串 = 退回未归集 */
  collection: string;
  /** 任务当前集名（判「原本是否在版本集」） */
  currentCollection: string;
  /** manifest.version，空串表示未写 */
  currentVersion: string;
  /** 规划中 / 分析中 / 开发中 / 测试中 / 待发布 / 已发生产 */
  stage: string;
  /** 目标版本登记为已关闭（非版本集时忽略） */
  versionClosed: boolean;
  /** 归一后登记名（如 v1.3.7）；目标非版本集时为空 */
  versionName: string;
};

export type CollectionMovePlan =
  | { kind: "plain" }
  | { kind: "leave"; fromVersion: string }
  | { kind: "reject-closed"; version: string }
  | { kind: "noop-same-version"; version: string }
  | { kind: "promote"; version: string }
  | { kind: "reassign"; fromVersion: string; toVersion: string }
  | { kind: "reject-released"; version: string }
  | { kind: "reject-stage"; stage: string };

/** 归一：去空白与前导 v（判定层不引 versions.ts，避免把 IO 带进纯函数） */
function norm(raw: string): string {
  return raw.trim().replace(/^[vV]/, "");
}

/** 阶段门只拦「已经进版本流程、正在验收或待发布」的阶段；分析中/开发中允许换版本 */
const GATED_STAGES = new Set(["测试中", "待发布"]);

/** 任务是否已经挂在某个版本上（version 字段或版本集归属任一命中即可） */
function holdsVersion(input: CollectionMoveInput): string {
  const byField = norm(input.currentVersion);
  if (byField) return byField;
  return isVersionCollection(input.currentCollection) ? norm(input.currentCollection) : "";
}

export function planCollectionMove(input: CollectionMoveInput): CollectionMovePlan {
  const stage = input.stage.trim();
  const targetVersion = isVersionCollection(input.collection) ? norm(input.versionName || input.collection) : "";
  const held = holdsVersion(input);

  if (!targetVersion) {
    // 目标不是版本集：只可能是「退出集 / 改到普通集 / 本来就普通归集」
    if (stage === "已发生产") return { kind: "reject-released", version: held };
    if (!held) return { kind: "plain" };
    // 从版本集里出来，等于把任务从版本台账里摘掉：测试中/待发布先退阶段
    if (GATED_STAGES.has(stage)) return { kind: "reject-stage", stage };
    return { kind: "leave", fromVersion: held };
  }

  // 目标版本集：先判「能不能写」，再判「需不需要写」，最后才动阶段
  if (input.versionClosed) return { kind: "reject-closed", version: targetVersion };
  if (stage === "已发生产") return { kind: "reject-released", version: targetVersion };
  // 同一版本且已经推进过：不写字段、不建群、不再 @所有人（重复点按钮不该产生第二条播报）
  // 故意放过规划中：存量「规划中 + 版本集」要靠再入集补推进
  if (held === targetVersion && stage !== "规划中") return { kind: "noop-same-version", version: targetVersion };
  if (GATED_STAGES.has(stage)) return { kind: "reject-stage", stage };
  if (stage === "规划中") return { kind: "promote", version: targetVersion };
  return { kind: "reassign", fromVersion: held, toVersion: targetVersion };
}
