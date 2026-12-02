/**
 * 发版审查（release-review）纯逻辑用例。
 *
 * 覆盖 TC-F-RELEASE-002-20（七套口径与群名）、-21（勾选解析：不勾要拒绝）、
 * -22（提示词含需求清单与口径原文）、-23（结语与完结播报都 @所有人）、
 * -30（审查状态文件读写）、-34（群成员去重与 90 人截断）。
 */
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { buildReviewMembers,
  buildCompleteAnnouncement,
  buildReviewDoneText,
  buildReviewIntro,
  buildReviewPrompt,
  findReviewKind,
  parseReviewSelection,
  REVIEW_KINDS,
  reviewGroupName,
} from "../src/feishu/release-review.ts";
import { readReviewGroups, writeReviewGroups } from "../src/feishu/release-review-store.ts";

test("TC-F-RELEASE-002-20 七套审查口径固定且群名统一带 v 前缀", () => {
  assert.equal(REVIEW_KINDS.length, 7, "口径是产品方定死的七套，不多不少");
  assert.deepEqual(
    REVIEW_KINDS.map((def) => def.name),
    ["体验审查", "新旧版本审查", "功能冲突审查", "发布前配置审查", "货币类型使用审查", "谷歌审核风险审查", "代码性能问题审查"],
    "顺序即面板顺序，也即串行执行顺序",
  );
  const experience = findReviewKind("experience");
  assert.ok(experience, "key 找不到会让整套审查静默跳过");
  assert.equal(reviewGroupName("1.3.7", experience!), "v1.3.7-体验审查");
  assert.equal(reviewGroupName("v1.3.7", experience!), "v1.3.7-体验审查", "重复带 v 不能变成 vv1.3.7");
  const long = reviewGroupName("v2026.11.30.1", experience!, 20);
  assert.ok(long.length <= 20, `群名超长要截断，实际 ${long.length}`);
  assert.ok(long.endsWith("-体验审查"), "截断只能截版本号，口径名必须保住");
});

test("TC-F-RELEASE-002-21 勾选解析：全选 / 只勾两条 / 一条没勾", () => {
  const all = parseReviewSelection(REVIEW_KINDS.map((def) => def.kind));
  assert.equal(all.ok, true);
  assert.equal(all.kinds.length, 7, "全选就是七套");

  const two = parseReviewSelection(["google", "experience", "experience"]);
  assert.equal(two.ok, true);
  assert.deepEqual(two.kinds.map((def) => def.kind), ["experience", "google"], "去重并按面板顺序");

  const none = parseReviewSelection([]);
  assert.equal(none.ok, false, "飞书卡片做不到禁用提交，服务端必须拒绝");
  assert.equal(none.error, "至少勾选一套审查");
  assert.equal(parseReviewSelection(undefined).ok, false);
  assert.equal(parseReviewSelection(["not-a-kind"]).ok, false, "未知 key 不能当成选中");
});

test("TC-F-RELEASE-002-22 审查提示词：带需求清单、口径原文与政策地址，且不 @ 所有人", () => {
  const google = findReviewKind("google")!;
  const prompt = buildReviewPrompt({
    poolRoot: "/tmp/需求池",
    version: "1.3.6",
    def: google,
    needs: [
      { id: "R-A", name: "最近礼物" },
      { id: "R-B", name: "充值失败善后" },
    ] as never,
  });
  assert.match(prompt, /1\.3\.6/, "模型要知道自己在审查哪个版本");
  assert.match(prompt, /R-A/, "需求 ID 与名称都要给，否则它只能瞎猜");
  assert.match(prompt, /充值失败善后/);
  assert.match(prompt, /谷歌/, "口径原文关键句要在提示词里");
  assert.match(prompt, /政策/, "谷歌这套必须要求附政策原文地址");
  assert.match(prompt, /不要写类名|不要出现技术/, "结论必须给人看，不是给开发看");
  assert.ok(!prompt.includes("<at user_id"), "提示词是给模型的，@所有人 只能出现在结语里");
});

