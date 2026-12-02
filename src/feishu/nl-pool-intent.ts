/**
 * 自然语言任务意图识别（2026-12-02 用户要求）：
 * 「通过自然语言，识别包含版本和任务池和任务集（非必填）等关键词，自动填充这些关键词，弹出面板」。
 *
 * 为什么要有这一层：斜杠命令只有记得住的人才会用；团队实际说法是
 * 「建任务到 1.3.6 任务集并拉群」这种整句。命中后不再交给 LLM 猜，
 * 而是直接把池 / 任务集 / 版本预填进卡片，由人点一下确认 —— 既省 token，
 * 也避免「模型理解成别的版本号」这类偏差。
 *
 * 硬约束（误判会吞掉用户消息，所以门槛必须严）：
 *   1. 必须同时命中「动作词」与「结构词」，只说「任务池怎么样」不触发；
 *   2. 含疑问词（吗 / 怎么 / 为什么 / ? …）一律不触发 —— 那是在讨论，不是在下单；
 *   3. 文本长度超过 MAX_TEXT 视为讨论贴，不触发。
 *
 * 纯函数、不读盘：可用性（任务集是否存在、版本是否进行中）由调用方查好后一起塞进卡片。
 */

/** 超过这个长度就当作讨论/汇报，不做下单解析 */
const MAX_TEXT = 600;

/** 疑问词：出现任意一个都说明用户是在问，不是在派活 */
const QUESTION_HINTS = ["?", "？", "吗", "能不能", "可否", "怎么", "为什么", "如何", "是不是", "有没有", "要不要"];

/** 动作词：真的在要求「建 / 开 / 推」 */
const ACTION_PATTERN =
  /(?:建|新建|创建|加|提|报|开)[^。；;，,]{0,6}(?:任务|需求|缺陷|bug|BUG|群|单)|拉群|建群|开群|拉个群|推进到/;

/** 结构词：必须出现「池 / 集 / 版本」这类能预填的字段，否则不值得弹卡片 */
const STRUCTURE_PATTERN = /(任务集|任务集合|版本池|临时池|版本\s*[A-Za-z0-9._-]{1,20})/;

