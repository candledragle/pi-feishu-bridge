/**
 * 发版审查执行器：为「版本 × 审查口径」建群 → 群里跑一遍对应提示词 → @所有人 发结论。
 *
 * 四条硬约束（02-设计-4.md §2.5）：
 * - **逐套串行**：七套并发会把同一个工作区的会话挤爆（一条会话同时只跑一轮），而且失败时说不清是谁挂了；
 * - **单套 20 分钟超时**：不设超时，一套卡死会让后面六套永远不开始，用户还以为「在跑」；
 * - **跑不出结论也要 @所有人**：失败沉默比失败更糟，群里必须看到「这套没跑成，原因是 X」；
 * - **只读**：审查只读知识库与代码，绝不写需求目录。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { debugLog } from "./debug.ts";
import {
  addGroupMembers,
  createRequirementGroup,
  renameGroup,
  resolveVisibleMembers,
  sendGroupAnnouncement,
} from "./group-provision.ts";
import type { ReplyCard } from "./reply-card.ts";
import { ReplyCard as ReplyCardCtor } from "./reply-card.ts";
import {
  buildReviewDoneText,
  buildReviewIntro,
  buildReviewMembers,
  buildReviewPrompt,
  findReviewKind,
  reviewGroupName,
  type ReviewKind,
} from "./release-review.ts";
import { readOwners } from "./requirement-pool.ts";
import { patchReviewGroupState, readReviewGroups } from "./release-review-store.ts";
import { pendingNeeds, versionTasks, type ReleaseTask } from "./release-tasks.ts";
import type { ConversationRuntime } from "./runtime.ts";
import type { FeishuTransport } from "./transport.ts";

/** 一轮审查跑完后的汇总文案（发起回执与最终汇总都用它，口径只写一处） */
export function formatReviewSuiteReply(suite: ReviewSuiteResult): string {
  if (suite.error) return suite.error;
  const lines = [`版本 ${suite.version} 审查已发起（${suite.needs.length} 个待发布需求）：`];
  for (const item of suite.results) {
    lines.push(`${item.ok ? "✅" : "⚠️"} ${item.kindName}${item.ok ? "" : `：${item.error ?? "没跑成"}`}`);
  }
  lines.push("各审查群的结论都已在群里 @所有人 发出。");
  return lines.join("\n");
}

/** 单套审查的最长执行时间（20 分钟）：超时按失败处理并继续下一套 */
export const REVIEW_TIMEOUT_MS = 20 * 60 * 1000;
/** 上一轮 running 超过这么久仍无活动，判定为僵尸（进程被杀/重启），允许开新一轮 */
export const REVIEW_STALE_MS = 15 * 60 * 1000;

/** 池根 → 工作区根（`<cwd>/知识库/需求池` 去掉两层），用于断言会话读的是同一个仓 */
function workspaceOf(poolRoot: string): string | undefined {
  const parts = poolRoot.split(/[\\/]+/).filter(Boolean);
  if (parts.length < 3) return undefined;
  return poolRoot.replace(/[\\/]知识库[\\/]需求池[\\/]?$/, "");
}

/** 建群后把会话绑到群路由所需的最小接口（prod 用 bridge store，单测可省） */
export type ScheduledRouteBinder = {
  bindScheduledRoute(key: string, target: { chatId: string; threadMessageId?: string }): void;
};

export type ReviewRunResult = {
  kind: ReviewKind | string;
  kindName: string;
  ok: boolean;
  chatId?: string;
  round?: number;
  /** 这套为什么没跑成（结论里也有一份，这里给调用方做汇总用） */
  error?: string;
};

export type ReviewSuiteResult = {
  version: string;
  needs: ReleaseTask[];
  results: ReviewRunResult[];
  /** 一套都没跑（例如版本内没有待发布需求）时给用户的整体说明 */
  error?: string;
};

/** 审查会话 key：版本 × 口径 × 轮次，每轮全新会话，避免上一轮上下文污染结论 */
export function reviewSessionKey(version: string, kind: string, round: number): string {
  return `review:${version}:${kind}:${round}`;
}

/**
 * 跑一轮审查。
 *
 * @param input.kinds 用户勾选的口径（顺序即执行顺序）
 * @param input.conversations 不传则只建群、发开场白，不跑模型（单测与「桥接没连上 pi」时的降级）
 */
