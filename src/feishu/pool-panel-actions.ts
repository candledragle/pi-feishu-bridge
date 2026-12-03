/**
 * 任务池面板（/pool）按钮回调：全部**就地刷新原卡片**，不再另发消息。
 *
 * 从 card-actions.ts 抽出来（那个文件已超 500 行）：
 * 面板分支以前每种操作都 sendText / createCard 另发一条，用户点几下就刷屏，
 * 结果还看不到统计与按钮。现在改成返回一张新面板卡（飞书把回调返回值当作原地更新），
 * 结果用折叠面板挂在按钮下方，表单输入会被重置（飞书固有行为）。
 *
 * 2026-12-03 第二轮：原先 20 条任务池斜杠命令全部收进这里（分页 + 表单子视图），
 * 本文件只处理「纯卡片侧」的动作（切页、开表单、看清单、建任务/建集、开推进卡、开草稿卡）；
 * 需要 transport 的动作（执行/同步/关闭版本/绑 @ 人）在 card-actions.ts 里就地处理并回填本面板。
 */
import { debugLog } from "./debug.ts";
import { loadConfig } from "./config.ts";
import { ensureCollection, formatCollectionList, readCollections } from "./collections.ts";
import type { ArgFormData } from "./arg-forms.ts";
import {
  createPlannedTask,
  formatAllPoolList,
  formatPoolList,
  poolRootOf,
  promotedTaskList,
  readPoolTasks,
} from "./requirement-pool.ts";
import { buildDraftIntakeCard, buildPoolPushCard, poolHelpText } from "./pool-cards.ts";
import { isDraftStale, readPoolDraft } from "./pool-draft.ts";
import {
  buildPoolPanelCard,
  type PoolPanelAction,
  type PoolPanelFormKind,
  type PoolPanelNotice,
  type PoolPanelPage,
  type PoolPanelStats,
  type PoolPanelView,
} from "./pool-panel-card.ts";
import { pageOfForm } from "./pool-panel-types.ts";
import { openVersionNames, readVersions } from "./versions.ts";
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

/** 参数表单要的选项数据（与斜杠命令的参数卡片共用同一份结构） */
export function readArgFormData(root: string): ArgFormData {
  return {
    planning: readPoolTasks(root),
    promoted: promotedTaskList(root).map((task) => ({
      id: task.id,
      name: task.name,
      stage: task.dir.split("/").slice(-2)[0] ?? "",
    })),
    collections: readCollections(root).map((item) => ({ name: item.name })),
    versions: readVersions(root).map((item) => ({ name: item.name, state: item.state })),
  };
}

/** 组装一张面板卡；所有按钮的返回值都走这里 */
export function renderPoolPanel(
  root: string,
  options: {
    view?: PoolPanelView;
    notice?: PoolPanelNotice;
    page?: PoolPanelPage;
    /** 表单子视图：给了就只渲染这个表单 */
    formKind?: PoolPanelFormKind;
    cwd?: string;
  } = {},
): Record<string, unknown> {
  const formKind = options.formKind;
  return buildPoolPanelCard(readPoolPanelStats(root), {
    // 「版本清单」按钮要带工作区根：卡片回调里也能用它定位需求池
    cwd: options.cwd ?? root,
    page: formKind ? pageOfForm(formKind) : options.page,
    view: options.view,
    notice: options.notice,
    form: formKind ? { kind: formKind, data: readArgFormData(root) } : undefined,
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

  // 切页：同一张卡内换一组按钮
  if (panelAction.op === "page") {
    return renderPoolPanel(root, { page: panelAction.page, cwd: input.cwd });
  }

  // 打开表单子视图（参数表单 / 建任务 / 阶段 @ 人）
  if (panelAction.op === "form") {
    return renderPoolPanel(root, { formKind: panelAction.kind, cwd: input.cwd });
  }

  // 草稿入池：把这张卡换成草稿卡（用户在上面选池与任务集再确认）
  if (panelAction.op === "draft-open") {
    const draft = readPoolDraft(input.cwd);
    if (!draft) {
      return renderPoolPanel(root, {
        page: "tasks",
        notice: {
          level: "info",
          content: "还没有需求草稿。先在会话里把需求聊成形，我存好草稿后再点「草稿入池」。",
        },
        cwd: input.cwd,
      });
    }
    return buildDraftIntakeCard(draft, isDraftStale(draft), draft.createdAt);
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
    return renderPoolPanel(root, { page: panelAction.page ?? "tasks", view, cwd: input.cwd });
  }

  if (panelAction.op === "collections") {
    // 看任务集：池里没任务时也能确认集建过没有（用户反馈「两个池子都看不到任务集」）
    const tasks = readPoolTasks(root);
    const count = readCollections(root).length;
    return renderPoolPanel(root, {
      page: "collections",
      view: { title: `任务集（${count} 个）`, content: formatCollectionList(root, tasks) },
      cwd: input.cwd,
    });
  }

  if (panelAction.op === "help") {
    return renderPoolPanel(root, {
      page: "settings",
      view: { title: "命令说明", content: poolHelpText() },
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
            ? `已建任务集「${panelAction.name.trim()}」（独立分组，可加任意池的任务）。归集点「移入任务集」`
            : `任务集「${panelAction.name.trim()}」已存在，不用重复建`,
        }
      : { level: "error", content: `建任务集失败：${created.error}` };
    debugLog("feishu.pool.panel_collection_new", { ok: created.ok, created: created.created });
    return renderPoolPanel(root, { page: "collections", notice, cwd: input.cwd });
  }

  if (panelAction.op === "push-card") {
    // 推进卡也是原地换出来：勾任务 + 选版本，卡里带「返回任务池」按钮
    const card = buildPoolPushCard(readPoolTasks(root), openVersionNames(root));
    if (!card) {
      return renderPoolPanel(root, {
        page: "tasks",
        notice: { level: "info", content: "规划中没有可推进的任务，先点「＋新建任务」建一条。" },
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
        content: `已加入${panelAction.pool}${panelAction.collection ? `（任务集：${panelAction.collection}）` : ""}：${created.id}，状态：规划中。点「推进到版本」把它推进到版本。`,
      }
    : { level: "error", content: `建任务失败：${created.error}` };
  debugLog("feishu.pool.panel_new", { ok: created.ok, id: created.id, collection: panelAction.collection });
  return renderPoolPanel(root, { page: "tasks", notice, cwd: input.cwd });
}
