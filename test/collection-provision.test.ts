/**
 * 归集执行层（applyCollectionAssignment）的用例（TC-POOL-135/136/137/138/139/142/144/149/150/153/154）。
 *
 * 全部走真实文件系统（临时目录）+ 假 transport：执行层要读盘、写字段、建群、改名、发说明，
 * 只有 transport 换成记录器，其余全是真代码 —— 这样「两字段是否同写」「群里有没有收到说明」都能断言。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyCollectionAssignment } from "../src/feishu/collection-provision.ts";
import { handleDraftAddCard, handleNlNewCard } from "../src/feishu/pool-intent-actions.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";

type Call = { url: string; method: string; data?: unknown };

function makeTransport(calls: Call[], fail = false): FeishuTransport {
  return {
    requestApi: async (input: Call) => {
      calls.push({ url: input.url, method: input.method, data: input.data });
      if (fail) return { code: 400, msg: "create chat failed" };
      return { code: 0, msg: "success", data: { chat_id: "oc_new_group" } };
    },
    uploadImageResource: async () => "img_key",
    sendText: async () => ({ ok: true }),
    replyText: async () => ({ ok: true }),
    createCard: async () => true,
  } as unknown as FeishuTransport;
}

const roots: string[] = [];

/** 造一个工作区：root/知识库/需求池/<stage>/<id>/manifest.json */
function makeWorkspace(): { root: string; pool: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-collection-"));
  roots.push(root);
  const pool = join(root, "知识库", "需求池");
  mkdirSync(pool, { recursive: true });
  writeFileSync(join(pool, "版本.json"), "[]\n", "utf8");
  writeFileSync(join(pool, "任务集.json"), `${JSON.stringify({ collections: [] }, null, 2)}\n`, "utf8");
  return { root, pool };
}

function addTask(pool: string, stage: string, manifest: Record<string, unknown>): string {
  const dir = join(pool, stage, String(manifest.id));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  writeFileSync(join(dir, "01-需求.md"), "# 需求\n\n背景与要做的事\n", "utf8");
  return dir;
}

function readManifest(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
}

function callUrls(calls: Call[]): string[] {
  return calls.map((call) => call.url);
}

test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test("TC-POOL-135 规划中任务入版本集：搬分析中、两字段同写、建群一次", async () => {
  const { root, pool } = makeWorkspace();
  addTask(pool, "规划中", { id: "R-20261206-a", name: "甲", stage: "规划中", pool: "临时池", collection: "", version: "" });
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261206-a",
    collection: "v1.3.7",
    operatorOpenId: "ou_operator",
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  const moved = readManifest(join(pool, "分析中", "R-20261206-a"));
  assert.equal(moved.collection, "v1.3.7");
  assert.equal(moved.version, "v1.3.7");
  assert.equal(moved.stage, "分析中");
  // 群：建群一次（POST /open-apis/im/v1/chats）+ 群号写回 manifest
  assert.equal(callUrls(calls).filter((url) => url.endsWith("/open-apis/im/v1/chats")).length, 1);
  assert.equal(moved.group_chat_id, "oc_new_group");
  assert.ok(result.lines.some((line) => line.includes("已建群")), result.lines.join("|"));
});

test("TC-POOL-136 已关闭版本：拒绝且不写任何字段、不建群", async () => {
  const { root, pool } = makeWorkspace();
  addTask(pool, "规划中", { id: "R-20261206-b", name: "乙", stage: "规划中", pool: "临时池", collection: "", version: "" });
  writeFileSync(
    join(pool, "版本.json"),
    `${JSON.stringify([{ name: "v1.3.7", state: "已关闭", created_at: "2026-12-01T00:00:00.000Z" }], null, 2)}\n`,
    "utf8",
  );
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261206-b",
    collection: "1.3.7",
  });
  assert.equal(result.ok, false);
  const kept = readManifest(join(pool, "规划中", "R-20261206-b"));
  assert.equal(kept.collection, "");
  assert.equal(kept.version, "");
  assert.equal(calls.length, 0);
  assert.ok(result.lines.join("").includes("已关闭"), result.lines.join("|"));
});

