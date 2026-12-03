/**
 * 任务池面板的「任务清单」组装：统计、分页、序号、翻页按钮。
 *
 * 2026-12-03 第三轮（黄智样反馈）：「打开任务池面板时除了要打开任务的二级菜单，还要自动查全部任务」。
 * 于是清单不再只是「看全部任务」按钮的产物，首屏与「返回任务池」都要带它；
 * 组装逻辑抽到这里，让清单视图与统计共用同一次 `readPoolTasks`，避免一次渲染把《规划中》读两遍。
 */
import { formatCollectionList, readCollections } from "./collections.ts";
import { readPoolTasks, type PoolTask } from "./requirement-pool.ts";
import type { PoolPanelPage, PoolPanelStats, PoolPanelView, PoolPanelViewItem } from "./pool-panel-types.ts";

/**
 * 任务清单每页条数：卡片 2.0 单卡上限 200 个元素，一行任务占 5 个（行容器 + 两列 + 文本 + 按钮），
 * 一页 15 行 75 个，加上统计/提示/翻页与返回按钮仍宽裕。
 */
export const LIST_PAGE_SIZE = 15;

/** 一行任务的文字：序号 + 需求ID + 名称 + 池（跨池时）/版本/任务集 */
function taskRowText(index: number, task: PoolTask, showPool: boolean): string {
  const pool = showPool ? ` · ${task.pool}` : "";
  const version = task.version ? ` · ${task.version}` : "";
  const collection = task.collection ? ` · ${task.collection}` : " · 未归集";
  return `${index}. ${task.id} · ${task.name}${pool}${version}${collection}`;
}

/** 由已读到的任务列表算统计（调用方已有 tasks 时别再读一遍盘） */
export function poolPanelStatsOf(root: string, tasks: PoolTask[]): PoolPanelStats {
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

/** 现算面板统计（卡片本身不读盘） */
export function readPoolPanelStats(root: string): PoolPanelStats {
  return poolPanelStatsOf(root, readPoolTasks(root));
}

/**
 * 任务清单视图：「看全部任务 / 看临时池 / 看版本池」、翻页与首屏共用。
 *
 * @param all 规划中的全量任务（调用方已读过，这里只做筛选与分页）
 * @param options.pool 不给 = 两个池一起看（跨池）
 * @param options.offset 起点，越界会被夹回最后一页；只认非负整数
 */
export function buildTaskListView(
  root: string,
  all: PoolTask[],
  options: { pool?: "临时池" | "版本池"; offset?: number; page?: PoolPanelPage } = {},
): { view: PoolPanelView; page: PoolPanelPage } {
  const tasks = options.pool ? all.filter((t) => t.pool === options.pool) : all;
  const totalPages = Math.max(1, Math.ceil(tasks.length / LIST_PAGE_SIZE));
  const offset = Math.min(Math.max(0, options.offset ?? 0), (totalPages - 1) * LIST_PAGE_SIZE);
  const pageTasks = tasks.slice(offset, offset + LIST_PAGE_SIZE);
  const items: PoolPanelViewItem[] = [];
  if (pageTasks.length === 0) {
    items.push({
      kind: "text",
      content: options.pool
        ? `${options.pool} · 暂无任务。\n${formatCollectionList(root, [])}`
        : "规划中还没有任务。点「＋新建任务」建一条。",
    });
  } else {
    for (const task of pageTasks) {
      // 序号取「规划中全量清单」里的位置（不是页内序号）：/pool-push 3 认的就是这个序号
      items.push({ kind: "task", id: task.id, text: taskRowText(all.indexOf(task) + 1, task, !options.pool) });
    }
  }
  if (totalPages > 1) {
    const page = Math.floor(offset / LIST_PAGE_SIZE) + 1;
    items.push({ kind: "text", content: `第 ${page}/${totalPages} 页 · 共 ${tasks.length} 条（每页 ${LIST_PAGE_SIZE} 条）` });
    const jump = (nextOffset: number): Record<string, unknown> => ({
      op: "list",
      ...(options.pool ? { pool: options.pool } : {}),
      page: options.page ?? "tasks",
      offset: nextOffset,
    });
    const buttons: Array<{ label: string; action: Record<string, unknown> }> = [];
    if (offset > 0) buttons.push({ label: "← 上一页", action: jump(Math.max(0, offset - LIST_PAGE_SIZE)) });
    if (offset + LIST_PAGE_SIZE < tasks.length)
      buttons.push({ label: "下一页 →", action: jump(offset + LIST_PAGE_SIZE) });
    if (buttons.length > 0) items.push({ kind: "buttons", buttons });
  }
  const title = options.pool ? `${options.pool}清单（${tasks.length} 条）` : `全部任务（${tasks.length} 条）`;
  return { view: { title, content: "", items }, page: options.page ?? "tasks" };
}
