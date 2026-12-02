// 用例ID：TC-BRIDGE-GUARD-01 ~ 05
//
// 背景（2026-12-02 实测）：模型偶尔会把「发卡片」的工具调用手写成正文 XML，
// 桥接照常把这段文字发进群，用户看到 `<feishu_ask>questions: [...]</feishu_ask>` 一堆乱码，
// 还会误以为是桥接把卡片弄丢了。这里钉住「清洗 + 记录标签名」的行为。
import { test } from "node:test";
import assert from "node:assert/strict";
import { stripToolTagLeak } from "../src/feishu/tool-tag-guard.ts";

test("TC-BRIDGE-GUARD-01 成对标签整块删除，并记录标签名", () => {
  const input = [
    "要不要为这一页补一份设计稿，需要你定一下 👇",
    "",
    "<feishu_ask>",
    'questions: [{"header":"设计稿","question":"要不要出稿？"}]',
    "</feishu_ask>",
  ].join("\n");
  const result = stripToolTagLeak(input);
  assert.deepEqual(result.leaked, ["feishu_ask"]);
  assert.ok(!result.cleaned.includes("feishu_ask"));
  assert.ok(!result.cleaned.includes("questions:"));
  assert.ok(result.cleaned.startsWith("要不要为这一页补一份设计稿"));
  assert.ok(result.removedChars > 0);
});

test("TC-BRIDGE-GUARD-02 只有开标签（没闭合）时，从标签处删到文末", () => {
  const input = "先说明一下。\n\n<feishu_ask>\nquestions: [{\"header\":\"x\"}]";
  const result = stripToolTagLeak(input);
  assert.deepEqual(result.leaked, ["feishu_ask"]);
  assert.equal(result.cleaned.trim(), "先说明一下。");
});

test("TC-BRIDGE-GUARD-03 多个不同标签全部记录，正文其余内容保留", () => {
  const input = [
    "开头",
    "<invoke>{\"name\":\"x\"}</invoke>",
    "中间",
    "<tool_call>{\"id\":1}</tool_call>",
    "结尾",
  ].join("\n");
  const result = stripToolTagLeak(input);
  assert.deepEqual(result.leaked.sort(), ["invoke", "tool_call"]);
  assert.ok(result.cleaned.includes("开头"));
  assert.ok(result.cleaned.includes("中间"));
  assert.ok(result.cleaned.includes("结尾"));
});

test("TC-BRIDGE-GUARD-04 不含工具标签的正常正文原样返回", () => {
  const input = [
    "🛠 页面改了什么",
    "1. 换成 ui-kit 骨架",
    "链接：https://example.com/a?x=1&y=<2>",
    "代码：`<div class=\"ui-kit\">`",
  ].join("\n");
  const result = stripToolTagLeak(input);
  assert.deepEqual(result.leaked, []);
  assert.equal(result.cleaned, input);
  assert.equal(result.removedChars, 0);
});

test("TC-BRIDGE-GUARD-05 空串与纯空白不抛错", () => {
  for (const input of ["", "   \n\n  "]) {
    const result = stripToolTagLeak(input);
    assert.deepEqual(result.leaked, []);
    assert.equal(result.removedChars, 0);
  }
});