test("TC-POOL-137 已在同版本：不写字段、不建群、回复无需重复推进", async () => {
  const { root, pool } = makeWorkspace();
  const dir = addTask(pool, "分析中", {
    id: "R-20261206-c",
    name: "丙",
    stage: "分析中",
    collection: "v1.3.7",
    version: "v1.3.7",
    updated_at: "2026-12-01T00:00:00.000Z",
  });
  const before = readManifest(dir);
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261206-c",
    collection: "v1.3.7",
  });
  assert.equal(result.ok, true);
  assert.equal(readManifest(dir).updated_at, before.updated_at);
  assert.equal(calls.length, 0);
  assert.ok(result.lines.join("").includes("无需重复推进"));
});

test("TC-POOL-138 分析中换版本：两字段同改、阶段不变、群改名并发说明", async () => {
  const { root, pool } = makeWorkspace();
  const dir = addTask(pool, "分析中", {
    id: "R-20261206-d",
    name: "丁",
    stage: "分析中",
    collection: "v1.3.6",
    version: "v1.3.6",
    group_chat_id: "oc_d",
  });
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261206-d",
    collection: "v1.3.7",
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  const moved = readManifest(dir);
  assert.equal(moved.version, "v1.3.7");
  assert.equal(moved.collection, "v1.3.7");
  assert.equal(moved.stage, "分析中");
  // 改名走 PUT /chats/<id>（必须恰好一次：重复改名会连发多条系统消息），说明走 POST /messages
  assert.equal(
    callUrls(calls).filter((url) => url.endsWith("/open-apis/im/v1/chats/oc_d")).length,
    1,
    callUrls(calls).join(","),
  );
  assert.ok(callUrls(calls).some((url) => url.endsWith("/open-apis/im/v1/messages")));
});

test("TC-POOL-139 分析中移入普通集：清两字段、群保留、发移出说明", async () => {
  const { root, pool } = makeWorkspace();
  const dir = addTask(pool, "分析中", {
    id: "R-20261206-e",
    name: "戊",
    stage: "分析中",
    collection: "v1.3.7",
    version: "v1.3.7",
    group_chat_id: "oc_e",
  });
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261206-e",
    collection: "性能优化",
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  const moved = readManifest(dir);
  assert.equal(moved.collection, "性能优化");
  assert.equal(moved.version, "");
  // 群保留（group_chat_id 不动）、没有解散群接口调用
  assert.equal(moved.group_chat_id, "oc_e");
  assert.ok(!callUrls(calls).some((url) => url.includes("chats/oc_e") && url.includes("delete")));
  assert.ok(callUrls(calls).some((url) => url.endsWith("/open-apis/im/v1/messages")));
});

test("TC-POOL-142 建群失败：退回规划中、不写 version、回复带原因", async () => {
  const { root, pool } = makeWorkspace();
  addTask(pool, "规划中", { id: "R-20261206-f", name: "己", stage: "规划中", pool: "临时池", collection: "", version: "" });
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls, true),
    cwd: root,
    taskRef: "R-20261206-f",
    collection: "v1.3.7",
  });
  // 设计 D10：建群失败即回滚 —— 任务退回规划中、version 不写、collection 指向目标集
  assert.equal(result.ok, false);
  const kept = readManifest(join(pool, "规划中", "R-20261206-f"));
  assert.equal(kept.stage, "规划中");
  assert.equal(kept.version, "");
  assert.equal(kept.collection, "v1.3.7");
  assert.ok(result.lines.some((line) => line.includes("退回规划中")), result.lines.join("|"));
  // 失败原因要落到 manifest 里，否则事后只能翻日志才知道为什么没群
  assert.ok(String(kept.group_error ?? "").length > 0, JSON.stringify(kept));
});

