/**
 * 自然语言建任务：命中「动作词 + 池/任务集/版本」的句子就发一张预填卡片。
 * 抽成独立文件是为了让 message-handler.ts 不越 500 行硬上限（见 Skill file-size）。
 */
import { debugLog } from "./debug.ts";
import { readCollections } from "./collections.ts";
import { buildPoolIntentCard } from "./nl-pool-card.ts";
import { parsePoolIntent } from "./nl-pool-intent.ts";
import { poolRootOf } from "./requirement-pool.ts";
import { openVersionNames } from "./versions.ts";
import type { FeishuTransport } from "./transport.ts";
import type { FeishuMessage } from "./types.ts";

export async function dispatchPoolIntent(input: {
  msg: FeishuMessage;
  key: string;
  text: string;
  cwd: string;
  transport: FeishuTransport;
}): Promise<boolean> {
  const { msg, key, text, cwd, transport } = input;
  const intent = parsePoolIntent(text);
  if (!intent) return false;
    const root = poolRootOf(cwd);
    if (!root) return false;
    try {
      const card = buildPoolIntentCard(intent, {
        collections: readCollections(root).map((item) => ({ name: item.name })),
        versions: openVersionNames(root),
        sessionKind: msg.chatType === "p2p" ? "p2p" : "group",
        cwd,
      });
      await transport.createCard(msg.chatId, card);
      debugLog("feishu.pool.nl_intent", {
        messageId: msg.messageId,
        pool: intent.pool,
        collection: intent.collection,
        version: intent.version,
        wantGroup: intent.wantGroup,
        chatType: msg.chatType,
      });
      return true;
    } catch (err) {
      // 发卡失败不能把整条消息吞掉：留痕后交回原流程
      debugLog("feishu.pool.nl_intent_failed", {
        messageId: msg.messageId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }
