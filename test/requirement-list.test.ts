/**
 * 需求清单九条命令的纯函数与读池回归（需求 R-20261128-飞书斜杠需求筛选）。
 *
 * 覆盖 `04-测试.md` 的 TC-REQLIST-01~13、21、22：解析、归一、过滤、排序、截断、文案、读池容错与去重。
 * 读池用例一律用系统临时目录造 fixture，不依赖本仓真实需求池。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  filterRequirements,
  formatRequirementList,
  normalizePriority,
  parseRequirementListCommand,
  readRequirements,
  resolvePoolRoot,
  sortRequirements,
  type RequirementRecord,
} from "../src/feishu/requirement-list.ts";

const tmpRoots: string[] = [];

/** 建一个临时需求池目录，测试结束统一清理 */
function makePool(): string {
  const root = mkdtempSync(join(tmpdir(), "pi-reqlist-"));
  tmpRoots.push(root);
  return root;
}

/** 在指定阶段目录下写一份 manifest（dirName 即需求目录名） */
function writeManifest(
  root: string,
  status: string,
  dirName: string,
  data: Record<string, unknown>,
) {
  const dir = join(root, status, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(data, null, 2), "utf8");
}

function record(over: Partial<RequirementRecord> & { id: string }): RequirementRecord {
  return {
    name: over.id,
    status: "开发中",
    priority: "未定级",
    requester: "",
    ...over,
  } as RequirementRecord;
}

test.after(() => {
  for (const root of tmpRoots) rmSync(root, { recursive: true, force: true });
});

// TC-REQLIST-01
test("TC-REQLIST-01 /req-dev 解析为按状态筛选", () => {
  assert.deepEqual(parseRequirementListCommand("/req-dev"), { kind: "status", status: "开发中" });
});

// TC-REQLIST-02
test("TC-REQLIST-02 其余状态与优先级命令", () => {
  assert.deepEqual(parseRequirementListCommand("/req-analysis"), { kind: "status", status: "分析中" });
  assert.deepEqual(parseRequirementListCommand("/req-test"), { kind: "status", status: "测试中" });
  assert.deepEqual(parseRequirementListCommand("/req-release"), { kind: "status", status: "待发布" });
  assert.deepEqual(parseRequirementListCommand("/req-p0"), { kind: "priority", priority: "P0" });
  assert.deepEqual(parseRequirementListCommand("/req-p1"), { kind: "priority", priority: "P1" });
  assert.deepEqual(parseRequirementListCommand("/req-p2"), { kind: "priority", priority: "P2" });
  assert.deepEqual(parseRequirementListCommand("/req-p3"), { kind: "priority", priority: "P3" });
});

// TC-REQLIST-03
test("TC-REQLIST-03 /req-by 带姓名", () => {
  assert.deepEqual(parseRequirementListCommand("/req-by 苏文广"), {
    kind: "requester",
    name: "苏文广",
  });
  // 姓名里被人工加了空格也要能匹配
  assert.deepEqual(parseRequirementListCommand("/req-by 苏 文广"), {
    kind: "requester",
    name: "苏文广",
  });
});

// TC-REQLIST-04
test("TC-REQLIST-04 缺参数 / 多余参数 / 非本模块命令", () => {
  assert.deepEqual(parseRequirementListCommand("/req-by"), { kind: "requester-missing" });
  // 多余参数忽略，照常按状态执行
  assert.deepEqual(parseRequirementListCommand("/req-dev abc"), { kind: "status", status: "开发中" });
  assert.equal(parseRequirementListCommand("/req-xyz"), undefined);
  // 前缀相同但不是本模块命令，必须让给原有分支
  assert.equal(parseRequirementListCommand("/req-devx"), undefined);
  assert.equal(parseRequirementListCommand("/req 新 货币监控表"), undefined);
  // @机器人 的剥离在 parseMessageInput 里完成，本层不认带 @ 的文本
  assert.equal(parseRequirementListCommand("@bot /req-dev"), undefined);
  // 必须带前导斜杠：`parseBotCommand` 会把整条私聊文本丢进来，
  // 「req-release 什么时候发」这种自然语言开头不能被当成命令（否则会吐一段清单、吞掉正常对话）
  assert.equal(parseRequirementListCommand("req-dev"), undefined);
  assert.equal(parseRequirementListCommand("req-release 什么时候发"), undefined);
});