test("TC-POOL-144 集名写 1.3.7 而归一命中已关闭 v1.3.7：拒绝且不新建版本", async () => {
  const { root, pool } = makeWorkspace();
  addTask(pool, "规划中", { id: "R-20261206-g", name: "庚", stage: "规划中", pool: "临时池", collection: "", version: "" });
  writeFileSync(
    join(pool, "版本.json"),
    `${JSON.stringify([{ name: "v1.3.7", state: "已关闭", created_at: "2026-12-01T00:00:00.000Z" }], null, 2)}\n`,
    "utf8",
  );
  const result = await applyCollectionAssignment({
    transport: makeTransport([]),
    cwd: root,
    taskRef: "R-20261206-g",
    collection: "1.3.7",
  });
  assert.equal(result.ok, false);
  const versions = JSON.parse(readFileSync(join(pool, "版本.json"), "utf8")) as Array<{ name: string }>;
  assert.deepEqual(versions.map((item) => item.name), ["v1.3.7"]);
});

test("TC-POOL-149 存量「规划中 + version 残留」改入普通集：清 version 并发说明", async () => {
  const { root, pool } = makeWorkspace();
  const dir = addTask(pool, "规划中", {
    id: "R-20261206-h",
    name: "辛",
    stage: "规划中",
    collection: "",
    version: "v1.3.6",
    group_chat_id: "oc_h",
  });
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261206-h",
    collection: "性能优化",
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  const moved = readManifest(dir);
  assert.equal(moved.collection, "性能优化");
  assert.equal(moved.version, "");
  assert.ok(callUrls(calls).some((url) => url.endsWith("/open-apis/im/v1/messages")));
});

