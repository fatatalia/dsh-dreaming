/**
 * vec-hybrid.mjs —— 向量 + 关键词混合打分
 *
 * 这里集中了四条实测踩出来的修正，每一条漏掉都会「看起来能跑但其实错」：
 *
 *   ① `ORDER BY d`         —— vec0 的 KNN 不保证有序，在 vec-store 里已强制
 *   ② BM25 归一化          —— 关键词分必须映射到 [0,1]
 *   ③ LIKE 路由假满分      —— db.search 的 LIKE 分支 score 硬编码 0，
 *                              bm25RankToScore(0) = 1.0 满分，必须单独降权
 *   ④ 单路命中按单路归一    —— 只有关键词分的结果若按 0.3×txt 算，最高 0.3，
 *                              永远过不了 minScore；刚入库未索引的消息全落这里
 */

import { isInjectTemplate, isReminderTemplate, reminderDedupeKey } from "./templates.mjs";

/** OpenClaw 的归一化函数（manager-DB4_iNu4.js:394-401），照抄。 */
export function bm25RankToScore(rank) {
  if (!Number.isFinite(rank)) return 1e-3;
  if (rank < 0) {
    const rel = -rank;
    return rel / (1 + rel);
  }
  return 1 / (1 + rank);
}

/**
 * LIKE 路的固定分。**取方案 1（docs/retrieval-tuning-plan.md §4 三个候选改法）。**
 *
 * 原值 0.25 的问题：minScore = 0.62，混合分最高只有 `0.7×v + 0.3×0.25 = 0.7v + 0.075`，
 * 连 v = 1.0 都够不着 0.62 —— 这条路数学上被判死，实际贡献零条。
 *
 * 为什么不选方案 2（按命中词数比例给分）：LIKE 分支是**全词 AND**（db.mjs 的
 * `toLikeClauses`），能返回的行必然每个词都命中，词数恒定 ⇒ 分数恒定，
 * 等于用更多代码换一个和 0.5 等价的常量。
 *
 * 为什么不选方案 3（LIKE 只找候选、分数由现成向量重算）：它有区分度，但成本不在点积，
 * 在打通取数通路 —— mergeHybrid 是纯函数，手里只有 `fetchRows` 一条回查通路，
 * 要拿 `chunks_vec` 的现成向量就得再加一个 `fetchVecs` 回调，改动会扩散到
 * db.mjs / vec-store.mjs / memory.mjs（以及 vec-verify.mjs）。更要命的是它**救不了 tool 行**：
 * tool/system 按设计没有向量（§4「唯一前提：那条消息有向量」），而 tool 行恰是关键词路的主力
 * （db.mjs 里专门给 tool 行补了第三路候选），于是还得为它们另设一个固定兜底分 ——
 * **那就是一个新的可调参数**。分数还会从离散（常量）变成连续（cosine 分布），
 * 立刻逼着重标定 0.62，而 §5 明确写了 0.62 要等 §2–§4 全部落地后再统一标定。
 * ⇒ 属于方案自己划定的第二阶段，评测集建好再做。
 *
 * 为什么是 0.5 而不是更高：0.5 保留「关键词路不该冒充满分」的原意，同时让混合分活了 ——
 * `0.7v + 0.15` 在 v ≥ 0.671 时可过 0.62。纯 LIKE 单路仍是 0.5 < 0.62，**不许直接进 strict**
 * （LIKE 按时间倒序截断，最近的往往不是最相关的），由 §3 的兜底池接管；
 * 这与 OpenClaw 同型问题（纯 BM25 恒 0.30 < 0.35）的解法一致：靠兜底，不靠抬分。
 */
const LIKE_SCORE = 0.5;

/**
 * db.search 返回的分 → [0,1]。
 * ⚠️ LIKE 路由（含 `like-fts-stale`，同一条 SQL 只是贴了不同标签）的 score 是硬编码 0，
 *    直接归一化会变成满分 1.0，所以按 `via` 单独给固定分，而不是让它冒充完美命中。
 */
export function textScoreOf(row) {
  if (!row) return 0;
  // 按前缀判而不是 `=== "like"`：`like-fts-stale` 走的是同一段 LIKE SQL、score 同样是 0，
  // 漏掉它就会静默拿到 bm25RankToScore(0) 的满分。
  if (String(row.via ?? "").startsWith("like")) return LIKE_SCORE;
  return bm25RankToScore(row.score);
}

