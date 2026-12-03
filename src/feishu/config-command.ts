/**
 * `/config` 命令：查看 / 修改 / 清除 runtime overrides（改了立即热更新并落盘）。
 * 抽成独立文件是为了让 message-handler.ts 不越 500 行硬上限（见 Skill file-size）。
 */
import { loadConfig } from "./config.ts";
import {
  clearRuntimeOverrides,
  formatRuntimeConfig,
  getRuntimeOverrides,
  setRuntimeConfig,
} from "./runtime-config.ts";
import type { FeishuTransport } from "./transport.ts";
import type { FeishuMessage } from "./types.ts";

export async function handleConfigCommand(input: {
  msg: FeishuMessage;
  transport: FeishuTransport;
  command: { key?: string; value?: string; clearTarget?: string };
}): Promise<void> {
  const { msg, transport, command } = input;
  if (msg.chatType !== "p2p") {
    await transport.replyText(
      msg.messageId,
      "为避免群聊成员意外修改机器人配置，/config 仅支持在与机器人的私聊中使用。",
    );
    return;
  }
  if (command.clearTarget) {
    const cleared = clearRuntimeOverrides(command.clearTarget);
    if (cleared.ok === false) {
      await transport.replyText(msg.messageId, `❌ ${cleared.error}`);
      return;
    }
    const cfg = loadConfig();
    await transport.replyText(
      msg.messageId,
      [
        command.clearTarget === "all" ? "已清除全部 runtime overrides" : `已清除 override: ${command.clearTarget}`,
        "",
        cfg ? formatRuntimeConfig(cfg, getRuntimeOverrides()) : "配置不可用",
      ].join("\n"),
    );
    return;
  }
  if (command.key) {
    if (command.value === undefined || command.value === "") {
      await transport.replyText(
        msg.messageId,
        `用法: /config ${command.key} <value>\n或: /config clear ${command.key}`,
      );
      return;
    }
    const set = setRuntimeConfig(command.key, command.value);
    if (set.ok === false) {
      await transport.replyText(msg.messageId, `❌ ${set.error}`);
      return;
    }
    const cfg = loadConfig();
    await transport.replyText(
      msg.messageId,
      [
        `✅ 已更新 ${set.key} = ${Array.isArray(set.value) ? set.value.join(", ") : String(set.value)}`,
        "已热更新并落盘（runtime-overrides.json）",
        "",
        cfg ? formatRuntimeConfig(cfg, getRuntimeOverrides()) : "",
      ].filter(Boolean).join("\n"),
    );
    return;
  }
  const cfg = loadConfig();
  await transport.replyText(
    msg.messageId,
    cfg ? formatRuntimeConfig(cfg, getRuntimeOverrides()) : "配置不可用（缺少 FEISHU_APP_ID/SECRET）",
  );
  return;
}
