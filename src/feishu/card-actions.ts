/**
 * 飞书交互卡片回调的统一处理（/model、/thinking、/resume、停止按钮、复制按钮）。
 * 只依赖 ConversationRuntime 接口与飞书公共层，各 Runtime 适配器直接复用。
 */
import { buildCardKitCardJson } from "./card-builder.ts";
import { answerAsk, askInputName, buildAskCard, type AskSettleStatus } from "./ask.ts";
import {
  buildDeliveryCard,
  buildModelCard,
  buildResumeCard,
  buildThinkingCard,
  parseDeliveryActionValue,
  parseModelActionValue,
  parseResumePageActionValue,
  parseResumeSelectActionValue,
  parseThinkingActionValue,
} from "./cards.ts";
import { debugLog } from "./debug.ts";
import { loadConfig } from "./config.ts";
import { setRuntimeConfig } from "./runtime-config.ts";
import { isScheduleActionValue } from "./schedule-cards.ts";
import {
  buildDraftIntakeCard,
  buildPoolPanelCard,
  buildPoolPushCard,
  parseDraftIntakeValue,
  parsePoolPanelActionValue,
  parsePoolPushActionValue,
  poolHelpText,
} from "./pool-cards.ts";
import { formatAllPoolList, formatPoolList, readPoolTasks } from "./requirement-pool.ts";
import { ensureCollection, formatCollectionList } from "./collections.ts";
import { createPlannedTask, poolRootOf, promoteToVersion } from "./requirement-pool.ts";
import { provisionGroupsFor } from "./message-handler.ts";
import { isVersionClosed, openVersionNames } from "./versions.ts";
import { buildArgFormCommand, isArgFormKind } from "./arg-forms.ts";
import { readPoolIntentForm } from "./nl-pool-intent.ts";
import { parsePoolCommand, runPoolCommand } from "./requirement-pool.ts";
import { undoTaskWithNotice } from "./undo-notice.ts";
import {
  buildCompleteCard,
  buildReviewPickCard,
  buildVersionRows,
  buildVersionsCard,
  isReviewStartCardValue,
  parseReleaseActionValue,
} from "./release-cards.ts";
import { completeVersion, completeVersionWithNotice, formatCompleteReply } from "./release-complete.ts";
import { parseReviewSelection } from "./release-review.ts";
import { formatReviewSuiteReply, runVersionReview, type ScheduledRouteBinder } from "./release-review-runner.ts";
import { canCompleteVersion, completionBlockers } from "./release-tasks.ts";
import { parseStopTaskActionValue } from "./reply-card.ts";
import { resolveUserName } from "./user-name.ts";
import type { ConversationRuntime } from "./runtime.ts";
import type { FeishuScheduleService } from "./schedule-service.ts";
import type { FeishuTransport } from "./transport.ts";
import type { FeishuCardAction } from "./types.ts";

/** 表单字段里勾选的任务数：用来区分「用户提交了但漏选版本号」与「陌生回调」 */
function submittedPoolTaskCount(value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  const raw = value as Record<string, unknown>;
  const fields = (raw.form && typeof raw.form === "object" ? raw.form : raw) as Record<string, unknown>;
  return Array.isArray(fields.ids) ? fields.ids.filter((v) => typeof v === "string").length : 0;
}

