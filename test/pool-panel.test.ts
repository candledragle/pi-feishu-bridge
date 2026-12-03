/**
 * 任务池交互优化用例：按钮面板、列表序号、撤销推进。
 * 只测纯逻辑与磁盘读写，不联网。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPlannedTask,
  formatPoolList,
  parsePoolCommand,
  planningTaskList,
  promoteToVersion,
  resolveTaskRefs,
  runPoolCommand,
  undoTask,
} from "../src/feishu/requirement-pool.ts";
import { ensureCollection } from "../src/feishu/collections.ts";
import {
  buildPoolPanelCard,
  parsePoolPanelActionValue,
  poolHelpText,
} from "../src/feishu/pool-cards.ts";

const roots: string[] = [];

test("TC-POOL-94 面板新建任务可选任务集，不选则不归集", () => {
  // 有任务集：下拉里先放「不归集」，再列现有集（集不属于池，只显示集名）
  const card = buildPoolPanelCard({
    tempCount: 1,
    versionCount: 0,
    collectionCount: 1,
    looseCount: 0,
    collections: [{ name: "测试集" }],
  });
  const form = (card.elements as any[]).find((el) => el.name === "pool_new_form");
  assert.ok(form, "缺新建任务表单");
  const select = (form.elements as any[]).find((el: any) => el.name === "collection");
  assert.ok(select, "有任务集时应出现任务集下拉");
  assert.deepEqual(
    (select.options as any[]).map((opt) => opt.value),
    ["__none__", "测试集"],
  );
  assert.equal(select.options[1].text.content, "测试集", "集名全局唯一，不再带池后缀");

  // 不选 = 不归集（显式标记与空值都归成空串）
  assert.deepEqual(parsePoolPanelActionValue({ op: "new" }, { desc: "X", collection: "__none__" }), {
    op: "new",
    pool: "临时池",
    desc: "X",
    collection: "",
  });
  // 选了集就带进创建入参
  assert.deepEqual(parsePoolPanelActionValue({ op: "new" }, { desc: "X", collection: "测试集" }), {
    op: "new",
    pool: "临时池",
    desc: "X",
    collection: "测试集",
  });

  // 没建过任何集：不渲染一个只有「不归集」的下拉
  const bare = buildPoolPanelCard({ tempCount: 0, versionCount: 0, collectionCount: 0, looseCount: 0 });
  const bareForm = (bare.elements as any[]).find((el) => el.name === "pool_new_form");
  assert.equal((bareForm.elements as any[]).some((el: any) => el.name === "collection"), false);
});

function makePool(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-panel-"));
  roots.push(base);
  const root = join(base, "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  return root;
}

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const NOW = new Date("2026-12-02T03:00:00.000Z");

test("TC-POOL-29 /pool 与 /pool-undo 解析", () => {
  assert.deepEqual(parsePoolCommand("/pool"), { kind: "panel" });
  assert.deepEqual(parsePoolCommand("/pool-undo 3"), { kind: "undo", ref: "3" });
  assert.deepEqual(parsePoolCommand("/pool-undo #2"), { kind: "undo", ref: "#2" });
  assert.deepEqual(parsePoolCommand("/pool-undo R-20261201-登录页"), { kind: "undo", ref: "R-20261201-登录页" });
  // 带多余参数不认；不带参数则发参数卡片（不再是「提示用法」）
  assert.equal(parsePoolCommand("/pool 额外"), undefined);
  assert.deepEqual(parsePoolCommand("/pool-undo"), { kind: "form", form: "pool-undo" });
  assert.deepEqual(parsePoolCommand("/pool-move"), { kind: "form", form: "pool-move" });
  assert.deepEqual(parsePoolCommand("/task-move"), { kind: "form", form: "task-move" });
  assert.deepEqual(parsePoolCommand("/collection-move"), { kind: "form", form: "collection-move" });
  assert.deepEqual(parsePoolCommand("/collection-rename"), { kind: "form", form: "collection-rename" });
  assert.deepEqual(parsePoolCommand("/collection-new"), { kind: "form", form: "collection-new" });
  // 只给一半参数仍然算非法（发卡片只发生在「完全没参数」时）
  assert.equal(parsePoolCommand("/pool-move 3"), undefined);
  assert.equal(parsePoolCommand("/task-move 3"), undefined);
  assert.equal(parsePoolCommand("pool"), undefined);
});

test("TC-POOL-30 面板卡片：有新建表单 + 五个按钮", () => {
  const card = buildPoolPanelCard({ tempCount: 3, versionCount: 5, collectionCount: 2, looseCount: 4 });
  assert.equal((card.header as any).title.content, "任务池面板");
  const json = JSON.stringify(card);
  // 摘要里带四个数字
  for (const expect of ["临时池 3 条", "版本池 5 条", "任务集 2 个", "未归集 4 条"]) {
    assert.ok(json.includes(expect), `卡片缺少摘要「${expect}」`);
  }
  const elements = card.elements as any[];
  const form = elements.find((el) => el.tag === "form");
  assert.ok(form, "缺少新建任务表单");
  assert.equal(form.name, "pool_new_form");
  // 输入框长度受飞书约束（≤1000），我们给 200
  assert.equal(form.elements[0].max_length, 200);
  const action = elements.find((el) => el.tag === "action");
  assert.ok(action, "缺少按钮行");
  // 按钮分两行摆（一行 5 个在窄屏会挤）；合并后按顺序校
  const allButtons = elements
    .filter((el) => el.tag === "action")
    .flatMap((el: any) => el.actions);
  const ops = allButtons.map((btn: any) => btn.value.op);
  assert.deepEqual(
    ops,
    ["list", "list", "list", "collections", "push-card", "help"],
    "第三个 list 是「看全部任务」（不带 pool），collections 是任务集按钮",
  );
  // 建任务集是独立 form，字段名与建任务那个 form 错开，否则 formValue 按 name 合并会串味
  const colForm = elements.find((el) => el.name === "pool_collection_form");
  assert.ok(colForm, "缺少建任务集表单");
  const colInput = (colForm as any).elements.find((el: any) => el.tag === "input");
  assert.equal(colInput.name, "collection_name");
  assert.equal(colInput.max_length, 30, "集名上限与 ensureCollection 保持一致（30 字）");
  // 任务集与池解耦：建集表单里不再有「挂在哪个池」的下拉
  const colSelect = (colForm as any).elements.find((el: any) => el.tag === "select_static");
  assert.equal(colSelect, undefined, "建任务集表单不应再有池下拉");
  assert.equal((colForm as any).elements.at(-1).value.op, "collection-new");
});

test("TC-POOL-31 面板回调解析：新建 / 看池 / 帮助 / 未知", () => {
  assert.deepEqual(
    parsePoolPanelActionValue({ op: "new" }, { desc: "  登录页 卡顿 ", pool: "版本池" }),
    { op: "new", pool: "版本池", desc: "登录页 卡顿", collection: "" },
  );
  // 描述为空时不认（避免建出「未命名任务」）
  assert.equal(parsePoolPanelActionValue({ op: "new" }, { desc: "   " }), undefined);
  // 池缺省落临时池，任务集缺省 = 不归集
  assert.deepEqual(parsePoolPanelActionValue({ op: "new" }, { desc: "X" }), {
    op: "new",
    pool: "临时池",
    desc: "X",
    collection: "",
  });
  assert.deepEqual(parsePoolPanelActionValue({ op: "list", pool: "版本池" }), { op: "list", pool: "版本池" });
  assert.deepEqual(parsePoolPanelActionValue({ op: "help" }), { op: "help" });
  assert.equal(parsePoolPanelActionValue({ op: "不存在" }), undefined);
  assert.equal(parsePoolPanelActionValue(undefined), undefined);
});

test("TC-POOL-32 序号解析：数字 / #数字 / 逗号混合 / 越界", () => {
  const root = makePool();
  const a = createPlannedTask(root, { desc: "任务A", pool: "临时池", now: NOW });
  const b = createPlannedTask(root, { desc: "任务B", pool: "版本池", now: NOW });
  const c = createPlannedTask(root, { desc: "任务C", pool: "临时池", now: NOW });
  const list = planningTaskList(root);
  assert.deepEqual(
    list.map((t) => t.id),
    [c.id, b.id, a.id], // 按创建时间倒序
  );

  assert.deepEqual(resolveTaskRefs(root, ["1"]).ids, [c.id]);
  assert.deepEqual(resolveTaskRefs(root, ["#2"]).ids, [b.id]);
  assert.deepEqual(resolveTaskRefs(root, ["1", "3"]).ids, [c.id, a.id]);
  // 非数字按 ID 原样透传
  assert.deepEqual(resolveTaskRefs(root, ["R-20260101-x"]).ids, ["R-20260101-x"]);
  const out = resolveTaskRefs(root, ["9"]);
  assert.equal(out.ids.length, 0);
  assert.ok(out.errors[0].includes("超出范围"));
});

test("TC-POOL-33 撤销推进：分析中退回规划中并清版本，重复撤销报错", () => {
  const root = makePool();
  const task = createPlannedTask(root, { desc: "推错了", pool: "版本池", now: NOW });
  const pushed = promoteToVersion(root, [task.id!], "1.4.0", NOW);
  assert.deepEqual(pushed.promoted, [task.id!]);

  const undone = undoTask(root, task.id!, NOW);
  assert.equal(undone.ok, true);
  assert.equal(undone.fromStage, "分析中");
  const manifest = JSON.parse(readFileSync(join(root, "规划中", task.id!, "manifest.json"), "utf8"));
  assert.equal(manifest.stage, "规划中");
  assert.equal(manifest.version, undefined);
  assert.equal(manifest.avatar_stage, undefined);
  // 池不变，还留在版本池
  assert.equal(manifest.pool, "版本池");

  // 再撤一次：本来就在规划中
  const again = undoTask(root, task.id!, NOW);
  assert.equal(again.ok, false);
  assert.ok((again.error ?? "").includes("本来就在规划中"));
});

test("TC-POOL-34 撤销支持序号，且 runPoolCommand 直接可用", () => {
  const base = mkdtempSync(join(tmpdir(), "pi-panel-cwd-"));
  roots.push(base);
  const root = join(base, "知识库", "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  const created = runPoolCommand(base, { kind: "new", pool: "临时池", desc: "按序号撤销" });
  assert.ok(created.includes("已加入临时池"), created);
  const pushed = runPoolCommand(base, { kind: "push", ids: ["1"], version: "1.5.0" });
  assert.ok(pushed.includes("已推进到"), pushed);
  const text = runPoolCommand(base, { kind: "undo", ref: "1" });
  assert.ok(text.includes("退回规划中"), text);
  // 规划中清单里还能看到它
  const list = runPoolCommand(base, { kind: "list", pool: "临时池" });
  assert.ok(list.includes("按序号撤销"), list);
  assert.ok(list.includes("可以直接用序号"), list);
});

test("TC-POOL-35 命令说明覆盖全部池命令（含 /version-complete）", () => {
  const help = poolHelpText();
  // 与 requirement-pool.ts 的 POOL_COMMAND_NAMES 逐条对齐：漏一条就是用户看不到入口
  const all = [
    "/pool ",
    "/pool-undo",
    "/pool-new",
    "/pool-edit",
    "/pool-add",
    "/stage-owners",
    "/pool-temp",
    "/pool-version",
    "/pool-push",
    "/pool-move",
    "/version-list",
    "/pool-sync",
    "/version-new",
    "/version-close",
    "/version-complete",
    "/collection-rename",
    "/collection-delete",
    "/collection-new",
    "/collection-list",
    "/task-move",
    "/collection-move",
  ];
  for (const cmd of all) {
    assert.ok(help.includes(cmd), `说明缺少 ${cmd}`);
  }
  // 不存在 /pool-list 这条命令，说明里也不能写它
  assert.equal(help.includes("/pool-list"), false, "help 里不能出现不存在的 /pool-list");
});

test("TC-POOL-35b 新建任务提示把序号指向真实命令（不出现 /pool-list）", () => {
  const base = mkdtempSync(join(tmpdir(), "pi-panel-hint-"));
  roots.push(base);
  const root = join(base, "知识库", "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  const text = runPoolCommand(base, { kind: "new", pool: "临时池", desc: "测试提示语" });
  assert.ok(text.includes("/pool-temp"), text);
  assert.equal(text.includes("/pool-list"), false, text);
});

test("TC-POOL-36 面板回调解析：看任务集 / 建任务集（含空名）", () => {
  // 「看任务集」不带参数
  assert.deepEqual(parsePoolPanelActionValue({ op: "collections" }), { op: "collections" });
  // 建任务集：集名去空白；旧卡片残留的 collection_pool 字段被忽略（任务集不属于池）
  assert.deepEqual(
    parsePoolPanelActionValue(
      { op: "collection-new" },
      { collection_name: "  测试集 ", collection_pool: "版本池" },
    ),
    { op: "collection-new", name: "测试集" },
  );
  assert.deepEqual(
    parsePoolPanelActionValue({ op: "collection-new" }, { collection_name: "测试集" }),
    { op: "collection-new", name: "测试集" },
  );
  // 空名字不能返回 undefined（否则点了按钮什么反应都没有），要交给上层报错
  assert.deepEqual(
    parsePoolPanelActionValue({ op: "collection-new" }, { collection_name: "   " }),
    { op: "collection-new", name: "" },
  );
  // 超长集名按 30 字截断，避免写进 任务集.json 后被 ensureCollection 拒
  const long = parsePoolPanelActionValue(
    { op: "collection-new" },
    { collection_name: "甲".repeat(40) },
  );
  assert.equal(long && long.op === "collection-new" ? long.name.length : -1, 30);
});

test("TC-POOL-37 池里没任务时，清单也要露出任务集", () => {
  const root = makePool();
  assert.equal(ensureCollection(root, "测试集", NOW).created, true);
  // 传了 poolRoot：空池也要带出集名，否则「建过集却哪儿都看不到」
  const text = formatPoolList("临时池", [], root);
  assert.ok(text.includes("暂无任务"), text);
  assert.ok(text.includes("测试集"), text);
  // 不传 poolRoot 保持旧文案，老调用点与老断言不受影响
  assert.equal(formatPoolList("临时池", []), "临时池 · 暂无任务。");
  // 集不属于池：另一个池的空清单也会列出同一个集（这是本次改造的预期行为）
  assert.ok(formatPoolList("版本池", [], root).includes("测试集"));
});
