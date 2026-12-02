/**
 * 发版审查执行器（release-review-runner）用例。
 *
 * 覆盖 TC-F-RELEASE-002-27（某套建群失败不中断）、-28（幂等复用原群 + 轮次递增）、
 * -29（僵尸轮次判定）、-35（会话失败也要 @所有人 发结语 + last_error 落盘）、-36（无待发布被拒）。
 * 全部用假 transport 与假会话运行时：不连飞书、不跑模型。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runVersionReview } from "../src/feishu/release-review-runner.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";
import type { ConversationRuntime } from "../src/feishu/runtime.ts";

const roots: string[] = [];

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function makePool(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-review-run-"));
  roots.push(base);
  const root = join(base, "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布", "已发生产"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  writeFileSync(join(root, "版本.json"), JSON.stringify([{ name: "1.0", state: "进行中", created_at: "2026-12-01T00:00:00.000Z" }]), "utf8");
  return root;
}

function addNeed(root: string, stage: string, id: string, version?: string, extra: Record<string, unknown> = {}): void {
  const dir = join(root, stage, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ id, name: `需求${id}`, stage, version, ...extra }), "utf8");
}

type Call = { url: string; method: string; data?: Record<string, unknown> };

/** 假 transport：记录全部调用；`failCreateFor` 命中名字片段时建群失败（模拟第 2 套建不出群） */
function fakeTransport(options: { failCreateFor?: string; failMessages?: boolean; failRename?: boolean } = {}) {
  const calls: Call[] = [];
  let created = 0;
  const transport = {
    async requestApi(req: { url: string; method?: string; data?: Record<string, unknown> }) {
      calls.push({ url: req.url, method: req.method ?? "GET", data: req.data });
      if (req.url === "/open-apis/im/v1/chats" && (req.method ?? "GET") === "POST") {
        const name = String(req.data?.name ?? "");
        if (options.failCreateFor && name.includes(options.failCreateFor)) throw new Error("建群失败：成员过多");
        created += 1;
        return { code: 0, data: { chat_id: `oc_rev${created}` } };
      }
      if (req.url === "/open-apis/im/v1/messages") {
        if (options.failMessages) throw new Error("群内发消息失败");
        return { code: 0, data: { message_id: "om_x" } };
      }
      if (req.url.startsWith("/open-apis/im/v1/chats/")) {
        if (options.failRename && (req.method ?? "GET") === "PUT") throw new Error("HTTP 403: no permission to rename");
        return { code: 0, data: {} };
      }
      return { code: 0, data: {} };
    },
  } as unknown as FeishuTransport;
  return { transport, calls, createdCount: () => created };
}

/** 假会话运行时：`reply` 决定模型输出，`error` 决定是否抛错 */
function fakeConversations(options: { reply?: string; error?: string; hang?: boolean } = {}): ConversationRuntime {
  return {
    async newConversation() {},
    async promptWithImages(_key: string, _prompt: string, _images: unknown[], onReply: (text: string) => Promise<void>) {
      if (options.hang) return new Promise<void>(() => {});
      if (options.error) throw new Error(options.error);
      await onReply(options.reply ?? "");
    },
  } as unknown as ConversationRuntime;
}

function sentTexts(calls: Call[]): string[] {
  return calls
    .filter((call) => call.url === "/open-apis/im/v1/messages")
    .map((call) => String(JSON.parse(String(call.data?.content ?? "{}")).text ?? ""));
}

test("TC-F-RELEASE-002-35 会话失败也要 @所有人 发结语，并把 last_error 落盘", async () => {
  const root = makePool();
  addNeed(root, "待发布", "R-A", "1.0");
  const { transport, calls } = fakeTransport();
  const suite = await runVersionReview({
    transport,
    poolRoot: root,
    version: "1.0",
    kinds: ["experience"],
    conversations: fakeConversations({ error: "模型挂了" }),
    useCard: false,
  });
  assert.equal(suite.results.length, 1);
  assert.equal(suite.results[0].ok, false);
  assert.match(String(suite.results[0].error), /模型挂了/);

  const texts = sentTexts(calls);
  const conclusion = texts[texts.length - 1];
  assert.ok(conclusion.startsWith('<at user_id="all">所有人</at>'), "失败也必须 @所有人，沉默比失败更糟");
  assert.match(conclusion, /模型挂了/, "结语要说清失败原因");

  const store = JSON.parse(readFileSync(join(root, "版本审查.json"), "utf8")) as Record<
    string,
    Record<string, { status?: string; last_error?: string; chat_id?: string; rounds?: number }>
  >;
  assert.equal(store["1.0"].experience.status, "failed");
  assert.match(String(store["1.0"].experience.last_error), /模型挂了/);
  assert.equal(store["1.0"].experience.rounds, 1);
  assert.ok(store["1.0"].experience.chat_id, "群 ID 要留下，下一轮才能复用");
});

test("TC-F-RELEASE-002-28 复用原群但改名失败：清掉旧群改新建，不许把结论发进名字不对的群", async () => {
  const root = makePool();
  addNeed(root, "待发布", "R-A", "1.0");
  writeFileSync(
    join(root, "版本审查.json"),
    JSON.stringify({ "1.0": { experience: { chat_id: "oc_stale", rounds: 1, last_run_at: "2026-12-01T00:00:00.000Z" } } }),
    "utf8",
  );
  const { transport, calls } = fakeTransport({ failRename: true });
  const suite = await runVersionReview({
    transport,
    poolRoot: root,
    version: "1.0",
    kinds: ["experience"],
    conversations: fakeConversations({ reply: "1. 首次进入白屏" }),
    useCard: false,
  });
  assert.equal(suite.results[0].ok, true, "改名失败也要换个群把审查跑完");
  assert.equal(calls.filter((call) => call.method === "POST" && call.url === "/open-apis/im/v1/chats").length, 1, "必须新建一个群");
  assert.notEqual(suite.results[0].chatId, "oc_stale", "结论不能发进名字对不上的旧群");
  const store = JSON.parse(readFileSync(join(root, "版本审查.json"), "utf8")) as any;
  assert.equal(store["1.0"].experience.chat_id, suite.results[0].chatId, "新群要落盘，下一轮复用它");
});

