/**
 * 「发文件」能力单测（TC-BRIDGE-FILE-*）
 *
 * 覆盖四块：
 *   1. extractLocalFiles —— 从正文里认哪些 markdown 链接该当附件发出去
 *   2. stripLocalFileMarkdown —— 卡片正文里把本地路径降级成「（文件见下：…）」
 *   3. uploadFile / sendLocalFile —— 上传失败一律降级为 undefined，不抛
 *   4. flushLocalFiles —— done/stopped 发、failed 不发、单轮最多 3 个
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_LOCAL_FILES_PER_TURN,
  extractLocalFiles,
  flushLocalFiles,
  sendLocalFile,
  stripLocalFileMarkdown,
  uploadFile,
} from "../src/feishu/file-send.ts";

/** 造一个临时工作区，里面放几份真文档（内容不重要，extract 只看存在性与扩展名） */
function makeWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "bridge-file-"));
  const md = join(dir, "01-需求.md");
  const pdf = join(dir, "报表.pdf");
  writeFileSync(md, "# 需求\n正文");
  writeFileSync(pdf, "%PDF-1.4 fake");
  writeFileSync(join(dir, "code.ts"), "export const a = 1");
  writeFileSync(join(dir, "pic.png"), "png-bytes");
  writeFileSync(join(dir, "empty.md"), "");
  return { dir, md, pdf };
}

test("TC-BRIDGE-FILE-01 绝对路径的文档链接被识别，label 取链接文字", () => {
  const { md } = makeWorkspace();
  const refs = extractLocalFiles(`需求全文：[需求文档](${md})`, process.cwd());
  assert.equal(refs.length, 1);
  assert.equal(refs[0].path, md);
  assert.equal(refs[0].label, "需求文档");
});

test("TC-BRIDGE-FILE-02 相对路径按传入的 cwd 解析", () => {
  const { dir, pdf } = makeWorkspace();
  const refs = extractLocalFiles("[报表](报表.pdf)", dir);
  assert.equal(refs.length, 1);
  assert.equal(refs[0].path, pdf);
});

test("TC-BRIDGE-FILE-03 http(s) 与 data 链接一律跳过", () => {
  const text = [
    "[官网](https://example.com/a.pdf)",
    "[本地](http://example.com/b.md)",
    "[内联](data:text/markdown,AAAA)",
  ].join("\n");
  assert.deepEqual(extractLocalFiles(text, process.cwd()), []);
});

test("TC-BRIDGE-FILE-04 非文档扩展名（代码/图片）与不存在的文件跳过", () => {
  const { dir } = makeWorkspace();
  const text = [
    "[代码](code.ts)",
    "[图](pic.png)",
    "[缺失](missing.md)",
    "![图片语法](pic.png)",
  ].join("\n");
  assert.deepEqual(extractLocalFiles(text, dir), []);
});

test("TC-BRIDGE-FILE-05 同一份文件重复引用只发一次", () => {
  const { md } = makeWorkspace();
  const text = `[一](${md})\n[二](${md})`;
  assert.equal(extractLocalFiles(text, process.cwd()).length, 1);
});

test("TC-BRIDGE-FILE-06 空文件与超 30MB 文件跳过", () => {
  const { dir, md } = makeWorkspace();
  const huge = join(dir, "huge.md");
  writeFileSync(huge, "");
  // 稀疏文件：statSync 立刻看到 31MB，不真占盘
  truncateSync(huge, 31 * 1024 * 1024);
  const text = `[空](empty.md)\n[超大](huge.md)\n[正常](${md})`;
  const refs = extractLocalFiles(text, dir);
  assert.equal(refs.length, 1);
  assert.equal(refs[0].path, md);
});

test("TC-BRIDGE-FILE-07 正文降级：本地文档链接变「（文件见下：名）」，其它链接原样保留", () => {
  const out = stripLocalFileMarkdown(
    [
      "需求： [01-需求.md](知识库/需求池/开发中/R-1/01-需求.md)",
      "参考：[官网](https://example.com/a)",
      "代码：[rbac.rs](rust_server/src/rbac.rs)",
      "图：![截图](/tmp/shot.png)",
    ].join("\n"),
  );
  assert.ok(out.includes("（文件见下：01-需求.md）"), out);
  assert.ok(out.includes("[官网](https://example.com/a)"), out);
  assert.ok(out.includes("[rbac.rs](rust_server/src/rbac.rs)"), out);
  assert.ok(out.includes("![截图](/tmp/shot.png)"), out);
});

