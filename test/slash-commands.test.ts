/**
 * 飞书斜杠指令注册表单测（2026-12-03）。
 *
 * 用户诉求：「任务池相关的飞书斜杠命令只保留 /pool，其他的可以移除」，
 * 且确认「旧命令手打仍生效」——所以这里守两件事：
 * ① 注册表里任务池只剩 /pool，20 条旧命令都进了 RETIRED 名单且不再注册；
 * ② 同步时会把平台上残留的旧命令 DELETE 掉（否则用户敲 `/` 仍能看到），
 *    且只删名单里的名字、单条失败不中断整轮。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  FEISHU_SLASH_COMMANDS,
  RETIRED_SLASH_COMMANDS,
  syncSlashCommands,
} from "../src/feishu/slash-commands.ts";

type Call = { url: string; method: string; params?: Record<string, string>; data?: unknown };

/** 假 lark client：GET 返回预先给定的远程指令，其余方法只记录调用 */
function makeClient(remote: Array<{ command: string; command_id: string; description?: unknown }>, opts?: {
  failDelete?: string[];
}) {
  const calls: Call[] = [];
  const client = {
    async request(call: Call) {
      calls.push(call);
      if (call.method === "GET") {
        return { code: 0, data: { items: remote, has_more: false } };
      }
      if (call.method === "DELETE") {
        const id = call.url.split("/").pop() || "";
        if (opts?.failDelete?.includes(id)) {
          return { code: 99991663, msg: "command_id not found" };
        }
        return { code: 0, data: {} };
      }
      if (call.method === "POST") return { code: 0, data: { command_id: "new-id" } };
      if (call.method === "PATCH") return { code: 0, data: {} };
      return { code: 0, data: {} };
    },
  };
  return { client, calls };
}

const config = { language: "zh" } as any;

test("TC-POOL-110 任务池斜杠指令只注册 /pool，20 条旧命令全部进清退名单", () => {
  const registered = FEISHU_SLASH_COMMANDS.map((spec) => spec.command);
  assert.ok(registered.includes("pool"), "注册表必须保留 /pool");
  assert.equal(RETIRED_SLASH_COMMANDS.length, 20, "清退名单应为 20 条任务池旧命令");
  for (const legacy of RETIRED_SLASH_COMMANDS) {
    assert.equal(registered.includes(legacy), false, `${legacy} 已并入面板，不该再注册`);
  }
  // 主命令不受影响，别把 /req、/kb 之类误删
  for (const keep of ["new", "resume", "model", "commands", "req", "kb", "learn"]) {
    assert.ok(registered.includes(keep), `主命令 ${keep} 不能在这次改动里被删`);
  }
});

test("TC-POOL-111 同步时删除平台残留的旧命令，且不碰名单外的指令", async () => {
  const { client, calls } = makeClient([
    { command: "pool-new", command_id: "101" },
    { command: "stage-owners", command_id: "102" },
    { command: "someone-else", command_id: "103" },
    { command: "pool", command_id: "109", description: { default_value: "x" } },
  ]);
  const result = await syncSlashCommands(client, config);

  assert.equal(result.ok, true);
  assert.deepEqual(result.deleted.sort(), ["pool-new", "stage-owners"]);
  assert.deepEqual(result.deleteFailed, []);
  const deletedIds = calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/").pop());
  assert.deepEqual(deletedIds.sort(), ["101", "102"], "只删名单内的 command_id");
  // 名单外指令原样保留
  assert.equal(
    calls.some((c) => c.method === "DELETE" && c.url.endsWith("/103")),
    false,
    "名单外指令不归桥接管，不能删",
  );
  // pool 已存在且描述不同 → PATCH 更新，不重复创建
  assert.equal(result.created.includes("pool"), false, "已存在的 /pool 应走更新而不是重建");
  assert.deepEqual(result.updated, ["pool"]);
});

test("TC-POOL-112 单条删除失败不中断整轮同步，缺的指令照旧创建", async () => {
  const { client } = makeClient([{ command: "pool-new", command_id: "201" }], { failDelete: ["201"] });
  const result = await syncSlashCommands(client, config);

  assert.equal(result.ok, true, "一条删不掉不该让整轮同步算失败");
  assert.equal(result.deleteFailed.length, 1);
  assert.equal(result.deleteFailed[0].command, "pool-new");
  assert.ok(result.deleteFailed[0].reason.includes("99991663"), "失败原因要能看出平台返回码");
  assert.deepEqual(result.deleted, []);
  assert.ok(result.created.includes("pool"), "远程缺 /pool 时仍要创建");
});
