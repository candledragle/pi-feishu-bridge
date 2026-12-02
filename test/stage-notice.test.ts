/**
 * 阶段「提前 @」的用例（2026-12-02 用户要求）。
 *
 * 背景：原来 @ 人发生在阶段**已经变了**之后（桥接 5 分钟轮询播报），
 * 用户要的是「分析完成、开发之前」「开发完成、测试之前」就 @ 到对应的人。
 * 于是新增 `feishu_stage_notify` 工具 + stage-notice.ts，由流程在收尾那一刻主动发；
 * 进阶段那条播报保留，但对已经提前 @ 过的阶段不再重复 @ 同一个人。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildStageNoticeText,
  markStageNoticed,
  noticeMissingOwner,
  planStageNotice,
  readNoticedStages,
} from "../src/feishu/stage-notice.ts";
import { syncStageAnnouncements } from "../src/feishu/stage-announcement.ts";
import { writeStageOwners } from "../src/feishu/stage-owners.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";

const roots: string[] = [];

function makeWorkspace(): { cwd: string; root: string } {
  const cwd = mkdtempSync(join(tmpdir(), "pi-stage-notice-"));
  roots.push(cwd);
  const root = join(cwd, "知识库", "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  return { cwd, root };
}

/** 造一条需求目录（目录名必须等于 needId，findNeedBrief 是按目录名定位的） */
function writeNeed(root: string, stage: string, id: string, data: Record<string, unknown> = {}): string {
  const dir = join(root, stage, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "01-需求.md"), `# ${id}\n`);
  writeFileSync(
    join(dir, "manifest.json"),
    `${JSON.stringify({ id, name: "示例需求", ...data }, null, 2)}\n`,
    "utf8",
  );
  return dir;
}

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

test("TC-STAGE-91 提前 @ 文案：到哪了、下一步等谁，没绑人就提示去绑", () => {
  const dev = buildStageNoticeText({
    needId: "R-1",
    name: "动画礼物比例",
    stage: "开发中",
    version: "1.3.6",
    mentions: ["ou_dev"],
  });
  assert.match(dev, /^<at user_id="ou_dev"><\/at> ?【待开发】动画礼物比例（R-1 · 1.3\.6）/);
  assert.match(dev, /分析已完成、需求文档已定稿/);
  assert.doesNotMatch(dev, /\/stage-owners/);

  const tester = buildStageNoticeText({
    needId: "R-2",
    name: "示例",
    stage: "测试中",
    mentions: [],
    note: "先看 04-测试.md",
    missingNote: noticeMissingOwner("测试中"),
  });
  assert.match(tester, /【待测试】示例（R-2）/);
  assert.match(tester, /开发已完成（代码已合入）/);
  assert.match(tester, /先看 04-测试\.md/);
  // 没绑人时必须带上「怎么绑」，且绑定命令是对的阶段
  assert.match(tester, /\/stage-owners 测试中/);
  assert.equal(noticeMissingOwner("开发中").includes("/stage-owners 开发中"), true);
});

test("TC-STAGE-92 planStageNotice：找不到需求 / 没有需求群都不发，有群按绑定 @ 人", () => {
  const { cwd, root } = makeWorkspace();

  const missing = planStageNotice({ cwd, needId: "R-999", stage: "开发中" });
  assert.equal(missing.ok, false);
  assert.match(missing.ok === false ? missing.reason : "", /没有找到需求/);

  writeNeed(root, "分析中", "R-NOGROUP");
  const noGroup = planStageNotice({ cwd, needId: "R-NOGROUP", stage: "开发中" });
  assert.equal(noGroup.ok, false);
  assert.match(noGroup.ok === false ? noGroup.reason : "", /还没有需求群/);

  writeNeed(root, "分析中", "R-WITHGROUP", { group_chat_id: "oc_1", version: "1.3.6" });
  writeStageOwners(cwd, { 开发中: { openIds: ["ou_dev"], names: ["开发君"] } });
  const plan = planStageNotice({ cwd, needId: "R-WITHGROUP", stage: "开发中" });
  assert.equal(plan.ok, true);
  if (plan.ok) {
    assert.equal(plan.chatId, "oc_1");
    assert.match(plan.text, /<at user_id="ou_dev"><\/at>/);
    assert.match(plan.text, /1\.3\.6/);
  }

  // manifest 里已指派负责人时优先用它（与播报同一套优先级）
  const assignedDir = writeNeed(root, "分析中", "R-ASSIGNED", {
    group_chat_id: "oc_2",
    owner_dev: "老张",
    owner_dev_open_id: "ou_zhang",
  });
  assert.ok(assignedDir);
  const assigned = planStageNotice({ cwd, needId: "R-ASSIGNED", stage: "开发中" });
  assert.equal(assigned.ok, true);
  if (assigned.ok) assert.match(assigned.text, /<at user_id="ou_zhang"><\/at>/);
});

