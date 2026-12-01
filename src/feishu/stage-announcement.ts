/**
 * 状态播报（2026-12-01 用户要求「状态流转时在群里说明清楚」，交互优化第 ④ 项）。
 *
 * 为什么走定时器而不是回调：推进「开发中/测试中/待发布」发生在 Pi 侧（`kb_need_advance`），
 * 桥接进程拿不到那个事件；头像同步已经有 5 分钟一轮的扫描，播报搭同一班车，
 * 幂等靠 manifest 的 `announced_stage`（与 `avatar_stage` 分开记，互不影响）。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { debugLog } from "./debug.ts";
import { GROUP_STAGES, type GroupStage } from "./group-stage.ts";
import { setNeedAnnouncedStage } from "./requirement-pool.ts";
import type { FeishuTransport } from "./transport.ts";

/** 各阶段的播报口径：一句话说清「现在到哪了、下一步谁做」 */
const STAGE_ACTIONS: Record<GroupStage, string> = {
  分析中: "需求已进入分析，请负责人补齐需求说明后推进开发。",
  开发中: "开发已开始，完成后由测试接手。",
  测试中: "开发已完成，进入测试，问题直接在群里提。",
  待发布: "测试已通过、需求已归档，等待发版上线。",
};

/** 播报文案：需求名 + 当前状态 + 下一步动作（不 @所有人，避免每轮都打扰） */
export function buildStageAnnouncementText(input: {
  name: string;
  stage: GroupStage;
  version?: string;
}): string {
  const versionLine = input.version ? `（版本 ${input.version}）` : "";
  return [
    `【状态更新】${input.name}${versionLine} → ${input.stage}`,
    STAGE_ACTIONS[input.stage],
  ].join("\n");
}

/** 一条待播报记录（纯数据，便于单测） */
export type AnnouncementItem = {
  dir: string;
  chatId: string;
  name: string;
  stage: GroupStage;
  version?: string;
  announcedStage?: string;
};

/** 纯函数：哪些需要播报（有群 + 阶段目录 ≠ 已播报阶段） */
export function planAnnouncements(items: AnnouncementItem[]): AnnouncementItem[] {
  return items.filter((item) => item.chatId && item.announcedStage !== item.stage);
}

/** 扫一遍需求池，收集「有群且阶段未播报」的任务 */
export function collectAnnouncementItems(poolRoot: string): AnnouncementItem[] {
  const items: AnnouncementItem[] = [];
  for (const stage of GROUP_STAGES) {
    const stageDir = join(poolRoot, stage);
    if (!existsSync(stageDir)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(stageDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
        .map((e) => e.name);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const dir = join(stageDir, entry);
      const file = join(dir, "manifest.json");
      if (!existsSync(file)) continue;
      try {
        const data = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        const chatId = typeof data.group_chat_id === "string" ? data.group_chat_id : "";
        if (!chatId) continue;
        items.push({
          dir,
          chatId,
          name: typeof data.name === "string" && data.name ? data.name : entry,
          stage,
          version: typeof data.version === "string" && data.version ? data.version : undefined,
          announcedStage:
            typeof data.announced_stage === "string" ? data.announced_stage : undefined,
        });
      } catch {
        continue;
      }
    }
  }
  return items;
}

/**
 * 同步一轮播报：把每个群的状态变化用文字发一次。
 * 返回 `{ announced, failed }`，供日志与单测断言。
 */
export async function syncStageAnnouncements(
  transport: FeishuTransport,
  cwd: string,
): Promise<{ announced: number; failed: number }> {
  const poolRoot = join(cwd, "知识库", "需求池");
  if (!existsSync(poolRoot)) return { announced: 0, failed: 0 };
  const pending = planAnnouncements(collectAnnouncementItems(poolRoot));
  if (pending.length === 0) return { announced: 0, failed: 0 };
  let announced = 0;
  let failed = 0;
  for (const item of pending) {
    try {
      await transport.sendText(item.chatId, buildStageAnnouncementText(item));
      setNeedAnnouncedStage(item.dir, item.stage);
      announced += 1;
    } catch (err) {
      failed += 1;
      debugLog("feishu.group.announce_failed", {
        chatId: item.chatId,
        stage: item.stage,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  debugLog("feishu.group.announced", { pending: pending.length, announced, failed });
  return { announced, failed };
}
