/**
 * 阶段固定 @ 人（`/stage-owners`）单测。
 *
 * 用户诉求（2026-12-01）：「不需要选，根据任务流转状态自动艾特特定的人」——
 * 所以这里重点验两件事：① 绑定一次就落盘、能读回；② 播报取 @ 人时的优先级不会串。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BINDABLE_STAGES,
  extractMentions,
  formatStageOwners,
  parseStageOwnerCommand,
  readStageOwners,
  stageOwnersPath,
  writeStageOwners,
  type StageOwners,
} from "../src/feishu/stage-owners.ts";
import { pickStageMentions, MISSING_OWNER_NOTE } from "../src/feishu/stage-announcement.ts";

function makeCwd(): string {
  return mkdtempSync(join(tmpdir(), "pi-stage-owners-"));
}

// TC-POOL-73：命令解析四种形态
test("TC-POOL-73 解析 /stage-owners 的列表、绑定、清空与非法输入", () => {
  assert.deepEqual(parseStageOwnerCommand("/stage-owners"), { kind: "list" });
  // 别名 /pool-owners 同样可用
  assert.deepEqual(parseStageOwnerCommand("/pool-owners"), { kind: "list" });
  assert.deepEqual(parseStageOwnerCommand("/stage-owners 开发中 清空"), {
    kind: "clear",
    stage: "开发中",
  });
  assert.deepEqual(parseStageOwnerCommand("/stage-owners 测试中 clear"), {
    kind: "clear",
    stage: "测试中",
  });
  assert.deepEqual(parseStageOwnerCommand("/stage-owners  开发中   张三  李四 "), {
    kind: "bind",
    stage: "开发中",
    rawNames: ["张三", "李四"],
  });
  // 阶段名不合法 / 没有斜杠 / 空参数 / 只给阶段没给人
  assert.equal(parseStageOwnerCommand("/stage-owners 已发生产 张三"), undefined);
  assert.equal(parseStageOwnerCommand("stage-owners 开发中 张三"), undefined);
  assert.equal(parseStageOwnerCommand("/stage-owners 开发中"), undefined);
  assert.equal(parseStageOwnerCommand("/pool-new 测试任务"), undefined);
});

// TC-POOL-74：绑定落盘、读回、路径在 .pi/feishu 下
test("TC-POOL-74 绑定写入 stage-owners.json 并能原样读回", () => {
  const cwd = makeCwd();
  assert.equal(stageOwnersPath(cwd), join(cwd, ".pi", "feishu", "stage-owners.json"));
  const data: StageOwners = {
    开发中: { openIds: ["ou_dev1", "ou_dev2"], names: ["张三", "李四"] },
    待发布: { openIds: ["all"], names: [] },
  };
  const written = writeStageOwners(cwd, data);
  assert.equal(written.ok, true);
  assert.equal(existsSync(stageOwnersPath(cwd)), true);
  const back = readStageOwners(cwd);
  assert.deepEqual(back.开发中, { openIds: ["ou_dev1", "ou_dev2"], names: ["张三", "李四"] });
  assert.deepEqual(back.待发布, { openIds: ["all"], names: [] });
  // 未绑定的阶段不出现键
  assert.equal(back.分析中, undefined);
  // 覆盖写：第二次只留测试中
  const again = writeStageOwners(cwd, { 测试中: { openIds: ["ou_t1"], names: ["王五"] } });
  assert.equal(again.ok, true);
  const back2 = readStageOwners(cwd);
  assert.equal(back2.开发中, undefined);
  assert.deepEqual(back2.测试中, { openIds: ["ou_t1"], names: ["王五"] });
});

// TC-POOL-75：坏 JSON 与缺文件都降级成空配置，不抛
test("TC-POOL-75 配置损坏时读回空对象而不是抛错", () => {
  const cwd = makeCwd();
  assert.deepEqual(readStageOwners(cwd), {});
  const file = stageOwnersPath(cwd);
  writeStageOwners(cwd, { 开发中: { openIds: ["ou_1"], names: ["张三"] } });
  writeFileSync(file, "{ 这不是 json", "utf8");
  assert.deepEqual(readStageOwners(cwd), {});
  // 写完后内容确实是 JSON（不是被 .tmp 干扰）
  writeStageOwners(cwd, { 分析中: { openIds: ["ou_2"], names: ["赵六"] } });
  assert.doesNotThrow(() => JSON.parse(readFileSync(file, "utf8")));
});

// TC-POOL-76：从消息 mentions 里取 open_id
test("TC-POOL-76 extractMentions 只取带 open_id 的 @", () => {
  const got = extractMentions([
    { id: { open_id: "ou_a" }, name: "张三" },
    { id: {}, name: "无 id" },
    { id: { open_id: "ou_b" } },
    null,
  ]);
  assert.deepEqual(got, [
    { openId: "ou_a", name: "张三" },
    { openId: "ou_b", name: "" },
  ]);
  assert.deepEqual(extractMentions(undefined), []);
});

// TC-POOL-77：列表文案
test("TC-POOL-77 formatStageOwners 列出四阶段与用法", () => {
  const text = formatStageOwners({
    开发中: { openIds: ["ou_dev"], names: ["张三"] },
    待发布: { openIds: ["all"], names: [] },
  });
  assert.match(text, /【阶段固定 @ 人】/);
  for (const stage of BINDABLE_STAGES) assert.ok(text.includes(stage), `缺阶段 ${stage}`);
  assert.match(text, /开发中 — 张三/);
  assert.match(text, /待发布 — 所有人/);
  assert.match(text, /分析中 — 未绑定/);
  assert.match(text, /\/stage-owners 开发中 @张三 @李四/);
});

// TC-POOL-78：播报取 @ 人的优先级
test("TC-POOL-78 pickStageMentions 按 任务指派 > 阶段绑定 > 提出人 > 提示 取值", () => {
  const owners: StageOwners = {
    分析中: { openIds: ["ou_pm"], names: ["产品甲"] },
    开发中: { openIds: ["ou_dev"], names: ["开发乙"] },
    测试中: { openIds: ["ou_qa"], names: ["测试丙"] },
    待发布: { openIds: ["ou_rel"], names: ["发布丁"] },
  };
  const base = { dir: "/tmp/x", chatId: "oc_1", name: "需求A" };

  // 1) 任务级指派最优先（即使阶段也绑了人）
  assert.deepEqual(
    pickStageMentions({ ...base, stage: "开发中", ownerDev: "张三", ownerDevOpenId: "ou_zhangsan" }, owners).openIds,
    ["ou_zhangsan"],
  );
  // 2) 没指派 → 阶段绑定
  assert.deepEqual(pickStageMentions({ ...base, stage: "开发中" }, owners).openIds, ["ou_dev"]);
  // 3) 分析中没绑定 → 提出人
  assert.deepEqual(
    pickStageMentions({ ...base, stage: "分析中", requester: "苏文广", requesterOpenId: "ou_swg" }).openIds,
    ["ou_swg"],
  );
  // 分析中绑定了 → 用绑定，不再退回提出人
  assert.deepEqual(
    pickStageMentions({ ...base, stage: "分析中", requesterOpenId: "ou_swg" }, owners).openIds,
    ["ou_pm"],
  );
  // 4) 待发布默认 @所有人，绑了人就按绑定
  assert.deepEqual(pickStageMentions({ ...base, stage: "待发布" }).openIds, ["all"]);
  assert.deepEqual(pickStageMentions({ ...base, stage: "待发布" }, owners).openIds, ["ou_rel"]);
  // 5) 什么都没有 → 不 @，给提示
  const none = pickStageMentions({ ...base, stage: "测试中" });
  assert.deepEqual(none.openIds, []);
  assert.match(none.missing ?? "", /还没绑定/);
  assert.equal(none.missing?.startsWith(MISSING_OWNER_NOTE.slice(0, 6)), true);
  // 6) 有姓名但没 open_id（指派时没匹配到人）→ 文案带上姓名
  const named = pickStageMentions({ ...base, stage: "测试中", ownerTester: "王五" });
  assert.deepEqual(named.openIds, []);
  assert.match(named.missing ?? "", /王五/);
});
