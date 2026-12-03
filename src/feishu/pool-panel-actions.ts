/**
 * 任务池面板（/pool）按钮回调：全部**就地刷新原卡片**，不再另发消息。
 *
 * 从 card-actions.ts 抽出来（那个文件已超 500 行）：
 * 面板分支以前每种操作都 sendText / createCard 另发一条，用户点几下就刷屏，
 * 结果还看不到统计与按钮。现在改成返回一张新面板卡（飞书把回调返回值当作原地更新），
 * 结果用折叠面板挂在按钮下方，表单输入会被重置（飞书固有行为）。
 */
import { debugLog } from "./debug.ts";
import { loadConfig } from "./config.ts";
import { ensureCollection, formatCollectionList, readCollections } from "./collections.ts";
import {
  createPlannedTask,
  formatAllPoolList,
  formatPoolList,
  poolRootOf,
  readPoolTasks,
} from "./requirement-pool.ts";
import {
  buildPoolPanelCard,
  type PoolPanelAction,
  type PoolPanelNotice,
  type PoolPanelStats,
  type PoolPanelView,
} from "./pool-panel-card.ts";
import { buildPoolPushCard, poolHelpText } from "./pool-cards.ts";
import { openVersionNames } from "./versions.ts";
import { resolveUserName } from "./user-name.ts";
import type { FeishuCardAction } from "./types.ts";

/** 现算面板统计（卡片本身不读盘） */
export function readPoolPanelStats(root: string): PoolPanelStats {
  const tasks = readPoolTasks(root);
  const collections = readCollections(root);
  return {
    tempCount: tasks.filter((t) => t.pool === "临时池").length,
    versionCount: tasks.filter((t) => t.pool === "版本池").length,
    collectionCount: collections.length,
    looseCount: tasks.filter((t) => !t.collection).length,
    // 新建任务时可下拉选任务集（可不选）
    collections: collections.map((c) => ({ name: c.name })),
  };
}

/** 组装一张「结果区可带 view / notice」的面板卡；所有按钮的返回值都走这里 */
export function renderPoolPanel(
  root: string,
  options: { view?: PoolPanelView; notice?: PoolPanelNotice; cwd?: string } = {},
): Record<string, unknown> {
  return buildPoolPanelCard(readPoolPanelStats(root), {
    // 「版本管理」按钮要带工作区根：卡片回调里也能用它定位需求池
    cwd: options.cwd ?? root,
    view: options.view,
    notice: options.notice,
  });
}

/** 面板按钮的统一入口：返回值即替换原卡片的卡片；undefined 表示这次不刷新 */
export async function handlePoolPanelAction(input: {
  /** 原始卡片回调（取操作人 open_id 解析提需求人姓名） */
  action: FeishuCardAction;
  /** 解析后的面板动作 */
  panelAction: PoolPanelAction;
  /** daemon 的工作目录（卡片回调没有会话 key，只能用工作区根） */
  cwd: string;
}): Promise<Record<string, unknown> | undefined> {
  const { action, panelAction } = input;
  const root = poolRootOf(input.cwd);
  if (!root) {
    // 连需求池都找不到时没有卡片可刷，只能回一句文本（这种情况本来也不该出现）
    return undefined;
  }

  if (panelAction.op === "list") {
    // 不带 pool = 两个池一起看（跨池筛选）
    const tasks = readPoolTasks(root);
    const view = panelAction.pool
      ? {
          title: `${panelAction.pool}清单（${tasks.filter((t) => t.pool === panelAction.pool).length} 条）`,
          content: formatPoolList(panelAction.pool, tasks.filter((t) => t.pool === panelAction.pool), root),
        }
      : { title: `全部任务（${tasks.length} 条）`, content: formatAllPoolList(tasks) };
    return renderPoolPanel(root, { view, cwd: input.cwd });
  }

  if (panelAction.op === "collections") {
    // 看任务集：池里没任务时也能确认集建过没有（用户反馈「两个池子都看不到任务集」）
    const tasks = readPoolTasks(root);
    const count = readCollections(root).length;
    return renderPoolPanel(root, {
      view: { title: `任务集（${count} 个）`, content: formatCollectionList(root, tasks) },
      cwd: input.cwd,
    });
  }

  if (panelAction.op === "help") {
    return renderPoolPanel(root, {
      view: { title: "全部命令", content: poolHelpText() },
      cwd: input.cwd,
    });
  }

  if (panelAction.op === "collection-new") {
    // 任务集与池解耦（2026-12-03）：建集只给名字，不再有「挂在哪个池」
    const created = ensureCollection(root, panelAction.name, new Date());
    const notice: PoolPanelNotice = created.ok
      ? {
          level: "success",
          content: created.created
            ? `已建任务集「${panelAction.name.trim()}」（独立分组，可加任意池的任务）。归集用 /task-move <序号|任务ID> <任务集>`
            : `任务集「${panelAction.name.trim()}」已存在，不用重复建`,
        }
      : { level: "error", content: `建任务集失败：${created.error}` };
    debugLog("feishu.pool.panel_collection_new", { ok: created.ok, created: created.created });
    return renderPoolPanel(root, { notice, cwd: input.cwd });
  }

  if (panelAction.op === "push-card") {
    // 推进卡也是原地换出来：勾任务 + 选版本，卡里带「返回任务池」按钮
    const card = buildPoolPushCard(readPoolTasks(root), openVersionNames(root));
    if (!card) {
      return renderPoolPanel(root, {
        notice: { level: "info", content: "规划中没有可推进的任务，先在下面的表单里建一条。" },
        cwd: input.cwd,
      });
    }
    return card as Record<string, unknown>;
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
  const notice: PoolPanelNotice = created.ok
    ? {
        level: "success",
        content: `已加入${panelAction.pool}${panelAction.collection ? `（任务集：${panelAction.collection}）` : ""}：${created.id}，状态：规划中。点「推进到版本」或用 /pool-push 推进。`,
      }
    : { level: "error", content: `建任务失败：${created.error}` };
  debugLog("feishu.pool.panel_new", { ok: created.ok, id: created.id, collection: panelAction.collection });
  return renderPoolPanel(root, { notice, cwd: input.cwd });
}
