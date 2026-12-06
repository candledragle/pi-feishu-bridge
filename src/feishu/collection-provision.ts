/**
 * 版本集入集的执行层（R-20261206 版本集入集自动推进）。
 *
 * 判定全在 `collection-version.ts`（纯函数）；本文件只负责读盘、写字段、建群、改群名、发群说明。
 * 为什么必须分层：判定有八个分支，单测要零依赖跑全；执行要 transport，混在一起就逼单测造飞书桩。
 *
 * 三条硬规则（设计 D3/D8/D10）：
 * - 先判后写：已关闭版本、已发生产、阶段门一律不落任何字段，避免留下「指向已关闭版本」的脏状态；
 * - 两字段同写：`version` 与 `collection` 一次写盘，绝不分两次（旧 `moveTaskToCollection` 只认规划中，补不上归属）；
 * - 建群失败即回滚推进：任务退回「规划中」、`version` 清空、`collection` 仍指目标集（设计 D10 口径），原因逐条回报。
 */
import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { ensureCollection } from "./collections.ts";
import { isVersionCollection, planCollectionMove } from "./collection-version.ts";
import { debugLog } from "./debug.ts";
import { buildGroupName, renameGroup, sendGroupAnnouncement } from "./group-provision.ts";
import { ensureCollectionGroup } from "./collection-group.ts";
import { provisionGroupsFor } from "./provision-groups.ts";
import { reassignTaskVersion } from "./pool-task-crud.ts";
import {
  collectionMembers,
  deleteCollection,
  findTaskAnywhere,
  poolRootOf,
  promoteToVersion,
  renameCollection,
  resolveTaskRefs,
  type CollectionMember,
} from "./requirement-pool.ts";
import { ensureVersion, isVersionClosed, matchExistingVersion } from "./versions.ts";
import type { FeishuTransport } from "./transport.ts";

export type CollectionProvisionResult = { ok: boolean; lines: string[] };

import {
  announce,
  groupChatIdOf,
  readManifestFile,
  renameTaskGroup,
  rollbackPromotion,
  safeWrite,
  taskNameOf,
  writeFields,
} from "./collection-manifest.ts";


/**
 * 把一条任务归到目标集（四个入口共用：参数表单 task-move、/pool-add、nl-new、面板新建）。
 *
 * `taskRef` 可以是需求ID，也可以是规划中清单的序号（表单下拉传的就是序号）。
 * 版本归一在这里做：`matchExistingVersion ?? 原名`，四个入口都不许自己判版本是否存在。
 */
