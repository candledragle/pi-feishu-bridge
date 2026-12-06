/**
 * 「带意图的建任务」两条卡片的处理：草稿入池（/pool-add）与自然语言建任务（nl-new）。
 *
 * 为什么单独一个文件：这两条都比普通面板按钮多一层「建完再判断要不要推进/建群」，
 * 留在 pool-panel-callbacks.ts 里会把那个分发器顶过 500 行硬上限；它们又都需要 transport，
 * 不能下沉到 requirement-pool.ts（那层没有飞书连接）。
 */
import { debugLog } from "./debug.ts";
import { loadConfig } from "./config.ts";
import { resolveUserName } from "./user-name.ts";
import { readPoolIntentForm } from "./nl-pool-intent.ts";
import { parseDraftIntakeValue } from "./pool-cards.ts";
import { createPlannedTask, poolRootOf, promoteToVersion } from "./requirement-pool.ts";
import { applyCollectionAssignment } from "./collection-provision.ts";
import { ensureCollectionGroup } from "./collection-group.ts";
import { isVersionCollection } from "./collection-version.ts";
import { clearPoolDraft, readPoolDraft } from "./pool-draft.ts";
import { provisionGroupsFor } from "./provision-groups.ts";
import { isVersionClosed, matchExistingVersion } from "./versions.ts";
import { normalizeVersion } from "./release-tasks.ts";
import type { FeishuTransport } from "./transport.ts";
import type { FeishuCardAction } from "./types.ts";

type CardInput = {
  action: FeishuCardAction;
  transport?: FeishuTransport;
  /** 工作区根（单测注入用）；缺省按卡片 value.cwd → process.cwd() 的顺序取 */
  cwd?: string;
};

/**
 * 草稿入池卡片（/pool-add）：读草稿 → 建任务 → 删草稿 → 版本集再走编排推进建群。
 *
 * 集名是版本号形态时不能走 `runPoolCommand` 的 add（它只写 collection）：
 * 得建完再走编排层推进 + 建群，否则「入集即入版本」只在 /task-move 那条路上成立。
 */
export async function handleDraftAddCard({ action, transport, cwd }: CardInput): Promise<void> {
  if (!transport) {
    debugLog("feishu.pool.draft_add_skipped", { reason: "no_transport" });
    return;
  }
  const draftAction = parseDraftIntakeValue(action.value, action.formValue);
  if (!draftAction) return;
  // 卡片可能来自别的工作区；草稿就写在那边的 .pi/feishu 下，不能一律用 daemon 的 cwd
  const draftCwd = cwd || (action.value as { cwd?: string } | undefined)?.cwd || process.cwd();
  const draftRoot = poolRootOf(draftCwd);
  if (!draftRoot) {
    await transport.sendText(action.chatId, "当前工作区下没有 知识库/需求池，无法入池。");
    return;
  }
  const draft = readPoolDraft(draftCwd);
  if (!draft) {
    await transport.sendText(action.chatId, "还没有需求草稿。先在会话里把需求聊成形，我存好草稿后再发 /pool-add。");
    return;
  }
  const versionSet = isVersionCollection(draftAction.collection);
  const created = createPlannedTask(draftRoot, {
    desc: draft.desc,
    doc: draft.doc,
    pool: draftAction.pool,
    // 版本集先建成未归集：collection+version 要一次写入，交给编排层
    collection: versionSet ? "" : draftAction.collection,
    requester: action.operatorOpenId,
    requesterName: await resolveUserName(action.operatorOpenId ?? "", loadConfig()),
    now: new Date(),
  });
  if (!created.ok || !created.id) {
    await transport.sendText(action.chatId, `入池失败：${created.error ?? "未知原因"}`);
    return;
  }
  // 落库成功立刻删草稿，避免下次 /pool-add 重复入池
  clearPoolDraft(draftCwd);
  const lines = [
    `已按草稿入${draftAction.pool}${draftAction.collection && !versionSet ? `，任务集「${draftAction.collection}」` : ""}：${created.id}`,
  ];
  if (versionSet) {
    const assigned = await applyCollectionAssignment({
      transport,
      cwd: draftCwd,
      taskRef: created.id,
      collection: draftAction.collection,
      operatorOpenId: action.operatorOpenId,
    });
    lines.push(...assigned.lines);
  } else {
    // 非版本集：任务集已随建库写进 manifest，没群就按「集名-需求ID」建一个（2026-12-06 用户口径）
    const grouped = draftAction.collection
      ? await ensureCollectionGroup({
          transport,
          cwd: draftCwd,
          id: created.id,
          collection: draftAction.collection,
          stage: "规划中",
          operatorOpenId: action.operatorOpenId,
        })
      : undefined;
    if (grouped?.line) lines.push(grouped.line);
    lines.push("状态：规划中（/pool-push <序号> <版本号> 推进到版本）");
  }
  await transport.sendText(action.chatId, lines.join("\n"));
  debugLog("feishu.pool.draft_added", { pool: draftAction.pool, collection: draftAction.collection, versionSet });
}