test("TC-BRIDGE-FILE-08 uploadFile 上传失败降级为 undefined，不抛", async () => {
  const { md } = makeWorkspace();
  const client = {
    im: {
      file: {
        create: async () => {
          throw new Error("permission denied");
        },
      },
    },
  };
  assert.equal(await uploadFile(client, md), undefined);
});

test("TC-BRIDGE-FILE-09 uploadFile 按扩展名映射 file_type：pdf→pdf，md→stream", async () => {
  const { md, pdf } = makeWorkspace();
  const seen: string[] = [];
  const client = {
    im: {
      file: {
        create: async (args: { data: { file_type: string; file_name: string } }) => {
          seen.push(`${args.data.file_name}:${args.data.file_type}`);
          return { file_key: `file_${seen.length}` };
        },
      },
    },
  };
  assert.equal(await uploadFile(client, pdf), "file_1");
  assert.equal(await uploadFile(client, md), "file_2");
  assert.deepEqual(seen, ["报表.pdf:pdf", "01-需求.md:stream"]);
});

test("TC-BRIDGE-FILE-10 sendLocalFile：有回复锚点走 reply，没有则平铺 chat", async () => {
  const { md } = makeWorkspace();
  const calls: string[] = [];
  const client = {
    im: {
      file: { create: async () => ({ file_key: "file_x" }) },
      message: {
        reply: async () => {
          calls.push("reply");
          return { data: { message_id: "om_reply" } };
        },
        create: async () => {
          calls.push("create");
          return { data: { message_id: "om_create" } };
        },
      },
    },
  };
  assert.equal(await sendLocalFile(client, { replyToMessageId: "om_parent" }, md), "om_reply");
  assert.equal(await sendLocalFile(client, { chatId: "oc_chat" }, md), "om_create");
  assert.deepEqual(calls, ["reply", "create"]);
});

test("TC-BRIDGE-FILE-11 sendLocalFile：上传失败就不发消息", async () => {
  const { md } = makeWorkspace();
  let replied = false;
  const client = {
    im: {
      file: {
        create: async () => {
          throw new Error("boom");
        },
      },
      message: {
        reply: async () => {
          replied = true;
          return { data: { message_id: "om_x" } };
        },
      },
    },
  };
  assert.equal(await sendLocalFile(client, { replyToMessageId: "om_parent" }, md), undefined);
  assert.equal(replied, false);
});

test("TC-BRIDGE-FILE-12 flushLocalFiles：done 发、最多 3 个，且不重复", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-file-many-"));
  const paths = ["a.md", "b.md", "c.md", "d.md"].map((name) => {
    const p = join(dir, name);
    writeFileSync(p, `# ${name}`);
    return p;
  });
  const sent: string[] = [];
  const got = await flushLocalFiles({
    body: paths.map((p, i) => `[第${i}份](${p})`).join("\n"),
    status: "done",
    target: { replyToMessageId: "om_parent" },
    transport: {
      replyLocalFile: async (_id: string, p: string) => {
        sent.push(p);
        return "om_fake_file";
      },
    },
  });
  assert.equal(got, MAX_LOCAL_FILES_PER_TURN);
  assert.deepEqual(sent, paths.slice(0, MAX_LOCAL_FILES_PER_TURN));
});

test("TC-BRIDGE-FILE-13 flushLocalFiles：stopped 照发，failed 不发", async () => {
  const { md } = makeWorkspace();
  const sent: string[] = [];
  const transport = {
    replyLocalFile: async (_id: string, p: string) => {
      sent.push(p);
      return "om_fake_file";
    },
  };
  assert.equal(
    await flushLocalFiles({ body: `[需求](${md})`, status: "stopped", target: { replyToMessageId: "om_p" }, transport }),
    1,
  );
  assert.equal(
    await flushLocalFiles({ body: `[需求](${md})`, status: "failed", target: { replyToMessageId: "om_p" }, transport }),
    0,
  );
  assert.deepEqual(sent, [md]);
});
