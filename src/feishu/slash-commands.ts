/**
 * 飞书「斜杠指令」（Slash Command）注册。
 *
 * 作用：把桥接已支持的命令注册到飞书开放平台，用户在聊天输入框敲 `/`
 * 即可看到指令提示面板（命令文本会留在输入框，可继续补参数再发送）。
 *
 * 官方接口：/open-apis/application/v7/app_slash_commands（需 tenant_access_token）
 * 所需权限：application:app_slash_command:write（读列表用 read / write 均可）
 *
 * 设计要点：
 * - 幂等：先查列表，缺的 POST，描述有变化才 PATCH，其余跳过。
 * - 静默降级：权限缺失、应用未发布、平台报错时只写调试日志，绝不抛出，
 *   以免影响扫码建应用 / 桥接启动主流程。
 * - 客户端有缓存（注册约 5 分钟 + 客户端缓存约 3 分钟），失败后无需反复重试。
 */
import { debugLog } from "./debug.ts";
import type { FeishuConfig } from "./types.ts";

/** 单条指令定义：command 不含前导斜杠 */
export type SlashCommandSpec = {
  /** 指令名（不含 `/`），须与 parseBotCommand 识别的名字一致 */
  command: string;
  /** 中文描述（description.default_value 与 i18n.zh_cn） */
  zh: string;
  /** 英文描述（i18n.en_us） */
  en: string;
};

/**
 * 与 messages.ts 的 parseBotCommand / getCommandList 保持一致的指令清单。
 * 注意：不传 icon（icon_key 取值受平台约束，传错会触发参数校验失败）。
 */
