/**
 * 需求任务池：临时池 / 版本池的建、列、改池、推进版本。
 *
 * 设计要点（对应需求「内部任务管理面板系统」）：
 * - 任务就是需求：池子里的任务落在 `知识库/需求池/规划中/`，靠 manifest 的 `pool` 区分临时池与版本池；
 * - 推进到版本 = 目录从 `规划中` 移到 `分析中`，同时写 `version` 与 `plan_at`；
 * - 版本实体不建表：版本号就是 manifest 的 `version` 字符串，列表时聚合去重；
 * - 本模块是唯一写需求池的地方，写入一律「临时文件 + rename」保证不出现半截 manifest。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { debugLog } from "./debug.ts";
import {
  ensureCollection,
  findCollection,
  formatCollectionList,
  readCollections,
  writeCollectionsSafe,
} from "./collections.ts";
import {
  PLANNING_STAGE_DIR,
  POOL_VALUES,
  UNASSIGNED_COLLECTION,
  UNASSIGNED_POOL,
  type PoolName,
} from "./pool-types.ts";
import {
  REQUIREMENT_POOL_SEGMENTS,
  REQUIREMENT_STATUS_DIRS,
  resolvePoolRoot,
} from "./requirement-list.ts";

export {
  PLANNING_STAGE_DIR,
  POOL_VALUES,
  UNASSIGNED_POOL,
  UNASSIGNED_COLLECTION,
} from "./pool-types.ts";
export type { PoolName } from "./pool-types.ts";

/** `/pool-by` 的姓名等参数最多这么长，超了直接判非法，避免把整段话当人名 */
const MAX_ARG_LENGTH = 200;

export type PoolCommand =
  | { kind: "new"; pool: PoolName; desc: string }
  | { kind: "list"; pool: PoolName }
  | { kind: "push"; ids: string[]; version: string }
  | { kind: "move"; id: string; pool: PoolName }
  | { kind: "versions" }
  /** `/pool-push` 不带参数：上层发勾选卡片，而不是提示用法 */
  | { kind: "card" }
  /** `/pool-sync`：从 feedback 多维表格拉新记录入版本池（异步，由 handler 执行） */
  | { kind: "sync" }
  /** `/collection-new <名字> [池]`：建任务集（默认临时池） */
  | { kind: "collection-new"; name: string; pool: PoolName }
  /** `/collection-list`：列任务集与各自任务数 */
  | { kind: "collection-list" }
  /** `/task-move <任务ID> <任务集>`：把任务移到任意任务集（集不存在则自动建） */
  | { kind: "task-move"; id: string; collection: string }
  /** `/collection-move <任务集> <池>`：整个任务集换池（其下任务一起换） */
  | { kind: "collection-move"; collection: string; pool: PoolName };

/** 池子任务记录：只带输出与推进需要的字段 */
export type PoolTask = {
  id: string;
  name: string;
  pool: string;
  /** 所属任务集；空串 = 未归集 */
  collection: string;
  version: string;
  createdAt: string;
  dir: string;
};

const POOL_COMMAND_NAMES = [
  "pool-new",
  "pool-temp",
  "pool-version",
  "pool-push",
  "pool-move",
  "version-list",
  "pool-sync",
  "collection-new",
  "collection-list",
  "task-move",
  "collection-move",
] as const;

export function isPoolCommandName(name: string): boolean {
  return (POOL_COMMAND_NAMES as readonly string[]).includes(name);
}

/**
 * 解析任务池命令。
 * 必须带前导斜杠（与斜杠指令面板一致），否则普通文本里的 `pool-new` 会被误判成命令。
 */