/**
 * 合并两路结果并打分。
 *
 * @param {object} p
 * @param {Array<{id:number, dist:number}>} p.vecHits      向量命中（dist 越小越近）
 * @param {Array<object>} p.textHits                        关键词命中（db.search 的行）
 * @param {number} p.vectorWeight                           默认 0.7
 * @param {number} p.excludeSessionId                       回声抑制：排除当前会话
 * @param {number} p.minScore                               默认 0.62
 * @param {number} p.perSessionLimit                        同一会话最多几条，默认 2
 * @param {number} p.topK                                   最终返回几条，默认 6
 * @param {(ids:number[]) => Map<number,object>} p.fetchRows 向量命中缺正文时回查，可省略
 * @returns {Array<object>} 已过滤、已排序的结果
 */
export function mergeHybrid({
  vecHits = [],
  textHits = [],
  vectorWeight = 0.7,
  excludeSessionId = null,
  minScore = 0.62,
  // 兜底门槛。只有「strict 全空 且 关键词路有结果」才用它（见下方兜底段）。
  // 出处：docs/retrieval-tuning-plan.md §3 —— 照 OpenClaw manager.ts:805-840，
  // 那边是 `const relaxedMinScore = 0`（不淘汰，只靠排序 + topK 截断）。
  relaxedMinScore = 0,
  perSessionLimit = 2,
  topK = 6,
  fetchRows = null,
} = {}) {
  // textWeight 恒为 1 - vectorWeight：两个权重独立填若都填小值，
  // 总分整体缩水，所有结果被 minScore 静默误杀。
  const vw = clamp01(vectorWeight);
  const tw = 1 - vw;

  /** id → 合并后的条目 */
  const pool = new Map();

  const ensure = (row) => {
    const id = Number(row.id);
    let e = pool.get(id);
    if (!e) {
      e = {
        id,
        sessionId: row.session_id ?? "",
        role: row.role ?? "",
        content: row.content ?? "",
        timestamp: row.timestamp ?? 0,
        vec: 0,
        txt: 0,
        /**
         * 是否被关键词路命中。兜底池按它筛，**不用 `txt > 0`** ——
         * textScoreOf 对极端入参可能返 0（bm25RankToScore = 1/(1+rank)），布尔更稳。
         */
        hitText: false,
      };
      pool.set(id, e);
    }
    return e;
  };

  // ── 向量路：dist → score = 1 - dist（余弦距离天然落在 [0,1]，但可能溢出）
  for (const h of vecHits) {
    const e = ensure(h);
    e.vec = Math.max(0, Math.min(1, 1 - Number(h.dist)));
  }

  // ── 关键词路
  for (const r of textHits) {
    const e = ensure(r);
    const s = textScoreOf(r);
    if (s > e.txt) e.txt = s; // 同一 id 可能多次命中，取最高
    e.hitText = true;
  }

  /*
   * 向量命中只带 {id, dist}，session_id / content 全是空。
   * 回声抑制和拼 snippet 都需要正文，所以必须回查。
   * 只回查「还没有正文」的那部分 id。
   */
  if (fetchRows) {
    const need = [];
    for (const e of pool.values()) {
      if (!e.content) need.push(e.id);
    }
    if (need.length > 0) {
      const rows = fetchRows(need);
      for (const [id, row] of rows) {
        const e = pool.get(id);
        if (!e) continue;
        e.sessionId = row.session_id ?? "";
        e.role = row.role ?? "";
        e.content = row.content ?? "";
        e.timestamp = row.timestamp ?? 0;
      }
    }
  }

  // ── 回声抑制：当前会话的消息不注入（否则检索出来的全是刚说过的话）
  if (excludeSessionId) {
    for (const [id, e] of pool) {
      if (e.sessionId === excludeSessionId) pool.delete(id);
    }
  }

  /*
   * ── 内容过滤：与关键词路（db.search 的 SQL）**同一套名单**（templates.mjs）
   *
   * 为什么必须在这一层也做一遍：向量索引给 `<related-memory>` 这类注入模板
   * 建了 1020 条向量，关键词路排掉模板后，向量路照样能把它们捞回 topK ——
   * 两路候选集又不同源了，而「两路同源」正是 2026-12-01 这条改动的根。
   *
   * 只在有正文时才判：纯向量命中要等 fetchRows 回查才有 content，
   * 没传 fetchRows 的调用方拿不到正文，这里就无从判断（不会误删）。
   */
  for (const [id, e] of pool) {
    if (isInjectTemplate(e.content)) pool.delete(id);
  }

  /*
   * 定时提醒的重投递副本按内容去重，只留 id 最小（最早）的一条 ——
   * 与 db.search 里 dedupeReminderRows 同判据同取舍，见 templates.mjs。
   */
  const reminderFirstId = new Map();
  for (const e of pool.values()) {
    if (!isReminderTemplate(e.content)) continue;
    const k = reminderDedupeKey(e.content);
    const prev = reminderFirstId.get(k);
    if (prev == null || e.id < prev) reminderFirstId.set(k, e.id);
  }
  if (reminderFirstId.size > 0) {
    for (const [id, e] of pool) {
      if (!isReminderTemplate(e.content)) continue;
      if (id !== reminderFirstId.get(reminderDedupeKey(e.content))) pool.delete(id);
    }
  }

  /*
   * ── 打分
   * 两路各按自身尺度筛（向量分 / 关键词分），合成分只用于**排序**、不用于淘汰。
   * 拆两个池子：
   *   scored  —— 过 minScore，正常返回
   *   lexical —— 没过 minScore，但被关键词路命中，兜底时才有资格上场
   */
  const scored = [];
  const lexical = [];
  for (const e of pool.values()) {
    let score;
    if (e.vec > 0 && e.txt > 0) score = vw * e.vec + tw * e.txt;
    else if (e.vec > 0) score = e.vec;      // 只有向量
    else if (e.txt > 0) score = e.txt;      // 只有关键词
    else continue;

    const entry = { ...e, score };
    if (score >= minScore) scored.push(entry);
    else if (e.hitText) lexical.push(entry);
  }

  /*
   * ── 兜底回退（docs/retrieval-tuning-plan.md §3；照 OpenClaw manager.ts:805-840）
   *
   * ① strict 非空，**或关键词路本来就没结果** → 只返回 strict。
   *    （`||` 这半边是关键：两路同时归零就是真没东西，不放水。）
   * ② 只有「strict 全空 且 关键词路有结果」才退回关键词的原始排序，
   *    门槛降到 relaxedMinScore（默认 0 = 不淘汰，靠排序 + topK 截断）。
   *
   * 兜底条目只在 strict 为空时才可能入选 ⇒ 永远挤不掉已合格的条目；
   * 分数保留原分、不赋固定值，所以池内次序仍是它自己的相关度次序。
   */
  let ranked = scored;
  if (scored.length === 0 && textHits.length > 0) {
    ranked = lexical.filter((e) => e.score >= relaxedMinScore);
  }

  ranked.sort((a, b) => b.score - a.score);

  /*
   * ── 同一会话最多 perSessionLimit 条，避免一段对话霸屏
   *
   * **两轮挑选**（2026-12-01）。单轮版本有个洞：候选集中在少数会话时，
   * 配额会先把 topK 名额卡死 —— 实测「孩子的学校事情」过线的全是同一个
   * gateway 会话，被砍到只剩 perSessionLimit 条，topK 空着一半返回。
   * 配额的本意是「别让一段对话霸屏」，不是「宁可少给结果」。
   *
   *   ① 第一轮照旧按配额挑，挑满 topK 或候选耗尽；
   *   ② 第一轮没填满 topK，才回头把因配额被跳过的候选按**原分数顺序**补进来。
   *
   * 只补剩余名额：已选条目和它们的顺序都不动（picked 只 push、不重排、不替换），
   * 所以补位只可能让结果变多，不会让已有的两条换掉。
   * 补位条目带 `backfilled: true`，便于排查「这条为什么来自同一个会话」；
   * 它不参与排序也不被下游读取，纯标记。
   */
  const perSession = new Map();
  const picked = [];
  const deferred = [];   // 第一轮因会话配额跳过的候选，保持 ranked 原顺序
  for (const e of ranked) {
    const n = perSession.get(e.sessionId) || 0;
    if (n >= perSessionLimit) { deferred.push(e); continue; }
    perSession.set(e.sessionId, n + 1);
    picked.push(e);
    if (picked.length >= topK) break;   // 满了就不需要 deferred，也不必再扫
  }

  // ── 第二轮：补位（只在第一轮没填满时生效）
  for (const e of deferred) {
    if (picked.length >= topK) break;
    picked.push({ ...e, backfilled: true });
  }

  return picked;
}

function clamp01(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return 0.7;
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

/**
 * 把结果压成注入用的文本片段。
 * @param {Array<object>} hits
 * @param {number} maxChars 每条最多多少字
 */
export function toSnippets(hits, maxChars = 200) {
  return hits.map((h) => {
    const raw = String(h.content ?? "").replace(/\s+/g, " ").trim();
    const text = raw.length > maxChars ? raw.slice(0, maxChars) + "…" : raw;
    return {
      id: h.id,
      role: h.role,
      timestamp: h.timestamp,
      score: h.score,
      snippet: text,
    };
  });
}