export const FEISHU_SLASH_COMMANDS: SlashCommandSpec[] = [
  { command: "new", zh: "新建会话", en: "Start a new conversation" },
  { command: "resume", zh: "恢复历史会话", en: "Resume a previous conversation" },
  { command: "model", zh: "切换模型", en: "Switch model" },
  { command: "thinking", zh: "调整思考强度", en: "Adjust thinking level" },
  { command: "workspace", zh: "切换工作区（后接绝对路径）", en: "Switch workspace (absolute path)" },
  { command: "status", zh: "查看会话状态", en: "Show session status" },
  { command: "stop", zh: "停止当前生成", en: "Stop the current reply" },
  { command: "config", zh: "查看或修改运行时配置（仅私聊）", en: "View or update runtime config (private chat only)" },
  { command: "commands", zh: "显示全部命令", en: "List all commands" },
  { command: "restart", zh: "重启桥接进程并加载最新代码（保留会话上下文）", en: "Restart the bridge and reload code (session kept)" },
  // interrupt 模式为 Pi 侧实现
  { command: "delivery", zh: "设置「正在生成时又收到新消息」怎么处理（排队 / 立即打断，仅私聊）", en: "How to handle new messages while replying (queue / interrupt, DM only)" },
  { command: "sched", zh: "定时任务：到点让 Pi 跑一轮并把结果发回会话", en: "Scheduled tasks: run Pi on a schedule and post the result back to Feishu" },
  // --- 由 Pi 侧扩展（knowledge-flow）注册的命令 ---
  // 面板的作用是「提示用户有哪些命令可用」：飞书斜杠指令点击后只是把命令文本
  // 插进输入框（不会自动执行），用户补完参数再发送。所以这里保留全部命令，
  // 与实际是否派发无关（派发策略见 PiConversationRuntime 的 DISPATCHED_SLASH_COMMANDS）。
  // 注意：command 必须匹配 ^[a-z][a-z0-9_-]{0,31}$（实测 code 40000000），
  // 所以 Pi 侧的中文命令名（如原先的 /学习）无法注册，统一改用英文名 /learn。
  { command: "req", zh: "需求流程：/req [新 <名称>|开发|测试|bug|归档|状态] [需求ID]", en: "Requirement flow: /req [new|dev|test|bug|archive|status]" },
  { command: "kb", zh: "知识库：/kb [查|梳理|新模块|新功能|同步|巡检]", en: "Knowledge base: /kb [find|outline|new-module|new-feature|sync|audit]" },
  { command: "test", zh: "测试域：/test [新用例|缺口|同步|查|状态]", en: "Test domain: /test [new-case|gaps|sync|find|status]" },
  { command: "learn", zh: "学习：把反馈落成 .pi/ 下的规范改动（无参数则复盘本会话）", en: "Learn: turn feedback into .pi spec changes (no args = review this session)" },
  { command: "deploy-test", zh: "测试环境部署：/deploy-test [端名]，端名如 rust_server / quasar / quasar_h5", en: "Deploy test env: /deploy-test [target]" },
  // --- 需求清单（桥接直接读 知识库/需求池 并回复，仅私聊）---
  // 面板是应用级的，无法只对私聊展示；群聊里发送会在 handler 里被拒绝并提示「该命令仅在私聊可用」。
  { command: "req-analysis", zh: "需求清单：分析中的需求（仅私聊）", en: "Requirements in analysis (DM only)" },
  { command: "req-dev", zh: "需求清单：开发中的需求（仅私聊）", en: "Requirements in development (DM only)" },
  { command: "req-test", zh: "需求清单：测试中的需求（仅私聊）", en: "Requirements in testing (DM only)" },
  { command: "req-release", zh: "需求清单：待发布的需求（仅私聊）", en: "Requirements pending release (DM only)" },
  { command: "req-p0", zh: "P0 级进行中需求清单（仅私聊）", en: "P0 requirements in progress (DM only)" },
  { command: "req-p1", zh: "P1 级进行中需求清单（仅私聊）", en: "P1 requirements in progress (DM only)" },
  { command: "req-p2", zh: "P2 级进行中需求清单（仅私聊）", en: "P2 requirements in progress (DM only)" },
  { command: "req-p3", zh: "P3 级进行中需求清单（仅私聊）", en: "P3 requirements in progress (DM only)" },
  { command: "req-by", zh: "按提出人查进行中需求：/req-by <姓名>（仅私聊）", en: "Requirements by requester: /req-by <name> (DM only)" },
  // --- 任务池（临时池 / 版本池，桥接直接读写 知识库/需求池；私聊与群里 @ 机器人都可用）---
  { command: "pool", zh: "任务池按钮面板：新建 / 看池 / 推进 / 全部命令", en: "Task pool panel: create / list / promote" },
  { command: "pool-undo", zh: "撤销推进：/pool-undo <序号|需求ID> 退回规划中", en: "Undo promotion: /pool-undo <ref>" },
  { command: "pool-new", zh: "新建任务：/pool-new <描述> [临时池|版本池]", en: "New task: /pool-new <desc> [pool]" },
  { command: "pool-edit", zh: "补充需求说明：/pool-edit <序号> <补充内容>（追加到 01-需求.md）", en: "Append requirement notes: /pool-edit <ref> <text>" },
  { command: "pool-add", zh: "把对话里聊出来的需求草稿入池（选池选集后落库）", en: "Add the staged requirement draft into the pool" },
  { command: "stage-owners", zh: "绑定某阶段固定 @ 人：/stage-owners 开发中 @张三（绑一次，之后自动 @）", en: "Bind people to a stage so transitions mention them automatically" },
  { command: "pool-temp", zh: "临时池任务清单", en: "Temp-pool task list" },
  { command: "pool-version", zh: "版本池任务清单", en: "Version-pool task list" },
  { command: "pool-push", zh: "推进到版本：/pool-push <需求ID...> <版本号>", en: "Promote tasks: /pool-push <ids...> <version>" },
  { command: "pool-move", zh: "任务换池：/pool-move <需求ID> <临时池|版本池>", en: "Move task between pools: /pool-move <id> <pool>" },
  { command: "version-list", zh: "版本清单：各版本需求数与状态分布", en: "Version list with counts" },
  { command: "pool-sync", zh: "从 feedback 机器人拉新问题入版本池", en: "Pull new feedback records into the version pool" },
  { command: "version-new", zh: "新建版本：/version-new <版本号>，之后可往这个版本推进任务", en: "Create a release version: /version-new <version>" },
  { command: "version-close", zh: "关闭版本：/version-close <版本号>，关掉后不能再往里推进", en: "Close a release version: /version-close <version>" },
  {
    command: "version-complete",
    zh: "完成版本：/version-complete <版本号>，先校验版本内需求全部已发生产，再关闭并 @所有人 播报到运营群（空版本需加 --force）",
    en: "Complete a release version: /version-complete <version> [--force]",
  },
  { command: "collection-rename", zh: "任务集改名：/collection-rename <旧集名> <新集名>", en: "Rename a collection: /collection-rename <old> <new>" },
  { command: "collection-delete", zh: "删除任务集：/collection-delete <集名> [--force]，有任务时必须加 --force", en: "Delete a collection: /collection-delete <name> [--force]" },
  { command: "collection-new", zh: "新建任务集：/collection-new <集名>，任务集是独立分组、不属于任何池", en: "Create a task collection" },
  { command: "collection-list", zh: "列出任务集与各自任务数", en: "List task collections" },
  { command: "task-move", zh: "把任务移到任意任务集：/task-move <任务ID> <任务集>（集不存在自动建，可跨池）", en: "Move a task into a collection" },
  { command: "collection-move", zh: "把任务集下的任务整体换池：/collection-move <任务集> <临时池|版本池>（任务集本身不属于池）", en: "Move the tasks of a collection to another pool" },
];

const API_PATH = "/open-apis/application/v7/app_slash_commands";
/** 单次同步最多翻页次数，防止异常分页导致死循环 */
const MAX_PAGES = 10;
const PAGE_SIZE = 100;

/** 同一进程内只自动同步一次，避免热重连时反复调接口 */
let autoSyncDone = false;

export type SyncSlashCommandsResult = {
  ok: boolean;
  created: string[];
  updated: string[];
  skipped: string[];
  /** ok=false 时的可读原因（权限不足 / 应用未发布 / 网络错误等） */
  reason?: string;
};

type ApiResponse = {
  code?: number;
  msg?: string;
  data?: {
    items?: Array<{
      command_id?: string;
      command?: string;
      description?: CommandDescription;
    }>;
    page_token?: string;
    has_more?: boolean;
  };
};

