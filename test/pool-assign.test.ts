/**
 * 阶段负责人指派 + 流转播报 @ 对人的用例。
 * 背景：2026-12-01 复查「任务流转到下一个人」发现两处断点——
 * ① 责任人字段恒为空，播报只能泛泛说「请负责人」；
 * ② 群内推进只拉操作人+提出人，接手的人看不到通知。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assignOwner,
  createPlannedTask,
  parsePoolCommand,
  promoteToVersion,
  readOwners,
  runPoolCommand,
  undoTask,
} from "../src/feishu/requirement-pool.ts";
import {
  MISSING_OWNER_NOTE,
  buildStageAnnouncementText,
  formatMentions,
  pickStageMentions,
} from "../src/feishu/stage-announcement.ts";
import { buildArgFormCard, buildArgFormCommand } from "../src/feishu/arg-forms.ts";
import { findMemberByName } from "../src/feishu/group-provision.ts";
import { parseBotCommand } from "../src/feishu/messages.ts";

const roots: string[] = [];

function makePool(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-pool-assign-"));
  roots.push(base);
  const root = join(base, "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  return root;
}

/** 建一个完整工作区（cwd/知识库/需求池），供需要 cwd 的命令用 */
function makeWorkspace(): { cwd: string; root: string } {
  const cwd = makeWorkspaceBase();
  const root = join(cwd, "知识库", "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  return { cwd, root };
}

function makeWorkspaceBase(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-pool-ws-"));
  roots.push(base);
  return base;
}

function readManifest(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
}

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

test("TC-POOL-59 /pool-assign 命令解析：无参走卡片，带参要三段齐全", () => {
  assert.deepEqual(parsePoolCommand("/pool-assign"), { kind: "form", form: "pool-assign" });
  assert.deepEqual(parsePoolCommand("/pool-assign 3 开发 苏文广"), {
    kind: "assign",
    ref: "3",
    role: "开发",
    name: "苏文广",
  });
  // 角色只能是产品/开发/测试
  assert.equal(parsePoolCommand("/pool-assign 3 设计 苏文广"), undefined);
  // 缺姓名
  assert.equal(parsePoolCommand("/pool-assign 3 开发"), undefined);
  // 必须带前导斜杠
  assert.equal(parsePoolCommand("pool-assign 3 开发 苏文广"), undefined);
  // 经 parseBotCommand 归到任务池命令
  const viaBot = parseBotCommand("/pool-assign 1 测试 黄智样");
  assert.equal(viaBot?.name, "requirement-pool");
});

test("TC-POOL-60 assignOwner 落盘：规划中按序号、已推进按ID，姓名与 open_id 都写", () => {
  const root = makePool();
  const first = createPlannedTask(root, { desc: "指派测试一", pool: "临时池", now: new Date("2026-12-01T02:00:00Z") });
  assert.equal(first.ok, true);

  const byRef = assignOwner(root, "1", "产品", "黄智样", "ou_huang", new Date("2026-12-01T03:00:00Z"));
  assert.equal(byRef.ok, true);
  assert.equal(byRef.stage, "规划中");
  const manifestDir = join(root, "规划中", first.id as string);
  const data = readManifest(manifestDir);
  assert.equal(data.owner_product, "黄智样");
  assert.equal(data.owner_product_open_id, "ou_huang");
  // 只改自己那一格，别人不动
  assert.equal(data.owner_dev, "");

  // 没匹配到 open_id 时要清掉旧值，避免 @ 到上一任
  assignOwner(root, first.id as string, "产品", "苏文广", undefined);
  assert.equal(readManifest(manifestDir).owner_product, "苏文广");
  assert.equal(readManifest(manifestDir).owner_product_open_id, undefined);

  // 推进后再按需求ID 指派
  const promoted = promoteToVersion(root, [first.id as string], "1.4.0", new Date("2026-12-01T04:00:00Z"));
  assert.deepEqual(promoted.promoted, [first.id]);
  const later = assignOwner(root, first.id as string, "开发", "李四", "ou_li");
  assert.equal(later.ok, true);
  assert.equal(later.stage, "分析中");
  assert.equal(readManifest(join(root, "分析中", first.id as string)).owner_dev, "李四");

  // 找不到的任务要报错，不静默
  const missing = assignOwner(root, "R-不存在", "测试", "王五", "ou_wang");
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? "", /找不到任务/);
  // 空姓名拒绝
  assert.equal(assignOwner(root, first.id as string, "测试", "   ", undefined).ok, false);
});