export function parsePoolCommand(text: string): PoolCommand | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return undefined;
  const body = trimmed.slice(1).replace(/\s+/g, " ").trim();
  if (!body) return undefined;
  const spaceAt = body.indexOf(" ");
  const name = (spaceAt < 0 ? body : body.slice(0, spaceAt)).toLowerCase();
  const rest = spaceAt < 0 ? "" : body.slice(spaceAt + 1).trim();
  if (rest.length > MAX_ARG_LENGTH) return undefined;

  switch (name) {
    case "pool-new":
      // `/pool-new` 不带内容时按「缺参数」处理，交给上层提示用法
      return rest ? { kind: "new", pool: "临时池", desc: rest } : undefined;
    case "pool-temp":
      return rest ? undefined : { kind: "list", pool: "临时池" };
    case "pool-version":
      return rest ? undefined : { kind: "list", pool: "版本池" };
    case "pool-push": {
      // 最后一个参数是版本号，前面全部是需求ID
      const tokens = rest.split(" ").filter(Boolean);
      // 不带参数就走勾选卡片（业务上「勾选」只能靠卡片控件，纯文本做不到）
      if (tokens.length === 0) return { kind: "card" };
      if (tokens.length < 2) return undefined;
      const version = tokens[tokens.length - 1];
      return { kind: "push", ids: tokens.slice(0, -1), version };
    }
    case "pool-move": {
      const tokens = rest.split(" ").filter(Boolean);
      if (tokens.length !== 2) return undefined;
      const pool = tokens[1] as PoolName;
      if (!POOL_VALUES.includes(pool)) return undefined;
      return { kind: "move", id: tokens[0], pool };
    }
    case "version-list":
      return rest ? undefined : { kind: "versions" };
    case "pool-sync":
      return rest ? undefined : { kind: "sync" };
    case "collection-new": {
      // `/collection-new <名字> [临时池|版本池]`，池缺省为临时池
      const tokens = rest.split(" ").filter(Boolean);
      if (tokens.length === 0 || tokens.length > 2) return undefined;
      const pool = (tokens[1] ?? "临时池") as PoolName;
      if (!POOL_VALUES.includes(pool)) return undefined;
      return { kind: "collection-new", name: tokens[0], pool };
    }
    case "collection-list":
      return rest ? undefined : { kind: "collection-list" };
    case "task-move": {
      // `/task-move <任务ID> <任务集名字>`（集名字允许带空格，取后两段之前的部分作 ID）
      const tokens = rest.split(" ").filter(Boolean);
      if (tokens.length < 2) return undefined;
      return { kind: "task-move", id: tokens[0], collection: tokens.slice(1).join(" ") };
    }
    case "collection-move": {
      // `/collection-move <任务集名字> <池>`，最后一段是池，前面都算集名字
      const tokens = rest.split(" ").filter(Boolean);
      if (tokens.length < 2) return undefined;
      const pool = tokens[tokens.length - 1] as PoolName;
      if (!POOL_VALUES.includes(pool)) return undefined;
      return { kind: "collection-move", collection: tokens.slice(0, -1).join(" "), pool };
    }
    default:
      return undefined;
  }
}

