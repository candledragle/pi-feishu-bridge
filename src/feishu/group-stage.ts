/**
 * 群头像跟着任务状态走（2026-12-01 用户要求：「建的群状态流转的时候需要修改头像，让我们清晰的知道这个任务在哪个状态」）。
 *
 * 做法：
 * 1. 每个阶段一张固定图片（`assets/group-avatar/*.png`，打包进 npm 包，不依赖工作区文件）；
 * 2. 图片上传一次拿到 `image_key` 后缓存在 `<工作区>/.pi/feishu/group-avatars.json`，之后只做 PATCH；
 * 3. 幂等靠 manifest 的 `avatar_stage`：与所在阶段目录一致就跳过；
 * 4. 由 transport 启动的定时器每 5 分钟扫一遍（`知识库/需求池/{分析中,开发中,测试中,待发布}`），
 *    所以 Pi 侧推进阶段（`kb_need_advance`）不需要回调桥接，下一轮自然跟上。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { debugLog } from "./debug.ts";
import { setNeedAvatarStage } from "./requirement-pool.ts";
import type { FeishuTransport } from "./transport.ts";

/** 需要换头像的四个阶段（规划中不建群，已发生产群一般已解散） */
export const GROUP_STAGES = ["分析中", "开发中", "测试中", "待发布"] as const;
export type GroupStage = (typeof GROUP_STAGES)[number];

/** 阶段 → 图片文件名（英文 slug，避免中文文件名在打包/系统间转码出问题） */
const STAGE_ASSET_SLUG: Record<GroupStage, string> = {
  分析中: "analysis",
  开发中: "dev",
  测试中: "test",
  待发布: "release",
};

/** 头像图片的绝对路径（源码与 npm 包内路径一致） */
export function avatarAssetPath(stage: GroupStage): string {
  const slug = STAGE_ASSET_SLUG[stage];
  return fileURLToPath(new URL(`../../assets/group-avatar/${slug}.png`, import.meta.url));
}

export function isGroupStage(value: unknown): value is GroupStage {
  return typeof value === "string" && (GROUP_STAGES as readonly string[]).includes(value);
}

/** image_key 缓存文件：按阶段缓存，避免每次同步都重传图片 */
export function avatarCachePath(cwd: string): string {
  return join(cwd, ".pi", "feishu", "group-avatars.json");
}

type AvatarCache = Partial<Record<GroupStage, string>>;

function readCache(file: string): AvatarCache {
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const out: AvatarCache = {};
    for (const stage of GROUP_STAGES) {
      const key = parsed[stage];
      if (typeof key === "string" && key) out[stage] = key;
    }
    return out;
  } catch {
    return {};
  }
}

function writeCache(file: string, cache: AvatarCache): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(cache, null, 2)}\n`, "utf8");
  } catch (err) {
    debugLog("feishu.group.avatar_cache_write_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 取（必要时上传）某阶段的 image_key；失败返回 undefined，调用方跳过本次 */
async function ensureAvatarKey(
  transport: FeishuTransport,
  stage: GroupStage,
  cacheFile: string,
  cache: AvatarCache,
): Promise<string | undefined> {
  const cached = cache[stage];
  if (cached) return cached;
  const file = avatarAssetPath(stage);
  if (!existsSync(file)) {
    debugLog("feishu.group.avatar_asset_missing", { stage, file });
    return undefined;
  }
  const key = await transport.uploadImageResource(file, "avatar");
  if (!key) return undefined;
  cache[stage] = key;
  writeCache(cacheFile, cache);
  return key;
}

/**
 * 改一个群的头像。
 * 飞书接口：`PUT /open-apis/im/v1/chats/:chat_id`（更新群信息），`avatar` 传 image_key。
 * 2026-12-01 实测：`PATCH` 同一路径返回 `404 page not found`——写了 PATCH 的版本从未生效，
 * 群头像一直停在默认图；且失败只落 debugLog，肉眼看不到。
 */
export async function applyGroupStageAvatar(
  transport: FeishuTransport,
  chatId: string,
  stage: GroupStage,
  cacheFile: string,
  cache: AvatarCache = readCache(cacheFile),
): Promise<boolean> {
  const imageKey = await ensureAvatarKey(transport, stage, cacheFile, cache);
  if (!imageKey) return false;
  try {
    await transport.requestApi({
      url: `/open-apis/im/v1/chats/${chatId}`,
      method: "PUT",
      data: { avatar: imageKey },
    });
    debugLog("feishu.group.avatar_updated", { chatId, stage });
    return true;
  } catch (err) {
    debugLog("feishu.group.avatar_failed", {
      chatId,
      stage,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** 一条待同步记录（纯数据，便于单测） */
export type AvatarSyncItem = {
  dir: string;
  chatId: string;
  stage: GroupStage;
  avatarStage?: string;
};

/** 纯函数：哪些需要换头像（阶段目录 ≠ 已记录的头像阶段） */
export function planAvatarUpdates(items: AvatarSyncItem[]): AvatarSyncItem[] {
  return items.filter((item) => item.chatId && item.avatarStage !== item.stage);
}

/** 扫一遍需求池，收集「有群且头像阶段与所在阶段不一致」的任务 */
export function collectAvatarSyncItems(poolRoot: string): AvatarSyncItem[] {
  const items: AvatarSyncItem[] = [];
  for (const stage of GROUP_STAGES) {
    const stageDir = join(poolRoot, stage);
    if (!existsSync(stageDir)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(stageDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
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
          stage,
          avatarStage: typeof data.avatar_stage === "string" ? data.avatar_stage : undefined,
        });
      } catch {
        continue;
      }
    }
  }
  return items;
}

/**
 * 同步一轮：把每个群的头像改成它当前状态对应的图。
 * 返回 `{ updated, failed }`，供日志与单测断言。
 */
export async function syncGroupStageAvatars(
  transport: FeishuTransport,
  cwd: string,
): Promise<{ updated: number; failed: number }> {
  const poolRoot = join(cwd, "知识库", "需求池");
  if (!existsSync(poolRoot)) return { updated: 0, failed: 0 };
  const pending = planAvatarUpdates(collectAvatarSyncItems(poolRoot));
  if (pending.length === 0) return { updated: 0, failed: 0 };
  const cacheFile = avatarCachePath(cwd);
  const cache = readCache(cacheFile);
  let updated = 0;
  let failed = 0;
  for (const item of pending) {
    const ok = await applyGroupStageAvatar(transport, item.chatId, item.stage, cacheFile, cache);
    if (ok) {
      setNeedAvatarStage(item.dir, item.stage);
      updated += 1;
    } else {
      failed += 1;
    }
  }
  debugLog("feishu.group.avatar_synced", { pending: pending.length, updated, failed });
  return { updated, failed };
}
