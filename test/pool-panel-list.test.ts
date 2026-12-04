/**
 * 任务清单的行结构与分页 + 卡片元素预算守卫。
 *
 * 2026-12-03（用户要求）：看全部任务 / 看某个池时，每条任务要能就地看详情；
 * 2026-12-04（黄智样反馈 `/pool` 报 400）：原来每行「文字列 + 详情/推进/删除三按钮」共 7 个元素，
 * 任务一多整卡顶到卡片 2.0 的 200 元素硬上限，飞书直接拒发（`code 230099 · ErrCode 11310`）。
 * 现在每行只占 2 个元素（文字 + 「详情」按钮），推进/删除都进详情卡里点。
 *
 * 只测纯逻辑与磁盘读写，不联网。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlannedTask, moveTaskToCollection, promoteToVersion, readPoolTasks } from "../src/feishu/requirement-pool.ts";
import { LIST_PAGE_SIZE, handlePoolPanelAction, renderTaskListPanel } from "../src/feishu/pool-panel-actions.ts";
import { readPoolPanelStats } from "../src/feishu/pool-panel-list.ts";
import { parsePoolPanelActionValue } from "../src/feishu/pool-panel-card.ts";
import { MAX_CARD_ELEMENTS } from "../src/feishu/pool-panel-types.ts";
import { buildCollectionDetailView } from "../src/feishu/pool-task-views.ts";

const roots: string[] = [];

/** 建一个只有 规划中/ 的需求池（`<base>/知识库/需求池`，panelRootOf 按这个形态找），并塞 count 条任务 */
function makePoolWithTasks(count: number): string {
  const base = mkdtempSync(join(tmpdir(), "pi-panel-list-"));
  roots.push(base);
  const root = join(base, "知识库", "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  for (let i = 1; i <= count; i += 1) {
    const created = createPlannedTask(root, {
      desc: `任务${String(i).padStart(2, "0")}`,
      pool: i % 2 === 0 ? "版本池" : "临时池",
      collection: "",
      requester: "ou_x",
      requesterName: "测试",
      now: new Date("2026-12-02T03:00:00.000Z"),
    });
    assert.ok(created.ok, created.error);
  }
  return root;
}

/** 取卡片里的折叠面板（清单结果区；element_id 固定 pool_panel_view，避开一级菜单的 panel_*） */
function panelOf(card: any): any {
  const panel = (card.body.elements as any[]).find(
    (el: any) => el.tag === "collapsible_panel" && el.element_id === "pool_panel_view",
  );
  assert.ok(panel, "清单必须放在折叠面板里");
  return panel;
}

/**
 * 取面板里的任务行。
 *
 * 2026-12-04（`/pool` 报 400 修复）起：一行 = 一段任务文字（markdown）+ 紧跟着的「详情」按钮，
 * 只占 2 个元素；旧结构是 column_set + 两列 + 三个按钮（共 7 个），整卡顶到卡片 2.0 的
 * 200 元素硬上限就再也发不出去（`code 230099 · ErrCode 11310 · element exceeds the limit`）。
 */
function taskRowsOf(panel: any): Array<{ text: string; button: any }> {
  const elements = panel.elements as any[];
  const rows: Array<{ text: string; button: any }> = [];
  elements.forEach((el, index) => {
    if (el?.tag === "button" && el?.behaviors?.[0]?.value?.op === "task-detail") {
      rows.push({ text: String(elements[index - 1]?.content ?? ""), button: el });
    }
  });
  return rows;
}

/** 某条任务在面板里的那一行（按文字里的需求ID 找） */
function taskRowOf(panel: any, id: string): { text: string; button: any } | undefined {
  return taskRowsOf(panel).find((row) => row.text.includes(id));
}

/**
 * 递归数卡片里所有带 `tag` 的元素。
 * 飞书按元素个数卡 200 上限（不是字节数），2026-12-04 用真实 /pool 卡片直调接口复现时，
 * 本函数数出 200 正好等于服务端拒发的阈值，所以可以用它当预算守卫。
 */
function countElements(node: any): number {
  if (Array.isArray(node)) return node.reduce((sum, item) => sum + countElements(item), 0);
  if (!node || typeof node !== "object") return 0;
  let total = "tag" in node ? 1 : 0;
  for (const value of Object.values(node)) total += countElements(value);
  return total;
}