/** 把一句话描述压成需求短名：去掉空白与常见标点，最多 20 字 */
export function shortenName(desc: string): string {
  const cleaned = desc
    .replace(/[\s，。！？、；：,.!?;:【】\[\]（）()「」《》"'`~@#$%^&*+=|\\/<>\-]/g, "")
    .slice(0, 20);
  return cleaned || "未命名任务";
}

function dateStamp(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

/** 原子写：先写 .tmp 再 rename，避免中途被杀留下半截 JSON */
function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, content, "utf8");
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

function readManifest(dir: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
  } catch (err) {
    debugLog("feishu.pool.skip", { dir, error: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

function stageDirs(): string[] {
  // 池任务在「规划中」，推进后的任务散落在四个常规阶段
  return [PLANNING_STAGE_DIR, ...REQUIREMENT_STATUS_DIRS];
}

/** 生成不重复的需求ID：同日同名追加 -2 / -3 */
function allocateNeedId(poolRoot: string, name: string, now: Date): string {
  const base = `R-${dateStamp(now)}-${name}`;
  let candidate = base;
  let seq = 2;
  while (stageDirs().some((d) => existsSync(join(poolRoot, d, candidate)))) {
    candidate = `${base}-${seq}`;
    seq += 1;
  }
  return candidate;
}

/** 建一条「规划中」的任务，返回需求ID 与目录 */
export function createPlannedTask(
  poolRoot: string,
  input: {
    desc: string;
    pool: PoolName;
    requester?: string;
    requesterName?: string;
    collection?: string;
    now: Date;
  },
): { ok: boolean; id?: string; dir?: string; error?: string } {
  const name = shortenName(input.desc);
  const id = allocateNeedId(poolRoot, name, input.now);
  const dir = join(poolRoot, PLANNING_STAGE_DIR, id);
  const nowIso = input.now.toISOString();
  const manifest: Record<string, unknown> = {
    id,
    name,
    stage: PLANNING_STAGE_DIR,
    features: [],
    owner_product: "",
    owner_dev: "",
    // requester 存 open_id（建群拉人要用），requester_name 存姓名（展示用）；老调用只传 requester 时两边都记
    requester: input.requester || "",
    requester_name: input.requesterName || input.requester || "",
    requester_at: nowIso,
    created_at: nowIso,
    files: ["01-需求.md"],
    updated_at: nowIso,
    ends: ["proto"],
    pool: input.pool,
    collection: input.collection || "",
    version: "",
    group_chat_id: "",
  };
  try {
    mkdirSync(dir, { recursive: true });
    writeFileAtomic(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileAtomic(
      join(dir, "01-需求.md"),
      [
        `# ${name}`,
        "",
        `- 需求ID：${id}`,
        `- 任务池：${input.pool}`,
        `- 状态：规划中`,
        `- 提出人：${input.requesterName || input.requester || "未记录"}`,
        "",
        "## 1、需求原文",
        "",
        input.desc,
        "",
      ].join("\n"),
    );
  } catch (err) {
    // 建到一半失败要清掉，避免留下没有 manifest 的空目录
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败只留痕 */
    }
    const message = err instanceof Error ? err.message : String(err);
    debugLog("feishu.pool.create_failed", { id, error: message });
    return { ok: false, error: `创建任务失败：${message}` };
  }
  debugLog("feishu.pool.created", { id, pool: input.pool });
  return { ok: true, id, dir };
}

/** 读池任务：只读「规划中」，按创建时间倒序 */
export function readPoolTasks(poolRoot: string, pool?: PoolName): PoolTask[] {
  const dir = join(poolRoot, PLANNING_STAGE_DIR);
  let names: string[] = [];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name);
  } catch {
    return [];
  }
  const out: PoolTask[] = [];
  for (const entry of names) {
    const taskDir = join(dir, entry);
    const data = readManifest(taskDir);
    if (!data) continue;
    const record: PoolTask = {
      id: typeof data.id === "string" && data.id ? data.id : entry,
      name: typeof data.name === "string" && data.name ? data.name : entry,
      pool: typeof data.pool === "string" && data.pool ? data.pool : UNASSIGNED_POOL,
      collection: typeof data.collection === "string" ? data.collection : "",
      version: typeof data.version === "string" ? data.version : "",
      createdAt: typeof data.created_at === "string" ? data.created_at : "",
      dir: taskDir,
    };
    if (pool && record.pool !== pool) continue;
    out.push(record);
  }
  // 创建时间倒序；时间缺失的排最后，同时间按需求ID 倒序保证稳定
  return out.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
    return b.id.localeCompare(a.id, "zh-Hans-CN");
  });
}

/** 池子清单文案 */
export function formatPoolList(pool: PoolName, tasks: PoolTask[]): string {
  if (tasks.length === 0) return `${pool} · 暂无任务。`;
  const lines = [`${pool} · 共 ${tasks.length} 条`];
  tasks.forEach((t, i) => {
    const version = t.version ? ` · ${t.version}` : "";
    const collection = t.collection ? ` · ${t.collection}` : ` · ${UNASSIGNED_COLLECTION}`;
    lines.push(`${i + 1}. ${t.id} · ${t.name}${version}${collection}`);
  });
  return lines.join("\n");
}

/** 改池：把任务在临时池与版本池之间移动（只改 manifest 的 pool 字段） */
export function moveTaskToPool(
  poolRoot: string,
  id: string,
  pool: PoolName,
): { ok: boolean; id?: string; error?: string } {
  const dir = join(poolRoot, PLANNING_STAGE_DIR, id);
  if (!existsSync(join(dir, "manifest.json"))) {
    return { ok: false, error: `规划中找不到任务 ${id}` };
  }
  const data = readManifest(dir);
  if (!data) return { ok: false, error: `任务 ${id} 的 manifest 不是合法 JSON` };
  data.pool = pool;
  data.updated_at = new Date().toISOString();
  writeFileAtomic(join(dir, "manifest.json"), `${JSON.stringify(data, null, 2)}\n`);
  debugLog("feishu.pool.moved", { id, pool });
  return { ok: true, id };
}

/**
 * 推进到版本：目录 规划中 → 分析中，写 version 与 plan_at。
 * 返回逐个结果，失败的单条不影响其它条（批量推进时部分失败要能说清）。
 */
export function promoteToVersion(
  poolRoot: string,
  ids: string[],
  version: string,
  now: Date,
): { promoted: string[]; already: string[]; failed: Array<{ id: string; error: string }> } {
  const promoted: string[] = [];
  // 已经推进过（卡片被重复点击、或多人同时点）：不算失败，只提示「无需重复推进」
  const already: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];
  for (const id of ids) {
    const from = join(poolRoot, PLANNING_STAGE_DIR, id);
    if (!existsSync(join(from, "manifest.json"))) {
      const movedTo = REQUIREMENT_STATUS_DIRS.find((stage) =>
        existsSync(join(poolRoot, stage, id, "manifest.json")),
      );
      if (movedTo) {
        already.push(`${id}（已在${movedTo}）`);
      } else {
        failed.push({ id, error: "规划中找不到该任务，可能已被删除" });
      }
      continue;
    }
    const to = join(poolRoot, "分析中", id);
    if (existsSync(to)) {
      const existed = readManifest(to);
      const existedVersion = String(existed?.version ?? "");
      if (existedVersion === version) already.push(`${id}（已在 ${version} 的分析中）`);
      else failed.push({ id, error: `分析中已存在同名需求${existedVersion ? `（版本 ${existedVersion}）` : ""}` });
      continue;
    }
    const data = readManifest(from);
    if (!data) {
      failed.push({ id, error: "manifest 不是合法 JSON" });
      continue;
    }
    data.stage = "分析中";
    data.version = version;
    data.plan_at = now.toISOString();
    data.updated_at = now.toISOString();
    try {
      writeFileAtomic(join(from, "manifest.json"), `${JSON.stringify(data, null, 2)}\n`);
      mkdirSync(dirname(to), { recursive: true });
      renameSync(from, to);
      promoted.push(id);
      debugLog("feishu.pool.promoted", { id, version });
    } catch (err) {
      failed.push({ id, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { promoted, already, failed };
}

/** 版本清单：聚合四个阶段里 manifest.version，按版本号倒序 */
export function listVersions(poolRoot: string): Array<{ version: string; count: number; stages: Record<string, number> }> {
  const map = new Map<string, { count: number; stages: Record<string, number> }>();
  for (const stage of REQUIREMENT_STATUS_DIRS) {
    const dir = join(poolRoot, stage);
    let names: string[] = [];
    try {
      names = readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
        .map((e) => e.name);
    } catch {
      continue;
    }
    for (const entry of names) {
      const data = readManifest(join(dir, entry));
      const version = typeof data?.version === "string" ? data.version.trim() : "";
      if (!version) continue;
      const slot = map.get(version) ?? { count: 0, stages: {} };
      slot.count += 1;
      slot.stages[stage] = (slot.stages[stage] ?? 0) + 1;
      map.set(version, slot);
    }
  }
  return [...map.entries()]
    .map(([version, v]) => ({ version, count: v.count, stages: v.stages }))
    .sort((a, b) => b.version.localeCompare(a.version, "zh-Hans-CN"));
}

export function formatVersionList(items: Array<{ version: string; count: number; stages: Record<string, number> }>): string {
  if (items.length === 0) return "暂无已推进版本的需求。";
  const lines = [`版本清单 · 共 ${items.length} 个版本`];
  for (const item of items) {
    const detail = Object.entries(item.stages)
      .map(([stage, n]) => `${stage}${n}`)
      .join("/");
    lines.push(`• ${item.version} · ${item.count} 条（${detail}）`);
  }
  return lines.join("\n");
}

/** 命令执行入口：返回给用户的文本；写操作失败时把原因原样告诉用户 */

/** 把任务移到任务集：集不存在则自动建（池 = 任务当前所在池） */
export function moveTaskToCollection(
  poolRoot: string,
  id: string,
  collection: string,
  now: Date,
): { ok: boolean; createdCollection?: boolean; error?: string } {
  const dir = join(poolRoot, PLANNING_STAGE_DIR, id);
  if (!existsSync(join(dir, "manifest.json"))) {
    return { ok: false, error: `规划中找不到任务 ${id}（推进到版本后的任务不在池里）` };
  }
  const data = readManifest(dir);
  if (!data) return { ok: false, error: `任务 ${id} 的 manifest 不是合法 JSON` };
  const name = collection.trim();
  if (!name) return { ok: false, error: "任务集名字不能为空" };
  const poolName = (typeof data.pool === "string" && (POOL_VALUES as readonly string[]).includes(data.pool)
    ? data.pool
    : "临时池") as PoolName;
  const ensured = ensureCollection(poolRoot, name, poolName, now);
  if (!ensured.ok) return { ok: false, error: ensured.error };
  data.collection = name;
  data.updated_at = now.toISOString();
  writeFileAtomic(join(dir, "manifest.json"), `${JSON.stringify(data, null, 2)}\n`);
  debugLog("feishu.pool.task_moved_collection", { id, collection: name, created: ensured.created });
  return { ok: true, createdCollection: ensured.created };
}

/** 整个任务集换池：改集清单的 pool，并把其下所有任务的 pool 一起改 */
export function moveCollectionToPool(
  poolRoot: string,
  collection: string,
  pool: PoolName,
  now: Date,
): { ok: boolean; moved: number; error?: string } {
  const name = collection.trim();
  const record = findCollection(poolRoot, name);
  if (!record) return { ok: false, moved: 0, error: `找不到任务集「${name}」` };
  const all = readCollections(poolRoot).map((c) => (c.name === name ? { ...c, pool } : c));
  writeCollectionsSafe(poolRoot, all);
  let moved = 0;
  for (const task of readPoolTasks(poolRoot)) {
    if (task.collection !== name) continue;
    const file = join(task.dir, "manifest.json");
    const data = readManifest(task.dir);
    if (!data) continue;
    data.pool = pool;
    data.updated_at = now.toISOString();
    writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`);
    moved += 1;
  }
  debugLog("feishu.pool.collection_moved", { collection: name, pool, moved });
  return { ok: true, moved };
}

export function runPoolCommand(
  cwd: string,
  command: PoolCommand,
  requester?: string,
  requesterOpenId?: string,
): string {
  const pool = resolvePoolRoot(cwd);
  if (!pool.ok) return pool.message;
  switch (command.kind) {
    case "new": {
      const created = createPlannedTask(pool.root, {
        desc: command.desc,
        pool: command.pool,
        requester: requesterOpenId,
        requesterName: requester,
        now: new Date(),
      });
      if (!created.ok) return created.error;
      return `已加入${command.pool}：${created.id}\n状态：规划中（可用 /pool-push <需求ID> <版本号> 推进到版本）`;
    }
    case "list":
      return formatPoolList(command.pool, readPoolTasks(pool.root, command.pool));
    case "move": {
      const moved = moveTaskToPool(pool.root, command.id, command.pool);
      if (!moved.ok) return moved.error;
      return `已把 ${command.id} 移到${command.pool}。`;
    }
    case "push": {
      const result = promoteToVersion(pool.root, command.ids, command.version, new Date());
      const lines: string[] = [];
      if (result.promoted.length > 0) {
        lines.push(`已推进到 ${command.version}（状态：分析中）：${result.promoted.join("、")}`);
      }
      for (const dup of result.already) lines.push(`= ${dup}，无需重复推进`);
      for (const fail of result.failed) lines.push(`✗ ${fail.id}：${fail.error}`);
      return lines.join("\n") || "没有可推进的任务。";
    }
    case "versions":
      return formatVersionList(listVersions(pool.root));
    case "collection-new": {
      const ensured = ensureCollection(pool.root, command.name, command.pool, new Date());
      if (!ensured.ok) return ensured.error;
      return ensured.created
        ? `已新建任务集「${command.name}」（${command.pool}）。用 /task-move <任务ID> ${command.name} 把任务放进去。`
        : `任务集「${command.name}」已存在（${command.pool}），不用重复建。`;
    }
    case "collection-list":
      return formatCollectionList(pool.root, readPoolTasks(pool.root));
    case "task-move": {
      const moved = moveTaskToCollection(pool.root, command.id, command.collection, new Date());
      if (!moved.ok) return moved.error;
      const extra = moved.createdCollection ? `（顺带新建了任务集「${command.collection}」）` : "";
      return `已把 ${command.id} 移到任务集「${command.collection}」${extra}。`;
    }
    case "collection-move": {
      const moved = moveCollectionToPool(pool.root, command.collection, command.pool, new Date());
      if (!moved.ok) return moved.error;
      return `已把任务集「${command.collection}」移到${command.pool}，其下 ${moved.moved} 个任务一并换池。`;
    }
    case "card":
    case "sync":
      // 卡片与拉表都是异步的，由 handler 直接处理；这里不该被调用，返回空串让上层兜底
      return "";
    default:
      return "未知的池子命令。";
  }
}

/** 供上层拼装「池子根目录」用（桥接 handler 需要拿到 root 才能继续建群等动作） */
export function poolRootOf(cwd: string): string | undefined {
  return join(cwd, ...REQUIREMENT_POOL_SEGMENTS);
}

/** 需求简报：建群要用到需求名与需求原文（取 01-需求.md 正文） */
export function findNeedBrief(
  poolRoot: string,
  needId: string,
): { id: string; name: string; desc: string; dir: string; requester?: string } | undefined {
  for (const stage of [PLANNING_STAGE_DIR, ...REQUIREMENT_STATUS_DIRS]) {
    const dir = join(poolRoot, stage, needId);
    const data = readManifest(dir);
    if (!data) continue;
    let desc = "";
    try {
      desc = readFileSync(join(dir, "01-需求.md"), "utf8").trim();
    } catch {
      desc = "";
    }
    return {
      id: String(data.id ?? needId),
      name: String(data.name ?? needId),
      desc,
      dir,
      requester: typeof data.requester === "string" && data.requester ? data.requester : undefined,
    };
  }
  return undefined;
}

/** 把建好的群 ID 写回 manifest；失败只记日志，不影响推进结果 */
/**
 * 记录建群失败原因，便于排查（不改 stage，只加 group_error 键）
 */
export function setNeedGroupError(needDir: string, error: string): void {
  const file = join(needDir, "manifest.json");
  try {
    const text = readFileSync(file, "utf8");
    const parsed = JSON.parse(text) as Record<string, unknown>;
    parsed.group_error = error.slice(0, 200);
    parsed.updated_at = new Date().toISOString();
    writeFileAtomic(file, `${JSON.stringify(parsed, null, 2)}\n`);
  } catch {
    debugLog("feishu.pool.group_error_write_failed", { needDir });
  }
}

export function setNeedGroupChat(needDir: string, chatId: string): boolean {
  const data = readManifest(needDir);
  if (!data) return false;
  data.group_chat_id = chatId;
  try {
    writeFileAtomic(join(needDir, "manifest.json"), `${JSON.stringify(data, null, 2)}\n`);
    return true;
  } catch (err) {
    debugLog("feishu.pool.group_chat_write_failed", {
      needDir,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * 记录「这个群当前挂的是哪个状态的头像」。
 * 用它做幂等：同步任务每轮扫一遍，只有 `avatar_stage` 与目录阶段不一致时才改飞书群头像，
 * 避免每 5 分钟给所有群打一遍 PATCH。
 */
export function setNeedAvatarStage(needDir: string, stage: string): void {
  const file = join(needDir, "manifest.json");
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    parsed.avatar_stage = stage;
    parsed.updated_at = new Date().toISOString();
    writeFileAtomic(file, `${JSON.stringify(parsed, null, 2)}\n`);
  } catch (err) {
    debugLog("feishu.group.avatar_stage_write_failed", {
      needDir,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