export async function applyCollectionAssignment(input: {
  transport: FeishuTransport;
  cwd: string;
  taskRef: string;
  collection: string;
  operatorOpenId?: string;
  includeEveryone?: boolean;
}): Promise<CollectionProvisionResult> {
  const { transport, cwd } = input;
  const root = poolRootOf(cwd);
  if (!root) return { ok: false, lines: ["没找到需求池目录（工作区根下的 知识库/需求池）。"] };
  const resolved = resolveTaskRefs(root, [input.taskRef]);
  if (resolved.errors.length > 0) return { ok: false, lines: resolved.errors };
  const id = resolved.ids[0];
  if (!id) return { ok: false, lines: ["没有选出任务。"] };

  const found = findTaskAnywhere(root, id);
  const releasedDir = join(root, "已发生产", id);
  const dir = found?.dir ?? (existsSync(join(releasedDir, "manifest.json")) ? releasedDir : undefined);
  const stage = found?.stage ?? (dir ? "已发生产" : "");
  if (!dir) return { ok: false, lines: [`找不到任务 ${id}`] };

  // 写前重读：算计划与写字段之间可能被别的回调改过
  const manifest = readManifestFile(dir);
  if (!manifest) return { ok: false, lines: [`任务 ${id} 的 manifest.json 不是合法 JSON，先修好再归集。`] };
  const currentCollection = String(manifest.collection ?? "").trim();
  const currentVersion = String(manifest.version ?? "").trim();
  const targetName = input.collection.trim();

  const registered = isVersionCollection(targetName) ? matchExistingVersion(root, targetName) : undefined;
  // 集名与版本共用一个名字空间：只要版本已登记就统一用登记名，
  // 否则用户填 1.3.7 会在 v1.3.7 之外多造一条同版本的第二个集
  const collectionName = registered ?? targetName;
  const versionName = registered ?? targetName;
  const versionClosed = Boolean(registered && isVersionClosed(root, registered));

  const plan = planCollectionMove({
    collection: collectionName,
    currentCollection,
    currentVersion,
    stage,
    versionClosed,
    versionName,
  });
  const now = new Date();
  const lines: string[] = [];

  switch (plan.kind) {
    case "reject-released":
      return { ok: false, lines: [`${id} 已上线（已发生产），不允许改版本归属。`] };
    case "reject-closed":
      return {
        ok: false,
        lines: [`版本 ${plan.version} 已关闭，未推进；改用进行中的版本（面板「版本」页新建一个版本号再来）。`],
      };
    case "reject-stage":
      return {
        ok: false,
        lines: [`${id} 当前在${plan.stage}，改归属会让版本台账漏项：先在任务详情里点「撤销推进」把它退回规划中，等重新推进到分析中再改任务集。`],
      };
    case "noop-same-version":
      return { ok: true, lines: [`= ${id} 已在版本 ${plan.version}，无需重复推进。`] };
    case "plain": {
      const ensured = collectionName ? ensureCollection(root, collectionName, now) : { ok: true, created: false };
      if (!ensured.ok) return { ok: false, lines: [`建任务集失败：${ensured.error ?? "未知原因"}`] };
      writeFields(dir, { collection: collectionName }, now);
      lines.push(collectionName ? `已把 ${id} 归到任务集「${collectionName}」。` : `已把 ${id} 退回未归集。`);
      // 非版本集也要有群（2026-12-06 用户口径）：原本没群就随集建群，群名「任务集名-需求ID」
      if (collectionName) {
        const grouped = await ensureCollectionGroup({
          transport,
          cwd,
          id,
          collection: collectionName,
          stage,
          operatorOpenId: input.operatorOpenId,
          includeEveryone: input.includeEveryone,
        });
        if (grouped.line) lines.push(grouped.line);
      }
      debugLog("feishu.collection.assigned_plain", { id, collection: targetName });
      return { ok: true, lines };
    }
    case "leave": {
      const ensured = collectionName ? ensureCollection(root, collectionName, now) : { ok: true, created: false };
      if (!ensured.ok) return { ok: false, lines: [`建任务集失败：${ensured.error ?? "未知原因"}`] };
      writeFields(dir, { collection: collectionName, version: "" }, now);
      lines.push(
        `已把 ${id} 从版本 ${plan.fromVersion} 移出${collectionName ? `，归到任务集「${collectionName}」` : "，现在是未归集"}；版本号已清空，群保留。`,
      );
      const note = await announce(transport, dir, id, `需求 ${id} 已移出任务集（原版本 ${plan.fromVersion}），本群保留作历史记录。`);
      if (note) lines.push(note);
      // 移出后归到普通集且原本没有群：同样要建群（与 plain 分支同口径）
      if (collectionName) {
        const grouped = await ensureCollectionGroup({
          transport,
          cwd,
          id,
          collection: collectionName,
          stage,
          operatorOpenId: input.operatorOpenId,
          includeEveryone: input.includeEveryone,
        });
        if (grouped.line) lines.push(grouped.line);
      }
      debugLog("feishu.collection.assigned_leave", { id, from: plan.fromVersion, collection: collectionName });
      return { ok: true, lines };
    }
    case "promote": {
      const ensured = ensureCollection(root, collectionName, now);
      if (!ensured.ok) return { ok: false, lines: [`建任务集失败：${ensured.error ?? "未知原因"}`] };
      const result = promoteToVersion(root, [id], versionName, now, collectionName);
      if (result.failed.length > 0) {
        const err = result.failed[0];
        return { ok: false, lines: [`${id} 推进失败：${err.error}`] };
      }
      if (result.already.length > 0) return { ok: true, lines: [`= ${result.already.join("、")}，无需重复推进。`] };
      const groupLines = await provisionGroupsFor(
        transport,
        cwd,
        [id],
        versionName,
        [input.operatorOpenId ?? ""].filter(Boolean),
        { includeEveryone: input.includeEveryone !== false },
      );
      const promotedDir = join(root, "分析中", id);
      const hasGroup = groupChatIdOf(promotedDir).trim() !== "";
      if (!hasGroup) {
        const groupError = String(readManifestFile(promotedDir)?.group_error ?? (groupLines.join("；") || "未知原因"));
        const rolled = rollbackPromotion(root, id, now);
        lines.push(
          rolled.ok
            ? `✗ ${id}：建群失败（${groupError}），已退回规划中，版本号未写。`
            : `✗ ${id}：建群失败（${groupError}），且回滚失败（${rolled.error}）——请人工检查该任务的目录。`,
        );
        debugLog("feishu.collection.assigned_promote_failed", { id, version: versionName, rolledBack: rolled.ok });
        return { ok: false, lines };
      }
      lines.push(`已把 ${id} 推进到版本 ${versionName} 的任务集「${collectionName}」（状态：分析中）。`);
      lines.push(...groupLines);
      debugLog("feishu.collection.assigned_promote", { id, version: versionName, collection: collectionName });
      return { ok: true, lines };
    }
    case "reassign": {
      const ensured = ensureCollection(root, collectionName, now);
      if (!ensured.ok) return { ok: false, lines: [`建任务集失败：${ensured.error ?? "未知原因"}`] };
      if (!registered) {
        const versionOk = ensureVersion(root, versionName, now);
        if (!versionOk.ok) return { ok: false, lines: [`版本 ${versionName} 不可用：${versionOk.error ?? "未知原因"}`] };
      }
      const moved = reassignTaskVersion(root, id, { version: versionName, collection: collectionName }, now);
      if (!moved.ok) return { ok: false, lines: [`${id} 换版本失败：${moved.error ?? "未知原因"}`] };
      lines.push(`已把 ${id} 从版本 ${plan.fromVersion || "（未写）"} 换到 ${versionName}，任务集：${collectionName}。`);
      const renamed = await renameTaskGroup(transport, dir, id, versionName, plan.fromVersion);
      if (renamed) lines.push(renamed);
      const note = await announce(transport, dir, id, `需求 ${id} 的版本归属已从 ${plan.fromVersion || "（未写）"} 改为 ${versionName}，群名同步更新。`);
      if (note) lines.push(note);
      debugLog("feishu.collection.assigned_reassign", { id, from: plan.fromVersion, to: versionName });
      return { ok: true, lines };
    }
  }
}