export function createCardActionHandler(
  conversations: ConversationRuntime,
  getTransport: () => FeishuTransport | undefined,
  schedule?: FeishuScheduleService,
  /** 审查会话要绑群路由（回复落到审查群）；不传就只发结论不绑路由（单测/降级） */
  getBridgeStore?: () => ScheduledRouteBinder | undefined,
) {
  return async (action: FeishuCardAction) => {
    const transport = getTransport();

    // 定时任务卡片：暂停/恢复、立即执行、改通知、删除、新建表单，统一交给 FeishuScheduleService
    if (isScheduleActionValue(action.value)) {
      if (!schedule) return;
      try {
        return await schedule.handleAction(action);
      } catch (error) {
        debugLog("feishu.schedule.action_failed", {
          action: (action.value as any)?.action,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
    }

    // 参数表单卡片（命令缺参数时发的那张）：把选项组装成等价命令文本，走同一条执行路径
    const argFormValue = action.value as { op?: string; form?: string } | undefined;
    if (argFormValue?.op === "arg-form" && typeof argFormValue.form === "string" && isArgFormKind(argFormValue.form)) {
      if (!transport) return;
      const commandText = buildArgFormCommand(argFormValue.form, action.formValue as Record<string, unknown> | undefined);
      const parsed = commandText ? parsePoolCommand(commandText) : undefined;
      if (!commandText || !parsed) {
        await transport.sendText(action.chatId, "参数不完整，没有执行。请重新发命令再选一次。");
        return;
      }
      const requesterName = await resolveUserName(action.operatorOpenId ?? "", loadConfig());
      // 卡片自带工作区根（arg-forms 写在 value.cwd 上）：不能拿 daemon 的 process.cwd()
      const formCwd = (argFormValue as { cwd?: string }).cwd || process.cwd();
      // 关闭版本要校验「全部已发生产」并播报到运营群：与文本命令走同一条异步路径
      if (parsed.kind === "version-close" || parsed.kind === "version-complete") {
        const version = parsed.version;
        // 先回执再跑：关版本要翻目录、可能翻页找播报群，慢的时候用户会以为按钮没生效。
        // 后台跑不 await：卡片回调同步返回，等完整流程会顶到飞书回调超时。
        await transport.sendText(action.chatId, `正在处理版本 ${version} 的关闭，完成后会在这里回执并播报到运营群。`);
        void completeVersionWithNotice({
          transport,
          cwd: formCwd,
          version,
          operatorOpenId: action.operatorOpenId,
          operatorName: requesterName,
          force: parsed.kind === "version-complete" ? parsed.force : false,
          forceReason:
            parsed.kind === "version-complete" && parsed.force ? "表单提交带 --force 关闭空版本" : undefined,
        })
          .then((text) => transport.sendText(action.chatId ?? "", text))
          .catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            debugLog("feishu.release.arg_form_complete_failed", { version, error: message });
            return transport.sendText(action.chatId ?? "", `关闭版本 ${version} 失败：${message}`);
          });
        debugLog("feishu.release.arg_form_complete", { version });
        return;
      }
      // 撤销要顺带处理群（头像回退 + 群内说明），走专用异步路径
      const reply =
        parsed.kind === "undo"
          ? await undoTaskWithNotice(transport, formCwd, parsed.ref)
          : runPoolCommand(formCwd, parsed, requesterName, action.operatorOpenId);
      // 表单里也能触发「推进」这类需要建群的命令时，这里只回文本，群由 /pool-push 卡片那条路径创建
      await transport.sendText(action.chatId, reply);
      debugLog("feishu.pool.arg_form", { form: argFormValue.form, command: commandText });
      return;
    }

    // 草稿入池卡片（/pool-add）：读草稿 → 建任务 → 删草稿，全部复用 runPoolCommand 的 add 分支
    const draftValue = action.value as { op?: string } | undefined;
    if (draftValue?.op === "draft-add") {
      if (!transport) return;
      const draftAction = parseDraftIntakeValue(action.value, action.formValue);
      if (!draftAction) return;
      const requesterName = await resolveUserName(action.operatorOpenId ?? "", loadConfig());
      const reply = runPoolCommand(
        process.cwd(),
        { kind: "add", pool: draftAction.pool, collection: draftAction.collection },
        requesterName,
        action.operatorOpenId,
      );
      await transport.sendText(action.chatId, reply);
      debugLog("feishu.pool.draft_added", { pool: draftAction.pool, collection: draftAction.collection });
      return;
    }

    // 自然语言建任务卡片（识别出池/任务集/版本后发的那张）：建任务 → 可选推进 → 可选拉群
    const nlValue = action.value as { op?: string; session?: string; cwd?: string } | undefined;
    if (nlValue?.op === "nl-new") {
      if (!transport) return;
      const intent = readPoolIntentForm((action.formValue ?? {}) as Record<string, unknown>);
      if (!intent) {
        await transport.sendText(action.chatId, "任务描述不能为空：在卡片里填一句说明再点「确认建任务」。");
        return;
      }
      // 卡片自带工作区根：会话可能切过工作区，不能再用 daemon 的 process.cwd()
      const root = poolRootOf(nlValue.cwd || process.cwd());
      if (!root) {
        await transport.sendText(action.chatId, "当前工作区下没有 知识库/需求池，无法建任务。");
        return;
      }
      const created = createPlannedTask(root, {
        desc: intent.desc,
        pool: intent.pool,
        collection: intent.collection,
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
      if (intent.version) {
        if (isVersionClosed(root, intent.version)) {
          lines.push(`版本 ${intent.version} 已关闭，未推进；用 /pool-push ${created.id} <进行中版本> 推进`);
        } else {
          const result = promoteToVersion(root, [created.id], intent.version, new Date());
          if (result.promoted.length > 0) {
            lines.push(`已推进到 ${intent.version}（状态：分析中）`);
            if (intent.wantGroup) {
              // 群聊里点的卡片不拉全体成员：私聊默认拉全公司（用户就是在这个场景下要求的）
              const groupLines = await provisionGroupsFor(
                transport,
                nlValue.cwd || process.cwd(),
                result.promoted,
                intent.version,
                [action.operatorOpenId ?? ""],
                { includeEveryone: nlValue.session !== "group" },
              );
              lines.push(...groupLines);
            }
          } else if (result.already.length > 0) {
            lines.push(`= ${result.already.join("、")}，无需重复推进`);
          }
          for (const fail of result.failed) lines.push(`✗ ${fail.id}：${fail.error}`);
        }
      } else if (intent.wantGroup) {
        lines.push("要拉群得先推进到某个版本：选一个版本重新提交，或建完后用 /pool-push 推进。");
      }
      await transport.sendText(action.chatId, lines.join("\n"));
      debugLog("feishu.pool.nl_new", {
        id: created.id,
        pool: intent.pool,
        collection: intent.collection,
        version: intent.version,
        wantGroup: intent.wantGroup,
        session: nlValue.session,
      });
      return;
    }

    // 版本发布面板：看版本 → 发版审查（勾口径）/ 完成版本。卡片自带 cwd，全部按它操作。
    if (isReviewStartCardValue(action.value)) {
      if (!transport) return;
      // 点「发版审查」只是换一张勾选卡，不建群、不跑任务
      await transport.updateCard(
        action.messageId,
        buildReviewPickCard({ version: action.value.version, cwd: action.value.cwd }),
      );
      return;
    }
    const releaseAction = parseReleaseActionValue(action.value);
    if (releaseAction) {
      if (!transport) return;
      const root = poolRootOf(releaseAction.cwd);
      if (!root) {
        await transport.sendText(action.chatId ?? "", "当前工作区下没有 知识库/需求池，无法操作版本。");
        return;
      }
      if (releaseAction.op === "versions") {
        await transport.updateCard(
          action.messageId,
          buildVersionsCard({ rows: buildVersionRows(root), cwd: releaseAction.cwd, poolRoot: root }),
        );
        return;
      }
      if (releaseAction.op === "review-start") {
        // 飞书卡片做不到「不勾就禁用提交」，只能提交后拒绝并说清（用户 2026-12-02 拍板）
        const selection = parseReviewSelection(releaseAction.kinds);
        if (!selection.ok) {
          await transport.sendText(action.chatId ?? "", `${selection.error}再点「开始审查」。`);
          return;
        }
        const operatorName = await resolveUserName(action.operatorOpenId ?? "", loadConfig());
        await transport.sendText(
          action.chatId ?? "",
          `已开始 ${selection.kinds.length} 套审查（版本 ${releaseAction.version}，操作人 ${operatorName}）：每套各建一个群并 @所有人 发结论。`,
        );
        // 卡片回调是同步等 URL 的：先回执，再后台跑，跑完把汇总补一条
        void runVersionReview({
          transport,
          poolRoot: root,
          version: releaseAction.version,
          kinds: selection.kinds.map((def) => def.kind),
          conversations,
          bridgeStore: getBridgeStore?.(),
          memberOpenIds: action.operatorOpenId ? [action.operatorOpenId] : [],
        })
          .then((suite) => transport.sendText(action.chatId ?? "", formatReviewSuiteReply(suite)))
          .catch((error) => {
            const message = error instanceof Error ? error.message : String(error);
            debugLog("feishu.release.review_failed", { version: releaseAction.version, error: message });
            return transport.sendText(action.chatId ?? "", `审查执行出错：${message}`);
          });
        return;
      }
      const version = releaseAction.version;
      const check = canCompleteVersion(root, version);
      if (releaseAction.op === "complete") {
        await transport.updateCard(
          action.messageId,
          buildCompleteCard({
            version,
            cwd: releaseAction.cwd,
            total: check.result.tasks.length,
            canComplete: check.ok,
            blockers: completionBlockers(root, version),
          }),
        );
        return;
      }
      // complete-confirm：判据交给 completeVersion 自己再算一遍（卡片可能挂了几分钟，期间状态会变），
      // 回执文案也用它算出来的原因，避免「还有需求没发生产」掩盖「未归属待发布 / 空版本」这两种真实原因
      const operatorName = await resolveUserName(action.operatorOpenId ?? "", loadConfig());
      const chatId = action.chatId ?? "";
      await transport.sendText(chatId, `正在关闭版本 ${version}，完成后会在这里回执并播报到运营群。`);
      // 后台跑不 await：翻目录 + 翻页找播报群可能很久，卡片回调不能被它拖到超时
      void completeVersion({
        transport,
        poolRoot: root,
        version,
        operatorOpenId: action.operatorOpenId,
        operatorName,
      })
        .then(async (result) => {
          await transport.updateCard(
            action.messageId,
            buildVersionsCard({ rows: buildVersionRows(root), cwd: releaseAction.cwd, poolRoot: root }),
          );
          await transport.sendText(chatId, formatCompleteReply(result, version));
          debugLog("feishu.release.complete_action", { version, ok: result.ok });
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          debugLog("feishu.release.complete_action_failed", { version, error: message });
          return transport.sendText(chatId, `关闭版本 ${version} 失败：${message}`);
        });
      return;
    }

    // 任务池面板（/pool）：新建任务 / 看池 / 打开推进卡片 / 命令说明
    const panelAction = parsePoolPanelActionValue(action.value, action.formValue);
    if (panelAction) {
      if (!transport) return;
      const root = poolRootOf(process.cwd());
      if (!root) {
        await transport.sendText(action.chatId, "当前工作区下没有 知识库/需求池，无法操作任务池。");
        return;
      }
      if (panelAction.op === "list") {
        // 不带 pool = 两个池一起看（跨池筛选）
        const text = panelAction.pool
          ? formatPoolList(panelAction.pool, readPoolTasks(root, panelAction.pool), root)
          : formatAllPoolList(readPoolTasks(root));
        await transport.sendText(action.chatId, text);
        return;
      }
      if (panelAction.op === "collections") {
        // 看任务集：池里没任务时也能确认集建过没有（用户反馈「两个池子都看不到任务集」）
        await transport.sendText(action.chatId, formatCollectionList(root, readPoolTasks(root)));
        return;
      }
      if (panelAction.op === "collection-new") {
        const created = ensureCollection(root, panelAction.name, panelAction.pool, new Date());
        await transport.sendText(
          action.chatId,
          created.ok
            ? created.created
              ? `已建任务集「${panelAction.name.trim()}」（${panelAction.pool}）。归集用 /task-move <序号|任务ID> <任务集>`
              : `任务集「${panelAction.name.trim()}」已存在（${panelAction.pool}），不用重复建`
            : `建任务集失败：${created.error}`,
        );
        debugLog("feishu.pool.panel_collection_new", {
          ok: created.ok,
          created: created.created,
          pool: panelAction.pool,
        });
        return;
      }
      if (panelAction.op === "help") {
        await transport.sendText(action.chatId, poolHelpText());
        return;
      }
      if (panelAction.op === "push-card") {
        const card = buildPoolPushCard(readPoolTasks(root), openVersionNames(root));
        if (!card) {
          await transport.sendText(action.chatId, "规划中没有可推进的任务。先在面板里建一条。");
          return;
        }
        await transport.createCard(action.chatId, card);
        return;
      }
      // op === "new"：直接建一条规划中任务（任务集可选，空串 = 不归集）
      const created = createPlannedTask(root, {
        desc: panelAction.desc,
        pool: panelAction.pool,
        collection: panelAction.collection,
        requester: action.operatorOpenId,
        requesterName: await resolveUserName(action.operatorOpenId, loadConfig()),
        now: new Date(),
      });
      await transport.sendText(
        action.chatId,
        created.ok
          ? `已加入${panelAction.pool}${panelAction.collection ? `（任务集：${panelAction.collection}）` : ""}：${created.id}\n状态：规划中（点「推进到版本」或用 /pool-push 推进）`
          : `建任务失败：${created.error}`,
      );
      debugLog("feishu.pool.panel_new", { ok: created.ok, id: created.id, collection: panelAction.collection });
      return;
    }

    // 任务池「推进到版本」卡片提交：表单字段在 formValue 里（飞书 form_submit 的形态）
    const poolPushRaw = action.formValue ?? action.value;
    const poolPush = parsePoolPushActionValue(poolPushRaw);
    if (!poolPush && submittedPoolTaskCount(poolPushRaw) > 0) {
      // 表单里版本号不是必填项（下拉预选 + 手填二者其一），两个都空时飞书不拦；
      // 这里必须回一句可执行的话，否则用户点「确认推进」像没反应。
      if (transport && action.chatId) {
        await transport.sendText(
          action.chatId,
          "版本号必填：先在下拉里选一个已有版本，或在「新版本号」里填一个（如 1.2.0）后重新提交。",
        );
      }
      return;
    }
    if (poolPush) {
      if (!transport) return;
      const chatId = action.chatId;
      // daemon 的工作目录就是工作区根，卡片回调里没有会话 key，用 process.cwd() 找需求池
      const root = poolRootOf(process.cwd());
      if (!root) {
        if (chatId) await transport.sendText(chatId, "当前工作区下没有 知识库/需求池，无法推进。");
        return;
      }
      if (isVersionClosed(root, poolPush.version)) {
        await transport.sendText(action.chatId, `版本 ${poolPush.version} 已关闭，不能推进；用 /version-new 起一个新版本号。`);
        return;
      }
      const result = promoteToVersion(root, poolPush.ids, poolPush.version, new Date());
      const lines: string[] = [];
      if (result.promoted.length > 0) {
        lines.push(`已推进到 ${poolPush.version}（状态：分析中）：${result.promoted.join("、")}`);
      }
      for (const dup of result.already) lines.push(`= ${dup}，无需重复推进`);
      for (const fail of result.failed) lines.push(`✗ ${fail.id}：${fail.error}`);
      // 推进成功的逐条建群并 @所有人（复用 handler 里那套：拉人、头像、播报、失败写 manifest）
      const groupLines = result.promoted.length
        ? await provisionGroupsFor(transport, process.cwd(), result.promoted, poolPush.version, [
            action.operatorOpenId ?? "",
          ])
        : [];
      lines.push(...groupLines);
      if (chatId) await transport.sendText(chatId, lines.join("\n") || "没有可推进的任务。");
      debugLog("feishu.pool.card_pushed", { ids: poolPush.ids, version: poolPush.version, lines: lines.length });
      return;
    }

    // feishu_ask 选择题：记录答案并原地刷新同一张卡
    const askAnswer = parseAskAnswerActionValue(action.value);
    if (askAnswer) {
      const result = answerAsk(askAnswer.askId, askAnswer.questionIndex, askAnswer.label);
      if (!result.found || !result.record) return;
      // 迟到的点击：这条提问已经结算（答完 / 超时 / 取消），本次点击不生效。
      // 必须刷卡片 + 回一句文本，否则用户看到的是「点了没反应」的僵尸卡片。
      if (result.settled) {
        debugLog("feishu.ask.click_after_settled", {
          askId: askAnswer.askId,
          questionIndex: askAnswer.questionIndex,
          label: askAnswer.label,
          status: result.settledStatus,
        });
        await transport?.replyPlainText(action.messageId, settledAskNotice(result.settledStatus));
        return buildAskCard(
          result.record.askId,
          result.record.questions,
          result.record.answers,
          settledCardStatus(result.settledStatus),
        );
      }
      debugLog("feishu.ask.clicked", {
        askId: askAnswer.askId,
        questionIndex: askAnswer.questionIndex,
        label: askAnswer.label,
        allAnswered: result.allAnswered,
      });
      return buildAskCard(
        askAnswer.askId,
        result.record.questions,
        result.record.answers,
        result.allAnswered ? "done" : "pending",
      );
    }

    // feishu_ask 自由输入：表单容器提交时，输入值在 action.formValue 里（key = 输入框 name）
    const askInput = parseAskInputActionValue(action.value);
    if (askInput) {
      const text = readFormInput(action.formValue, askInputName(askInput.questionIndex));
      const result = answerAsk(askInput.askId, askInput.questionIndex, text, true);
      if (!result.found || !result.record) return;
      // 同上：已结算的提问再提交，给明确提示而不是静默丢弃
      if (result.settled) {
        debugLog("feishu.ask.input_after_settled", {
          askId: askInput.askId,
          questionIndex: askInput.questionIndex,
          status: result.settledStatus,
        });
        await transport?.replyPlainText(action.messageId, settledAskNotice(result.settledStatus));
        return buildAskCard(
          result.record.askId,
          result.record.questions,
          result.record.answers,
          settledCardStatus(result.settledStatus),
        );
      }
      debugLog("feishu.ask.input_submitted", {
        askId: askInput.askId,
        questionIndex: askInput.questionIndex,
        textLength: text.trim().length,
        accepted: result.accepted,
        allAnswered: result.allAnswered,
      });
      return buildAskCard(
        askInput.askId,
        result.record.questions,
        result.record.answers,
        result.allAnswered ? "done" : "pending",
      );
    }

    const copy = parseCopyMarkdownActionValue(action.value);
    if (copy) {
      const source = transport?.getMarkdownCopySource(copy.copySourceId);
      await transport?.replyPlainText(action.messageId, source || "MD 原文已过期，请重新生成卡片。");
      return;
    }

    const stopTask = parseStopTaskActionValue(action.value);
    if (stopTask) {
      debugLog("feishu.card.stop_requested", {
        key: stopTask.key,
        runId: stopTask.runId,
        cardMessageId: action.messageId,
        chatId: action.chatId,
      });
      // 停止时由 ReplyCard.stopImmediately 更新同一张卡；回调不再另发文本
      const result = await conversations.stopConversation(stopTask.key, async () => undefined, stopTask.runId);
      const status = result.status === "stopped"
        ? "stopped"
        : result.status === "failed"
          ? "failed"
          : "inactive";
      debugLog("feishu.card.stop_final_update_done", {
        key: stopTask.key,
        runId: stopTask.runId,
        cardMessageId: action.messageId,
        result: result.status,
      });
      // CardKit 流式卡是 schema 2.0；回调必须返回 2.0，否则会 200830/200671
      // body 优先用 cardkit.close() 已写入的累计文本，避免覆盖已输出内容
      // progress 同理：不带的话，回调返回的卡会把刚看到的执行清单刷没
      return buildCardKitCardJson({
        status,
        body: "body" in result ? result.body : result.message || "已停止",
        key: stopTask.key,
        runId: stopTask.runId,
        streaming: false,
        progress: "progress" in result ? result.progress : undefined,
      });
    }

    const resumePage = parseResumePageActionValue(action.value);
    if (resumePage) {
      const page = await conversations.listResumeSessions(resumePage.key, resumePage.scope, resumePage.page);
      return buildResumeCard(page);
    }

    const resumeSelect = parseResumeSelectActionValue(action.value);
    if (resumeSelect) {
      await conversations.resumeConversation(resumeSelect.key, resumeSelect.sessionPath, async (reply) => {
        await transport?.replyText(action.messageId, reply);
      });
      const page = await conversations.listResumeSessions(resumeSelect.key, resumeSelect.scope, resumeSelect.page);
      return buildResumeCard(page);
    }

    const selectedThinking = parseThinkingActionValue(action.value);
    if (selectedThinking) {
      await conversations.selectThinkingLevel(selectedThinking.key, selectedThinking.level, async (reply) => {
        await transport?.replyText(action.messageId, reply);
      });
      const [currentModel, thinking] = await Promise.all([
        conversations.getSelectedModel(selectedThinking.key),
        conversations.getThinkingStatus(selectedThinking.key),
      ]);
      return buildThinkingCard(selectedThinking.key, currentModel, thinking);
    }

    const selectedDelivery = parseDeliveryActionValue(action.value);
    if (selectedDelivery) {
      const set = setRuntimeConfig("messageDelivery", selectedDelivery.mode);
      if (set.ok === false) {
        await transport?.replyText(action.messageId, `❌ ${set.error}`);
      } else {
        debugLog("feishu.delivery.changed", { mode: selectedDelivery.mode });
      }
      // 原地刷新同一张卡片，让当前值立刻可见
      return buildDeliveryCard(loadConfig()?.messageDelivery);
    }

    const selected = parseModelActionValue(action.value);
    if (!selected) return;
    await conversations.selectModel(selected.key, selected.provider, selected.modelId, async (reply) => {
      await transport?.replyText(action.messageId, reply);
    });
    const models = await conversations.getAvailableModels();
    const currentModel = await conversations.getSelectedModel(selected.key);
    return buildModelCard(selected.key, models, currentModel);
  };
}

/** 已结算提问被再点时的卡片状态：答完保持绿，超时 / 已结束走灰 */
function settledCardStatus(status: AskSettleStatus | undefined): "done" | "timeout" | "canceled" {
  if (status === "done") return "done";
  return status === "canceled" ? "canceled" : "timeout";
}

/** 已结算提问被再点时的文本提示：卡片刷新之外再交代一句，让用户不用猜 */
function settledAskNotice(status: AskSettleStatus | undefined): string {
  if (status === "done") return "✅ 这个问题已经答过了，本次点击未生效。";
  if (status === "timeout") return "⌛ 这个提问已超时，本次点击不会生效。需要的话让 Agent 重新问一次。";
  return "⚠️ 这个提问已结束，本次点击未生效。需要的话让 Agent 重新问一次。";
}

function parseAskAnswerActionValue(value: unknown): { askId: string; questionIndex: number; label: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as any;
  if (raw.action !== "pi_feishu_ask_answer") return undefined;
  if (typeof raw.askId !== "string" || !raw.askId) return undefined;
  if (!Number.isInteger(raw.questionIndex)) return undefined;
  if (typeof raw.label !== "string" || !raw.label) return undefined;
  return { askId: raw.askId, questionIndex: raw.questionIndex, label: raw.label };
}

function parseAskInputActionValue(value: unknown): { askId: string; questionIndex: number } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as any;
  if (raw.action !== "pi_feishu_ask_input") return undefined;
  if (typeof raw.askId !== "string" || !raw.askId) return undefined;
  if (!Number.isInteger(raw.questionIndex)) return undefined;
  return { askId: raw.askId, questionIndex: raw.questionIndex };
}

/** 取表单容器提交的输入框文本；缺失或非字符串一律当空串 */
function readFormInput(formValue: unknown, name: string): string {
  if (!formValue || typeof formValue !== "object") return "";
  const value = (formValue as Record<string, unknown>)[name];
  return typeof value === "string" ? value : "";
}

function parseCopyMarkdownActionValue(value: unknown): { copySourceId: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as any;
  if (raw.action !== "pi_feishu_copy_markdown") return undefined;
  if (typeof raw.copySourceId !== "string" || !raw.copySourceId) return undefined;
  return { copySourceId: raw.copySourceId };
}
