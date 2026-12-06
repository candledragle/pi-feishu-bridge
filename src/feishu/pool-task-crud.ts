/**
 * 单任务级 CRUD（补齐面板缺失的「增删改查」里缺的那几项）。
 *
 * 为什么单独一个文件：requirement-pool.ts 已 1300+ 行（存量超 500 行硬上限），
 * 而这几项只在面板里用，不参与斜杠命令解析（2026-12-03 用户要求任务池操作全部收敛到 /pool 面板），
 * 所以放在这里，一行都不往大文件里加。
 *
 * 三条设计约束：
 * 1. **删除必须可恢复**：任务目录整份移进 `.pi/feishu/trash/pool/`，索引留在 index.json，
 *    面板「最近删除」能一键还原。删除只允许「规划中」的任务 —— 已推进的任务在版本流程里，
 *    误删会破坏需求ID 与阶段目录的对应关系。
 * 2. **改名同步文档标题**：manifest.name 与 01-需求.md 第一行 `# 名称` 一起改，
 *    否则知识库文档标题与列表显示会不一致；目录名与需求ID 不动（ID 是全库引用锚点）。
 * 3. **退出任务集 = collection 置空**，任务集本身不动（集是独立分组，删集是另一个操作）。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { debugLog } from "./debug.ts";
import { allStageTasks, PLANNING_STAGE_DIR, type PoolTask } from "./requirement-pool.ts";

/** 回收站根目录（相对工作区）：与实例数据同层，不进知识库目录结构 */
export const TRASH_DIR = [".pi", "feishu", "trash", "pool"] as const;

/** 任务名长度上限：与 createPlannedTask 的 shortenName 输出尺度一致 */
export const MAX_TASK_NAME = 40;

export type TaskDetail = {
  id: string;
  name: string;
  pool: string;
  collection: string;
  version: string;
  stage: string;
  createdAt: string;
  dir: string;
  /** 优先级：由 Pi 侧（kb_need_set_priority）写入，这里只读展示，面板不提供修改 */
  priority: string;
  requesterName: string;
  /** 任务目录下的 md 文件（含 bugs/ 等子目录时只列一层） */
  files: string[];
};