test("TC-POOL-153 历史数据「集是版本号、version 为空」退集：按集名识别为版本集", async () => {
  const { root, pool } = makeWorkspace();
  const dir = addTask(pool, "开发中", {
    id: "R-20261206-i",
    name: "壬",
    stage: "开发中",
    collection: "v1.3.7",
    version: "",
    group_chat_id: "oc_i",
  });
  const result = await applyCollectionAssignment({
    transport: makeTransport([]),
    cwd: root,
    taskRef: "R-20261206-i",
    collection: "",
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  const moved = readManifest(dir);
  assert.equal(moved.collection, "");
  assert.equal(moved.version, "");
  assert.ok(result.lines.join("").includes("移出"), result.lines.join("|"));
});

test("TC-POOL-154 任务只在「已发生产」目录：拒绝改归属、不写字段", async () => {
  const { root, pool } = makeWorkspace();
  const dir = addTask(pool, "已发生产", {
    id: "R-20261206-j",
    name: "癸",
    stage: "已发生产",
    collection: "v1.3.6",
    version: "v1.3.6",
  });
  const before = readManifest(dir);
  const result = await applyCollectionAssignment({
    transport: makeTransport([]),
    cwd: root,
    taskRef: "R-20261206-j",
    collection: "v1.3.7",
  });
  assert.equal(result.ok, false);
  assert.deepEqual(readManifest(dir), before);
  assert.ok(result.lines.join("").includes("已上线"), result.lines.join("|"));
});

test("TC-POOL-141 草稿入池：版本集建群推进，非版本集建规划中任务并随集建群", async () => {
  const { root, pool } = makeWorkspace();
  mkdirSync(join(pool, "规划中"), { recursive: true });
  const draftDir = join(root, ".pi", "feishu");
  mkdirSync(draftDir, { recursive: true });
  writeFileSync(
    join(draftDir, "pool-draft.json"),
    `${JSON.stringify({ title: "草稿任务", desc: "草稿任务的一句说明" }, null, 2)}\n`,
    "utf8",
  );

  // ① 版本集：草稿落库后必须推进到分析中并建群（与 /task-move 走同一条编排）
  const calls: Call[] = [];
  const transport = makeTransport(calls);
  const sent: string[] = [];
  (transport as unknown as { sendText: (chat: string, text: string) => Promise<{ ok: boolean }> }).sendText = async (_chat, text) => {
    sent.push(text);
    return { ok: true };
  };
  await handleDraftAddCard({
    action: { chatId: "oc_chat", value: { op: "draft-add" }, formValue: { pool: "临时池", collection: "v1.3.7" } } as never,
    transport,
    cwd: root,
  });
  assert.ok(sent.join("\n").includes("已按草稿入临时池"), sent.join("\n"));
  assert.ok(callUrls(calls).includes("/open-apis/im/v1/chats"), `版本集必须建群：${callUrls(calls).join(",")}`);
  const promotedIds = readdirSync(join(pool, "分析中"));
  assert.equal(promotedIds.length, 1, `应当推进到分析中：${promotedIds.join(",")}`);
  const promoted = readManifest(join(pool, "分析中", promotedIds[0]));
  assert.deepEqual([promoted.collection, promoted.version, promoted.stage], ["v1.3.7", "v1.3.7", "分析中"]);
  assert.ok(String(sent.join("\n")).includes("推进到版本"), sent.join("\n"));
  // 落库成功要立刻删草稿，否则下次 /pool-add 会重复入池
  assert.equal(existsSync(join(draftDir, "pool-draft.json")), false);

  // ② 非版本集：建规划中任务，并随集建群（2026-12-06 口径变更：没有群也要建群）
  writeFileSync(
    join(draftDir, "pool-draft.json"),
    `${JSON.stringify({ title: "草稿任务二", desc: "第二个草稿" }, null, 2)}\n`,
    "utf8",
  );
  const calls2: Call[] = [];
  const transport2 = makeTransport(calls2);
  (transport2 as unknown as { sendText: (chat: string, text: string) => Promise<{ ok: boolean }> }).sendText = async () => ({ ok: true });
  await handleDraftAddCard({
    action: { chatId: "oc_chat", value: { op: "draft-add" }, formValue: { pool: "临时池", collection: "线上问题" } } as never,
    transport: transport2,
    cwd: root,
  });
  const creates2 = calls2.filter((call) => call.url === "/open-apis/im/v1/chats" && call.method === "POST");
  assert.equal(creates2.length, 1, `普通任务集也要建群且只建一次：${JSON.stringify(callUrls(calls2))}`);
  assert.ok(
    String((creates2[0]?.data as { name?: string } | undefined)?.name ?? "").startsWith("线上问题-"),
    `群名要带集名：${JSON.stringify(creates2[0]?.data)}`,
  );
  const planned = readdirSync(join(pool, "规划中"));
  assert.equal(planned.length, 1, `应当只在规划中建一条：${planned.join(",")}`);
  const plannedManifest = readManifest(join(pool, "规划中", planned[0]));
  assert.equal(plannedManifest.collection, "线上问题");
  assert.equal(plannedManifest.group_chat_id, "oc_new_group");
});

/** nl-new 卡片：value 带会话与工作区，表单字段平铺 */
function nlAction(value: Record<string, unknown>, form: Record<string, unknown>) {
  return { action: { chatId: "oc_chat", value: { op: "nl-new", session: "p2p", ...value }, formValue: form } as never };
}

test("TC-POOL-141b 自然语言建任务：集名与另填版本冲突时拒绝，且不建任务", async () => {
  const { root, pool } = makeWorkspace();
  mkdirSync(join(pool, "规划中"), { recursive: true });
  const sent: string[] = [];
  const calls: Call[] = [];
  const transport = makeTransport(calls);
  (transport as unknown as { sendText: (chat: string, text: string) => Promise<{ ok: boolean }> }).sendText = async (_c, text) => {
    sent.push(text);
    return { ok: true };
  };
  await handleNlNewCard({
    ...nlAction({}, { nl_desc: "一句话需求", nl_collection: "v1.3.7", nl_version_input: "1.3.8" }),
    transport,
    cwd: root,
  });
  assert.ok(sent.join("\n").includes("只留一个"), sent.join("\n"));
  assert.deepEqual(readdirSync(join(pool, "规划中")), [], "冲突时不该建出任务");
  assert.equal(callUrls(calls).includes("/open-apis/im/v1/chats"), false);
});

test("TC-POOL-141c 自然语言建任务：版本集以集名为准推进建群（忽略另填同值版本号）", async () => {
  const { root, pool } = makeWorkspace();
  mkdirSync(join(pool, "规划中"), { recursive: true });
  const sent: string[] = [];
  const calls: Call[] = [];
  const transport = makeTransport(calls);
  (transport as unknown as { sendText: (chat: string, text: string) => Promise<{ ok: boolean }> }).sendText = async (_c, text) => {
    sent.push(text);
    return { ok: true };
  };
  await handleNlNewCard({
    ...nlAction({}, { nl_desc: "版本集里的新需求", nl_collection: "v1.3.7", nl_version_input: "1.3.7" }),
    transport,
    cwd: root,
  });
  assert.ok(callUrls(calls).includes("/open-apis/im/v1/chats"), `版本集要建群：${callUrls(calls).join(",")}`);
  const ids = readdirSync(join(pool, "分析中"));
  assert.equal(ids.length, 1, ids.join(","));
  const manifest = readManifest(join(pool, "分析中", ids[0]));
  assert.deepEqual([manifest.collection, manifest.version, manifest.stage], ["v1.3.7", "v1.3.7", "分析中"]);
  assert.ok(sent.join("\n").includes("推进到版本"), sent.join("\n"));
});

test("TC-POOL-141d 自然语言建任务：版本已关闭时只提示，不建群不推进", async () => {
  const { root, pool } = makeWorkspace();
  mkdirSync(join(pool, "规划中"), { recursive: true });
  writeFileSync(
    join(pool, "版本.json"),
    `${JSON.stringify([{ name: "v1.3.8", state: "已关闭", created_at: "2026-12-01T00:00:00.000Z" }], null, 2)}\n`,
    "utf8",
  );
  const sent: string[] = [];
  const calls: Call[] = [];
  const transport = makeTransport(calls);
  (transport as unknown as { sendText: (chat: string, text: string) => Promise<{ ok: boolean }> }).sendText = async (_c, text) => {
    sent.push(text);
    return { ok: true };
  };
  await handleNlNewCard({
    ...nlAction({}, { nl_desc: "想推到已关闭版本", nl_version: "v1.3.8", nl_group: "yes" }),
    transport,
    cwd: root,
  });
  assert.ok(sent.join("\n").includes("已关闭"), sent.join("\n"));
  assert.equal(callUrls(calls).includes("/open-apis/im/v1/chats"), false, "已关闭版本不建群");
  const analyzeDir = join(pool, "分析中");
  assert.equal(existsSync(analyzeDir) ? readdirSync(analyzeDir).length : 0, 0, "不该推进到分析中");
});

test("TC-POOL-150 分析中退回未归集：两字段清空、群保留、发移出说明", async () => {
  const { root, pool } = makeWorkspace();
  const dir = addTask(pool, "分析中", {
    id: "R-20261206-i",
    name: "壬",
    stage: "分析中",
    collection: "v1.3.7",
    version: "v1.3.7",
    group_chat_id: "oc_i",
  });
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261206-i",
    collection: "",
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  const kept = readManifest(dir);
  assert.equal(kept.version, "");
  assert.equal(kept.collection, "");
  assert.equal(kept.stage, "分析中", "退集不该改阶段");
  assert.equal(kept.group_chat_id, "oc_i", "群要保留，历史消息是凭证");
  assert.ok(
    callUrls(calls).some((url) => url.endsWith("/open-apis/im/v1/messages")),
    `要发移出说明：${callUrls(calls).join(",")}`,
  );
  assert.ok(result.lines.join("\n").includes("现在是未归集"), result.lines.join("|"));
});