test("TC-POOL-61 readOwners 读出三个角色", () => {
  const root = makePool();
  const created = createPlannedTask(root, { desc: "读负责人", pool: "版本池", now: new Date() });
  const dir = join(root, "规划中", created.id as string);
  assignOwner(root, created.id as string, "产品", "甲", "ou_a");
  assignOwner(root, created.id as string, "开发", "乙", "ou_b");
  assignOwner(root, created.id as string, "测试", "丙", "ou_c");
  assert.deepEqual(readOwners(dir), {
    product: "甲",
    dev: "乙",
    tester: "丙",
    productOpenId: "ou_a",
    devOpenId: "ou_b",
    testerOpenId: "ou_c",
  });
});

test("TC-POOL-62 播报文案带 @ 与缺失提示", () => {
  const text = buildStageAnnouncementText({
    name: "示例需求",
    stage: "开发中",
    version: "1.4.0",
    mentions: ["ou_li"],
  });
  assert.match(text, /<at user_id="ou_li"><\/at> 【状态更新】示例需求（版本 1.4.0） → 开发中/);
  assert.match(text, /开发已开始/);

  assert.equal(formatMentions(["all"]), '<at user_id="all">所有人</at> ');
  assert.equal(formatMentions([]), "");
  // 重复的 open_id 只 @ 一次
  assert.equal(formatMentions(["ou_a", "ou_a"]), '<at user_id="ou_a"></at> ');

  const withNote = buildStageAnnouncementText({
    name: "示例需求",
    stage: "测试中",
    missingNote: MISSING_OWNER_NOTE,
  });
  // 2026-12-01 起缺失提示优先引导「绑定阶段固定 @ 人」，仍保留 /pool-assign 这条更细的路径
  assert.match(withNote, /\/stage-owners/);
  assert.match(withNote, /\/pool-assign/);
});

test("TC-POOL-63 pickStageMentions：按阶段挑人，没有就降级并说明", () => {
  const base = { dir: "/x", chatId: "oc_x", name: "n", stage: "分析中" as const };
  // 分析中：产品负责人优先
  assert.deepEqual(pickStageMentions({ ...base, ownerProductOpenId: "ou_p", requesterOpenId: "ou_r" }), {
    openIds: ["ou_p"],
  });
  // 分析中没指派产品 → 退回提出人（提出人天然要对齐需求）
  assert.deepEqual(pickStageMentions({ ...base, requesterOpenId: "ou_r" }), { openIds: ["ou_r"] });
  // 开发中没指派 → 不 @ 人，但要带缺失提示
  const devMissing = pickStageMentions({ ...base, stage: "开发中" });
  assert.deepEqual(devMissing.openIds, []);
  assert.match(devMissing.missing ?? "", /\/stage-owners/);
  // 有姓名没 open_id：提示里带上名字，方便追为什么 @ 不到
  const namedButNoId = pickStageMentions({ ...base, stage: "测试中", ownerTester: "王五" });
  assert.deepEqual(namedButNoId.openIds, []);
  assert.match(namedButNoId.missing ?? "", /王五/);
  // 待发布 → @所有人
  assert.deepEqual(pickStageMentions({ ...base, stage: "待发布" }), { openIds: ["all"] });
});