test("TC-STAGE-93 同一阶段只提前 @ 一次：noticed 之后重复调用直接拒绝", () => {
  const { cwd, root } = makeWorkspace();
  const dir = writeNeed(root, "分析中", "R-ONCE", { group_chat_id: "oc_9" });
  writeStageOwners(cwd, { 开发中: { openIds: ["ou_dev"], names: ["开发君"] } });

  const first = planStageNotice({ cwd, needId: "R-ONCE", stage: "开发中" });
  assert.equal(first.ok, true);
  assert.deepEqual(readNoticedStages(dir), []);

  assert.equal(markStageNoticed(dir, "开发中"), true);
  assert.deepEqual(readNoticedStages(dir), ["开发中"]);
  // 幂等：再记一次不会出现两条
  assert.equal(markStageNoticed(dir, "开发中"), true);
  assert.deepEqual(readNoticedStages(dir), ["开发中"]);

  const second = planStageNotice({ cwd, needId: "R-ONCE", stage: "开发中" });
  assert.equal(second.ok, false);
  assert.match(second.ok === false ? second.reason : "", /已经提前 @ 过/);

  // 另一个阶段不受影响
  const tester = planStageNotice({ cwd, needId: "R-ONCE", stage: "测试中" });
  assert.equal(tester.ok, true);
});

test("TC-STAGE-94 进阶段播报：已提前 @ 过的阶段只发文字，不再 @ 同一个人", async () => {
  const { cwd, root } = makeWorkspace();
  const dir = writeNeed(root, "开发中", "R-ANNOUNCE", {
    group_chat_id: "oc_5",
    announced_stage: "分析中",
  });
  writeStageOwners(cwd, { 开发中: { openIds: ["ou_dev"], names: ["开发君"] } });

  // 先模拟 Pi 侧已经提前 @ 过「开发中」
  markStageNoticed(dir, "开发中");

  const sent: { chatId: string; text: string }[] = [];
  const fakeTransport = {
    sendText: async (chatId: string, text: string) => {
      sent.push({ chatId, text });
    },
  } as unknown as FeishuTransport;

  const result = await syncStageAnnouncements(fakeTransport, cwd);
  assert.equal(result.announced, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, "oc_5");
  // 播报照发，但文案里没有 @
  assert.match(sent[0].text, /【状态更新】/);
  assert.doesNotMatch(sent[0].text, /<at user_id=/);
});

test("TC-STAGE-95 没提前 @ 过的阶段，播报仍按绑定 @ 人（不回退旧行为）", async () => {
  const { cwd, root } = makeWorkspace();
  writeNeed(root, "开发中", "R-PLAIN", { group_chat_id: "oc_6", announced_stage: "分析中" });
  writeStageOwners(cwd, { 开发中: { openIds: ["ou_dev"], names: ["开发君"] } });

  const sent: { chatId: string; text: string }[] = [];
  const fakeTransport = {
    sendText: async (chatId: string, text: string) => {
      sent.push({ chatId, text });
    },
  } as unknown as FeishuTransport;

  const result = await syncStageAnnouncements(fakeTransport, cwd);
  assert.equal(result.announced, 1);
  assert.match(sent[0].text, /<at user_id="ou_dev"><\/at>/);
});