// TC-REQLIST-05
test("TC-REQLIST-05 优先级归一：大小写不敏感、非法与缺失一律未定级", () => {
  assert.equal(normalizePriority("p1"), "P1");
  assert.equal(normalizePriority("P1"), "P1");
  assert.equal(normalizePriority("  p3 "), "P3");
  assert.equal(normalizePriority(""), "未定级");
  assert.equal(normalizePriority("P9"), "未定级");
  assert.equal(normalizePriority(undefined), "未定级");
  assert.equal(normalizePriority(2), "未定级");
});

// 过滤用例共用 fixture：A 开发中/P1/苏文广、B 分析中/P1/黄智样、
// C 测试中/未定级/苏文广、D 待发布/P2/李四
const FILTER_FIXTURE: RequirementRecord[] = [
  record({ id: "R-20261128-a", name: "甲", status: "开发中", priority: "P1", requester: "苏文广" }),
  record({ id: "R-20261128-b", name: "乙", status: "分析中", priority: "P1", requester: "黄智样" }),
  record({ id: "R-20261128-c", name: "丙", status: "测试中", priority: "未定级", requester: "苏文广" }),
  record({ id: "R-20261127-d", name: "丁", status: "待发布", priority: "P2", requester: "李四" }),
];

// TC-REQLIST-06
test("TC-REQLIST-06 按状态过滤只返该阶段", () => {
  const got = filterRequirements(FILTER_FIXTURE, { kind: "status", status: "开发中" });
  assert.deepEqual(got.map((r) => r.id), ["R-20261128-a"]);
});

// TC-REQLIST-07
test("TC-REQLIST-07 按优先级过滤，未定级不出现", () => {
  const got = filterRequirements(FILTER_FIXTURE, { kind: "priority", priority: "P1" });
  assert.deepEqual(got.map((r) => r.id).sort(), ["R-20261128-a", "R-20261128-b"]);
});

// TC-REQLIST-08
test("TC-REQLIST-08 按提出人过滤，查不到给空数组", () => {
  const hit = filterRequirements(FILTER_FIXTURE, { kind: "requester", name: "苏文广" });
  assert.deepEqual(hit.map((r) => r.id).sort(), ["R-20261128-a", "R-20261128-c"]);
  assert.deepEqual(filterRequirements(FILTER_FIXTURE, { kind: "requester", name: "张三" }), []);
});

// TC-REQLIST-09
test("TC-REQLIST-09 文案：首行条数、四段条目、排序与占位值", () => {
  const records = [
    record({ id: "R-20261128-b", name: "乙需求", status: "开发中", priority: "P1", requester: "苏文广" }),
    record({ id: "R-20261128-a", name: "甲需求", status: "开发中", priority: "未定级", requester: "" }),
    record({ id: "R-20261127-x", name: "丙需求", status: "开发中", priority: "P2", requester: "李四" }),
  ];
  const text = formatRequirementList({ kind: "status", status: "开发中" }, records, records);
  const lines = text.split("\n");
  assert.equal(lines[0], "开发中 · 进行中需求 3 条");
  assert.equal(lines[1], "");
  // 四段齐全 + 同日按短名倒序（b 在 a 前）+ 跨日按 ID 倒序（20261128 在 20261127 前）
  assert.equal(lines[2], "1. R-20261128-b · 乙需求 · P1 · 苏文广");
  assert.equal(lines[3], "2. R-20261128-a · 甲需求 · 未定级 · 未记录");
  assert.equal(lines[4], "3. R-20261127-x · 丙需求 · P2 · 李四");
});

// TC-REQLIST-10
test("TC-REQLIST-10 超过 40 条先排序再截断并注明总数", () => {
  const records: RequirementRecord[] = [];
  for (let i = 0; i < 41; i += 1) {
    // 故意乱序：ID 位序与数组下标相反
    const seq = String(40 - i).padStart(2, "0");
    records.push(
      record({ id: `R-202611${seq}-x`, name: `需求${seq}`, priority: "P1", requester: "苏文广" }),
    );
  }
  const text = formatRequirementList({ kind: "priority", priority: "P1" }, records, records);
  const lines = text.split("\n");
  assert.equal(lines[0], "P1 级 · 进行中需求 41 条");
  const itemLines = lines.filter((line) => /^\d+\. /.test(line));
  assert.equal(itemLines.length, 40);
  // 排序生效：第一条是最大 ID
  assert.ok(itemLines[0].includes("R-20261140-x"));
  assert.equal(lines[lines.length - 1], "共 41 条，仅显示前 40 条。");
});

// TC-REQLIST-11
test("TC-REQLIST-11 无命中给固定文案", () => {
  const text = formatRequirementList({ kind: "priority", priority: "P3" }, [], FILTER_FIXTURE);
  assert.equal(text, "暂无符合条件的需求。");
});