export async function runVersionReview(input: {
  transport: FeishuTransport;
  poolRoot: string;
  version: string;
  kinds: string[];
  conversations?: ConversationRuntime;
  bridgeStore?: ScheduledRouteBinder;
  memberOpenIds?: string[];
  timeoutMs?: number;
  now?: () => Date;
  /** 关掉卡片（单测用）：默认每套在群里开一张流式卡片 */
  useCard?: boolean;
}): Promise<ReviewSuiteResult> {
  const now = input.now ?? (() => new Date());
  const result = versionTasks(input.poolRoot, input.version);
  const needs = pendingNeeds(result);
  if (needs.length === 0) {
    return {
      version: input.version,
      needs,
      results: [],
      error: `版本 ${input.version} 没有「待发布」的需求，无需审查。`,
    };
  }

  // 成员算一次复用：七套群拉的是同一批人，逐套去查通讯录会白打七次接口
  const visible = await resolveVisibleMembers(input.transport);
  const requesterIds = needs.map((task) => readRequester(task.dir)).filter(Boolean);
  // 阶段责任人（产品/开发/测试）也要进群：R4 要求「与需求群同一套人」，缺了他们审查结论没人认领
  const ownerIds = needs
    .flatMap((task) => {
      const owners = readOwners(task.dir);
      return [owners.productOpenId, owners.devOpenId, owners.testerOpenId];
    })
    .filter((id): id is string => Boolean(id));
  // 超过上限时少拉人而不是建群失败：开场白里写清楚「有几人没拉进来」
  const { members: memberList, truncated } = buildReviewMembers({
    visible,
    requesters: requesterIds,
    owners: ownerIds,
    memberOpenIds: input.memberOpenIds,
  });

  const results: ReviewRunResult[] = [];
  const store = readReviewGroups(input.poolRoot);
  for (const rawKind of input.kinds) {
    const def = findReviewKind(rawKind);
    if (!def) continue;
    const kindName = def.name;
    const prev = store[input.version]?.[def.kind];
    const round = (prev?.rounds ?? 0) + 1;
    // 僵尸判定：上一轮 running 但早就没动静（进程重启/被杀），不判僵尸会永远卡在「正在跑」
    if (prev?.status === "running" && prev.started_at) {
      const age = now().getTime() - new Date(prev.started_at).getTime();
      if (age < REVIEW_STALE_MS) {
        results.push({
          kind: def.kind,
          kindName,
          ok: false,
          chatId: prev.chat_id,
          round: prev.rounds,
          error: `上一轮还在跑（开始于 ${prev.started_at}），等它结束或 15 分钟后再试。`,
        });
        continue;
      }
      debugLog("feishu.release.review_stale", { version: input.version, kind: def.kind, age });
    }

    let chatId = prev?.chat_id;
    if (chatId) {
      // 复用原群：群名要对齐当前口径名（人为改过名也能纠回来），成员按当前名单补齐
      const renamed = await renameGroup(input.transport, chatId, reviewGroupName(input.version, def));
      const added = memberList.length > 0
        ? await addGroupMembers(input.transport, chatId, memberList)
        : { ok: true as const };
      if (!renamed.ok || !added.ok) {
        // 名字或成员没对齐就不能往里跑：结论会发进一个「名字对不上、该看的人不在」的群。
        // 按设计 §2.3 清掉 chat_id，本轮重建一个新群；旧群留着不删，原因写进 last_error 备查。
        const reason = [renamed.ok ? "" : `改名失败 ${renamed.error ?? ""}`.trim(), added.ok ? "" : `补人失败 ${added.error ?? ""}`.trim()]
          .filter(Boolean)
          .join("；");
        debugLog("feishu.release.review_rebuild_group", { version: input.version, kind: def.kind, chatId, reason });
        patchReviewGroupState(input.poolRoot, input.version, def.kind, {
          chat_id: undefined,
          status: "failed",
          last_run_at: now().toISOString(),
          last_error: `原群 ${chatId} 未对齐（${reason}），本轮改为新建群`,
        });
        chatId = undefined;
      }
    }
    if (!chatId) {
      const created = await createRequirementGroup(input.transport, {
        name: reviewGroupName(input.version, def),
        memberOpenIds: memberList,
      });
      if (!created.ok || !created.chatId) {
        const error = created.error ?? "建群失败";
        patchReviewGroupState(input.poolRoot, input.version, def.kind, {
          rounds: prev?.rounds ?? 0,
          status: "failed",
          last_run_at: now().toISOString(),
          last_error: error,
        });
        results.push({ kind: def.kind, kindName, ok: false, error });
        continue;
      }
      chatId = created.chatId;
    }

    patchReviewGroupState(input.poolRoot, input.version, def.kind, {
      chat_id: chatId,
      rounds: round,
      status: "running",
      started_at: now().toISOString(),
      last_error: undefined,
    });

    // 开场白：先把「查什么、查了哪些需求、要什么格式」讲清楚，群里的人不用回来问
    await sendGroupAnnouncement(
      input.transport,
      chatId,
      buildReviewIntro({
        version: input.version,
        kindName,
        needs,
        viaCollection: result.viaCollection.length,
        unassigned: result.unassigned.length,
        memberTruncated: truncated,
      }),
    );

    let answer = "";
    let failure: string | undefined;
    if (!input.conversations) {
      failure = "桥接没有可用的会话运行时，无法执行审查。";
    } else {
      const key = reviewSessionKey(input.version, def.kind, round);
      const timeoutMs = input.timeoutMs ?? REVIEW_TIMEOUT_MS;
      let card: ReplyCard | undefined;
      let timerId: ReturnType<typeof setTimeout> | undefined;
      try {
        // 绑路由失败 = 回复会掉进默认会话（人看不到），宁愿这套直接判失败也不许静默跑
        if (input.bridgeStore) {
          try {
            input.bridgeStore.bindScheduledRoute(key, { chatId });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`审查会话没有绑定到群 ${chatId}：${message}`);
          }
        }
        // 会话实际工作区必须就是本池所在的工作区，否则读的是别的仓的代码/知识库
        const runtime = input.conversations as ConversationRuntime & {
          getWorkspace?: (key: string) => string | undefined;
        };
        const expectedRoot = workspaceOf(input.poolRoot);
        const actualRoot = runtime.getWorkspace?.(key);
        if (expectedRoot && actualRoot && actualRoot !== expectedRoot) {
          await sendGroupAnnouncement(
            input.transport,
            chatId,
            buildReviewDoneText({
              version: input.version,
              kindName,
              ok: false,
              error: `审查会话跑在 ${actualRoot}，不是 ${expectedRoot}，结论不可信，已中止。`,
            }),
          );
          patchReviewGroupState(input.poolRoot, input.version, def.kind, {
            chat_id: chatId,
            rounds: round,
            status: "failed",
            last_run_at: now().toISOString(),
            last_error: `会话工作区不一致：${actualRoot} ≠ ${expectedRoot}`,
          });
          results.push({ kind: def.kind, kindName, ok: false, chatId, round, error: "会话工作区不一致" });
          continue;
        }
        if (input.useCard !== false) {
          card = new ReplyCardCtor(key, { chatId }, input.transport);
          card.setTitle(`🔍 ${def.name} · ${input.version}`);
          await card.start();
        }
        const run = (async () => {
          await input.conversations!.newConversation(key, async () => {});
          await input.conversations!.promptWithImages(
            key,
            buildReviewPrompt({ poolRoot: input.poolRoot, version: input.version, def, needs }),
            [],
            async (reply) => {
              answer = reply || "";
              if (card) await card.completeWithAnswer(answer || "（本轮没有输出）");
            },
            card,
            (delta) => card?.append(delta),
          );
        })();
        // 单套超时：不设超时会让后面几套永远不开始，用户还以为是「在跑」
        const timeout = new Promise<never>((_, reject) => {
          timerId = setTimeout(
            () => reject(new Error(`超过 ${Math.round(timeoutMs / 60000)} 分钟没跑完`)),
            timeoutMs,
          );
        });
        await Promise.race([run, timeout]);
        if (!answer.trim()) failure = "模型没有返回结论。";
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
      } finally {
        if (timerId) clearTimeout(timerId);
      }
    }

    // 结语：成功失败都 @所有人，群里必须知道结果（失败沉默比失败更糟）
    const conclusion = buildReviewDoneText({
      version: input.version,
      kindName,
      ok: !failure,
      answer,
      error: failure,
    });
    const sent = await sendGroupAnnouncement(input.transport, chatId, conclusion);
    if (!sent.ok) failure = `${failure ? `${failure}；` : ""}结论也没发出去：${sent.error}`;

    patchReviewGroupState(input.poolRoot, input.version, def.kind, {
      chat_id: chatId,
      rounds: round,
      status: failure ? "failed" : "done",
      last_run_at: now().toISOString(),
      last_error: failure ?? undefined,
    });
    debugLog("feishu.release.review_round", {
      version: input.version,
      kind: def.kind,
      round,
      ok: !failure,
    });
    results.push({ kind: def.kind, kindName, ok: !failure, chatId, round, error: failure });
  }

  return { version: input.version, needs, results };
}

/** 读需求 manifest 的提出人（建群拉人用）；读不到就当没有 */
function readRequester(dir: string): string {
  try {
    const raw = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
    return typeof raw.requester === "string" ? raw.requester : "";
  } catch {
    return "";
  }
}