/**
 * 集改名：名字层面先换，再按「改名前」的快照逐条处理（设计 D10）。
 *
 * 为什么用快照：改名后任务 collection 已是新名，若拿新名去判定，「分析中 + 新版本集」会被当成
 * 同版本 noop 而永远补不上 version。所以计划全部基于改名前的 collection/version。
 */
export async function applyCollectionRename(ctx: {
  transport: FeishuTransport;
  cwd: string;
  from: string;
  to: string;
  tasks: CollectionMember[];
  operatorOpenId?: string;
  includeEveryone?: boolean;
}): Promise<{ ok: boolean; lines: string[]; results: Array<{ taskId: string; ok: boolean; warn?: boolean; reason?: string }> }> {
  const { transport, cwd } = ctx;
  const root = poolRootOf(cwd);
  if (!root) return { ok: false, lines: ["没找到需求池目录。"], results: [] };
  const now = new Date();
  const from = ctx.from.trim();
  const targetName = ctx.to.trim();
  const versionTarget = isVersionCollection(targetName);
  const registered = versionTarget ? matchExistingVersion(root, targetName) : undefined;
  const versionName = registered ?? targetName;
  // 与单条归集同一口径：已登记版本就统一用登记名，避免 1.3.7 与 v1.3.7 并存
  const collectionName = registered ?? targetName;

  if (versionTarget && registered && isVersionClosed(root, registered)) {
    const results = ctx.tasks.map((task) => ({
      taskId: task.id,
      ok: false,
      reason: `版本 ${registered} 已关闭，不能改名成它`,
    }));
    return { ok: false, lines: [`版本 ${registered} 已关闭，整批没有改名。`], results };
  }
  if (versionTarget) {
    const ensured = ensureVersion(root, versionName, now);
    if (!ensured.ok) {
      const results = ctx.tasks.map((task) => ({ taskId: task.id, ok: false, reason: ensured.error ?? "版本不可用" }));
      return { ok: false, lines: [`版本 ${versionName} 不可用：${ensured.error ?? "未知原因"}`], results };
    }
  }

  const renamed = renameCollection(root, from, collectionName, now, { deferTasks: true });
  if (!renamed.ok) {
    const results = ctx.tasks.map((task) => ({ taskId: task.id, ok: false, reason: renamed.error ?? "改名失败" }));
    return { ok: false, lines: [`任务集改名失败：${renamed.error ?? "未知原因"}`], results };
  }

  const lines: string[] = [`任务集「${from}」已改名为「${collectionName}」，逐条结果：`];
  const results: Array<{ taskId: string; ok: boolean; warn?: boolean; reason?: string }> = [];
  for (const task of ctx.tasks) {
    // 快照里的 collection 指向旧集名、version 是改名前值 —— 正是判定要的 current
    if (versionTarget) {
      if (task.stage === "规划中") {
        const promoted = promoteToVersion(root, [task.id], versionName, now, collectionName);
        if (promoted.failed.length > 0) {
          results.push({ taskId: task.id, ok: false, reason: promoted.failed[0].error });
          continue;
        }
        if (promoted.already.length > 0) {
          results.push({ taskId: task.id, ok: true, reason: "已在目标版本" });
          continue;
        }
        const groupLines = await provisionGroupsFor(
          transport,
          cwd,
          [task.id],
          versionName,
          [ctx.operatorOpenId ?? ""].filter(Boolean),
          { includeEveryone: ctx.includeEveryone !== false },
        );
        // 群是否真的建成只看 manifest（provisionGroupsFor 即使失败也会返回说明行，不能用行数判断）
        const promotedData = readManifestFile(join(root, "分析中", task.id)) ?? {};
        const hasGroup = typeof promotedData.group_chat_id === "string" && promotedData.group_chat_id.trim() !== "";
        if (!hasGroup) {
          const groupError = String(promotedData.group_error ?? (groupLines.join("；") || "未知原因"));
          const rolled = rollbackPromotion(root, task.id, now);
          results.push({
            taskId: task.id,
            ok: false,
            reason: rolled.ok
              ? `建群失败（${groupError}），已退回规划中、版本号未写`
              : `建群失败（${groupError}），回滚也失败（${rolled.error}）`,
          });
          continue;
        }
        results.push({ taskId: task.id, ok: true, reason: `已推进到版本 ${versionName}、群已就绪` });
        continue;
      }
      if (task.stage === "分析中" || task.stage === "开发中") {
        const moved = reassignTaskVersion(root, task.id, { version: versionName, collection: collectionName }, now);
        if (!moved.ok) {
          results.push({ taskId: task.id, ok: false, reason: moved.error });
          continue;
        }
        const note = await renameTaskGroup(transport, join(root, task.stage, task.id), task.id, versionName, task.version);
        results.push({
          taskId: task.id,
          ok: true,
          warn: Boolean(note),
          reason: note ? `版本号改为 ${versionName}，但群改名失败：${note}` : `版本号改为 ${versionName}、群名已同步`,
        });
        continue;
      }
      // 测试中/待发布/已发生产：只改归属，版本号不动（要并入新版本得先退阶段）
      const failed = safeWrite(join(root, task.stage, task.id), { collection: collectionName }, now);
      if (failed) {
        results.push({ taskId: task.id, ok: false, reason: `写字段失败：${failed}` });
        continue;
      }
      results.push({
        taskId: task.id,
        ok: true,
        reason: task.stage === "已发生产" ? "只改任务集，版本号不动" : `${task.stage} 只改任务集，版本号未动；要并入该版本请先撤销推进、重新推进到分析中`,
      });
      continue;
    }

    // 新名不是版本集：清掉版本归属（版本集里出来的任务不能继续挂在旧版本台账上）
    if (task.stage === "规划中" || task.stage === "分析中" || task.stage === "开发中") {
      const cleared = safeWrite(join(root, task.stage, task.id), { collection: collectionName, version: "" }, now);
      if (cleared) {
        results.push({ taskId: task.id, ok: false, reason: `写字段失败：${cleared}` });
        continue;
      }
      const note = await announce(
        transport,
        join(root, task.stage, task.id),
        task.id,
        `需求 ${task.id} 已移出任务集「${from}」（新集名「${collectionName}」不是版本集），版本归属已清空，本群保留作历史记录。`,
      );
      results.push({
        taskId: task.id,
        ok: true,
        warn: Boolean(note),
        reason: note ? `已改为普通集、版本号清空，但群说明没发出去：${note}` : "已改为普通集、版本号清空",
      });
      continue;
    }
    const untouched = safeWrite(join(root, task.stage, task.id), { collection: collectionName }, now);
    results.push(
      untouched
        ? { taskId: task.id, ok: false, reason: `写字段失败：${untouched}` }
        : { taskId: task.id, ok: true, reason: `${task.stage} 只改任务集，版本号不动` },
    );
  }

  for (const item of results) {
    lines.push(`${item.ok ? (item.warn ? "⚠" : "✓") : "✗"} ${item.taskId}：${item.reason ?? (item.ok ? "完成" : "失败")}`);
  }
  debugLog("feishu.collection.renamed_batch", {
    from,
    to: collectionName,
    versionTarget,
    ok: results.filter((item) => item.ok && !item.warn).length,
    warned: results.filter((item) => item.ok && item.warn).length,
    failed: results.filter((item) => !item.ok).length,
  });
  return { ok: results.every((item) => item.ok), lines, results };
}

