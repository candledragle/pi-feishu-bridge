/**
 * 飞书「发文件」能力 —— 图片只能发图，需求文档 / 报表 / 导出包需要发文件。
 *
 * 触发方式：模型在正文里写普通 markdown 链接 `[01-需求.md](/绝对/路径.md)`，
 * 且链接目标在本文档白名单内（.md / .pdf / .doc* / .xls* / .ppt* / .csv / .txt / .zip…），
 * 回复收尾时扫出来逐个上传并发送。这样「分析结束把需求文档发我」不用把几千字贴在聊天气泡里。
 *
 * 飞书侧两步：
 *   1. POST /open-apis/im/v1/files（multipart）→ file_key。非 pdf/doc/xls/ppt 一律 file_type=stream
 *      （官方枚举只有这四类 + opus/mp4，其余类型必须用 stream）。单文件上限 30MB。
 *   2. POST /open-apis/im/v1/messages，msg_type=file，content={"file_key":...}
 * 需要的应用权限：「获取与上传图片或文件资源」(im:resource) —— 与发图同一权限。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { debugLog } from "./debug.ts";

/**
 * 允许自动发出去的文档扩展名（键）→ 飞书 file_type。
 * 只收文档类：`.rs` / `.ts` / `.vue` 这类代码文件不在此列 ——
 * 正文里引用代码路径是常态，自动当附件发会刷屏。
 */
const SUPPORTED_DOC_EXT: Record<string, string> = {
  ".pdf": "pdf",
  ".doc": "doc",
  ".xls": "xls",
  ".ppt": "ppt",
  ".docx": "stream",
  ".xlsx": "stream",
  ".pptx": "stream",
  ".md": "stream",
  ".csv": "stream",
  ".txt": "stream",
  ".zip": "stream",
  ".log": "stream",
};

/** 单文件上限：飞书上传文件接口限制 30MB，超了跳过并发 debug 日志 */
const MAX_FILE_BYTES = 30 * 1024 * 1024;

/** 一轮最多发几个文件 —— 防止正文里一堆链接把消息刷屏 */
export const MAX_LOCAL_FILES_PER_TURN = 3;

export type LocalFileRef = { path: string; label?: string };

/** 发文件目标（与发图同形：回复链优先，其次平铺到会话） */
export type FileTarget = { replyToMessageId?: string; chatId?: string; replyInThread?: boolean };

/**
 * 从正文里抽出「本地文档链接」。
 *
 * 只认 `[文字](路径)`，路径必须是本地文件、扩展名在白名单内、大小不超限；
 * `![](…)` 图片语法与 http(s) / data: 链接都不归这里管（图片有自己的通道）。
 */
export function extractLocalFiles(text: string, cwd: string): LocalFileRef[] {
  if (!text) return [];
  const refs: LocalFileRef[] = [];
  const seen = new Set<string>();
  const re = /\[([^\]]*)\]\(\s*([^)\s]+?)(?:\s+"[^"]*")?\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const rawPath = match[2]?.trim();
    if (!rawPath) continue;
    // 网络链接 / data URI 不由桥接上传
    if (/^[a-z][a-z0-9+.-]*:/i.test(rawPath)) continue;
    const abs = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
    if (seen.has(abs)) continue;
    const ext = extname(abs).toLowerCase();
    if (!SUPPORTED_DOC_EXT[ext]) continue;
    // `![说明](图.png)` 已被图片通道处理；这里避免把图片当文件再发一次
    const idx = match.index ?? 0;
    if (idx > 0 && text[idx - 1] === "!") continue;
    if (!existsSync(abs)) continue;
    try {
      const size = statSync(abs).size;
      if (size === 0 || size > MAX_FILE_BYTES) {
        debugLog("feishu.file.skip_size", { path: abs, size });
        continue;
      }
    } catch {
      continue;
    }
    seen.add(abs);
    refs.push({ path: abs, label: match[1]?.trim() || undefined });
  }
  return refs;
}

/**
 * 把正文里的「本地文档链接」降级成文字说明。
 *
 * 卡片/文本里的本地绝对路径链接点了没用（飞书客户端解析不到本机文件），
 * 文件反正由 flushLocalFiles 单独发一条消息，正文只留「（文件见下：名称）」。
 * http(s) 链接原样保留。
 */
export function stripLocalFileMarkdown(text: string): string {
  if (!text) return "";
  return text.replace(
    /\[([^\]]*)\]\(\s*([^)\s]+?)(?:\s+"[^"]*")?\s*\)/g,
    (all: string, label: string, rawPath: string, offset: number, whole: string) => {
      const p = String(rawPath ?? "").trim();
      if (!p) return all;
      if (/^[a-z][a-z0-9+.-]*:/i.test(p)) return all;
      // `![](…)` 图片语法归图片通道处理，这里不重复降级
      if (offset > 0 && whole[offset - 1] === "!") return all;
      const ext = extname(p).toLowerCase();
      if (!SUPPORTED_DOC_EXT[ext]) return all;
      const name = String(label ?? "").trim() || basename(p);
      return `（文件见下：${name}）`;
    },
  );
}

