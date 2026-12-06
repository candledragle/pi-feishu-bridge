/**
 * `parseBotCommand` 对需求清单命令的识别（需求 R-20261128-飞书斜杠需求筛选，TC-REQLIST-01~04 的接线部分）。
 *
 * 2026-12-06 用户要求「去掉优先级这个功能」：`/req-p0`~`/req-p3` 四条命令随功能一起删除，
 * 本文件相应把「九条命令」改成「六条命令」，并新增一条**反向**用例 ——
 * 老命令必须彻底失效（不能悄悄退化成「列全部」或「当成普通文本回一句」），否则用户以为筛选还在。
 *
 * 为什么单独一个文件：`test/messages.test.ts` 不存在，`parseBotCommand` 的既有用例散在
 * `test/restart.test.ts` / `test/thinking.test.ts` 里；新增需求清单命令属于「桥接连线」，
 * 与纯函数逻辑分开，出问题时一眼能定位是「没识别」还是「读池/排版错」。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { getCommandList, parseBotCommand } from "../src/feishu/messages.ts";

test("六条需求清单命令都被 parseBotCommand 识别，判别字段是 name", () => {
  const cases: Array<[string, unknown]> = [
    ["/req-analysis", { kind: "status", status: "分析中" }],
    ["/req-dev", { kind: "status", status: "开发中" }],
    ["/req-test", { kind: "status", status: "测试中" }],
    ["/req-release", { kind: "status", status: "待发布" }],
    ["/req-by 苏文广", { kind: "requester", name: "苏文广" }],
    ["/req-by", { kind: "requester-missing" }],
  ];
  for (const [text, query] of cases) {
    const parsed = parseBotCommand(text);
    assert.equal(parsed?.name, "requirement-list", `${text} 应识别为需求清单命令`);
    assert.deepEqual(
      parsed && parsed.name === "requirement-list" ? parsed.query : undefined,
      query,
      `${text} 的筛选意图不对`,
    );
  }
});

test("优先级命令已删除：/req-p0~p3 不再被识别，也不再出现在 /commands", () => {
  for (const text of ["/req-p0", "/req-p1", "/req-p2", "/req-p3"]) {
    assert.equal(parseBotCommand(text), undefined, `${text} 应失效（功能已删除）`);
  }
  const list = getCommandList();
  for (const command of ["/req-p0", "/req-p1", "/req-p2", "/req-p3"]) {
    assert.ok(!list.includes(command), `/commands 不该再列出 ${command}`);
  }
  assert.ok(!list.includes("按优先级"), "/commands 里不该再出现优先级说明");
});

test("不抢既有命令：/req、/req 新、/req-devx、普通文本一律原样放行", () => {
  // /req 由 Pi 侧处理（飞书不派发，斜杠文本透传给模型），桥接不得占用
  assert.equal(parseBotCommand("/req"), undefined);
  assert.equal(parseBotCommand("/req 新 货币监控表"), undefined);
  assert.equal(parseBotCommand("/req-devx"), undefined);
  // 状态命令忽略多余参数（与 02-设计.md §4 「多余参数忽略照常执行」一致）
  assert.deepEqual(parseBotCommand("/req-analysis 额外参数"), {
    name: "requirement-list",
    query: { kind: "status", status: "分析中" },
  });
  assert.equal(parseBotCommand("给我列一下开发中的需求"), undefined);
});

test("既有桥接命令不受影响", () => {
  assert.deepEqual(parseBotCommand("/new"), { name: "new" });
  assert.deepEqual(parseBotCommand("/restart force"), { name: "restart", force: true });
  assert.deepEqual(parseBotCommand("/workspace /Users/kiki/doger"), {
    name: "workspace",
    path: "/Users/kiki/doger",
  });
});

test("/commands 列表里能看到六条需求清单命令", () => {
  const list = getCommandList();
  for (const command of [
    "/req-analysis",
    "/req-dev",
    "/req-test",
    "/req-release",
    "/req-by",
  ]) {
    assert.ok(list.includes(command), `/commands 缺少 ${command}`);
  }
  assert.ok(list.includes("【需求清单（仅私聊）】"));
});