test("TC-F-RELEASE-002-23 结语与版本完结播报都以 @所有人 开头", () => {
  const done = buildReviewDoneText({ version: "1.3.6", kindName: "体验审查", ok: true, answer: "1. 首次进入会白屏 2 秒" });
  assert.ok(done.startsWith('<at user_id="all">所有人</at>'));
  assert.match(done, /体验审查/);
  assert.match(done, /白屏/);

  const failed = buildReviewDoneText({ version: "1.3.6", kindName: "体验审查", ok: false, error: "模型没有返回结论" });
  assert.ok(failed.startsWith('<at user_id="all">所有人</at>'));
  assert.match(failed, /模型没有返回结论/, "失败必须说原因，沉默比失败更糟");

  const announce = buildCompleteAnnouncement({
    version: "1.3.6",
    total: 2,
    needs: ["最近礼物", "充值失败善后"],
  });
  assert.ok(announce.startsWith('<at user_id="all">所有人</at>'));
  assert.match(announce, /v1\.3\.6/);
  assert.match(announce, /2 个需求/);
  assert.match(announce, /需求：最近礼物、充值失败善后（共 2 个）/, "R11 要求播报列出需求名");

  const many = buildCompleteAnnouncement({
    version: "1.3.6",
    total: 30,
    needs: Array.from({ length: 30 }, (_, i) => `需求${i + 1}`),
  });
  assert.match(many, /等 30 个/, "需求太多只列前若干个并给总数");

  const empty = buildCompleteAnnouncement({ version: "1.4.0", total: 0, forceNoNeeds: true });
  assert.match(empty, /本版本无需求/);

  const intro = buildReviewIntro({
    version: "1.3.6",
    kindName: "体验审查",
    needs: [{ id: "R-A", name: "最近礼物" }] as never,
    viaCollection: 1,
    unassigned: 3,
  });
  assert.match(intro, /R-A/);
  assert.match(intro, /1 条/, "靠任务集归属进来的条数要写清（排查口径用）");
  assert.match(intro, /3/, "未归属条数也要写清，避免以为查全了");
});

test("TC-F-RELEASE-002-34 审查群成员：本人 → 提出人 → 全体去重，超 90 截断并回报数量", () => {
  const visible = Array.from({ length: 95 }, (_, i) => `ou_v${i}`);
  const all = buildReviewMembers({
    visible,
    requesters: ["ou_v0", "ou_req1"],
    owners: ["ou_dev1", "ou_v0", "ou_tester1"],
    memberOpenIds: ["ou_boss", "ou_v0"],
  });
  assert.deepEqual(
    all.members.slice(0, 4),
    ["ou_boss", "ou_v0", "ou_dev1", "ou_tester1"],
    "先放操作人 → 阶段责任人 → 提出人，再放全体员工（阶段责任人缺了审查结论没人认领）",
  );
  assert.equal(new Set(all.members).size, all.members.length, "去重：同一个人不能出现两次");
  assert.equal(all.members.length, 90, "飞书单群上限 90，超了建群会失败");
  assert.ok(all.truncated > 0, "截断数量要回报给用户，不能悄悄少人");

  const small = buildReviewMembers({ visible: ["ou_a"], memberOpenIds: [] });
  assert.deepEqual(small, { members: ["ou_a"], truncated: 0 });
});


test.after(() => {
  // 临时目录用完即删：只留测过的行为，不把机器塞满
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

const tmpDirs: string[] = [];

test("TC-F-RELEASE-002-30 审查状态文件：缺失返回空结构不抛，写入后可原样读回", () => {
  const base = mkdtempSync(join(tmpdir(), "pi-review-store-"));
  tmpDirs.push(base);
  const root = join(base, "需求池");
  mkdirSync(root, { recursive: true });
  assert.deepEqual(readReviewGroups(root), {}, "第一次跑时文件还不存在，不能抛异常");

  writeReviewGroups(root, { "1.3.6": { experience: { chat_id: "oc_1", rounds: 1, status: "done" } } });
  assert.deepEqual(readReviewGroups(root), { "1.3.6": { experience: { chat_id: "oc_1", rounds: 1, status: "done" } } });
  // 坏 JSON 也不能把面板带崩：按「没有记录」处理
  writeFileSync(join(root, "版本审查.json"), "{不是 JSON", "utf8");
  assert.deepEqual(readReviewGroups(root), {});
});
