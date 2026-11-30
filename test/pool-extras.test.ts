/**
 * 任务池的卡片、建群与 feedback 入池（纯逻辑部分）。
 * 覆盖：勾选卡片的表单结构与上限、回调 value 解析、群名与 @所有人 文案、多维表格字段压缩。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_CARD_TASKS,
  buildPoolPushCard,
  normalizeVersion,
  parsePoolPushActionValue,
} from "../src/feishu/pool-cards.ts";
import { buildAnnouncementText, buildGroupName } from "../src/feishu/group-provision.ts";
import { parseFeedbackRecords } from "../src/feishu/feedback-intake.ts";
import { isPoolCommandName, parsePoolCommand, type PoolTask } from "../src/feishu/requirement-pool.ts";

function task(i: number): PoolTask {
  return {
    id: `R-20261130-t${i}`,
    name: `任务${i}`,
    pool: "版本池",
    version: "",
    createdAt: "2026-11-30T02:00:00.000Z",
    dir: `/tmp/x/${i}`,
  };
}

test("TC-POOL-12 勾选卡片：表单含多选/版本号/提交按钮，且选项不超过上限", () => {
  const card = buildPoolPushCard([task(1), task(2)]) as any;
  assert.ok(card);
  const form = card.elements.find((e: any) => e.tag === "form");
  assert.ok(form, "必须用 form 容器，否则提交拿不到表单字段");
  const names = form.elements.map((e: any) => e.name);
  assert.deepEqual(names, ["ids", "version", "submit"]);
  const select = form.elements[0];
  assert.equal(select.tag, "multi_select_static", "勾选必须靠多选控件");
  assert.equal(select.options.length, 2);
  const input = form.elements[1];
  assert.equal(input.max_length, 20);
  assert.equal(form.elements[2].action_type, "form_submit");

  const many = buildPoolPushCard(Array.from({ length: MAX_CARD_TASKS + 5 }, (_, i) => task(i + 1))) as any;
  const manyForm = many.elements.find((e: any) => e.tag === "form");
  assert.equal(manyForm.elements[0].options.length, MAX_CARD_TASKS);
  assert.equal(buildPoolPushCard([]), undefined, "没有任务不该发空白卡片");
});

test("TC-POOL-13 卡片回调解析：认 formValue/平铺两种形态，去重并校验版本号", () => {
  assert.deepEqual(parsePoolPushActionValue({ ids: ["R-b", "R-a", "R-a"], version: "1.2.0" }), {
    ids: ["R-b", "R-a"],
    version: "1.2.0",
  });
  assert.deepEqual(parsePoolPushActionValue({ form: { ids: ["R-a"], version: "v1.2" } }), {
    ids: ["R-a"],
    version: "v1.2",
  });
  assert.equal(parsePoolPushActionValue({ ids: [], version: "1.2.0" }), undefined);
  assert.equal(parsePoolPushActionValue({ ids: ["R-a"], version: "1.2.0; rm -rf /" }), undefined);
  assert.equal(parsePoolPushActionValue("junk"), undefined);
  assert.equal(normalizeVersion("  1.2.0 "), "1.2.0");
  assert.equal(normalizeVersion("1.2.0/../x"), undefined);
});

test("TC-POOL-14 群名与群内文案：日期前缀、长度上限、@所有人 与背景", () => {
  const now = new Date(2026, 10, 30, 10, 0, 0);
  assert.equal(buildGroupName(now, "任务管理面板"), "2026-11-30-任务管理面板");
  const long = buildGroupName(now, "长".repeat(80));
  assert.ok(long.length <= 60, `群名超长：${long.length}`);
  const text = buildAnnouncementText({ id: "R-20261130-a", name: "任务管理面板", desc: "要把池子管起来" });
  assert.ok(text.includes('<at user_id="all">所有人</at>'));
  assert.ok(text.includes("【需求背景】") && text.includes("要把池子管起来"));
  assert.ok(buildAnnouncementText({ id: "x", name: "空描述" }).includes("需求描述待补充"));
});

test("TC-POOL-15 feedback 记录解析：富文本数组/缺字段回退/非数组返回空", () => {
  const records = parseFeedbackRecords({
    data: {
      items: [
        { record_id: "rec1", fields: { 问题描述: [{ type: "text", text: "闪退" }], 类型: "Bug反馈", 反馈时间: 1790000000000 } },
        { record_id: "rec2", fields: { 问题描述: "登录失败", 反馈时间: "1791447120000" } },
        { fields: { 问题描述: "没有记录ID要跳过" } },
      ],
    },
  });
  assert.equal(records.length, 2);
  assert.equal(records[0].desc, "闪退");
  assert.equal(records[0].type, "Bug反馈");
  assert.ok(records[0].reportedAt?.startsWith("2026-"));
  assert.equal(records[1].desc, "登录失败");
  // 实测 fields 里「反馈时间」是字符串时间戳，必须也能转成 ISO
  assert.ok(records[1].reportedAt?.startsWith("2026-"), `字符串时间戳没转成 ISO：${records[1].reportedAt}`);
  assert.deepEqual(parseFeedbackRecords({}), []);
});

test("TC-POOL-16 命令解析：无参 /pool-push 出卡片、/pool-sync 与面板名单", () => {
  assert.deepEqual(parsePoolCommand("/pool-push"), { kind: "card" });
  assert.deepEqual(parsePoolCommand("/pool-sync"), { kind: "sync" });
  assert.equal(parsePoolCommand("/pool-sync 多余参数"), undefined);
  assert.deepEqual(parsePoolCommand("/pool-push R-a 1.2.0"), { kind: "push", ids: ["R-a"], version: "1.2.0" });
  assert.ok(isPoolCommandName("pool-sync"));
});
