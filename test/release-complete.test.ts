/**
 * 版本完结（release-complete）用例。
 *
 * 覆盖 TC-F-RELEASE-002-24/25/26（阻塞、播报失败、播报群取法）、-37~-41（判据顺序与文案）、-46（重复点幂等）、
 * -47（未配 chat_id 时按群名兜底）。全部用假 transport，不连飞书。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  completeVersion,
  formatCompleteReply,
  resetAnnounceChatCache,
  resolveChat,
} from "../src/feishu/release-complete.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";
import { readVersions } from "../src/feishu/versions.ts";

const roots: string[] = [];

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function makePool(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-complete-"));
  roots.push(base);
  const root = join(base, "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布", "已发生产"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  writeFileSync(
    join(root, "版本.json"),
    JSON.stringify([
      { name: "1.3.6", state: "进行中", created_at: "2026-12-01T00:00:00.000Z" },
      { name: "1.4.0", state: "进行中", created_at: "2026-12-01T00:00:00.000Z" },
    ]),
    "utf8",
  );
  resetAnnounceChatCache();
  return root;
}

function addNeed(root: string, stage: string, id: string, version?: string): void {
  const dir = join(root, stage, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ id, name: `需求${id}`, stage, version }), "utf8");
}

type ChatPage = { items: Array<{ chat_id: string; name: string }>; has_more?: boolean; page_token?: string };

/** 假 transport：`chatPages` 决定群列表翻页行为，`failMessages` 模拟发群消息失败 */
function fakeTransport(options: { chatPages?: ChatPage[]; failMessages?: boolean; noOpsGroup?: boolean } = {}) {
  const sent: Array<{ chatId: string; text: string }> = [];
  const calls: string[] = [];
  const pages = options.chatPages ?? (options.noOpsGroup ? [] : [{ items: [{ chat_id: "oc_ops", name: "运营&项目沟通群" }] }]);
  const transport = {
    async requestApi(req: { url: string; method?: string; params?: Record<string, unknown>; data?: Record<string, unknown> }) {
      calls.push(`${req.method ?? "GET"} ${req.url}`);
      if (req.url === "/open-apis/im/v1/messages") {
        if (options.failMessages) throw new Error("HTTP 400: chat not found");
        sent.push({
          chatId: String(req.data?.receive_id ?? ""),
          text: String(JSON.parse(String(req.data?.content ?? "{}")).text ?? ""),
        });
        return { code: 0, data: { message_id: "om_test" } };
      }
      if (req.url === "/open-apis/im/v1/chats") {
        const token = typeof req.params?.page_token === "string" ? req.params.page_token : "";
        const page = token ? pages[Number(token)] : pages[0];
        return { code: 0, data: page ?? { items: [], has_more: false } };
      }
      return { code: 0 };
    },
  } as unknown as FeishuTransport;
  return { transport, sent, calls };
}

test("TC-F-RELEASE-002-24 还有未上线需求时拒绝完成，列出阻塞项且不播报", async () => {
  const root = makePool();
  addNeed(root, "已发生产", "R-OK", "1.3.6");
  addNeed(root, "待发布", "R-LATE", "1.3.6");
  const { transport, sent } = fakeTransport();
  const result = await completeVersion({ transport, poolRoot: root, version: "1.3.6" });
  assert.equal(result.ok, false);
  assert.deepEqual((result.blockers ?? []).map((task) => task.id), ["R-LATE"]);
  assert.equal(sent.length, 0, "没关成就不能播报");
  assert.equal(readVersions(root).find((v) => v.name === "1.3.6")?.state, "进行中");
  assert.match(formatCompleteReply(result, "1.3.6"), /还不能完成|未完成/);
});

test("TC-F-RELEASE-002-25 关闭成功但播报群找不到：版本照样关闭，回执说清没播出去", async () => {
  const root = makePool();
  addNeed(root, "已发生产", "R-OK", "1.3.6");
  const { transport, sent } = fakeTransport({ chatPages: [{ items: [{ chat_id: "oc_other", name: "别的群" }] }] });
  const result = await completeVersion({ transport, poolRoot: root, version: "1.3.6" });
  assert.equal(result.ok, true, "播报失败不能把已发生的关闭说成没关");
  assert.ok(result.announceError, "要带出失败原因");
  assert.equal(sent.length, 0);
  assert.equal(readVersions(root).find((v) => v.name === "1.3.6")?.state, "已关闭");
  assert.match(formatCompleteReply(result, "1.3.6"), /播报没发出去/);
});