type CommandDescription = {
  default_value?: string;
  i18n?: Record<string, string>;
};

/** 平台返回 code !== 0 时统一转成可读错误 */
function assertOk(res: ApiResponse, action: string) {
  if (res && typeof res.code === "number" && res.code !== 0) {
    throw new Error(`${action} failed: code=${res.code} msg=${res.msg || ""}`);
  }
}

function buildDescription(spec: SlashCommandSpec, language: "zh" | "en"): CommandDescription {
  return {
    default_value: language === "en" ? spec.en : spec.zh,
    i18n: { zh_cn: spec.zh, en_us: spec.en },
  };
}

/** 已注册描述与目标描述是否一致（不一致才 PATCH） */
function descriptionMatches(existing: CommandDescription | undefined, target: CommandDescription) {
  if (!existing) return false;
  if ((existing.default_value || "") !== (target.default_value || "")) return false;
  const existingI18n = existing.i18n || {};
  const targetI18n = target.i18n || {};
  return (existingI18n.zh_cn || "") === (targetI18n.zh_cn || "")
    && (existingI18n.en_us || "") === (targetI18n.en_us || "");
}

/** 拉取当前应用已注册的全部指令，返回 command -> 记录 的映射 */
async function listExistingCommands(client: any): Promise<Map<string, { commandId: string; description?: CommandDescription }>> {
  const found = new Map<string, { commandId: string; description?: CommandDescription }>();
  let pageToken: string | undefined;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const params: Record<string, string> = { page_size: String(PAGE_SIZE) };
    if (pageToken) params.page_token = pageToken;
    const res: ApiResponse = await client.request({ url: API_PATH, method: "GET", params });
    assertOk(res, "list slash commands");

    for (const item of res?.data?.items || []) {
      if (!item?.command) continue;
      found.set(String(item.command), {
        commandId: String(item.command_id || ""),
        description: item.description,
      });
    }

    pageToken = res?.data?.page_token;
    if (!res?.data?.has_more || !pageToken) break;
  }

  return found;
}

/**
 * 同步斜杠指令到飞书平台（幂等）。
 * 调用方应当 fire-and-forget，并自行 catch；本函数内部也会兜住异常。
 */
export async function syncSlashCommands(
  client: any,
  config: FeishuConfig,
  options?: { commands?: SlashCommandSpec[] },
): Promise<SyncSlashCommandsResult> {
  const specs = options?.commands || FEISHU_SLASH_COMMANDS;
  const language: "zh" | "en" = config?.language === "en" ? "en" : "zh";
  const result: SyncSlashCommandsResult = { ok: false, created: [], updated: [], skipped: [] };

  if (!client || typeof client.request !== "function") {
    result.reason = "lark client unavailable";
    debugLog("feishu.slash.skipped", { reason: result.reason });
    return result;
  }

  try {
    const existing = await listExistingCommands(client);
    debugLog("feishu.slash.remote_list", { count: existing.size, commands: [...existing.keys()] });

    for (const spec of specs) {
      const target = buildDescription(spec, language);
      const current = existing.get(spec.command);

      if (!current) {
        const res: ApiResponse = await client.request({
          url: API_PATH,
          method: "POST",
          data: { command: spec.command, description: target },
        });
        assertOk(res, `create ${spec.command}`);
        result.created.push(spec.command);
        debugLog("feishu.slash.created", { command: spec.command });
        continue;
      }

      if (!current.commandId) {
        result.skipped.push(spec.command);
        continue;
      }

      if (descriptionMatches(current.description, target)) {
        result.skipped.push(spec.command);
        continue;
      }

      const res: ApiResponse = await client.request({
        url: `${API_PATH}/${current.commandId}`,
        method: "PATCH",
        data: { description: target },
      });
      assertOk(res, `update ${spec.command}`);
      result.updated.push(spec.command);
      debugLog("feishu.slash.updated", { command: spec.command, commandId: current.commandId });
    }

    result.ok = true;
    debugLog("feishu.slash.synced", {
      created: result.created,
      updated: result.updated,
      skipped: result.skipped,
    });
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result.reason = message;
    // 典型原因：应用未开通 application:app_slash_command:write，或应用未发布。
    result.ok = false;
    debugLog("feishu.slash.sync_failed", {
      error: message,
      hint: "需要在飞书开发者后台为应用开通 application:app_slash_command:write 权限并发布版本",
    });
    return result;
  }
}

/**
 * 桥接启动时调用一次：后台同步，不阻塞 WS 建连。
 * 失败只记日志，可通过 /feishu debug 查看。
 */
export function autoSyncSlashCommands(client: any, config: FeishuConfig) {
  if (autoSyncDone) return;
  autoSyncDone = true;
  void syncSlashCommands(client, config).catch(() => {
    // syncSlashCommands 内部已兜住异常，这里只是双保险
  });
}

/** 单测/热重载场景下重置自动同步标记 */
export function resetSlashAutoSyncFlag() {
  autoSyncDone = false;
}