test("TC-POOL-64 撤销会清播报标记，重新推进能再播报一次", () => {
  const root = makePool();
  const created = createPlannedTask(root, { desc: "撤销播报", pool: "临时池", now: new Date("2026-12-01T05:00:00Z") });
  promoteToVersion(root, [created.id as string], "1.5.0", new Date("2026-12-01T06:00:00Z"));
  const stageDir = join(root, "分析中", created.id as string);
  const before = readManifest(stageDir);
  before.announced_stage = "分析中";
  before.group_chat_id = "oc_demo";
  // 手工落一次盘（不走生产写入函数，避免把断言依赖在待测代码上）
  writeFileSync(join(stageDir, "manifest.json"), `${JSON.stringify(before, null, 2)}\n`);

  const undone = undoTask(root, created.id as string, new Date("2026-12-01T07:00:00Z"));
  assert.equal(undone.ok, true);
  const back = readManifest(join(root, "规划中", created.id as string));
  assert.equal(back.announced_stage, undefined);
  // 群号要保留，撤销回复里要告诉用户去手工解散
  assert.equal(back.group_chat_id, "oc_demo");
  assert.equal(undone.groupChatId, "oc_demo");
});

/** 测试里直接落盘（不走生产写入函数，避免把断言依赖在待测代码上） */
test("TC-POOL-65 指派卡片结构 + 组装出等价命令", () => {
  const root = makePool();
  createPlannedTask(root, { desc: "卡片任务一", pool: "临时池", now: new Date() });
  const card = buildArgFormCard("pool-assign", {
    planning: [
      { id: "R-1", name: "卡片任务一", pool: "临时池", collection: "", version: "", createdAt: "", dir: "/x" },
    ],
    promoted: [{ id: "R-0", name: "已推进任务", stage: "分析中" }],
    collections: [],
    versions: [],
  });
  assert.ok(card, "有任务时必须出卡");
  const json = JSON.stringify(card);
  // 任务下拉把已推进的任务也列上（指派可能发生在任何阶段）
  assert.match(json, /R-0 · 已推进任务（分析中）/);
  assert.match(json, /产品负责人（分析阶段 @ 他）/);
  assert.match(json, /"name":"text"/);
  assert.equal(buildArgFormCommand("pool-assign", { v1: "1", v2: "开发", text: "苏文广" }), "/pool-assign 1 开发 苏文广");
  assert.equal(buildArgFormCommand("pool-assign", { v1: "1", text: "苏文广" }), undefined);

  // 没有任何任务时不出卡（调用方回退成文本）
  assert.equal(
    buildArgFormCard("pool-assign", { planning: [], promoted: [], collections: [], versions: [] }),
    undefined,
  );
});

test("TC-POOL-66 findMemberByName：精确优先、模糊唯一可用、多义给候选", () => {
  const items = [
    { openId: "ou_1", name: "苏文广" },
    { openId: "ou_2", name: "黄智样" },
    { openId: "ou_3", name: "黄小明" },
  ];
  assert.equal(findMemberByName(items, "苏文广").entry?.openId, "ou_1");
  // 模糊唯一
  assert.equal(findMemberByName(items, "文广").entry?.openId, "ou_1");
  // 模糊多义 → 不给结论，列候选
  const ambiguous = findMemberByName(items, "黄");
  assert.equal(ambiguous.entry, undefined);
  assert.deepEqual(ambiguous.candidates.sort(), ["黄小明", "黄智样"].sort());
  // 完全找不到 → 列出可指派的人，避免用户瞎猜
  const none = findMemberByName(items, "张三");
  assert.equal(none.entry, undefined);
  assert.deepEqual(none.candidates, ["苏文广", "黄智样", "黄小明"]);
});

test("TC-POOL-67 未指派时推进仍成功（播报降级不阻断业务）", () => {
  const { cwd, root } = makeWorkspace();
  createPlannedTask(root, { desc: "无人指派", pool: "临时池", now: new Date() });
  const out = runPoolCommand(cwd, { kind: "assign", ref: "1", role: "开发", name: "李四" }, "黄智样", "ou_h");
  assert.match(out, /已指派 .* 的开发负责人：李四/);
  // 没给 openId → 明确告知 @ 不到，而不是假装成功
  assert.match(out, /@ 不到/);
});