/** 删集：按阶段清字段并逐个发群说明；整集消失不代表任务消失 */
export async function applyCollectionDelete(ctx: {
  transport: FeishuTransport;
  cwd: string;
  name: string;
  /** false = 只删空集（表单里的「只删空集」选项）；有任务时报错不删 */
  force?: boolean;
  tasks?: CollectionMember[];
}): Promise<{ ok: boolean; lines: string[]; results: Array<{ taskId: string; ok: boolean; warn?: boolean; reason?: string }> }> {
  const root = poolRootOf(ctx.cwd);
  if (!root) return { ok: false, lines: ["没找到需求池目录。"], results: [] };
  const { transport } = ctx;
  const now = new Date();
  const name = ctx.name.trim();
  const tasks = ctx.tasks ?? collectionMembers(root, name);
  const removed = deleteCollection(root, name, ctx.force === true, now, { deferTasks: true });
  if (!removed.ok) {
    return { ok: false, lines: [`删除任务集失败：${removed.error ?? "未知原因"}`], results: [] };
  }
  const lines: string[] = [`已删除任务集「${name}」，逐条结果（任务本身没删）：`];
  const results: Array<{ taskId: string; ok: boolean; warn?: boolean; reason?: string }> = [];
  for (const task of tasks) {
    const dir = join(root, task.stage, task.id);
    if (task.stage === "规划中") {
      const failed = safeWrite(dir, { collection: "" }, now);
      results.push(
        failed
          ? { taskId: task.id, ok: false, reason: `写字段失败：${failed}` }
          : { taskId: task.id, ok: true, reason: "已退回未归集" },
      );
      continue;
    }
    const failed = safeWrite(dir, { collection: "", version: task.stage === "已发生产" ? task.version : "" }, now);
    if (failed) {
      results.push({ taskId: task.id, ok: false, reason: `写字段失败：${failed}` });
      continue;
    }
    const note = await announce(
      transport,
      dir,
      task.id,
      `任务集「${name}」已删除，需求 ${task.id} 现在是未归集，本群保留作历史记录。`,
    );
    results.push({
      taskId: task.id,
      ok: true,
      reason: task.stage === "已发生产" ? "已发生产只清任务集、版本号保留" : "已清版本归属并退回未归集",
    });
    if (note) {
      results[results.length - 1].warn = true;
      results[results.length - 1].reason += note;
    }
  }
  for (const item of results) lines.push(`${item.ok ? (item.warn ? "⚠" : "✓") : "✗"} ${item.taskId}：${item.reason ?? "完成"}`);
  debugLog("feishu.collection.deleted_batch", { name, count: tasks.length });
  return { ok: results.every((item) => item.ok), lines, results };
}
