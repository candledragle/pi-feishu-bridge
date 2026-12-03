/**
 * 阶段固定 @ 人：人员选择器表单 + open_id 提交解析。
 *
 * 背景（2026-12-03 用户要求「阶段固定 @ 人 姓名要下拉」）：原来姓名是自由输入框，
 * 用户得凭记忆写姓名、还会因重名失败；改成飞书 2.0 的 `multi_select_person`（值就是 open_id），
 * `@所有人` 另用勾选器 `checker` 表达。本文件守住这两点，以及旧卡的兼容路径。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPoolPanelCard } from "../src/feishu/pool-cards.ts";
import { handlePoolCardCallback } from "../src/feishu/pool-panel-callbacks.ts";
import { readStageOwners } from "../src/feishu/stage-owners.ts";

const roots: string[] = [];

test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** 建一个带 知识库/需求池 的临时工作区（handlePoolCardCallback 只认 process.cwd()） */
function workspace(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-stage-owners-"));
  mkdirSync(join(base, "知识库", "需求池"), { recursive: true });
  roots.push(base);
  return base;
}

const EMPTY_STATS = { tempCount: 0, versionCount: 0, collectionCount: 0, looseCount: 0 };

test("TC-POOL-115 阶段 @ 人表单是人员选择器（姓名下拉）+ @所有人勾选器", () => {
  const card = buildPoolPanelCard(EMPTY_STATS, {
    form: { kind: "stage-owners" },
    members: [
      { openId: "ou_a", name: "张三" },
      { openId: "ou_b", name: "李四" },
    ],
  }) as any;
  const form = (card.body.elements as any[]).find((el) => el.tag === "form");
  assert.ok(form, "表单必须在卡片根层（2.0 的 form 不能塞进折叠面板）");

  const person = form.elements.find((el: any) => el.name === "v2");
  assert.equal(person.tag, "multi_select_person", "姓名必须是人员选择器，不能再是 input");
  assert.deepEqual(person.options, [{ value: "ou_a" }, { value: "ou_b" }], "候选项直接用名录的 open_id");
  assert.equal(person.required, false, "勾了「@所有人」时不必选人，必填由提交侧二选一校验");

  const all = form.elements.find((el: any) => el.name === "all");
  assert.equal(all.tag, "checker", "@所有人 不是一个人，人员选择器选不出来");
  assert.equal(all.checked, false);

  // 名录为空时 options 传空数组：飞书会自动列「会话内成员」兜底，不能整个字段消失
  const empty = buildPoolPanelCard(EMPTY_STATS, { form: { kind: "stage-owners" } }) as any;
  const emptyForm = (empty.body.elements as any[]).find((el) => el.tag === "form");
  assert.deepEqual(emptyForm.elements.find((el: any) => el.name === "v2").options, []);
});

test("TC-POOL-116 提交按 open_id 绑定，@所有人走勾选器，旧卡姓名仍兼容", async () => {
  const root = workspace();
  const prev = process.cwd();
  process.chdir(root);
  // 名录：scopes 给用户 id，users/batch 给姓名（resolveMemberDirectory 的两步）
  const transport = {
    requestApi: async ({ url }: { url: string }) => {
      if (url.includes("/contact/v3/scopes")) {
        return { data: { user_ids: ["ou_a", "ou_b"], department_ids: [] } };
      }
      return {
        data: {
          items: [
            { open_id: "ou_a", name: "张三" },
            { open_id: "ou_b", name: "李四" },
          ],
        },
      };
    },
  } as any;
  const submit = (formValue: Record<string, unknown>) =>
    handlePoolCardCallback({
      action: { chatId: "oc_x", operatorOpenId: "ou_op", value: { op: "stage-owners-bind" }, formValue } as any,
      transport,
    });

  try {
    // ① 人员选择器提交 open_id 数组：直接落库，名字只用名录补展示
    const card = await submit({ v1: "开发中", v2: ["ou_b"] });
    assert.ok(card, "提交后要回一张刷新后的面板卡");
    assert.deepEqual(readStageOwners(root)["开发中"], { openIds: ["ou_b"], names: ["李四"] });

    // ② 勾选器 = @所有人
    await submit({ v1: "测试中", v2: [], all: true });
    assert.deepEqual(readStageOwners(root)["测试中"], { openIds: ["all"], names: [] });

    // ③ 人没选、全员也没勾 → 给可执行提示，不写配置
    const warn = (await submit({ v1: "待发布", v2: [] })) as any;
    assert.ok(JSON.stringify(warn).includes("先选择器里选人"), "没选人要提示怎么操作");
    assert.equal(readStageOwners(root)["待发布"], undefined);

    // ④ 升级前发出去的旧卡仍回字符串姓名：保留按姓名反查的路径
    await submit({ v1: "分析中", v2: "张三" });
    assert.deepEqual(readStageOwners(root)["分析中"], { openIds: ["ou_a"], names: ["张三"] });
  } finally {
    process.chdir(prev);
  }
});