/** 上传失败时的重试次数与退避基数（只对网络类错误重试） */
const UPLOAD_MAX_ATTEMPTS = 3;
const UPLOAD_RETRY_DELAY_MS = 300;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 网络抖动才值得重试；权限不足 / 参数错这类重试也没用，直接放弃。 */
function isRetryableUploadError(message: string): boolean {
  return /EPIPE|ECONNRESET|ETIMEDOUT|socket hang up|timeout|other side closed/i.test(message);
}

/**
 * 上传一个本地文件，返回 file_key（失败返回 undefined，不抛）。
 *
 * 与图片同理必须整块读成 Buffer：流式上传在网络抖动时会写流失败、文件被静默丢弃。
 */
export async function uploadFile(client: any, filePath: string): Promise<string | undefined> {
  let buffer: Buffer;
  try {
    buffer = readFileSync(filePath);
  } catch (error) {
    debugLog("feishu.file.read.error", {
      filePath,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
  const name = basename(filePath);
  const fileType = SUPPORTED_DOC_EXT[extname(filePath).toLowerCase()] ?? "stream";
  for (let attempt = 1; attempt <= UPLOAD_MAX_ATTEMPTS; attempt += 1) {
    try {
      const res = await client.im.file.create({
        data: { file_type: fileType, file_name: name, file: buffer },
      });
      const fileKey = res?.data?.file_key ?? res?.file_key;
      if (!fileKey) {
        debugLog("feishu.file.upload.empty_key", { filePath, attempt });
        return undefined;
      }
      return String(fileKey);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      debugLog("feishu.file.upload.error", { filePath, attempt, error: message });
      if (attempt >= UPLOAD_MAX_ATTEMPTS || !isRetryableUploadError(message)) return undefined;
      await sleep(UPLOAD_RETRY_DELAY_MS * attempt);
    }
  }
  return undefined;
}

/**
 * 上传并发送一个本地文件。
 *
 * 返回新消息 ID；任一步失败返回 undefined —— 文件发不出去不该让整轮回复失败。
 */
export async function sendLocalFile(
  client: any,
  target: FileTarget,
  filePath: string,
): Promise<string | undefined> {
  const fileKey = await uploadFile(client, filePath);
  if (!fileKey) return undefined;
  const content = JSON.stringify({ file_key: fileKey });
  try {
    if (target.replyToMessageId) {
      const res = await client.im.message.reply({
        path: { message_id: target.replyToMessageId },
        data: {
          msg_type: "file",
          content,
          ...(target.replyInThread ? { reply_in_thread: true } : {}),
        },
      });
      return res?.data?.message_id as string | undefined;
    }
    if (target.chatId) {
      const res = await client.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: { receive_id: target.chatId, msg_type: "file", content },
      });
      return res?.data?.message_id as string | undefined;
    }
  } catch (error) {
    debugLog("feishu.file.send.error", {
      filePath,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return undefined;
}

/** 发文件需要的最小 transport 面（与 ReplyCardTransport 的两个可选方法同形） */
export type LocalFileTransport = {
  replyLocalFile?(
    messageId: string,
    filePath: string,
    replyInThread?: boolean,
  ): Promise<string | undefined>;
  sendLocalFile?(chatId: string, filePath: string): Promise<string | undefined>;
};

/**
 * 把正文里的本地文档挨个发出去，返回实际发出的个数。
 *
 * 规则与发图一致：`done` 与 `stopped` 都发，只有 `failed` 不发（但落可查日志）。
 * 抽成 free function 是为了别把 reply-card.ts 顶得更高。
 */
export async function flushLocalFiles(input: {
  body: string;
  status: "done" | "failed" | "stopped";
  target: FileTarget;
  transport: LocalFileTransport;
  cwd?: string;
}): Promise<number> {
  const refs = extractLocalFiles(input.body, input.cwd ?? process.cwd());
  if (refs.length === 0) return 0;
  if (input.status === "failed") {
    debugLog("feishu.reply_card.local_file_dropped", {
      status: input.status,
      count: refs.length,
      paths: refs.map((ref) => ref.path),
    });
    return 0;
  }
  const picked = refs.slice(0, MAX_LOCAL_FILES_PER_TURN);
  debugLog("feishu.reply_card.local_files", { count: picked.length, total: refs.length });
  let sent = 0;
  for (const ref of picked) {
    try {
      const id = input.target.replyToMessageId
        ? await input.transport.replyLocalFile?.(
            input.target.replyToMessageId,
            ref.path,
            input.target.replyInThread,
          )
        : input.target.chatId
          ? await input.transport.sendLocalFile?.(input.target.chatId, ref.path)
          : undefined;
      if (id) sent += 1;
      debugLog("feishu.reply_card.local_file_sent", { path: ref.path, messageId: id });
    } catch (error) {
      debugLog("feishu.reply_card.local_file_error", {
        path: ref.path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return sent;
}