test("TC-F-RELEASE-002-26 播报群取法：配置直取不查列表 / 列表翻页 / 找不到不抛", async () => {
  const { transport, calls } = fakeTransport();
  const byConfig = await resolveChat(transport, { chatId: "oc_cfg" });
  assert.deepEqual(byConfig, { ok: true, chatId: "oc_cfg" });
  assert.equal(calls.length, 0, "配了 chat_id 就不该再查群列表");

  resetAnnounceChatCache();
  const paged = fakeTransport({
    chatPages: [
      { items: [{ chat_id: "oc_a", name: "群A" }], has_more: true, page_token: "1" },
      { items: [{ chat_id: "oc_ops", name: "运营&项目沟通群" }], has_more: false },
    ],
  });
  const second = await resolveChat(paged.transport, {});
  assert.deepEqual(second, { ok: true, chatId: "oc_ops" }, "目标群在第二页也要翻到");
  assert.equal(paged.calls.filter((call) => call.includes("/open-apis/im/v1/chats")).length, 2);

  resetAnnounceChatCache();
  const missing = fakeTransport({ chatPages: [{ items: [], has_more: false }] });
  const none = await resolveChat(missing.transport, {});
  assert.equal(none.ok, false, "找不到要回 ok:false，不能抛异常把整个关闭流程带崩");
  assert.match(String(none.error), /运营&项目沟通群/);
});

test("TC-F-RELEASE-002-37 版本内全上线但全局有未归属待发布：拒绝并点名那条需求", async () => {
  const root = makePool();
  addNeed(root, "已发生产", "R-OK", "1.3.6");
  addNeed(root, "待发布", "R-FLOAT"); // 未归属任何版本（存量真实形态）
  const { transport, sent } = fakeTransport();
  const result = await completeVersion({ transport, poolRoot: root, version: "1.3.6" });
  assert.equal(result.ok, false, "漏一条待发布需求上门也不能算这个版本完结");
  assert.ok((result.unassignedPending ?? []).some((task) => task.id === "R-FLOAT"), "未归属的那条要单独带出来");
  assert.match(formatCompleteReply(result, "1.3.6"), /未归属/);
  assert.equal(sent.length, 0);
});

test("TC-F-RELEASE-002-38 关闭记录落盘：关闭人 / 姓名 / 时间读回不丢", async () => {
  const root = makePool();
  addNeed(root, "已发生产", "R-OK", "1.3.6");
  const { transport, sent } = fakeTransport();
  const result = await completeVersion({
    transport,
    poolRoot: root,
    version: "1.3.6",
    operatorOpenId: "ou_owner",
    operatorName: "苏文广",
    announceChatId: "oc_ops",
    now: new Date("2026-12-02T10:00:00.000Z"),
  });
  assert.equal(result.ok, true);
  assert.equal(sent[0].chatId, "oc_ops");
  assert.ok(sent[0].text.startsWith('<at user_id="all">所有人</at>'), "播报必须 @所有人");
  assert.match(sent[0].text, /1\.3\.6/);

  const record = readVersions(root).find((v) => v.name === "1.3.6");
  assert.equal(record?.state, "已关闭");
  assert.equal(record?.closed_by, "ou_owner", "关闭人要落盘：出问题得能追到人");
  assert.equal(record?.closed_by_name, "苏文广");
  assert.equal(record?.closed_at, "2026-12-02T10:00:00.000Z");
  assert.equal(record?.closed_reason, undefined, "正常完成不写原因");
});

test("TC-F-RELEASE-002-39 有需求的版本带 --force 也拒绝：force 只对空版本开", async () => {
  const root = makePool();
  addNeed(root, "待发布", "R-LATE", "1.3.6");
  const { transport, sent } = fakeTransport();
  const result = await completeVersion({ transport, poolRoot: root, version: "1.3.6", force: true });
  assert.equal(result.ok, false);
  assert.equal(sent.length, 0);
  assert.equal(readVersions(root).find((v) => v.name === "1.3.6")?.state, "进行中");
});