/** 回收站里的一条记录 */
export type TrashEntry = {
  /** 回收站目录名（时间戳+需求ID），恢复时用它定位 */
  trashId: string;
  id: string;
  name: string;
  deletedAt: string;
  deletedBy: string;
  /** 删除前的绝对路径，恢复时原路放回 */
  fromDir: string;
  /** 回收站里的绝对路径 */
  toDir: string;
};

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch (err) {
    debugLog("feishu.pool.task_crud.read_failed", { file, error: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** 时间戳形如 20261203-175501，用作回收站目录名前缀，天然按时间排序 */
function stampOf(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** 在任意阶段找任务（规划中优先，与 allStageTasks 顺序一致） */
function findTask(poolRoot: string, id: string): PoolTask | undefined {
  return allStageTasks(poolRoot).find((task) => task.id === id);
}

/** 任务目录下的 md 文件清单（只列一层，子目录标成「目录/」） */
function listTaskFiles(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.name.endsWith(".md"))
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
      .filter((name) => name !== "manifest.json")
      .sort();
  } catch {
    return [];
  }
}

/** 读一条任务详情的结果（本仓 tsc 是 strict:false，判别联合收窄不生效，统一用可选字段） */
export type TaskDetailResult = { ok: boolean; detail?: TaskDetail; error?: string };

/** 读一条任务的详情；找不到返回 error */
export function readTaskDetail(poolRoot: string, id: string): TaskDetailResult {
  const task = findTask(poolRoot, id);
  if (!task) return { ok: false, error: `找不到任务 ${id}（可能在回收站里，点「最近删除」看看）` };
  const manifest = readJson(join(task.dir, "manifest.json")) ?? {};
  return {
    ok: true,
    detail: {
      id: task.id,
      name: task.name,
      pool: task.pool,
      collection: task.collection || "未归集",
      version: task.version || "—",
      stage: task.stage,
      createdAt: task.createdAt || str(manifest.created_at) || "—",
      dir: task.dir,
      priority: str(manifest.priority) || "未定级",
      requesterName: str(manifest.requester_name) || "未记录",
      files: listTaskFiles(task.dir),
    },
  };
}

/**
 * 改任务名：manifest.name + 01-需求.md 第一行标题一起改。
 * 只改这两个地方就不动目录与需求ID，所有已有引用（群名、文档里的「需求ID」）都仍然有效。
 */
export function renamePoolTask(
  poolRoot: string,
  id: string,
  rawName: string,
  now: Date,
): { ok: boolean; error?: string; oldName?: string; newName?: string } {
  const task = findTask(poolRoot, id);
  if (!task) return { ok: false, error: `找不到任务 ${id}` };
  const name = rawName.trim().replace(/\s+/g, " ");
  if (!name) return { ok: false, error: "任务名不能为空" };
  if (name.length > MAX_TASK_NAME) return { ok: false, error: `任务名最长 ${MAX_TASK_NAME} 个字符` };
  const manifest = readJson(join(task.dir, "manifest.json"));
  if (!manifest) return { ok: false, error: `任务 ${id} 的 manifest.json 不是合法 JSON，先修好再改名` };
  manifest.name = name;
  manifest.updated_at = now.toISOString();
  writeFileAtomic(join(task.dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  // 文档标题同步：只替换第一行 `# xxx`，不改正文
  const needFile = join(task.dir, "01-需求.md");
  if (existsSync(needFile)) {
    const text = readFileSync(needFile, "utf8");
    const lines = text.split("\n");
    if (lines[0]?.startsWith("# ")) {
      lines[0] = `# ${name}`;
      writeFileAtomic(needFile, lines.join("\n"));
    }
  }
  debugLog("feishu.pool.task_renamed", { id, from: task.name, to: name });
  return { ok: true, oldName: task.name, newName: name };
}

/** 退出任务集：collection 置空（任务集本身不动） */
export function leaveTaskCollection(
  poolRoot: string,
  id: string,
  now: Date,
): { ok: boolean; error?: string; previous?: string } {
  const task = findTask(poolRoot, id);
  if (!task) return { ok: false, error: `找不到任务 ${id}` };
  if (!task.collection) return { ok: false, error: `任务 ${id} 本来就没归集，不用退出` };
  const manifest = readJson(join(task.dir, "manifest.json"));
  if (!manifest) return { ok: false, error: `任务 ${id} 的 manifest.json 不是合法 JSON，先修好再操作` };
  const previous = task.collection;
  manifest.collection = "";
  manifest.updated_at = now.toISOString();
  writeFileAtomic(join(task.dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  debugLog("feishu.pool.task_left_collection", { id, collection: previous });
  return { ok: true, previous };
}

/**
 * 换版本集：version 与 collection 同一次写盘（R-20261206 版本集入集自动推进）。
 *
 * 为什么不能靠「先 moveTaskToCollection 再 promoteToVersion」：前者只认规划中，
 * 已推进的任务永远补不上归属，两字段会长期不一致。
 * 已发生产不在 `allStageTasks` 里，要单独探测目录 —— 上线任务改版本号会让版本完成条数对不上。
 */
export function reassignTaskVersion(
  poolRoot: string,
  id: string,
  target: { version: string; collection: string },
  now: Date,
): { ok: boolean; previous?: string; error?: string } {
  const task = findTask(poolRoot, id);
  if (!task) {
    if (existsSync(join(poolRoot, "已发生产", id, "manifest.json"))) {
      return { ok: false, error: `${id} 已上线，不允许改归属` };
    }
    return { ok: false, error: `找不到任务 ${id}` };
  }
  const version = target.version.trim();
  const collection = target.collection.trim();
  if (!version) return { ok: false, error: "目标版本号不能为空" };
  if (!collection) return { ok: false, error: "目标任务集不能为空" };
  const manifest = readJson(join(task.dir, "manifest.json"));
  if (!manifest) return { ok: false, error: `任务 ${id} 的 manifest.json 不是合法 JSON，先修好再操作` };
  const previous = typeof manifest.version === "string" ? manifest.version : "";
  manifest.version = version;
  manifest.collection = collection;
  manifest.updated_at = now.toISOString();
  writeFileAtomic(join(task.dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  debugLog("feishu.pool.task_reassigned", { id, from: previous, to: version, collection });
  return { ok: true, previous };
}

function trashRoot(cwd: string): string {
  return join(cwd, ...TRASH_DIR);
}

function trashIndexFile(cwd: string): string {
  return join(trashRoot(cwd), "index.json");
}

/** 读回收站索引（损坏时按空处理：宁可看不见历史，也不要因此删不掉/恢复不了新记录） */
export function readTaskTrash(cwd: string): TrashEntry[] {
  const data = readJson(trashIndexFile(cwd));
  const entries = Array.isArray(data?.entries) ? (data!.entries as unknown[]) : [];
  return entries
    .map((raw): TrashEntry | undefined => {
      if (!raw || typeof raw !== "object") return undefined;
      const item = raw as Record<string, unknown>;
      const trashId = str(item.trashId);
      if (!trashId) return undefined;
      return {
        trashId,
        id: str(item.id),
        name: str(item.name),
        deletedAt: str(item.deletedAt),
        deletedBy: str(item.deletedBy),
        fromDir: str(item.fromDir),
        toDir: str(item.toDir),
      };
    })
    .filter((item): item is TrashEntry => Boolean(item));
}

function writeTaskTrash(cwd: string, entries: TrashEntry[]): void {
  mkdirSync(trashRoot(cwd), { recursive: true });
  writeFileAtomic(trashIndexFile(cwd), `${JSON.stringify({ entries }, null, 2)}\n`);
}

/**
 * 软删除：把《规划中》的任务目录整份移到回收站，并在 index.json 记一笔。
 * 用 rename（同卷秒完成）；跨卷（EXDEV）时退化成「复制 + 删源」，两条路径都失败才报错。
 */
export function deletePoolTask(input: {
  poolRoot: string;
  cwd: string;
  id: string;
  operatorName?: string;
  now: Date;
}): { ok: boolean; error?: string; entry?: TrashEntry } {
  const { poolRoot, cwd, id, now } = input;
  const task = allStageTasks(poolRoot).find((item) => item.id === id);
  if (!task) return { ok: false, error: `找不到任务 ${id}` };
  if (task.stage !== PLANNING_STAGE_DIR) {
    return {
      ok: false,
      error: `任务 ${id} 已在「${task.stage}」，不能删除（只有规划中的任务能删；已推进的请先「撤销推进」）`,
    };
  }
  const trashId = `${stampOf(now)}-${id}`;
  const toDir = join(trashRoot(cwd), trashId);
  mkdirSync(trashRoot(cwd), { recursive: true });
  if (existsSync(toDir)) return { ok: false, error: `回收站里已有同名目录 ${trashId}，稍后重试` };
  try {
    renameSync(task.dir, toDir);
  } catch (err) {
    // 跨卷时 rename 会 EXDEV：复制过去再删源，仍保持「要么整份过去、要么不动」
    try {
      cpSync(task.dir, toDir, { recursive: true });
      rmSync(task.dir, { recursive: true, force: true });
    } catch (inner) {
      try {
        rmSync(toDir, { recursive: true, force: true });
      } catch {
        /* 清理失败只留痕 */
      }
      const message = inner instanceof Error ? inner.message : String(inner);
      debugLog("feishu.pool.task_delete_failed", { id, error: message });
      return { ok: false, error: `删除失败：${message}` };
    }
    debugLog("feishu.pool.task_delete_cross_device", { id, error: err instanceof Error ? err.message : String(err) });
  }
  const entry: TrashEntry = {
    trashId,
    id,
    name: task.name,
    deletedAt: now.toISOString(),
    deletedBy: input.operatorName || "",
    fromDir: task.dir,
    toDir,
  };
  writeTaskTrash(cwd, [...readTaskTrash(cwd), entry]);
  debugLog("feishu.pool.task_deleted", { id, trashId });
  return { ok: true, entry };
}

/**
 * 恢复：把回收站目录放回原路径。
 * 原路径已存在（比如同名任务又被建出来）时拒绝，避免覆盖别人的目录。
 */
export function restorePoolTask(
  cwd: string,
  trashId: string,
  now: Date,
): { ok: boolean; error?: string; id?: string } {
  const entries = readTaskTrash(cwd);
  const entry = entries.find((item) => item.trashId === trashId);
  if (!entry) return { ok: false, error: `回收站里没有 ${trashId}` };
  if (!existsSync(entry.toDir)) return { ok: false, error: `回收站目录已不存在（${entry.toDir}），可能被手工清理过` };
  if (existsSync(entry.fromDir)) {
    return { ok: false, error: `原路径已存在：${entry.fromDir}。先把它挪走再恢复，避免互相覆盖` };
  }
  try {
    mkdirSync(join(entry.fromDir, ".."), { recursive: true });
    renameSync(entry.toDir, entry.fromDir);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    debugLog("feishu.pool.task_restore_failed", { trashId, error: message });
    return { ok: false, error: `恢复失败：${message}` };
  }
  writeTaskTrash(
    cwd,
    entries.filter((item) => item.trashId !== trashId),
  );
  // 恢复后把 manifest 的 updated_at 往前推一下：让它在清单里排到前面，用户能立刻看到
  const manifestFile = join(entry.fromDir, "manifest.json");
  if (existsSync(manifestFile)) {
    const manifest = readJson(manifestFile);
    if (manifest) {
      manifest.updated_at = now.toISOString();
      writeFileAtomic(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    }
  }
  debugLog("feishu.pool.task_restored", { id: entry.id, trashId });
  return { ok: true, id: entry.id };
}
