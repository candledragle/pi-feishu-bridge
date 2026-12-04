/**
 * 任务池「点了没反应」防回归用例：
 * 推进卡字段不全（没勾任务 / 版本空 / 版本格式不对）必须回一句提示，
 * 未实现的面板操作也必须刷出说明，不能静默吞掉点击。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { chdir } from "node:process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handlePoolCardCallback, poolPushSubmission } from "../src/feishu/pool-panel-callbacks.ts";
import { handlePoolPanelAction } from "../src/feishu/pool-panel-actions.ts";

const roots: string[] = [];

/** 造一个只有需求池骨架的临时工作区（各阶段目录都建好，读列表不会因缺目录报错） */
function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "pi-pool-noop-"));
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布", "已发生产", "回收站"]) {
    mkdirSync(join(root, "知识库", "需求池", stage), { recursive: true });
  }
  roots.push(root);
  return root;
}

test("TC-POOL-120 推进卡提交识别：没勾任务 / 缺版本 / 垃圾回调三种边界", () => {
  // 勾了任务但没填版本：认作提交（要提示「版本号必填」）
  assert.deepEqual(poolPushSubmission({ ids: ["R-1"], version: "" }), { taskCount: 1, versionRaw: "" });
  // 没勾任务但填了版本：ids 是空数组也算提交（要提示「先勾选任务」）
  assert.deepEqual(poolPushSubmission({ ids: [], version: "1.2.0" }), { taskCount: 0, versionRaw: "1.2.0" });
  // 飞书 form_submit 把字段包在 form 里，两种形态都要认
  assert.deepEqual(poolPushSubmission({ form: { ids: ["R-1", "R-2"], version_pick: "v1.3.6" } }), {
    taskCount: 2,
    versionRaw: "v1.3.6",
  });
  // 一个相关键都没有 = 陌生回调，不能当成「用户操作」去回提示
  assert.equal(poolPushSubmission({ op: "help" }), undefined);
  assert.equal(poolPushSubmission(null), undefined);
  assert.equal(poolPushSubmission("x"), undefined);
});

test("TC-POOL-121 推进卡一张都没勾就点确认：回面板并说清先勾任务", async () => {
  const root = tempRoot();
  const prev = process.cwd();
  chdir(root);
  try {
    const card = (await handlePoolCardCallback({
      action: {
        messageId: "om_x",
        chatId: "oc_x",
        operatorOpenId: "ou_x",
        value: {},
        formValue: { ids: [], version: "1.2.0" },
      } as any,
      transport: { sendText: async () => undefined } as any,
    })) as any;
    assert.ok(card, "必须有卡片返回，不能静默");
    const text = JSON.stringify(card.body);
    assert.ok(text.includes("还没勾选任务"), `要提示先勾任务，实际：${text.slice(0, 200)}`);
    assert.ok(text.includes("确认推进"), "提示里要说清点哪个按钮");
  } finally {
    chdir(prev);
  }
});

test("TC-POOL-122 版本号格式不对：提示按 1.2.0 填，而不是说「必填」", async () => {
  const root = tempRoot();
  const prev = process.cwd();
  chdir(root);
  try {
    const card = (await handlePoolCardCallback({
      action: {
        messageId: "om_x",
        chatId: "oc_x",
        operatorOpenId: "ou_x",
        value: {},
        formValue: { ids: ["R-1"], version: "版本一" },
      } as any,
      transport: { sendText: async () => undefined } as any,
    })) as any;
    const text = JSON.stringify(card?.body ?? {});
    assert.ok(text.includes("格式不对"), `要提示格式不对，实际：${text.slice(0, 200)}`);
    assert.ok(!text.includes("版本号必填"), "已经填了版本号，不能说必填");
  } finally {
    chdir(prev);
  }
});

test("TC-POOL-123 未实现的面板操作：刷出说明，不能返回 undefined", async () => {
  const root = tempRoot();
  const card = (await handlePoolPanelAction({
    action: { messageId: "om_x", chatId: "oc_x", operatorOpenId: "ou_x", value: {} } as any,
    panelAction: { op: "not-implemented-yet" } as any,
    cwd: root,
  })) as any;
  assert.ok(card, "未实现的操作也要回一张卡");
  const text = JSON.stringify(card.body);
  assert.ok(text.includes("暂时没有可执行的内容"), `要说明没执行，实际：${text.slice(0, 200)}`);
});

test.after(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