/** root 是 `<base>/知识库/需求池`，卡片回调只认工作区根，所以 cwd 取它上两级 */
function workspaceOf(root: string): string {
  return join(root, "..", "..");
}

async function listPanel(root: string, panelAction: any): Promise<any> {
  return (await handlePoolPanelAction({
    action: { messageId: "om_x", chatId: "oc_x", operatorOpenId: "ou_x", value: { op: "list" } } as any,
    panelAction,
    cwd: workspaceOf(root),
  })) as any;
}

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

test("TC-POOL-97 清单每行一个「详情」按钮（回调带任务ID），行内不再重复推进/删除", async () => {
  const root = makePoolWithTasks(2);
  const card = await listPanel(root, parsePoolPanelActionValue({ op: "list" })!);
  const panel = panelOf(card);
  const rows = taskRowsOf(panel);
  assert.equal(rows.length, 2, "每条任务一行");
  for (const row of rows) {
    assert.ok(row.text.match(/^\d+\. R-/), "行首是序号 + 需求ID");
    assert.equal(row.button.text.content, "详情");
    assert.equal(row.button.behaviors[0].value.op, "task-detail");
  }
  // 按钮里带的任务ID 必须真存在于规划中
  const ids = readPoolTasks(root).map((t) => t.id);
  assert.deepEqual(rows.map((row) => row.button.behaviors[0].value.id).sort(), [...ids].sort());
  // 行内不再直接推进/删除：这两个入口改到「详情」卡里点（`buildTaskDetailView` 已带这四个按钮）
  const json = JSON.stringify(panel);
  assert.equal(json.includes('"push-one"'), false, "行内不再直接推进");
  assert.equal(json.includes('"task-delete-pick"'), false, "行内不再直接删除");

  // 回调解析：id 去空格后认；空 id 直接不认（否则会换出一张什么都没勾的推进卡）
  assert.deepEqual(parsePoolPanelActionValue({ op: "push-one", id: " R-1 " }), { op: "push-one", id: "R-1" });
  assert.equal(parsePoolPanelActionValue({ op: "push-one", id: "   " }), undefined);
  assert.equal(parsePoolPanelActionValue({ op: "push-one" }), undefined);
});

test("TC-POOL-98 点行内按钮直接换出已勾好该任务的推进卡；任务已不在规划中要给提示", async () => {
  const root = makePoolWithTasks(2);
  const target = readPoolTasks(root)[1];
  const card = (await handlePoolPanelAction({
    action: { messageId: "om_x", chatId: "oc_x", operatorOpenId: "ou_x", value: { op: "push-one" } } as any,
    panelAction: parsePoolPanelActionValue({ op: "push-one", id: target.id })!,
    cwd: workspaceOf(root),
  })) as any;
  assert.equal(card.header.title.content, "推进任务到版本");
  const form = (card.body.elements as any[]).find((el: any) => el.tag === "form");
  const select = form.elements.find((el: any) => el.name === "ids");
  assert.deepEqual(select.selected_values, [target.id], "必须默认勾上点的那条任务");
  assert.ok(
    JSON.stringify(card.body.elements).includes("已自动勾选"),
    "说明里要写明已勾好哪条（多选收起时看不出来）",
  );
  // 预选的任务排在选项最前面，任务多到截断时也不会掉出去
  assert.equal(select.options[0].value, target.id);

  // 任务已被推进/撤销：给错误提示，不要弹一张空勾选的卡
  const stale = (await handlePoolPanelAction({
    action: { messageId: "om_x", chatId: "oc_x", operatorOpenId: "ou_x", value: { op: "push-one" } } as any,
    panelAction: { op: "push-one", id: "R-20260101-不存在" },
    cwd: workspaceOf(root),
  })) as any;
  const notice = (stale.body.elements as any[])[1];
  assert.ok(String(notice.content).includes("已不在规划中"), String(notice.content));
});