/** 任务集名里不允许出现的字符（空白与标点） */
const NAME_STOP = /[\s，,。；;、:：/\\|()（）【】\[\]"'“”‘’]/;

export type PoolName = "临时池" | "版本池";

export type PoolIntent = {
  /** 任务描述：把指令片段剔掉之后剩下的正文，可能为空串 */
  desc: string;
  /** 进哪个池：显式说了就听，否则有版本/任务集就当版本池 */
  pool: PoolName;
  /** 任务集（非必填） */
  collection?: string;
  /** 要推进到的版本（非必填） */
  version?: string;
  /** 是否要求拉群 */
  wantGroup: boolean;
  /** 命中的原句，调试与卡片展示用（截断到 120 字） */
  source: string;
};

/** 版本号：1.3.6 / v1.2 / 2026.11，与 pool-cards.ts 的 VERSION_PATTERN 同口径 */
const VERSION_TOKEN = /^v?(\d+(?:\.\d+){1,2})$/;

function cleanName(raw: string): string | undefined {
  const value = raw.trim().replace(/^[「『"“']|[」』"”']$/g, "").trim();
  if (!value) return undefined;
  if (NAME_STOP.test(value)) return undefined;
  if (value.length > 30) return undefined;
  return value;
}

/** 抽任务集：优先「到 X 任务集 / X 任务集」，再「任务集 X」 */
function extractCollection(text: string): string | undefined {
  const before = text.match(/(?:到|进|入|归到|归入|挂到|放进)\s*([^\s，,。；;、]{1,30}?)\s*任务集/);
  if (before) {
    const name = cleanName(before[1]);
    if (name) return name;
  }
  const suffix = text.match(/([^\s，,。；;、]{1,30}?)\s*任务集/);
  if (suffix) {
    const name = cleanName(suffix[1]);
    // 「建任务到 1.3.6 任务集」里的前缀可能是动词，过滤掉明显的动词残片
    if (name && !/^(建|新建|创建|加到|加|提|报)$/.test(name)) return name;
  }
  const after = text.match(/任务集\s*(?:[:：=]|叫|名为|是)?\s*([^\s，,。；;、]{1,30})/);
  if (after) {
    const name = cleanName(after[1]);
    if (name) return name;
  }
  return undefined;
}

/** 抽版本号：句中独立出现的 x.y（collection 本身是版本号时也认） */
function extractVersion(text: string, collection?: string): string | undefined {
  if (collection) {
    const m = collection.match(VERSION_TOKEN);
    if (m) return m[1];
  }
  const hit = text.match(/\bv?(\d+(?:\.\d+){1,2})\b/);
  return hit ? hit[1] : undefined;
}

/** 抽池：显式优先，否则按有没有版本/任务集推断 */
function extractPool(text: string, hasVersionOrCollection: boolean): PoolName {
  if (/临时池/.test(text)) return "临时池";
  if (/版本池/.test(text)) return "版本池";
  return hasVersionOrCollection ? "版本池" : "临时池";
}

/** 是否要求拉群 */
function wantsGroup(text: string): boolean {
  return /拉群|建群|开群|拉个群|并拉|再拉/.test(text);
}

/**
 * 抽任务描述：把「建任务到 X 任务集并拉群」这类指令片段从原句里剔掉。
 * 用户常把问题描述和指令写在一句里（「…先定位一下并修复 / 建任务到 1.3.6 任务集并拉群」），
 * 前半段就是任务正文，要原样保留进卡片输入框。
 */
function extractDesc(text: string): string {
  const segments = text.split(/\s*\/\s*|\n+/).map((item) => item.trim()).filter(Boolean);
  const instruction = /(?:建|新建|创建|加|提|报|开)[^，,。；;]{0,6}(?:任务|需求|缺陷|bug|BUG|群)|拉群|建群|开群|推进到|任务集|版本池|临时池/;
  const kept = segments.filter((item) => !instruction.test(item));
  const body = (kept.length > 0 ? kept.join(" / ") : segments.join(" / "))
    .replace(/(?:建|新建|创建|加|提|报|开)[^，,。；;]{0,6}(?:任务|需求|缺陷|bug|BUG|群)/g, " ")
    .replace(/(?:到|进|入|归到|归入|挂到|放进)\s*[^\s，,。；;、]{1,30}?\s*任务集/g, " ")
    .replace(/[^\s，,。；;、]{1,30}?\s*任务集/g, " ")
    .replace(/任务集\s*(?:[:：=]|叫|名为|是)?\s*[^\s，,。；;、]{1,30}/g, " ")
    .replace(/[并再]?\s*(?:拉群|建群|开群|拉个群)/g, " ")
    .replace(/[并再]?\s*推进到\s*[A-Za-z0-9._-]{1,20}/g, " ")
    .replace(/版本池|临时池/g, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s/，,。；;、:：]+|[\s/，,。；;、:：]+$/g, "")
    .trim();
  // 只剩标点或过短（1 个字）视为没写正文，让用户在卡片里补
  return body.length >= 2 ? body.slice(0, 200) : "";
}

/**
 * 解析一句话是否在「下单建任务」。
 * 命中返回预填字段，否则返回 undefined（调用方照常交给 LLM，不改变原有行为）。
 */
export function parsePoolIntent(text: string): PoolIntent | undefined {
  const raw = (text || "").trim();
  if (!raw || raw.length > MAX_TEXT) return undefined;
  if (QUESTION_HINTS.some((hint) => raw.includes(hint))) return undefined;
  if (!ACTION_PATTERN.test(raw)) return undefined;
  if (!STRUCTURE_PATTERN.test(raw)) return undefined;

  const collection = extractCollection(raw);
  const version = extractVersion(raw, collection);
  const pool = extractPool(raw, Boolean(collection || version));

  return {
    desc: extractDesc(raw),
    pool,
    collection,
    version,
    wantGroup: wantsGroup(raw),
    source: raw.slice(0, 120),
  };
}

/** 卡片回调的统一解析：把用户在卡片上改过的字段覆盖回预填值 */
export function readPoolIntentForm(fields: Record<string, unknown> | undefined): PoolIntent | undefined {
  if (!fields) return undefined;
  // 飞书 form_submit 的字段有时直接平铺，有时包在 form 里（与 submittedPoolTaskCount 同口径）
  const flat = (
    fields.form && typeof fields.form === "object" ? fields.form : fields
  ) as Record<string, unknown>;
  const desc = typeof flat.nl_desc === "string" ? flat.nl_desc.trim() : "";
  const poolRaw = flat.nl_pool === "版本池" ? "版本池" : "临时池";
  const collectionRaw = typeof flat.nl_collection === "string" ? flat.nl_collection.trim() : "";
  const versionRaw = typeof flat.nl_version === "string" ? flat.nl_version.trim() : "";
  const groupRaw = flat.nl_group;
  if (!desc) return undefined;
  return {
    desc,
    pool: poolRaw as PoolName,
    collection: collectionRaw && collectionRaw !== "__none__" ? collectionRaw : undefined,
    version: versionRaw && versionRaw !== "__skip__" ? versionRaw : undefined,
    wantGroup: groupRaw === "yes" || groupRaw === true || groupRaw === "true",
    source: "",
  };
}
