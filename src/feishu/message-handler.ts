import { processAttachments } from "./attachment-processor.ts";
import type { FeishuImageInput } from "./attachments.ts";
import { buildDeliveryCard, buildModelCard, buildResumeCard, buildThinkingCard } from "./cards.ts";
import type { ConversationRuntime } from "./runtime.ts";
import { claimFeishuMessage, markFeishuMessage } from "./dedupe-store.ts";
import { debugLog } from "./debug.ts";
import { loadConfig } from "./config.ts";
import {
  clearRuntimeOverrides,
  formatRuntimeConfig,
  getRuntimeOverrides,
  setRuntimeConfig,
} from "./runtime-config.ts";
import { conversationKey, conversationLabel, buildPromptWithQuote, buildRequesterMarker, getCommandList, normalizeForDedupe, parseBotCommand, parseMessageInput, pruneRecentMap, stripRerunMarker, textSimilarity, NEAR_DUPLICATE_THRESHOLD } from "./messages.ts";
import { resolveUserName } from "./user-name.ts";
import { buildRequirementListReply } from "./requirement-list.ts";
import {
  findNeedBrief,
  poolRootOf,
  readPoolTasks,
  runPoolCommand,
  setNeedAnnouncedStage,
  setNeedAvatarStage,
  setNeedGroupChat,
  setNeedGroupError,
  promotedTaskList,
  readOwners,
} from "./requirement-pool.ts";
import { buildPoolPanelCard, buildPoolPushCard, buildDraftIntakeCard } from "./pool-cards.ts";
import { buildPoolIntentCard } from "./nl-pool-card.ts";
import { parsePoolIntent } from "./nl-pool-intent.ts";
import { isDraftStale, readPoolDraft } from "./pool-draft.ts";
import { readCollections } from "./collections.ts";
import { readVersions, openVersionNames } from "./versions.ts";
import { buildArgFormCard } from "./arg-forms.ts";
import {
  extractMentions,
  formatStageOwners,
  readStageOwners,
  writeStageOwners,
  type StageOwners,
} from "./stage-owners.ts";
import { basename, dirname } from "node:path";
import { applyGroupStageAvatar, avatarCachePath } from "./group-stage.ts";
import { undoTaskWithNotice } from "./undo-notice.ts";
import { completeVersionWithNotice } from "./release-complete.ts";
import { syncFeedbackToPool } from "./feedback-intake.ts";
import {
  buildAnnouncementText,
  buildGroupName,
  createRequirementGroup,
  findMemberByName,
  resolveMemberDirectory,
  resolveVisibleMembers,
  sendGroupAnnouncement,
  addGroupMembers,
  renameGroup,
} from "./group-provision.ts";
import { ReplyCard, resolveCardTarget } from "./reply-card.ts";
import type { FeishuBridgeStore } from "./bridge-store.ts";
import type { FeishuScheduleService } from "./schedule-service.ts";
import type { FeishuTransport } from "./transport.ts";
import type { FeishuMessage } from "./types.ts";

const CONTENT_DEDUPE_TTL_MS = 5_000;
/**
 * 「同一句话重发」的拦截窗口。
 * 回归背景：用户把同一句话改一个错别字重发，桥接会再跑一轮，模型于是把同一个
 * 选择题又问一遍（看起来像重复回复）。这里拦下来，并告诉他怎么强制重跑。
 */
const NEAR_DUPLICATE_TTL_MS = 10 * 60 * 1000;
/** 短消息（「好」「继续」）不参与近重复判断：误拦概率远大于收益 */
const NEAR_DUPLICATE_MIN_CHARS = 8;

/** `/restart` 的宿主实现由 Pi 适配器注入（只有它知道 daemon 启动形状与扩展入口） */
export type RestartRequest = {
  trigger: { messageId: string; chatId: string };
  force?: boolean;
  hasActiveRun: boolean;
};

export type FeishuMessageHandlerHooks = {
  restart?: (request: RestartRequest) => Promise<{ ok: boolean; error?: string }>;
  /** 定时任务服务：/sched 命令交给它处理（卡片面板、新建、一句话建任务） */
  schedule?: FeishuScheduleService;
};

export class FeishuMessageHandler {
  private readonly seen = new Set<string>();
  private readonly recentContent = new Map<string, number>();
  /** 每个会话最近一次送进模型的正文，用于「同一句话重发」拦截 */
  private readonly recentPrompts = new Map<string, { text: string; at: number }>();
  private readonly conversations: ConversationRuntime;
  private readonly getTransport: () => FeishuTransport | undefined;
  private readonly bridgeStore?: FeishuBridgeStore;
  private readonly hooks: FeishuMessageHandlerHooks;