test("TC-POOL-99 任务清单分页：每页 15 条、序号仍按全量清单算", async () => {
  const total = LIST_PAGE_SIZE + 3;
  const root = makePoolWithTasks(total);

  // 第 1 页：15 行 + 页码提示 + 「下一页」，没有「上一页」
  const first = await listPanel(root, parsePoolPanelActionValue({ op: "list" })!);
  const panel = panelOf(first);
  assert.equal(taskRowsOf(panel).length, LIST_PAGE_SIZE);
  const pageText = (panel.elements as any[]).find(
    (el: any) => el.tag === "markdown" && String(el.content).includes("第 1/2 页"),
  );
  assert.ok(pageText, "要有页码提示");
  const navOf = (el: any): any[] => el.columns.map((col: any) => col.elements[0]);
  const navRows = (panel.elements as any[]).filter((el: any) => el.tag === "column_set").filter((el: any) => {
    const labels = navOf(el).map((btn: any) => String(btn.text?.content ?? ""));
    return labels.includes("下一页 →");
  });
  assert.equal(navRows.length, 1, "第 1 页要给「下一页」");
  assert.equal(navOf(navRows[0]).length, 1, "第 1 页没有「上一页」");
  assert.equal(navOf(navRows[0])[0].behaviors[0].value.offset, LIST_PAGE_SIZE);

  // 第 2 页：3 行 + 「上一页」，序号接着全量清单往下排（不是从 1 重来）
  const second = await listPanel(root, parsePoolPanelActionValue({ op: "list", offset: LIST_PAGE_SIZE })!);
  const panel2 = panelOf(second);
  const rows2 = taskRowsOf(panel2);
  assert.equal(rows2.length, total - LIST_PAGE_SIZE);
  const all = readPoolTasks(root);
  for (const row of rows2) {
    const id = row.button.behaviors[0].value.id;
    const expected = `${all.findIndex((t) => t.id === id) + 1}.`;
    assert.ok(row.text.startsWith(expected), "序号取全量清单位置");
  }
  // 任务行没有 behaviors，取按钮值时要过滤（否则读到 markdown 元素会抛错）
  const buttonValues = (panel2.elements as any[])
    .filter((el: any) => el.tag === "column_set")
    .flatMap((el: any) => (el.columns as any[]).flatMap((col: any) => col.elements))
    .map((el: any) => el?.behaviors?.[0]?.value)
    .filter(Boolean);
  assert.ok(
    buttonValues.some((value: any) => value.op === "list" && value.offset === 0),
    "第 2 页要给「上一页」并回到 offset 0",
  );

  // 越界 offset 收敛到最后一页，不能出现空白清单
  const beyond = await listPanel(root, { op: "list", offset: 999 });
  assert.equal(taskRowsOf(panelOf(beyond)).length, total - LIST_PAGE_SIZE);
});

test("TC-POOL-114 打开面板 / 返回任务池自动带「全部任务」清单，不用再点一下", () => {
  const total = LIST_PAGE_SIZE + 2;
  const root = makePoolWithTasks(total);
  // 首屏（/pool 打开）与推进卡的「返回任务池」都走这一条：默认进任务页 + 自带全量清单
  const card = renderTaskListPanel(root, { cwd: workspaceOf(root) }) as any;
  const pages = (card.body.elements as any[]).filter((el: any) =>
    String(el.element_id ?? "").startsWith("panel_"),
  );
  assert.equal(pages.find((el: any) => el.element_id === "panel_tasks")?.expanded, true, "默认展开任务页");
  const panel = panelOf(card);
  assert.equal(panel.expanded, true, "首屏清单要直接展开，不能默认收起");
  assert.equal(panel.header.title.content, `全部任务（${total} 条）`);
  assert.equal(taskRowsOf(panel).length, LIST_PAGE_SIZE, "清单按第一页给，不一次塞全量");
  // 点过的清单不吃统计：统计里的临时池/版本池条数要同时算进同一张卡
  const stats = String((card.body.elements as any[])[0].content ?? "");
  assert.ok(stats.includes(String(total)), `统计区与清单条数要一致：${stats}`);
});