// TC-REQLIST-12
test("TC-REQLIST-12 提出人查不到时列出已有提出人，且不含未记录", () => {
  const text = formatRequirementList(
    { kind: "requester", name: "张三" },
    [],
    FILTER_FIXTURE,
  );
  assert.ok(text.includes("未找到由「张三」提出的进行中需求。"));
  assert.ok(text.includes("当前进行中需求的提出人："));
  assert.ok(text.includes("苏文广"));
  assert.ok(text.includes("黄智样"));
  assert.ok(text.includes("李四"));
  assert.ok(!text.includes("未记录"));
});

test("TC-REQLIST-04（文案）/req-by 不带姓名给用法", () => {
  const text = formatRequirementList({ kind: "requester-missing" }, [], FILTER_FIXTURE);
  assert.equal(text, "用法：/req-by <提出人姓名>，例如 /req-by 苏文广");
});

// TC-REQLIST-13
test("TC-REQLIST-13 读池跳过坏 manifest，不影响其余", () => {
  const root = makePool();
  writeManifest(root, "开发中", "R-a", { id: "R-a", name: "A" });
  writeManifest(root, "测试中", "R-b", { id: "R-b", name: "B" });
  mkdirSync(join(root, "待发布", "R-c"), { recursive: true });
  writeFileSync(join(root, "待发布", "R-c", "manifest.json"), "{ 坏 JSON", "utf8");
  // 合法 JSON 但缺 id：同样跳过，不能让清单里冒出空 ID 行
  writeManifest(root, "待发布", "R-d", { name: "D" });
  // 空名字：保留条目，格式化时退化占位值（与桥接侧一致，不用「跳过」掩盖数据问题）
  writeManifest(root, "开发中", "R-e", { id: "R-e", name: "", priority: "P2" });

  const got = readRequirements(root);
  assert.deepEqual(got.map((r) => r.id).sort(), ["R-a", "R-b", "R-e"]);
  assert.equal(got.find((r) => r.id === "R-a")?.status, "开发中");
  const empty = got.find((r) => r.id === "R-e");
  // 名字为空（manifest 缺 name）时退化为需求ID，而不是留一个空段
  assert.equal(empty?.name, "R-e");
  assert.equal(empty?.priority, "P2");
  assert.equal(empty?.requester, "");
  const text = formatRequirementList({ kind: "status", status: "开发中" }, got, got);
  assert.ok(text.includes(". R-e · R-e · P2 · 未记录"), text);
});

// TC-REQLIST-21
test("TC-REQLIST-21 没有需求池时给可读文案且不抛错", () => {
  assert.deepEqual(resolvePoolRoot("/nonexistent-cwd"), {
    ok: false,
    message: "当前工作区（/nonexistent-cwd）下没有 知识库/需求池，无法查询需求。",
  });
  const root = makePool();
  assert.deepEqual(resolvePoolRoot(root), { ok: false, message: `当前工作区（${root}）下没有 知识库/需求池，无法查询需求。` });
  // 真正的需求池结构下命中
  mkdirSync(join(root, "知识库", "需求池"), { recursive: true });
  const ok = resolvePoolRoot(root);
  assert.equal(ok.ok, true);
  assert.equal(ok.ok === true ? ok.root : "", join(root, "知识库", "需求池"));
});

// TC-REQLIST-22
test("TC-REQLIST-22 同 ID 跨阶段只保留靠后阶段那份", () => {
  const root = makePool();
  writeManifest(root, "分析中", "R-20261101-x", { id: "R-20261101-x", name: "旧", priority: "P3" });
  writeManifest(root, "开发中", "R-20261101-x", { id: "R-20261101-x", name: "新", priority: "P1" });
  writeManifest(root, "测试中", "R-20261102-y", { id: "R-20261102-y", name: "Y", priority: "P2" });

  const got = readRequirements(root);
  assert.equal(got.length, 2);
  const dup = got.find((r) => r.id === "R-20261101-x");
  assert.equal(dup?.status, "开发中");
  assert.equal(dup?.priority, "P1");

  const text = formatRequirementList({ kind: "status", status: "开发中" }, filterRequirements(got, { kind: "status", status: "开发中" }), got);
  assert.equal(text.split("\n")[0], "开发中 · 进行中需求 1 条");
});

test("排序辅助：需求ID 倒序稳定可复现", () => {
  const sorted = sortRequirements([
    record({ id: "R-20260101-a" }),
    record({ id: "R-20260201-a" }),
    record({ id: "R-20260201-b" }),
  ]);
  assert.deepEqual(sorted.map((r) => r.id), ["R-20260201-b", "R-20260201-a", "R-20260101-a"]);
});
