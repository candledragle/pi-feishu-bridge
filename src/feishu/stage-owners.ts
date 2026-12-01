/**
 * 阶段固定 @ 人配置（2026-12-01 用户要求「不需要选，根据任务流转状态自动艾特特定的人」）。
 *
 * 为什么要这份配置：每个任务都指派一次太麻烦，团队的实际关系是「哪个阶段找哪几个人」。
 * 所以把「阶段 → 人」记在工作区一份 json 里，绑定一次，之后所有任务的状态流转都自动 @。
 *
 * 优先级（播报取 @ 人时从高到低）：
 *   1. 任务里已有的负责人字段（历史数据，2026-12-01 起不再提供指派命令，但读到就优先用）
 *   2. 阶段固定配置（本文件，默认路径）
 *   3. 分析中退回需求提出人（提出人天然要对齐需求）
 *   4. 都没有 → 不 @ 人，文案里提示去绑定
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { debugLog } from "./debug.ts";

/** 配置文件相对工作区的位置；放在 .pi/feishu 下（该目录已被 .gitignore 忽略） */
export const STAGE_OWNERS_RELATIVE = join(".pi", "feishu", "stage-owners.json");

/** 可绑定的阶段（与群头像/播报的阶段口径一致） */
export const BINDABLE_STAGES = ["分析中", "开发中", "测试中", "待发布"] as const;
export type BindableStage = (typeof BINDABLE_STAGES)[number];

export type StageOwnerBinding = {
  /** 要 @ 的 open_id；`all` 表示 @所有人 */
  openIds: string[];
  /** 展示用姓名，与 openIds 一一对应（`all` 时为空） */
  names: string[];
};

export type StageOwners = Partial<Record<BindableStage, StageOwnerBinding>>;

export type StageOwnerCommand =
  | { kind: "list" }
  | { kind: "bind"; stage: BindableStage; rawNames: string[] }
  | { kind: "clear"; stage: BindableStage };

const MAX_ARG_LENGTH = 200;

export function stageOwnersPath(cwd: string): string {
  return join(cwd, STAGE_OWNERS_RELATIVE);
}

/** 读配置；文件不存在/坏 JSON 都返回空对象（不抛，播报降级即可） */
export function readStageOwners(cwd: string): StageOwners {
  const file = stageOwnersPath(cwd);
  if (!existsSync(file)) return {};
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const out: StageOwners = {};
    for (const stage of BINDABLE_STAGES) {
      const raw = data[stage];
      if (!raw || typeof raw !== "object") continue;
      const item = raw as { openIds?: unknown; names?: unknown };
      const openIds = Array.isArray(item.openIds) ? item.openIds.filter((v): v is string => typeof v === "string") : [];
      const names = Array.isArray(item.names) ? item.names.filter((v): v is string => typeof v === "string") : [];
      if (openIds.length > 0) out[stage] = { openIds, names };
    }
    return out;
  } catch (err) {
    debugLog("feishu.stage_owners.broken", { error: err instanceof Error ? err.message : String(err) });
    return {};
  }
}

/** 写配置；写完回读校验，避免「报成功但没落盘」 */
export function writeStageOwners(cwd: string, data: StageOwners): { ok: boolean; error?: string } {
  const file = stageOwnersPath(cwd);
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`);
  } catch (err) {
    return { ok: false, error: `写配置失败：${err instanceof Error ? err.message : String(err)}` };
  }
  const check = readStageOwners(cwd);
  for (const stage of BINDABLE_STAGES) {
    const expect = data[stage]?.openIds ?? [];
    const actual = check[stage]?.openIds ?? [];
    if (expect.join(",") !== actual.join(",")) {
      return { ok: false, error: `写回后校验失败：${stage} 的绑定没存进去` };
    }
  }
  return { ok: true };
}

/** 解析 `/stage-owners` 系命令；`/pool-owners` 作为别名 */
export function parseStageOwnerCommand(text: string): StageOwnerCommand | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return undefined;
  const body = trimmed.slice(1).replace(/\s+/g, " ").trim();
  if (!body) return undefined;
  const spaceAt = body.indexOf(" ");
  const name = (spaceAt < 0 ? body : body.slice(0, spaceAt)).toLowerCase();
  if (name !== "stage-owners" && name !== "pool-owners") return undefined;
  const rest = spaceAt < 0 ? "" : body.slice(spaceAt + 1).trim();
  if (rest.length > MAX_ARG_LENGTH) return undefined;
  if (!rest) return { kind: "list" };
  const tokens = rest.split(" ").filter(Boolean);
  const stage = tokens[0] as BindableStage;
  if (!BINDABLE_STAGES.includes(stage)) return undefined;
  const rawNames = tokens.slice(1).filter(Boolean);
  // `/stage-owners 开发中 清空` → 解绑该阶段
  if (rawNames.length === 1 && (rawNames[0] === "清空" || rawNames[0] === "clear")) {
    return { kind: "clear", stage };
  }
  if (rawNames.length === 0) return undefined;
  return { kind: "bind", stage, rawNames };
}

/** 从飞书消息的 mentions 里取 open_id 与姓名（@ 出来的最准，不用再查通讯录） */
export function extractMentions(mentions: unknown[] | undefined): { openId: string; name: string }[] {
  const out: { openId: string; name: string }[] = [];
  for (const raw of mentions ?? []) {
    const item = raw as { id?: { open_id?: string }; name?: string; key?: string };
    const openId = item?.id?.open_id;
    if (!openId) continue;
    out.push({ openId, name: item.name?.trim() || "" });
  }
  return out;
}

/** 配置列表文案 */
export function formatStageOwners(data: StageOwners): string {
  const lines = ["【阶段固定 @ 人】"];
  for (const stage of BINDABLE_STAGES) {
    const binding = data[stage];
    if (!binding || binding.openIds.length === 0) {
      lines.push(`· ${stage} — 未绑定`);
      continue;
    }
    const who = binding.openIds.includes("all")
      ? "所有人"
      : binding.openIds
          .map((id, i) => binding.names[i] || id)
          .join("、");
    lines.push(`· ${stage} — ${who}`);
  }
  lines.push("绑定：/stage-owners 开发中 @张三 @李四（支持一次 @ 多个；解绑：/stage-owners 开发中 清空）");
  lines.push("绑定一次后，所有任务流转到该阶段都会自动 @ 这些人，不用逐个任务指派。");
  return lines.join("\n");
}

/** 取某阶段的固定绑定；未绑定返回 undefined */
export function stageBinding(data: StageOwners, stage: string): StageOwnerBinding | undefined {
  const binding = data[stage as BindableStage];
  if (!binding || binding.openIds.length === 0) return undefined;
  return binding;
}