test("TC-F-RELEASE-002-40 空版本但全局有未归属待发布：--force 也拒绝并报数量", async () => {
  const root = makePool();
  addNeed(root, "待发布", "R-F1");
  addNeed(root, "待发布", "R-F2");
  const { transport, sent } = fakeTransport();
  const result = await completeVersion({ transport, poolRoot: root, version: "1.4.0", force: true });
  assert.equal(result.ok, false);
  assert.equal((result.unassignedPending ?? []).length, 2);
  assert.match(formatCompleteReply(result, "1.4.0"), /未归属/);
  assert.equal(sent.length, 0);
});

test("TC-F-RELEASE-002-41 空版本 + 无未归属 + --force：关闭并写原因，播报说明无需求", async () => {
  const root = makePool();
  const { transport, sent } = fakeTransport();
  const result = await completeVersion({
    transport,
    poolRoot: root,
    version: "1.4.0",
    force: true,
    forceReason: "版本计划取消，没有需求",
    now: new Date("2026-12-02T11:00:00.000Z"),
  });
  assert.equal(result.ok, true);
  const record = readVersions(root).find((v) => v.name === "1.4.0");
  assert.equal(record?.state, "已关闭");
  assert.equal(record?.closed_reason, "版本计划取消，没有需求");
  assert.match(sent[0].text, /本版本无需求/);
});

test("TC-F-RELEASE-002-47 未配 chat_id 时按群名兜底找到运营群照常播报", async () => {
  const root = makePool();
  addNeed(root, "已发生产", "R-OK", "1.3.6");
  const { transport, sent } = fakeTransport();
  const result = await completeVersion({ transport, poolRoot: root, version: "1.3.6" });
  assert.equal(result.ok, true);
  assert.equal(result.announceError, undefined);
  assert.equal(sent[0].chatId, "oc_ops", "没配 chat_id 也要能播出去");
});

test("TC-F-RELEASE-002-46 已关闭版本再点：幂等成功，并补发一次播报（上次可能没发出去）", async () => {
  const root = makePool();
  addNeed(root, "已发生产", "R-OK", "1.3.6");
  const first = fakeTransport();
  await completeVersion({ transport: first.transport, poolRoot: root, version: "1.3.6" });
  const second = fakeTransport();
  const again = await completeVersion({ transport: second.transport, poolRoot: root, version: "1.3.6" });
  assert.equal(again.ok, true);
  assert.equal(again.already, true);
  // 重跑就是「重试播报」的唯一路径：必须恰好补发 1 次，既不能不发也不能刷屏
  assert.equal(second.sent.length, 1, "重试必须真的补发一条播报");
  assert.match(formatCompleteReply(again, "1.3.6"), /已补发一次播报/, "回执要说清补发成功，不能只说「无需重复操作」");
  assert.match(second.sent[0].text, /v1\.3\.6/);
  assert.match(second.sent[0].text, /需求：/, "播报要列出需求名");
});

test("TC-F-RELEASE-002-46 首次播报失败后把机器人拉进群再重试：第二次成功播报", async () => {
  const root = makePool();
  addNeed(root, "已发生产", "R-OK", "1.3.6");
  // 第一次：查不到运营群（机器人还没被拉进去）
  const failing = fakeTransport({ noOpsGroup: true });
  const first = await completeVersion({ transport: failing.transport, poolRoot: root, version: "1.3.6" });
  assert.equal(first.ok, true, "播报失败不影响版本关闭");
  assert.ok(first.announceError);
  assert.match(
    formatCompleteReply(first, "1.3.6"),
    /仍然失败|没发出去/,
    "补发失败也要在回执里说清，否则用户不知道还能怎么救",
  );
  // 已关闭版本再关一次、且补发仍失败：走 already 分支，必须说清失败原因与下一步
  const failingAgain = fakeTransport({ noOpsGroup: true });
  const third = await completeVersion({
    transport: failingAgain.transport,
    poolRoot: root,
    version: "1.3.6",
  });
  assert.equal(third.already, true);
  assert.ok(third.announceError, "补发失败要带原因");
  const thirdReply = formatCompleteReply(third, "1.3.6");
  assert.match(thirdReply, /仍然失败/, "already 分支不许只说「已是关闭状态」");
  assert.match(thirdReply, /\/version-complete 1\.3\.6/, "要给出下一步动作");
  // 第二次：同一个进程内重试，必须立刻查到群（失败不许进缓存）
  const ok = fakeTransport();
  const second = await completeVersion({ transport: ok.transport, poolRoot: root, version: "1.3.6" });
  assert.equal(second.ok, true);
  assert.equal(second.announceError, undefined);
  assert.equal(ok.sent.length, 1);
});