  constructor(
    conversations: ConversationRuntime,
    getTransport: () => FeishuTransport | undefined,
    bridgeStore?: FeishuBridgeStore,
    hooks?: FeishuMessageHandlerHooks,
  ) {
    this.conversations = conversations;
    this.getTransport = getTransport;
    this.bridgeStore = bridgeStore;
    this.hooks = hooks ?? {};
  }

  reset() {
    this.seen.clear();
    this.recentContent.clear();
    this.recentPrompts.clear();
  }

  async handle(msg: FeishuMessage) {
    const transport = this.getTransport();
    if (!transport) return;

    /**
     * 本轮结局，finally 里据此把「收到消息」时贴的表情收尾：
     * done → DONE，failed → CRY，ignored（去重命中 / 空消息）→ 直接摘掉。
     */
    let outcome: "done" | "failed" | "ignored" = "ignored";
    /** 本地包装 markFeishuMessage：顺手记下结局，避免每个出口各写一遍 */
    const mark = async (status: "replied" | "ignored" | "failed", error?: string) => {
      if (status === "replied") outcome = "done";
      else if (status === "failed") outcome = "failed";
      await markFeishuMessage(msg.messageId, status, error);
    };

    try {
      if (this.seen.has(msg.messageId)) return;
      if (!(await claimFeishuMessage(msg.messageId))) return;
      this.seen.add(msg.messageId);
      if (this.seen.size > 2000) this.seen.clear();

      const cfg = loadConfig();
      const parsed = parseMessageInput(msg, transport.getBotOpenId(), {
        parseInteractiveCards: cfg?.parseInteractiveCards !== false,
      });
      let text = parsed.text || "";
      const key = conversationKey(msg);
      this.bridgeStore?.bindConversation(key, msg);

      // 展开引用/回复的父消息（告警卡片场景）
      let quoted: { msgType: string; text: string } | null = null;
      if (cfg?.includeQuotedMessage !== false && (msg.parentId || msg.rootId)) {
        const q = await transport.getQuotedContext(
          msg,
          transport.getBotOpenId(),
          cfg?.quotedMessageMaxChars ?? 8000,
        );
        if (q?.text) {
          quoted = { msgType: q.msgType, text: q.text };
          for (const a of q.attachments || []) parsed.attachments.push(a);
        }
      }

      debugLog("feishu.handler.parsed", {
        messageId: msg.messageId,
        key,
        chatMode: msg.chatMode,
        threadId: msg.threadId || msg.rootId || msg.parentId,
        textLength: text.length,
        source: parsed.source,
        quoted: Boolean(quoted),
        attachments: parsed.attachments.map((item) => ({
          kind: item.kind,
          fileKey: item.fileKey,
          fileName: item.fileName,
        })),
      });

      if (!parsed.attachments.length) {
        if (!text && !quoted) {
          await mark("ignored");
          return;
        }
        if (text) {
          const handled = await this.handleCommand(msg, key, text);
          if (handled) {
            await mark("replied");
            return;
          }
        }
      }

      // 「重发 / /again」是显式要求重跑：剥掉前缀后照常开新一轮
      const withoutMarker = stripRerunMarker(text);
      const forceRerun = withoutMarker !== text;
      if (forceRerun) text = withoutMarker;

      if (!forceRerun && this.isDuplicateContent(msg, key, text, parsed.attachments)) {
        await mark("ignored");
        return;
      }

      // 自然语言下单（2026-12-02）：「建任务到 1.3.6 任务集并拉群」这类整句不交给 LLM 猜，
      // 直接把池 / 任务集 / 版本预填进卡片让人确认。没命中就照旧走下面的大模型流程。
      if (!forceRerun && !parsed.attachments.length) {
        const intentHandled = await this.handlePoolIntent(msg, key, text);
        if (intentHandled) {
          await mark("replied");
          return;
        }
      }

      if (!forceRerun && (await this.guardNearDuplicate(msg, key, text))) {
        await mark("replied");
        return;
      }

      const model = await this.conversations.getSelectedModel(key);
      const modelSupportsImage = Boolean(model?.supportsImage);
      debugLog("feishu.handler.model", {
        messageId: msg.messageId,
        key,
        model: model ? `${model.provider}/${model.id}` : undefined,
        modelSupportsImage,
      });

      const processed = await processAttachments(msg, parsed.attachments, modelSupportsImage, transport);
      const { imageInputs, fileSections, downloadErrors, skippedImageCount } = processed;

      if (skippedImageCount > 0 && imageInputs.length === 0 && !fileSections.length && !text.trim()) {
        await transport.replyText(
          msg.messageId,
          "当前模型不支持图片解析。请先发送 /model 并切换到支持图片的模型后，再重发图片。",
        );
        await mark("replied");
        return;
      }

      if (downloadErrors.length && !imageInputs.length && !fileSections.length && !text.trim()) {
        await transport.replyText(msg.messageId, `没有可处理的内容：${downloadErrors.join("；")}`);
        await mark("replied");
        return;
      }

      // 提出人姓名（可选增强）：查不到（缺 contact 字段权限 / 超时 / 网络）就降级回 open_id，
      // 绝不阻塞消息处理，也不抛错（见 user-name.ts 的口径）。
      const senderName = await resolveUserName(msg.senderOpenId, cfg);
      const basePrompt = buildPrompt(msg, text, fileSections, imageInputs, skippedImageCount, modelSupportsImage, downloadErrors, senderName);
      const prompt = buildPromptWithQuote(basePrompt, quoted);
      // 单卡：全程 header；流式参数来自 config/env
      const useStreaming = cfg?.streamingReply !== false;
      // 发到哪里由 resolveCardTarget 统一决定：普通会话平铺，话题群才 reply
      const route = this.bridgeStore?.getRoute(key) ?? {
        chatId: msg.chatId,
        chatType: msg.chatType,
        lastMessageId: msg.messageId,
        threadMessageId: msg.threadId || msg.rootId || msg.parentId,
      };
      const card = new ReplyCard(key, resolveCardTarget(route), transport, {
        enabled: useStreaming,
        printFrequencyMs: cfg?.streamPrintFrequencyMs,
        printStep: cfg?.streamPrintStep,
        pushIntervalMs: cfg?.streamPushIntervalMs,
      });
      await card.start();

      await this.conversations.promptWithImages(
        key,
        prompt,
        imageInputs,
        async (reply) => {
          await card.completeWithAnswer(reply || "（无内容）");
        },
        card,
        useStreaming ? (delta) => card.append(delta) : undefined,
      );
      await mark("replied");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      debugLog("feishu.handler.error", { messageId: msg.messageId, error: message });
      await mark("failed", message);
      await this.getTransport()?.replyText(msg.messageId, `Pi error: ${message}`);
    } finally {
      // 任何出口都要收尾，否则「收到」表情会一直贴在消息上
      await transport.settleReaction(msg.messageId, outcome);
    }
  }