/** 自然语言建任务卡片：建任务 → 可选推进 → 可选拉群 */
export async function handleNlNewCard({ action, transport, cwd }: CardInput): Promise<void> {
  if (!transport) {
    debugLog("feishu.pool.nl_new_skipped", { reason: "no_transport" });
    return;
  }
  const nlValue = action.value as { op?: string; session?: string; cwd?: string } | undefined;
  const intent = readPoolIntentForm((action.formValue ?? {}) as Record<string, unknown>);
  if (!intent) {
    await transport.sendText(action.chatId, "任务描述不能为空：在卡片里填一句说明再点「确认建任务」。");
    return;
  }
  // 卡片自带工作区根：会话可能切过工作区，不能再用 daemon 的 process.cwd()
  // 工作区根：卡片自带 cwd 优先，其次是单测/调用方注入的 cwd，最后才是 daemon 的进程目录
  const workCwd = nlValue?.cwd || cwd || process.cwd();
  const root = poolRootOf(workCwd);
  if (!root) {
    await transport.sendText(action.chatId, "当前工作区下没有 知识库/需求池，无法建任务。");
    return;
  }
  // 集名与另填的版本号冲突时直接拒绝：静默丢掉用户填的版本号，会让人以为推进的是另一个版本
  const otherVersion = intent.version.trim();
  if (isVersionCollection(intent.collection ?? "") && otherVersion) {
    if (normalizeVersion(otherVersion) !== normalizeVersion(intent.collection)) {
      await transport.sendText(
        action.chatId,
        `任务集「${intent.collection}」本身已经是版本集，与另填的版本「${otherVersion}」不一致：只留一个再提交。`,
      );
      return;
    }
  }
  const created = createPlannedTask(root, {
    desc: intent.desc,
    pool: intent.pool,
    // 版本号形态的任务集：collection+version 要一次写入，先建成未归集交给编排层
    collection: isVersionCollection(intent.collection ?? "") ? "" : intent.collection,
    requester: action.operatorOpenId,
    requesterName: await resolveUserName(action.operatorOpenId ?? "", loadConfig()),
    now: new Date(),
  });
  if (!created.ok || !created.id) {
    await transport.sendText(action.chatId, `建任务失败：${created.error ?? "未知原因"}`);
    return;
  }
  const lines = [
    `已建任务 ${created.id}（${intent.pool}${intent.collection ? `，任务集：${intent.collection}` : ""}）`,
  ];
  if (isVersionCollection(intent.collection ?? "")) {
    // 版本集：以集名为准推进并建群，忽略卡片里另填的版本号（冲突已在上面拒绝）
    const assigned = await applyCollectionAssignment({
      transport,
      cwd: workCwd,
      taskRef: created.id,
      collection: intent.collection,
      operatorOpenId: action.operatorOpenId,
      includeEveryone: true,
    });
    lines.push(...assigned.lines);
    await transport.sendText(action.chatId, lines.join("\n"));
    debugLog("feishu.pool.nl_new", { id: created.id, pool: intent.pool, collection: intent.collection, versionSet: true });
    return;
  }
  // 识别/手填的版本号未必带 v（1.3.6 vs v1.3.6）：先对齐已登记写法，否则 ensureVersion 会再登记一条重复版本
  const versionName = intent.version ? matchExistingVersion(root, intent.version) ?? intent.version : "";
  if (versionName) {
    if (isVersionClosed(root, versionName)) {
      lines.push(`版本 ${versionName} 已关闭，未推进；用 /pool-push ${created.id} <进行中版本> 推进`);
    } else {
      const result = promoteToVersion(root, [created.id], versionName, new Date());
      if (result.promoted.length > 0) {
        lines.push(`已推进到 ${versionName}（状态：分析中）`);
        if (intent.wantGroup) {
          // 群聊里点的卡片不拉全体成员：私聊默认拉全公司（用户就是在这个场景下要求的）
          const groupLines = await provisionGroupsFor(
            transport,
            workCwd,
            result.promoted,
            versionName,
            [action.operatorOpenId ?? ""],
            { includeEveryone: nlValue?.session !== "group" },
          );
          lines.push(...groupLines);
        }
      } else if (result.already.length > 0) {
        lines.push(`= ${result.already.join("、")}，无需重复推进`);
      }
      for (const fail of result.failed) lines.push(`✗ ${fail.id}：${fail.error}`);
    }
  } else if (intent.collection) {
    // 非版本集：不再要求「先推进到版本才能拉群」——没有群就随集建群
    const grouped = await ensureCollectionGroup({
      transport,
      cwd: workCwd,
      id: created.id,
      collection: intent.collection,
      stage: "规划中",
      operatorOpenId: action.operatorOpenId,
      includeEveryone: nlValue?.session !== "group",
    });
    if (grouped.line) lines.push(grouped.line);
  } else if (intent.wantGroup) {
    lines.push("要拉群得先选一个任务集，或推进到某个版本再提交。");
  }
  await transport.sendText(action.chatId, lines.join("\n"));
  debugLog("feishu.pool.nl_new", {
    id: created.id,
    pool: intent.pool,
    collection: intent.collection,
    version: versionName,
    wantGroup: intent.wantGroup,
    session: nlValue?.session,
  });
}
