/**
 * 交给模型的正文拼装：提出人首行标记 + 正文 + 附件提示。
 * 抽成独立文件是为了让 message-handler.ts 不越 500 行硬上限（见 Skill file-size）。
 */
import type { FeishuImageInput } from "./attachments.ts";
import { buildRequesterMarker, conversationLabel } from "./messages.ts";
import type { FeishuMessage } from "./types.ts";

export function buildPrompt(
  msg: FeishuMessage,
  text: string,
  fileSections: string[],
  imageInputs: FeishuImageInput[],
  skippedImageCount: number,
  modelSupportsImage: boolean,
  downloadErrors: string[],
  senderName?: string,
) {
  const contentParts: string[] = [];
  if (text.trim()) contentParts.push(text.trim());
  if (fileSections.length) contentParts.push(fileSections.join("\n\n"));
  if (!contentParts.length && imageInputs.length) {
    contentParts.push("请根据图片内容进行分析。");
  }

  if (skippedImageCount > 0 && !modelSupportsImage) {
    contentParts.push("[提示：当前模型不支持图片，本次仅处理文本/文件内容。]");
  }

  if (downloadErrors.length) {
    contentParts.push(`[部分附件未处理：${downloadErrors.join("；")}]`);
  }

  const promptBody = contentParts.join("\n\n").trim();
  // 首行固定标记（谁提的）：**必须放在正文之前**，且只在此处注入 ——
  // 不要塞进 buildPromptWithQuote 的引用块（那会把引用者的身份当成提出人）。
  const marked = [buildRequesterMarker(msg.senderOpenId, msg.chatType, senderName), promptBody]
    .filter(Boolean)
    .join("\n");
  const label = conversationLabel(msg);
  return label ? `${label} ${marked}` : marked;
}
