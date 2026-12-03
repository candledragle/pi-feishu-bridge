/**
 * 消息去重与近重复拦截。
 * 抽成独立文件是为了让 message-handler.ts 不越 500 行硬上限（见 Skill file-size）；
 * 两个函数都只操作调用方传进来的 Map，不碰网络与磁盘。
 */
import { debugLog } from "./debug.ts";
import { normalizeForDedupe, pruneRecentMap, textSimilarity, NEAR_DUPLICATE_THRESHOLD } from "./messages.ts";
import type { FeishuMessage } from "./types.ts";

const CONTENT_DEDUPE_TTL_MS = 5_000;
/**
 * 「同一句话重发」的拦截窗口。
 * 回归背景：用户把同一句话改一个错别字重发，桥接会再跑一轮，模型于是把同一个
 * 选择题又问一遍（看起来像重复回复）。这里拦下来，并告诉他怎么强制重跑。
 */
const NEAR_DUPLICATE_TTL_MS = 10 * 60 * 1000;
/** 短消息（「好」「继续」）不参与近重复判断：误拦概率远大于收益 */
const NEAR_DUPLICATE_MIN_CHARS = 8;

/** 完全相同的消息（同一会话 + 同一人 + 同正文 + 同附件）在 5 秒内直接丢掉 */
export function isDuplicateContent(input: {
  recentContent: Map<string, number>;
  msg: FeishuMessage;
  key: string;
  text: string;
  attachments: Array<{ kind: string; fileKey: string; fileName?: string }>;
}): boolean {
  const { recentContent, msg, key, text, attachments } = input;
  const now = Date.now();
  const attachmentKey = attachments.map((a) => `${a.kind}:${a.fileKey}:${a.fileName || ""}`).join("|");
  const contentKey = [key, msg.senderOpenId, normalizeForDedupe(text), attachmentKey].join("\u0000");
  const previousContentAt = recentContent.get(contentKey);
  if (previousContentAt && now - previousContentAt <= CONTENT_DEDUPE_TTL_MS) return true;
  recentContent.set(contentKey, now);
  if (recentContent.size > 2000) pruneRecentMap(recentContent, now, CONTENT_DEDUPE_TTL_MS);
  return false;
}

/**
 * 近重复消息拦截（同一会话、同一人、10 分钟内、内容高度相似）。
 * 返回 true = 已拦下（调用方结束本轮）。
 */
export async function guardNearDuplicate(input: {
  recentPrompts: Map<string, { text: string; at: number }>;
  replyText: (messageId: string, text: string) => Promise<unknown>;
  msg: FeishuMessage;
  key: string;
  text: string;
}): Promise<boolean> {
  const { recentPrompts, replyText, msg, key, text } = input;
  const probe = normalizeForDedupe(text);
  const memoryKey = `${key}\u0000${msg.senderOpenId}`;
  const now = Date.now();
  const previous = recentPrompts.get(memoryKey);

  // 短消息不参与判断，但仍然记下来（后续长消息可以拿来比）
  if (probe.replace(/\s+/g, "").length >= NEAR_DUPLICATE_MIN_CHARS) {
    recentPrompts.set(memoryKey, { text: probe, at: now });
    if (recentPrompts.size > 2000) {
      for (const [entryKey, entry] of recentPrompts) {
        if (now - entry.at > NEAR_DUPLICATE_TTL_MS) recentPrompts.delete(entryKey);
      }
    }
  }

  if (!previous || now - previous.at > NEAR_DUPLICATE_TTL_MS) return false;
  const score = textSimilarity(previous.text, probe);
  if (score < NEAR_DUPLICATE_THRESHOLD) return false;

  const seconds = Math.round((now - previous.at) / 1000);
  debugLog("feishu.handler.near_duplicate", {
    messageId: msg.messageId,
    key,
    score: Number(score.toFixed(3)),
    secondsAgo: seconds,
  });
  await replyText(
    msg.messageId,
    `这条和 ${seconds} 秒前那条几乎一样（相似度 ${Math.round(score * 100)}%），我就不重开一轮了。\n`
      + `确实要我再跑一遍，就在开头加「重发」，例如：重发 ${text.slice(0, 40)}`,
  );
  return true;
}
