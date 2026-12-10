/**
 * templates.mjs —— 「注入模板」的识别、SQL 过滤与内容级去重
 *
 * 为什么单列一个模块：检索有两条路（关键词 / 向量），两条路都必须用**同一套**
 * 内容过滤，否则候选集不同源、合成分不可比。名单与判据只在这里存一份，
 * `db.mjs`（SQL 层）与 `vec-hybrid.mjs`（合并层）都从这里取。
 *
 * 这些是注入模板，不是对话内容，来源见 docs/retrieval-tuning-plan.md 后续诊断：
 * 它们是 dreaming 引擎自己的输入素材、上一轮的 related-memory 注入、
 * 以及定时提醒的投递文本，平均长度 800–8400 字，在检索里成片刷屏。
 */

/**
 * 需要**整体跳过**的模板前缀（字面值，均取自库中实测的 content 开头）。
 *
 * ⚠️ 匹配是 `content LIKE '<前缀>%'`（前缀本身当字面量，不做通配符解释），
 *    改前缀前先 `SELECT substr(content,1,N) FROM messages ... GROUP BY 1`
 *    确认字面值，别凭印象写。
 *
 * 实测规模（2026-12-01，62,383 条）：
 *   `<related-memory>`                                1081 条 · 均长 844
 *   `今天的素材：`                                      39 条 · 均长 8426
 *   `这是一段进行中的对话。`                             49 条 · 均长 6883
 *   `这些是今天留下的东西（顺序没有意义，混在一起看）：`    55 条 · 均长 3760
 *   `今天的记忆碎片（引擎已预取，按来源标注）：`            15 条 · 均长 2762
 */
export const INJECT_TEMPLATE_PREFIXES = [
  "<related-memory>",
  "今天的素材：",
  "这是一段进行中的对话。",
  "这些是今天留下的东西（顺序没有意义，混在一起看）：",
  "今天的记忆碎片（引擎已预取，按来源标注）：",
];

/**
 * 定时提醒的投递前缀。**不整体跳过** —— 提醒本身是有信息量的对话内容，
 * 噪音来自同一提醒被重投递出的重复副本（实测同 session 里 4 条一批，
 * 内容只有 `occurrence_at` 不同），所以走内容级去重，见 dedupeReminderRows。
 */
export const REMINDER_TEMPLATE_PREFIXES = [
  "[SCHEDULE REMINDER]",
  "[SCHEDULE REMINDER BATCH]",
];

/** LIKE 前缀模式里的通配符转义（前缀都是字面量，这里只是不让 `%`/`_` 意外生效）。 */
function likePrefix(prefix) {
  const esc = String(prefix ?? "")
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "\\%")
    .replaceAll("_", "\\_");
  return `${esc}%`;
}

/**
 * 生成「排除模板行」的 SQL 片段 + 参数。
 *
 * `COALESCE(m.content,'')` 不能省：content 可为 NULL，
 * `NULL NOT LIKE ...` 结果是 NULL，整条谓词会把这些行**连带丢掉**。
 *
 * @param {string} column 比较的列（带表别名，默认 `m.content`）
 * @returns {{sql: string, params: string[]}}
 */
export function templateExcludeSql(column = "m.content") {
  if (!INJECT_TEMPLATE_PREFIXES.length) return { sql: "", params: [] };
  const ors = INJECT_TEMPLATE_PREFIXES.map(() => `COALESCE(${column},'') LIKE ? ESCAPE '\\'`).join(" OR ");
  return {
    sql: `NOT (${ors})`,
    params: INJECT_TEMPLATE_PREFIXES.map(likePrefix),
  };
}

/** 这条 content 是不是需要跳过的模板行（JS 侧判定，给合并层用）。 */
export function isInjectTemplate(content) {
  if (content == null) return false;
  const s = String(content);
  for (const p of INJECT_TEMPLATE_PREFIXES) if (s.startsWith(p)) return true;
  return false;
}

/** 这条 content 是不是定时提醒投递（去重对象）。 */
export function isReminderTemplate(content) {
  if (content == null) return false;
  const s = String(content);
  for (const p of REMINDER_TEMPLATE_PREFIXES) if (s.startsWith(p)) return true;
  return false;
}

const ISO_TS = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * 提醒的内容级去重键：前 200 字，先抹掉时间戳与 UUID。
 *
 * 为什么必须归一化：实测那批 BATCH 副本只有 `occurrence_at` 不同，
 * 而 occurrence_at 出现在第 ~150 字，**原样取前 200 字根本不相等** ——
 * 「前 200 字相同」这条规则裸用等于不生效（2026-12-01 在真库上验过）。
 */
export function reminderDedupeKey(content) {
  return String(content ?? "")
    .replace(ISO_TS, "<ts>")
    .replace(UUID, "<uuid>")
    .slice(0, 200);
}

/**
 * 提醒行去重：同一去重键只保留 **id 最小（最早）** 的一条。
 *
 * 为什么留最早：重复副本是同一条提醒的重投递，内容相同只是时间戳更晚；
 * 去重后的时间戳应指向这条提醒**首次**出现的位置，别让旧内容冒充新记忆。
 * （按日期分批的 BATCH 会因此各留一条，时间分布不变。）
 *
 * 只处理提醒行，不动 user/assistant 的正常重复（「重启好了」重复是有意义的对话）。
 *
 * @template {{id:number, content?:string}} T
 * @param {T[]} rows
 * @returns {T[]}
 */
export function dedupeReminderRows(rows) {
  if (!Array.isArray(rows) || rows.length < 2) return rows;
  /** key → 该组在 rows 里最小的 id */
  const firstId = new Map();
  for (const r of rows) {
    if (!isReminderTemplate(r?.content)) continue;
    const k = reminderDedupeKey(r.content);
    const id = Number(r.id);
    const prev = firstId.get(k);
    if (prev == null || id < prev) firstId.set(k, id);
  }
  if (firstId.size === 0) return rows;
  const out = [];
  const emitted = new Set();
  for (const r of rows) {
    if (!isReminderTemplate(r?.content)) { out.push(r); continue; }
    const k = reminderDedupeKey(r.content);
    if (emitted.has(k)) continue;
    if (Number(r.id) !== firstId.get(k)) continue;
    emitted.add(k);
    out.push(r);
  }
  return out;
}
