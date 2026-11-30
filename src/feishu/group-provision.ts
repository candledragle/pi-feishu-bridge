/**
 * 需求文档群：推进到版本后自动建群、@所有人 说明背景。
 *
 * 两条硬约束（实测/官方口径）：
 * - 建群与拉人都要权限：`im:chat:create` 已有，`im:chat.members:write_only` 未授权，
 *   所以带 memberOpenIds 时可能整体失败，失败要如实回给用户，不许静默；
 * - 群名里的时间取推进会那天（本地时区），格式 `YYYY-MM-DD-需求名称`。
 */
import type { FeishuTransport } from "./transport.ts";
import { debugLog } from "./debug.ts";

/** 群名长度上限（飞书群名 60 字，留余量给日期前缀） */
const MAX_GROUP_NAME = 60;

export function buildGroupName(now: Date, needName: string): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const prefix = `${y}-${m}-${d}-`;
  const room = MAX_GROUP_NAME - prefix.length;
  return `${prefix}${needName.slice(0, Math.max(1, room))}`;
}

/** 群内首条消息：@所有人 + 背景/要做的事 */
export function buildAnnouncementText(need: { id: string; name: string; desc?: string }): string {
  const desc = (need.desc || "").trim();
  return [
    `<at user_id="all">所有人</at> 需求已排进版本，请相关同事认领：`,
    `需求：${need.name}（${need.id}）`,
    "【需求背景】",
    desc || "（需求描述待补充，先把背景补在群里）",
    "【要做的事】",
    "1. 产品在群内输出需求说明",
    "2. 确认后由机器人发起「推进开发」，状态转开发中",
  ].join("\n");
}

// 注意：本仓 tsconfig 的 strict=false，不能用布尔判别式联合（窄化不生效），一律用可选字段
export type GroupProvisionResult = { ok: boolean; chatId?: string; error?: string };

/** 建一个需求群；memberOpenIds 为空时只拉机器人自己，不会因为成员权限失败 */
export async function createRequirementGroup(
  transport: FeishuTransport,
  input: { name: string; memberOpenIds?: string[] },
): Promise<GroupProvisionResult> {
  const members = (input.memberOpenIds ?? []).filter(Boolean);
  // 重试一次：本机到飞书偶发 TLS/连接超时，首次失败不代表权限或参数问题
  for (let attempt = 1; attempt <= 2; attempt += 1) {
  try {
    const res = await transport.requestApi<{ code?: number; msg?: string; data?: { chat_id?: string } }>({
      url: "/open-apis/im/v1/chats",
      method: "POST",
      params: { user_id_type: "open_id" },
      data: {
        name: input.name,
        chat_mode: "group",
        chat_type: "private",
        user_id_list: members,
      },
    });
    const chatId = res?.data?.chat_id;
    if (!chatId) {
      const reason = res?.msg || `返回里没有 chat_id（code=${res?.code ?? "?"}）`;
      debugLog("feishu.group.create_failed", { name: input.name, attempt, reason });
      if (attempt < 2) continue;
      return { ok: false, error: `建群失败：${reason}` };
    }
    debugLog("feishu.group.created", {
      name: input.name,
      attempt,
      chatId,
      members: members.length,
    });
    return { ok: true, chatId };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    debugLog("feishu.group.create_throw", { name: input.name, attempt, message });
    if (attempt < 2) continue;
    const hint = /230002|no permission|Forbidden/i.test(message)
      ? "（需要在开发者后台给应用开通 im:chat.create 与 im:chat.members:write_only 并发布版本）"
      : "";
    return { ok: false, error: `建群失败：${message}${hint}` };
  }
  }
  return { ok: false, error: "建群失败：未执行" };
}

/** 群内发一条纯文本（@所有人 用 `<at user_id="all">`） */
export async function sendGroupAnnouncement(
  transport: FeishuTransport,
  chatId: string,
  text: string,
): Promise<{ ok: boolean; messageId?: string; error?: string }> {
  try {
    const res = await transport.requestApi<{ code?: number; msg?: string; data?: { message_id?: string } }>({
      url: "/open-apis/im/v1/messages",
      method: "POST",
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        msg_type: "text",
        content: JSON.stringify({ text }),
      },
    });
    return { ok: true, messageId: res?.data?.message_id };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `群内发消息失败：${message}` };
  }
}

/** 把群 ID 写回 manifest（推进后建群成功才有值），失败不影响主流程 */
export function rememberGroupChat(
  needDir: string,
  chatId: string,
  readManifest: (dir: string) => Record<string, unknown> | undefined,
  writeManifest: (dir: string, data: Record<string, unknown>) => void,
): void {
  const data = readManifest(needDir);
  if (!data) return;
  data.group_chat_id = chatId;
  writeManifest(needDir, data);
}