  /**
   * 自然语言建任务：命中「动作词 + 池/任务集/版本」的句子就发预填卡片。
   * 返回 true 表示已处理（调用方不再把这句交给 LLM）。
   * 没有需求池、解析不命中、发卡失败，一律返回 false 让原流程继续，绝不吞消息。
   */
  private async handlePoolIntent(msg: FeishuMessage, key: string, text: string): Promise<boolean> {
    const intent = parsePoolIntent(text);
    if (!intent) return false;
    const transport = this.getTransport();
    if (!transport) return false;
    const { cwd } = this.conversations.getStatus(key);
    const root = poolRootOf(cwd);
    if (!root) return false;
    try {
      const card = buildPoolIntentCard(intent, {
        collections: readCollections(root).map((item) => ({ name: item.name, pool: item.pool })),
        versions: openVersionNames(root),
        sessionKind: msg.chatType === "p2p" ? "p2p" : "group",
        cwd,
      });
      await transport.createCard(msg.chatId, card);
      debugLog("feishu.pool.nl_intent", {
        messageId: msg.messageId,
        pool: intent.pool,
        collection: intent.collection,
        version: intent.version,
        wantGroup: intent.wantGroup,
        chatType: msg.chatType,
      });
      return true;
    } catch (err) {
      // 发卡失败不能把整条消息吞掉：留痕后交回原流程
      debugLog("feishu.pool.nl_intent_failed", {
        messageId: msg.messageId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  private async handleCommand(msg: FeishuMessage, key: string, text: string) {
    const command = parseBotCommand(text);
    if (!command) return false;

    const transport = this.getTransport();
    if (!transport) return true;

    if (command.name === "new") {
      await this.conversations.newConversation(key, async (reply) => {
        await transport.replyText(msg.messageId, reply);
      });
      return true;
    }

    if (command.name === "model") {
      const models = await this.conversations.getAvailableModels();
      if (!models.length) {
        await transport.replyText(msg.messageId, "当前没有可用模型。请先在 Pi 里完成模型登录或 API Key 配置。");
        return true;
      }
      const currentModel = await this.conversations.getSelectedModel(key);
      await transport.replyCard(msg.messageId, buildModelCard(key, models, currentModel));
      return true;
    }

    if (command.name === "thinking") {
      const [currentModel, thinking] = await Promise.all([
        this.conversations.getSelectedModel(key),
        this.conversations.getThinkingStatus(key),
      ]);
      await transport.replyCard(msg.messageId, buildThinkingCard(key, currentModel, thinking));
      return true;
    }

    if (command.name === "resume") {
      const page = await this.conversations.listResumeSessions(key, "current", 0);
      await transport.replyCard(msg.messageId, buildResumeCard(page));
      return true;
    }

    if (command.name === "stop") {
      await this.conversations.stopConversation(key, async (reply) => {
        await transport.replyText(msg.messageId, reply);
      });
      return true;
    }

    if (command.name === "workspace") {
      await this.conversations.switchWorkspace(key, command.path, async (reply) => {
        await transport.replyText(msg.messageId, reply);
      });
      return true;
    }

    if (command.name === "status") {
      const st = this.conversations.getStatus(key);
      const ctx = await this.conversations.getContextStatus(key);
      const model = await this.conversations.getActualModel(key);
      const thinking = await this.conversations.getThinkingStatus(key);
      const formatTokens = (n: number) => {
        if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
        if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
        return `${n}`;
      };
      const ctxLine = ctx && ctx.tokens !== null && ctx.contextWindow
        ? `${(ctx.percent ?? 0).toFixed(1)}% / ${formatTokens(ctx.contextWindow)} (↑${formatTokens(ctx.tokens ?? 0)} tokens)`
        : "暂无数据（发送一条消息后才会显示）";
      const stateLine = st.hasActiveRun
        ? (st.activeStopped ? "⏹ 已停止" : "🟢 正在生成回复")
        : "⚪ 空闲";
      await transport.replyText(
        msg.messageId,
        [
          "📊 当前状态",
          "",
          `状态: ${stateLine}`,
          `目录: ${st.cwd}`,
          `模型: ${model}`,
          `thinking: ${thinking.available ? thinking.currentLevel || "(unknown)" : "(unavailable)"}`,
          `上下文: ${ctxLine}`,
        ].join("\n"),
      );
      return true;
    }

    if (command.name === "requirement-list") {
      // 需求池只在私聊可查：群聊里回清单会给全群刷屏，且清单里可能含未公开需求
      if (msg.chatType !== "p2p") {
        await transport.replyText(msg.messageId, "该命令仅在私聊可用。");
        return true;
      }
      // 需求池挂在会话当前工作区下，cwd 与 /status 同源
      const { cwd } = this.conversations.getStatus(key);
      await transport.replyText(msg.messageId, buildRequirementListReply(cwd, command.query));
      return true;
    }

    if (command.name === "stage-owners") {
      const { cwd } = this.conversations.getStatus(key);
      const current = readStageOwners(cwd);

      if (command.command.kind === "list") {
        await transport.replyText(msg.messageId, formatStageOwners(current));
        return true;
      }

      if (command.command.kind === "clear") {
        const next: StageOwners = { ...current };
        delete next[command.command.stage];
        const written = writeStageOwners(cwd, next);
        await transport.replyText(
          msg.messageId,
          written.ok
            ? `已解绑「${command.command.stage}」的固定 @ 人，这个阶段不再自动 @。`
            : written.error || "写配置失败。",
        );
        return true;
      }

      // bind：优先用消息里 @ 出来的人（open_id 最准），没 @ 就用文本姓名去可见范围里找
      const mentioned = extractMentions(msg.mentions);
      let openIds: string[] = [];
      let names: string[] = [];
      const onlyOne = command.command.rawNames.length === 1 ? command.command.rawNames[0] : "";
      if (mentioned.length > 0) {
        openIds = mentioned.map((m) => m.openId);
        names = mentioned.map((m, i) => m.name || mentioned[i]?.openId || m.openId);
      } else if (onlyOne === "所有人" || onlyOne === "all") {
        openIds = ["all"];
        names = [];
      } else {
        const directory = await resolveMemberDirectory(transport);
        const problems: string[] = [];
        for (const raw of command.command.rawNames) {
          const matched = findMemberByName(directory, raw);
          if (matched.entry) {
            if (!openIds.includes(matched.entry.openId)) {
              openIds.push(matched.entry.openId);
              names.push(matched.entry.name);
            }
          } else if (matched.candidates.length > 0) {
            problems.push(`「${raw}」重名或近似：${matched.candidates.join("、")}，请写全名或直接 @`);
          } else {
            problems.push(`可见范围里没找到「${raw}」`);
          }
        }
        if (openIds.length === 0) {
          await transport.replyText(
            msg.messageId,
            `${problems.join("\n")}\n提示：直接 @ 人最准，例如 /stage-owners ${command.command.stage} @张三`,
          );
          return true;
        }
      }

      const next: StageOwners = {
        ...current,
        [command.command.stage]: { openIds: Array.from(new Set(openIds)), names },
      };
      const written = writeStageOwners(cwd, next);
      if (!written.ok) {
        await transport.replyText(msg.messageId, written.error || "写配置失败。");
        return true;
      }
      debugLog("feishu.stage_owners.bound", {
        stage: command.command.stage,
        count: openIds.length,
        viaMention: mentioned.length > 0,
      });
      await transport.replyText(
        msg.messageId,
        `已绑定「${command.command.stage}」→ ${openIds.includes("all") ? "@所有人" : names.join("、") || "（未命名）"}。\n` +
          `以后任何任务流转到这个阶段，播报都会自动 @ 他们，不用再逐个任务指派。`,
      );
      return true;
    }

    if (command.name === "requirement-pool") {
      // 2026-12-01 起群内也响应（用户在群里讨论任务时要能直接看池/推进）。
      // 安全边界：群内推进只拉「操作人 + 需求提出人」，不要拉全员把群炸了；
      // 要拉全部可见员工必须在私聊里执行。
      const inGroup = msg.chatType !== "p2p";
      const { cwd } = this.conversations.getStatus(key);
      const requesterName = await resolveUserName(msg.senderOpenId, loadConfig());

      // /pool-sync：拉 feedback 多维表格入版本池（需要 bitable 读权限）
      if (command.command.kind === "sync") {
        const root = poolRootOf(cwd);
        if (!root) {
          await transport.replyText(msg.messageId, "当前工作区下没有 知识库/需求池，无法入池。");
          return true;
        }
        await transport.replyText(msg.messageId, await syncFeedbackToPool(transport, cwd, root));
        return true;
      }

      // 缺参数的池子命令：发参数表单卡片（下拉数据现读盘，卡片只负责收集参数）
      if (command.command.kind === "form") {
        const root = poolRootOf(cwd);
        if (!root) {
          await transport.replyText(msg.messageId, "当前工作区下没有 知识库/需求池，无法打开参数面板。");
          return true;
        }
        const card = buildArgFormCard(
          command.command.form,
          {
            planning: readPoolTasks(root),
            promoted: promotedTaskList(root).map((task) => ({ id: task.id, name: task.name, stage: basename(dirname(task.dir)) })),
            collections: readCollections(root).map((item) => ({ name: item.name, pool: item.pool })),
            versions: readVersions(root).map((item) => ({ name: item.name, state: item.state })),
          },
          // 卡片回调在 daemon 里跑，必须带上工作区根，否则会去另一个工作区找需求池
          { cwd },
        );
        if (!card) {
          await transport.replyText(msg.messageId, "现在没有可选项（比如还没有任务集或版本），先建一个再用。");
          return true;
        }
        await transport.createCard(msg.chatId, card);
        return true;
      }

      // /pool-add（不带参数）：把会话里存的草稿发成卡片，让用户选池选集再落库
      if (command.command.kind === "draft-card") {
        const draft = readPoolDraft(cwd);
        if (!draft) {
          await transport.replyText(
            msg.messageId,
            "还没有需求草稿。先在会话里把需求聊成形，我存好草稿后再发 /pool-add。",
          );
          return true;
        }
        await transport.createCard(msg.chatId, buildDraftIntakeCard(draft, isDraftStale(draft), draft.createdAt));
        return true;
      }

      // /pool：发按钮面板。统计现算，卡片本身不读盘
      if (command.command.kind === "panel") {
        const root = poolRootOf(cwd);
        if (!root) {
          await transport.replyText(msg.messageId, "当前工作区下没有 知识库/需求池，无法打开任务池面板。");
          return true;
        }
        const tasks = readPoolTasks(root);
        const collections = readCollections(root);
        const card = buildPoolPanelCard({
          tempCount: tasks.filter((t) => t.pool === "临时池").length,
          versionCount: tasks.filter((t) => t.pool === "版本池").length,
          collectionCount: collections.length,
          looseCount: tasks.filter((t) => !t.collection).length,
          // 新建任务时可下拉选任务集（可不选）
          collections: collections.map((c) => ({ name: c.name, pool: c.pool })),
          // 带工作区根：面板上的「版本与发版审查」按钮回调时要用它定位需求池
        }, { cwd });
        await transport.createCard(msg.chatId, card);
        return true;
      }

      // 不带参数 /pool-push：发勾选卡片（勾选只能靠卡片控件）
      if (command.command.kind === "card") {
        const root = poolRootOf(cwd);
        const tasks = root ? readPoolTasks(root) : [];
        const card = buildPoolPushCard(tasks, openVersionNames(root));
        if (!card) {
          await transport.replyText(
            msg.messageId,
            "规划中没有可推进的任务。先用 /pool-new <描述> 建一条。",
          );
          return true;
        }
        await transport.createCard(msg.chatId, card);
        return true;
      }

      // /pool-undo：撤销要顺带照顾群（头像回退 + 群里说一声），所以单独走一条异步路径
      if (command.command.kind === "undo") {
        await transport.replyText(msg.messageId, await undoTaskWithNotice(transport, cwd, command.command.ref));
        return true;
      }

      // /version-close、/version-complete：要先判定「版本内需求全部已发生产」、关完还要播报到运营群，
      // 都需要 transport 且是异步的，所以和 /pool-undo 一样单独走一条路径（同步版只回操作提示）
      if (
        command.command.kind === "version-close" ||
        command.command.kind === "version-complete"
      ) {
        const text = await completeVersionWithNotice({
          transport,
          cwd,
          version: command.command.version,
          operatorOpenId: msg.senderOpenId,
          operatorName: requesterName,
          force: command.command.kind === "version-complete" ? command.command.force : false,
          forceReason:
            command.command.kind === "version-complete" && command.command.force
              ? "对话里带 --force 关闭空版本"
              : undefined,
        });
        await transport.replyText(msg.messageId, text);
        return true;
      }

      // 建群只看**这次真推进了谁**：命令里的 ids 可能混着「早已推进、只是补版本号」的需求，
      // 把它们也拿去建群会重发播报、把群头像退回分析中（2026-12-02 评审必改 1）
      let promoteResult: { promoted: string[]; assigned: string[] } = { promoted: [], assigned: [] };
      const text = runPoolCommand(cwd, command.command, requesterName, msg.senderOpenId, (r) => {
        promoteResult = r;
      });
      await transport.replyText(msg.messageId, text);

      // 推进成功后自动建群并 @所有人 说明背景（失败只补一条提示，不改变推进结果）
      if (command.command.kind === "push" && promoteResult.promoted.length > 0) {
        const groupLines = await provisionGroupsFor(
          transport,
          cwd,
          promoteResult.promoted,
          command.command.version,
          [msg.senderOpenId],
          { includeEveryone: !inGroup },
        );
        if (groupLines.length > 0) {
          const note = inGroup
            ? "（群内发起：只拉了你和需求提出人；要拉全部可见员工请在私聊执行 /pool-push）"
            : "";
          await transport.replyText(msg.messageId, [...groupLines, note].filter(Boolean).join("\n"));
        }
      }
      return true;
    }

    if (command.name === "delivery") {
      // 该配置是全局的（runtime-overrides.json），群聊里改会连带影响所有人，所以限私聊
      if (msg.chatType !== "p2p") {
        await transport.replyText(
          msg.messageId,
          "为避免群聊成员改到所有人的消息处理方式，/delivery 仅支持在与机器人的私聊中使用。",
        );
        return true;
      }
      await transport.replyCard(msg.messageId, buildDeliveryCard(loadConfig()?.messageDelivery));
      return true;
    }

    if (command.name === "restart") {
      // 重启会把当前连接掐断、所有会话的卡片收尾，群聊里手滑一次就影响全员
      if (msg.chatType !== "p2p") {
        await transport.replyText(
          msg.messageId,
          "为避免群聊成员重启服务影响所有人，/restart 仅支持在与机器人的私聊中使用。",
        );
        return true;
      }
      const restart = this.hooks.restart;
      if (!restart) {
        await transport.replyText(msg.messageId, "当前运行方式不支持在聊天里重启。请在 Pi 终端执行 `/feishu restart`。");
        return true;
      }
      const status = this.conversations.getStatus(key);
      if (status.hasActiveRun && command.force) {
        await this.conversations.stopConversation(key, async (reply) => {
          await transport.replyText(msg.messageId, reply);
        });
      }
      const result = await restart({
        trigger: { messageId: msg.messageId, chatId: msg.chatId },
        force: command.force,
        hasActiveRun: status.hasActiveRun && !command.force,
      });
      if (!result.ok) {
        await transport.replyText(msg.messageId, `❌ 无法重启：${result.error || "未知原因"}`);
      }
      return true;
    }

    if (command.name === "sched") {
      const schedule = this.hooks.schedule;
      if (!schedule) {
        await transport.replyText(msg.messageId, "定时任务未启用（当前运行方式没有挂载调度器）。");
        return true;
      }
      await schedule.handleCommand(msg, command.args);
      return true;
    }

    if (command.name === "commands") {
      await transport.replyText(msg.messageId, `可用命令：\n${getCommandList()}`);
      return true;
    }

    if (command.name === "config") {
      if (msg.chatType !== "p2p") {
        await transport.replyText(
          msg.messageId,
          "为避免群聊成员意外修改机器人配置，/config 仅支持在与机器人的私聊中使用。",
        );
        return true;
      }
      if (command.clearTarget) {
        const cleared = clearRuntimeOverrides(command.clearTarget);
        if (cleared.ok === false) {
          await transport.replyText(msg.messageId, `❌ ${cleared.error}`);
          return true;
        }
        const cfg = loadConfig();
        await transport.replyText(
          msg.messageId,
          [
            command.clearTarget === "all" ? "已清除全部 runtime overrides" : `已清除 override: ${command.clearTarget}`,
            "",
            cfg ? formatRuntimeConfig(cfg, getRuntimeOverrides()) : "配置不可用",
          ].join("\n"),
        );
        return true;
      }
      if (command.key) {
        if (command.value === undefined || command.value === "") {
          await transport.replyText(
            msg.messageId,
            `用法: /config ${command.key} <value>\n或: /config clear ${command.key}`,
          );
          return true;
        }
        const set = setRuntimeConfig(command.key, command.value);
        if (set.ok === false) {
          await transport.replyText(msg.messageId, `❌ ${set.error}`);
          return true;
        }
        const cfg = loadConfig();
        await transport.replyText(
          msg.messageId,
          [
            `✅ 已更新 ${set.key} = ${Array.isArray(set.value) ? set.value.join(", ") : String(set.value)}`,
            "已热更新并落盘（runtime-overrides.json）",
            "",
            cfg ? formatRuntimeConfig(cfg, getRuntimeOverrides()) : "",
          ].filter(Boolean).join("\n"),
        );
        return true;
      }
      const cfg = loadConfig();
      await transport.replyText(
        msg.messageId,
        cfg ? formatRuntimeConfig(cfg, getRuntimeOverrides()) : "配置不可用（缺少 FEISHU_APP_ID/SECRET）",
      );
      return true;
    }

    return false;
  }

  private isDuplicateContent(msg: FeishuMessage, key: string, text: string, attachments: Array<{ kind: string; fileKey: string; fileName?: string }>) {
    const now = Date.now();
    const attachmentKey = attachments.map((a) => `${a.kind}:${a.fileKey}:${a.fileName || ""}`).join("|");
    const contentKey = [key, msg.senderOpenId, normalizeForDedupe(text), attachmentKey].join("\u0000");
    const previousContentAt = this.recentContent.get(contentKey);
    if (previousContentAt && now - previousContentAt <= CONTENT_DEDUPE_TTL_MS) return true;
    this.recentContent.set(contentKey, now);
    if (this.recentContent.size > 2000) pruneRecentMap(this.recentContent, now, CONTENT_DEDUPE_TTL_MS);
    return false;
  }

  /**
   * 近重复消息拦截（同一会话、同一人、10 分钟内、内容高度相似）。
   *
   * 为什么要拦：用户把同一句话改个错别字重发，会再开一轮，模型把同一个选择题
   * 又问一遍，看起来像「重复回复」。拦下时会告诉他怎么显式重跑（「重发」前缀）。
   * 返回 true = 已拦下（调用方结束本轮）。
   */
  private async guardNearDuplicate(msg: FeishuMessage, key: string, text: string): Promise<boolean> {
    const probe = normalizeForDedupe(text);
    const memoryKey = `${key}\u0000${msg.senderOpenId}`;
    const now = Date.now();
    const previous = this.recentPrompts.get(memoryKey);

    // 短消息不参与判断，但仍然记下来（后续长消息可以拿来比）
    if (probe.replace(/\s+/g, "").length >= NEAR_DUPLICATE_MIN_CHARS) {
      this.recentPrompts.set(memoryKey, { text: probe, at: now });
      if (this.recentPrompts.size > 2000) {
        for (const [entryKey, entry] of this.recentPrompts) {
          if (now - entry.at > NEAR_DUPLICATE_TTL_MS) this.recentPrompts.delete(entryKey);
        }
      }
    }

    if (!previous || now - previous.at > NEAR_DUPLICATE_TTL_MS) return false;
    const score = textSimilarity(previous.text, probe);
    if (score < NEAR_DUPLICATE_THRESHOLD) return false;

    const seconds = Math.round((now - previous.at) / 1000);
    debugLog("feishu.handler.near_duplicate", {
      messageId: msg.messageId,
      key,
      score: Number(score.toFixed(3)),
      secondsAgo: seconds,
    });
    await this.getTransport()?.replyText(
      msg.messageId,
      `这条和 ${seconds} 秒前那条几乎一样（相似度 ${Math.round(score * 100)}%），我就不重开一轮了。\n`
        + `确实要我再跑一遍，就在开头加「重发」，例如：重发 ${text.slice(0, 40)}`,
    );
    return true;
  }

}

export function buildPrompt(
  msg: FeishuMessage,
  text: string,
  fileSections: string[],
  imageInputs: FeishuImageInput[],
  skippedImageCount: number,
  modelSupportsImage: boolean,
  downloadErrors: string[],
  senderName?: string,
) {
  const contentParts: string[] = [];
  if (text.trim()) contentParts.push(text.trim());
  if (fileSections.length) contentParts.push(fileSections.join("\n\n"));
  if (!contentParts.length && imageInputs.length) {
    contentParts.push("请根据图片内容进行分析。");
  }

  if (skippedImageCount > 0 && !modelSupportsImage) {
    contentParts.push("[提示：当前模型不支持图片，本次仅处理文本/文件内容。]");
  }

  if (downloadErrors.length) {
    contentParts.push(`[部分附件未处理：${downloadErrors.join("；")}]`);
  }

  const promptBody = contentParts.join("\n\n").trim();
  // 首行固定标记（谁提的）：**必须放在正文之前**，且只在此处注入 ——
  // 不要塞进 buildPromptWithQuote 的引用块（那会把引用者的身份当成提出人）。
  const marked = [buildRequesterMarker(msg.senderOpenId, msg.chatType, senderName), promptBody]
    .filter(Boolean)
    .join("\n");
  const label = conversationLabel(msg);
  return label ? `${label} ${marked}` : marked;
}

/**
 * 推进到版本后为每条需求建群并 @所有人。
 *
 * 只对「推进成功、现在能在分析中找到」的需求建群；某个群建失败不阻断其它群，
 * 逐条结果回给用户，避免静默失败。
 */
export async function provisionGroupsFor(
  transport: FeishuTransport,
  cwd: string,
  ids: string[],
  version: string,
  memberOpenIds: string[] = [],
  options: { includeEveryone?: boolean } = {},
): Promise<string[]> {
  const includeEveryone = options.includeEveryone !== false;
  const root = poolRootOf(cwd);
  if (!root) return [];
  const lines: string[] = [];
  for (const id of ids) {
    const brief = findNeedBrief(root, id);
    if (!brief) continue;
    const groupName = buildGroupName(version, { id: brief.id, name: brief.name });
    // 群成员 = 能用 KK 的全部员工 + 推送人 + 阶段责任人 + 需求提出人
    // （只建不加人的群等于白建，用户根本看不到）
    const owners = readOwners(brief.dir);
    const ownerOpenIds = [owners.productOpenId, owners.devOpenId, owners.testerOpenId].filter(Boolean) as string[];
    const visible = includeEveryone ? await resolveVisibleMembers(transport) : [];
    const members = Array.from(
      new Set([...visible, ...memberOpenIds, ...ownerOpenIds, brief.requester ?? ""].filter(Boolean)),
    );

    // 已经有群（撤销后重新推进会走到这里）→ 复用原群，别再建一个：
    // 否则旧群成孤儿、消息分流，同一需求两个群谁也说不清哪个是准的。
    if (brief.groupChatId) {
      const chatId = brief.groupChatId;
      const renamed = await renameGroup(transport, chatId, groupName);
      const added = await addGroupMembers(transport, chatId, members);
      if (await applyGroupStageAvatar(transport, chatId, "分析中", avatarCachePath(process.cwd()))) {
        setNeedAvatarStage(brief.dir, "分析中");
      }
      const resent = await sendGroupAnnouncement(
        transport,
        chatId,
        buildAnnouncementText({ id: brief.id, name: brief.name, desc: brief.desc.slice(0, 1200) }),
      );
      if (resent.ok) setNeedAnnouncedStage(brief.dir, "分析中");
      const notes = [`已复用原群「${groupName}」并 @所有人（需求 ${id}，版本 ${version}）`];
      if (!renamed.ok) notes.push(renamed.error ?? "群改名失败");
      if (!added.ok) notes.push(added.error ?? "群补人失败");
      if (!resent.ok) notes.push(`群内消息发送失败：${resent.error}`);
      lines.push(notes.join("；"));
      debugLog("feishu.pool.group_reused", { id, chatId, renamed: renamed.ok, noticeOk: resent.ok });
      continue;
    }

    const created = await createRequirementGroup(transport, { name: groupName, memberOpenIds: members });
    if (!created.ok) {
      // 把失败原因写进 manifest，事后不用翻日志也能查（键 group_error）
      setNeedGroupError(brief.dir, created.error);
      lines.push(`✗ ${id} ${created.error}`);
      continue;
    }
    setNeedGroupChat(brief.dir, created.chatId);
    // 新群立刻挂「分析中」头像，不用等 5 分钟那一轮同步
    if (await applyGroupStageAvatar(transport, created.chatId, "分析中", avatarCachePath(process.cwd()))) {
      setNeedAvatarStage(brief.dir, "分析中");
    }
    const sent = await sendGroupAnnouncement(
      transport,
      created.chatId,
      buildAnnouncementText({ id: brief.id, name: brief.name, desc: brief.desc.slice(0, 1200) }),
    );
    if (sent.ok) setNeedAnnouncedStage(brief.dir, "分析中");
    lines.push(
      sent.ok
        ? `已建群「${groupName}」并 @所有人（需求 ${id}，版本 ${version}）`
        : `已建群「${groupName}」，但群内消息发送失败：${sent.error}`,
    );
    debugLog("feishu.pool.group_created", { id, chatId: created.chatId, ok: sent.ok });
  }
  return lines;
}
