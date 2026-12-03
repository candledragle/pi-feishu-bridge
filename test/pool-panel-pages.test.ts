/**
 * 任务池面板「分页 / 表单子视图 / 命令入口」用例（TC-POOL-41/42）。
 * 与 pool-panel.test.ts 分开是为了让两个文件都在 500 行以内（见 Skill file-size）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildPoolPanelCard, parsePoolPanelActionValue } from "../src/feishu/pool-cards.ts";

test("TC-POOL-41 分页 / 表单子视图 / 草稿入池 回调解析", () => {
  assert.deepEqual(parsePoolPanelActionValue({ op: "page", page: "versions" }), {
    op: "page",
    page: "versions",
  });
  // 未知页名不报错、回落到任务页：用户点到旧卡（含已删除的概览页）时，看到面板总比看到一片空白好
  assert.deepEqual(parsePoolPanelActionValue({ op: "page", page: "不存在" }), {
    op: "page",
    page: "tasks",
  });
  assert.deepEqual(parsePoolPanelActionValue({ op: "page", page: "overview" }), {
    op: "page",
    page: "tasks",
  });
  assert.deepEqual(parsePoolPanelActionValue({ op: "form", kind: "pool-move" }), {
    op: "form",
    kind: "pool-move",
  });
  assert.deepEqual(parsePoolPanelActionValue({ op: "form", kind: "new-task" }), {
    op: "form",
    kind: "new-task",
  });
  assert.deepEqual(parsePoolPanelActionValue({ op: "form", kind: "stage-owners-clear" }), {
    op: "form",
    kind: "stage-owners-clear",
  });
  assert.equal(parsePoolPanelActionValue({ op: "form", kind: "瞎写" }), undefined);
  assert.deepEqual(parsePoolPanelActionValue({ op: "draft-open" }), { op: "draft-open" });
});

/** 把一张卡里所有按钮的回调值挖出来（导航与分栏都挖） */
function collectActions(card: unknown): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const walk = (nodes: any[]): void => {
    for (const node of nodes) {
      const value = node?.behaviors?.[0]?.value;
      if (value && typeof value === "object") out.push(value as Record<string, unknown>);
      if (node?.tag === "column_set") {
        for (const col of node.columns ?? []) walk(col.elements ?? []);
      }
    }
  };
  walk(((card as any).body?.elements ?? []) as any[]);
  return out;
}

test("TC-POOL-42 二十条任务池命令都有面板入口（含 /stage-owners）", () => {
  const stats = { tempCount: 1, versionCount: 1, collectionCount: 1, looseCount: 0, collections: [{ name: "X" }] };
  const cwd = "/tmp/ws";
  const actions = ["tasks", "versions", "collections", "settings"]
    .flatMap((page) => collectActions(buildPoolPanelCard(stats, { page: page as any, cwd })))
    .map((value) => JSON.stringify(value));
  const want = (value: Record<string, unknown>) => JSON.stringify(value);
  // 斜杠命令 → 面板入口：改命令/改按钮对不上会在这里挂
  const expectEntries = [
    { op: "list", pool: "临时池", page: "tasks" }, // /pool-temp
    { op: "list", pool: "版本池", page: "tasks" }, // /pool-version
    { op: "list", page: "tasks" }, // 看全部任务
    { op: "push-card" }, // /pool-push
    { op: "draft-open" }, // /pool-add
    { op: "pool-sync" }, // /pool-sync
    { op: "collections" }, // /collection-list
    { op: "versions", cwd }, // /version-list
    { op: "help" },
    { op: "form", kind: "new-task" }, // /pool-new
    { op: "form", kind: "pool-edit" }, // /pool-edit
    { op: "form", kind: "pool-undo" }, // /pool-undo
    { op: "form", kind: "pool-move" }, // /pool-move
    { op: "form", kind: "task-move" }, // /task-move
    { op: "form", kind: "collection-new" }, // /collection-new
    { op: "form", kind: "collection-rename" }, // /collection-rename
    { op: "form", kind: "collection-delete" }, // /collection-delete
    { op: "form", kind: "collection-move" }, // /collection-move
    { op: "form", kind: "version-new" }, // /version-new
    { op: "form", kind: "version-close" }, // /version-close
    { op: "form", kind: "version-complete" }, // /version-complete
    { op: "form", kind: "stage-owners" }, // /stage-owners
    { op: "form", kind: "stage-owners-clear" }, // /stage-owners 解绑
  ];
  for (const entry of expectEntries) {
    assert.ok(actions.includes(want(entry)), `面板缺少入口：${want(entry)}`);
  }
});

test("TC-POOL-113 默认进任务页，一级页签与二级操作靠分割线与分组标题分开", () => {
  const stats = { tempCount: 1, versionCount: 1, collectionCount: 1, looseCount: 0, collections: [{ name: "X" }] };
  const elements = (buildPoolPanelCard(stats, { cwd: "/tmp/ws" }) as any).body.elements as any[];
  const json = JSON.stringify(elements);

  // 默认页 = 任务页：任务页专属入口在，已删除的概览页引导语不再出现
  assert.ok(json.includes("看临时池"), "默认应直接渲染任务页");
  assert.ok(!json.includes("点上面的分组进入"), "概览页已移除");

  // 渲染顺序：统计 → hr → 一级页签 → hr → 二级分组标题 → 操作按钮
  assert.equal(elements[0].tag, "markdown", "第一块是统计");
  assert.equal(elements[1].tag, "hr", "统计与页签之间要有一条分割线");
  const nav = elements[2];
  assert.equal(nav.tag, "column_set");
  const labels = (nav.columns as any[]).map((col: any) => col.elements[0].text.content);
  assert.deepEqual(labels, ["任务", "版本", "任务集", "设置"], "一级分组只有这四项");
  assert.deepEqual(
    (nav.columns as any[]).map((col: any) => col.elements[0].type),
    ["primary", "default", "default", "default"],
    "只有当前页高亮",
  );
  assert.equal(elements[3].tag, "hr", "页签与二级操作之间要有一条分割线");
  const title = String(elements[4].content ?? "");
  assert.ok(title.startsWith("**任务** · "), `二级分组标题：${title}`);
  assert.equal(elements[5].tag, "column_set", "分组标题下面才是操作按钮行");

  // 切到别的页同样成立：页签高亮跟着走，标题跟着变
  for (const [page, index, label] of [
    ["versions", 1, "版本"],
    ["collections", 2, "任务集"],
    ["settings", 3, "设置"],
  ] as const) {
    const other = (buildPoolPanelCard(stats, { page, cwd: "/tmp/ws" }) as any).body.elements as any[];
    assert.equal(other[2].columns[index].elements[0].type, "primary", `${page} 页签应高亮`);
    assert.ok(String(other[4].content).startsWith(`**${label}** · `), `${page} 页标题应跟着切`);
  }
});