test("TC-F-RELEASE-002-36 版本内没有待发布需求：直接拒绝，不建群也不起会话", async () => {
  const root = makePool();
  addNeed(root, "已发生产", "R-DONE", "1.0");
  const { transport, calls } = fakeTransport();
  const suite = await runVersionReview({
    transport,
    poolRoot: root,
    version: "1.0",
    kinds: ["experience", "google"],
    conversations: fakeConversations({ reply: "不该跑到这里" }),
    useCard: false,
  });
  assert.equal(suite.results.length, 0);
  assert.match(String(suite.error), /没有「待发布」的需求/);
  assert.equal(calls.filter((call) => call.url === "/open-apis/im/v1/chats").length, 0, "不建群");
  assert.equal(sentTexts(calls).length, 0, "不发消息");
});

test("TC-F-RELEASE-002-27 第 2 套建群失败：其余照跑，失败那套有原因且不发完成结语", async () => {
  const root = makePool();
  addNeed(root, "待发布", "R-A", "1.0");
  const { transport, calls } = fakeTransport({ failCreateFor: "新旧版本审查" });
  const suite = await runVersionReview({
    transport,
    poolRoot: root,
    version: "1.0",
    kinds: ["experience", "compat", "google"],
    conversations: fakeConversations({ reply: "1. 没有问题" }),
    useCard: false,
  });
  assert.deepEqual(suite.results.map((item) => item.ok), [true, false, true], "第 2 套失败不能拖垮第 1、3 套");
  assert.match(String(suite.results[1].error), /建群失败/);
  assert.equal(suite.results[1].chatId, undefined, "没建出群就没有 chat_id");

  const conclusions = sentTexts(calls).filter((text) => text.startsWith('<at user_id="all">所有人</at>'));
  // 成功的两套各一条结语；失败那套没群，发不出结语 —— 但结果里必须写清原因
  assert.equal(conclusions.length, 2);
});

test("TC-F-RELEASE-002-28 同一套第二次跑：复用原群（改名 + 补人）且轮次递增，会话 key 带轮次", async () => {
  const root = makePool();
  addNeed(root, "待发布", "R-A", "1.0", { requester: "ou_req" });
  writeFileSync(
    join(root, "版本审查.json"),
    JSON.stringify({ "1.0": { experience: { chat_id: "oc_rev1", rounds: 1, status: "done", last_run_at: "2026-12-01T00:00:00.000Z" } } }),
    "utf8",
  );
  const { transport, calls, createdCount } = fakeTransport();
  const suite = await runVersionReview({
    transport,
    poolRoot: root,
    version: "1.0",
    kinds: ["experience"],
    conversations: fakeConversations({ reply: "1. 没有问题" }),
    useCard: false,
  });
  assert.equal(suite.results[0].ok, true);
  assert.equal(suite.results[0].round, 2, "轮次递增：每轮独立会话，避免上一轮结论污染");
  assert.equal(createdCount(), 0, "复用原群，不许每次新建");
  assert.ok(calls.some((call) => call.method === "PUT" && call.url.includes("oc_rev1")), "群名要重新对齐口径名");
  assert.ok(
    calls.some((call) => call.url.includes("/members")),
    "成员要补齐：版本推进后可能又多了提出人",
  );
});

test("TC-F-RELEASE-002-29 上一轮还 running：5 分钟前拒绝、3 小时前按僵尸重跑", async () => {
  const root = makePool();
  addNeed(root, "待发布", "R-A", "1.0");
  const recent = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  writeFileSync(
    join(root, "版本审查.json"),
    JSON.stringify({ "1.0": { experience: { chat_id: "oc_rev1", rounds: 1, status: "running", started_at: recent } } }),
    "utf8",
  );
  const first = await runVersionReview({
    transport: fakeTransport().transport,
    poolRoot: root,
    version: "1.0",
    kinds: ["experience"],
    conversations: fakeConversations({ reply: "不该跑" }),
    useCard: false,
  });
  assert.equal(first.results[0].ok, false);
  assert.match(String(first.results[0].error), /上一轮还在跑|15 分钟/);

  const stale = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  writeFileSync(
    join(root, "版本审查.json"),
    JSON.stringify({ "1.0": { experience: { chat_id: "oc_rev1", rounds: 1, status: "running", started_at: stale } } }),
    "utf8",
  );
  const second = await runVersionReview({
    transport: fakeTransport().transport,
    poolRoot: root,
    version: "1.0",
    kinds: ["experience"],
    conversations: fakeConversations({ reply: "1. 没有问题" }),
    useCard: false,
  });
  assert.equal(second.results[0].ok, true, "进程被杀留下的 running 不能永远卡住这一套");
  assert.equal(second.results[0].round, 2);
});

test("TC-F-RELEASE-002-48 单套超时按失败处理并继续下一套", async () => {
  const root = makePool();
  addNeed(root, "待发布", "R-A", "1.0");
  const { transport } = fakeTransport();
  const suite = await runVersionReview({
    transport,
    poolRoot: root,
    version: "1.0",
    kinds: ["experience"],
    conversations: fakeConversations({ hang: true }),
    timeoutMs: 20,
    useCard: false,
  });
  assert.equal(suite.results[0].ok, false);
  assert.match(String(suite.results[0].error), /分钟没跑完|没跑完/);
});
