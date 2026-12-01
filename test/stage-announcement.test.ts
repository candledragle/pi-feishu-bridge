/**
 * 状态播报 @ 对人的用例（阶段固定绑定 + 历史负责人字段 + 提出人降级）。
 * 背景：2026-12-01 用户要求「不需要选，根据任务流转状态自动艾特特定的人」，
 * 于是 `/pool-assign` 退出（改由 `/stage-owners` 按阶段绑定一次），
 * 但 manifest 里已存在的负责人字段仍要读到就优先用。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPlannedTask,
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

test("TC-POOL-61 readOwners 读出三个角色（历史字段仍要能读，播报优先用）", () => {
  const root = makePool();
  const created = createPlannedTask(root, { desc: "读负责人", pool: "版本池", now: new Date() });
  const dir = join(root, "规划中", created.id as string);
  // 指派命令已下线（改由 /stage-owners 按阶段绑定），但存量 manifest 里可能有这些字段，直接造数据验读取
  const data = readManifest(dir);
  data.owner_product = "甲";
  data.owner_product_open_id = "ou_a";
  data.owner_dev = "乙";
  data.owner_dev_open_id = "ou_b";
  data.owner_tester = "丙";
  data.owner_tester_open_id = "ou_c";
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(data, null, 2)}\n`);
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
  // 2026-12-01 起缺失提示只引导 /stage-owners（/pool-assign 已下线）
  assert.match(withNote, /\/stage-owners/);
  assert.doesNotMatch(withNote, /pool-assign/);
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

test("TC-POOL-67 没绑定时推进仍成功（播报降级不阻断业务）", () => {
  const { cwd, root } = makeWorkspace();
  const created = createPlannedTask(root, { desc: "没人绑定", pool: "临时池", now: new Date() });
  const out = runPoolCommand(cwd, { kind: "push", ids: [created.id as string], version: "1.6.0" }, "黄智样", "ou_h");
  assert.match(out, /已推进/);
  // 没有任务级负责人、也没有阶段绑定 → 播报只给提示，不 @ 人
  const item = {
    dir: join(root, "分析中", created.id as string),
    chatId: "oc_x",
    name: created.name as string,
    stage: "开发中" as const,
  };
  const picked = pickStageMentions(item);
  assert.deepEqual(picked.openIds, []);
  assert.match(picked.missing ?? "", /\/stage-owners/);
});