test("TC-POOL-129 已推进的任务也出现在「全部任务」里：标阶段、只留详情、不占命令序号", async () => {
  const root = makePoolWithTasks(2);
  const now = new Date("2026-12-03T12:30:00.000Z");
  const moved = readPoolTasks(root)[1];
  // 「加入任务池」只改 pool 字段，需求一推进就离开规划中 —— 这种任务以前在面板里彻底消失
  assert.deepEqual(promoteToVersion(root, [moved.id], "1.3.7", now).promoted, [moved.id]);

  const card = await listPanel(root, parsePoolPanelActionValue({ op: "list" })!);
  const panel = panelOf(card);
  assert.equal(panel.header.title.content, "全部任务（2 条）", "已推进任务要算进总数");

  // 已推进那行也有一行文字 + 一个「详情」按钮（和规划中一样只有 1 个按钮）
  const promotedRow = taskRowOf(panel, moved.id);
  assert.ok(promotedRow, "加入任务池且已推进的需求必须在清单里");
  assert.ok(promotedRow.text.includes("· 分析中"), `行里要标出阶段：${promotedRow.text}`);
  assert.ok(!/^\d+\. /.test(promotedRow.text), "已推进任务不占命令序号");
  assert.equal(promotedRow.button.behaviors[0].value.op, "task-detail", "已推进任务只能点详情");

  // 规划中那条不受影响：序号 1，按钮同样是「详情」
  const planningId = readPoolTasks(root)[0].id;
  const planningRow = taskRowOf(panel, planningId);
  assert.ok(planningRow && planningRow.text.startsWith("1. "), "规划中仍从 1 开始编号");
  assert.equal(planningRow.button.text.content, "详情");
});

test("TC-POOL-130 统计与任务集都算已推进任务，规划中单独列条数", async () => {
  const root = makePoolWithTasks(1);
  const now = new Date("2026-12-03T12:40:00.000Z");
  const only = readPoolTasks(root)[0];
  const joined = moveTaskToCollection(root, only.id, "v1.3.7", now);
  assert.ok(joined.ok, joined.error);
  assert.deepEqual(promoteToVersion(root, [only.id], "1.3.7", now).promoted, [only.id]);

  const stats = readPoolPanelStats(root);
  assert.equal(stats.planningCount, 0, "已推进任务不算规划中");
  assert.equal(stats.tempCount + stats.versionCount, 1, "池条数要含已推进任务");
  assert.equal(stats.looseCount, 0, "已归集的不算未归集");

  // 任务集页：集里那条已推进任务也要算数（黄智样反馈「任务集看不到」）
  const card = (await handlePoolPanelAction({
    action: { messageId: "om_x", chatId: "oc_x", operatorOpenId: "ou_x", value: { op: "collections" } } as any,
    panelAction: { op: "collections" },
    cwd: workspaceOf(root),
  })) as any;
  const json = JSON.stringify(card);
  assert.ok(json.includes("v1.3.7（1 个任务）"), `集内条数要含已推进任务：${json.slice(0, 400)}`);
  const summary = String((card.body.elements as any[])[0].content ?? "");
  assert.ok(summary.includes("规划中 0 条"), `摘要要写出规划中条数：${summary}`);
});

test("TC-POOL-131 任务再多整卡也不越过卡片 2.0 的 200 元素上限（/pool 报 400 的回归守卫）", () => {
  // 2026-12-04 线上 /pool 直接 400：整卡正好 200 个元素，飞书回
  // code 230099 / ErrCode 11310 element exceeds the limit
  const root = makePoolWithTasks(60);
  const card = renderTaskListPanel(root, { cwd: workspaceOf(root) }) as any;
  const total = countElements(card);
  assert.ok(total < MAX_CARD_ELEMENTS, `整卡元素 ${total} 已达上限 ${MAX_CARD_ELEMENTS}，飞书会直接拒发`);
  assert.ok(total <= MAX_CARD_ELEMENTS - 40, `余量太小（${total}/${MAX_CARD_ELEMENTS}），任务集一多就会再越线`);
  // 压缩行元素不等于把所有任务塞进一页：清单仍按 LIST_PAGE_SIZE 分页
  assert.equal(taskRowsOf(panelOf(card)).length, LIST_PAGE_SIZE, "清单仍每页 15 条");
});

test("TC-POOL-132 集内明细最多列 20 条，多出的给提示（同样防 200 元素越线）", () => {
  const root = makePoolWithTasks(25);
  const now = new Date("2026-12-04T01:00:00.000Z");
  for (const task of readPoolTasks(root)) {
    const joined = moveTaskToCollection(root, task.id, "大任务集", now);
    assert.ok(joined.ok, joined.error);
  }

  const { view } = buildCollectionDetailView(root, "大任务集");
  assert.ok(String(view.title).includes("25 条"), String(view.title));
  const items = view.items as any[];
  assert.equal(items.filter((item) => item.kind === "task").length, 20, "最多列 20 行");
  assert.ok(
    items.some((item) => item.kind === "text" && String(item.content).includes("另有 5 条未列出")),
    JSON.stringify(items.filter((item) => item.kind === "text")),
  );
});
