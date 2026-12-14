/**
 * vec-rerank.mjs —— 语义检索的 cross-encoder 重排（2026-12-09 第 8 步）
 *
 * 职责边界：**只重排，不召回、不嵌入、不落库**。候选由调用方给（KNN 24 条），
 * 这里挑前 N 条（默认 12）送去打分，重排后截到 topK（默认 6）返回。
 *
 * 三条硬边界（与 RERANK-PLAN §5 一致）：
 *   · 降级点只有「一次 await」：任何失败都返回原数组，且 reranked:false —— 下游零改动
 *   · 超时之后**不再 await** 那个 promise（否则等于没超时），loser 挂 .catch 防未处理拒绝
 *   · 候选 < 4 条直接短路：4 条以内的重排收益不如它那 300ms 延迟
 *
 * 本模块**纯 JS、不 import 任何原生绑定、不 fork**。
 * 调用点（vec-inject.mjs / memory.mjs）在开关为假时连 import 都不做 ——
 * 开关关着 = 零加载、零 IPC、零模型内存。
 */

/** 送去打分的最少条数，低于它不重排。 */
export const MIN_CANDIDATES = 4;

/** 单条文档截断字符数：cross-encoder 对尾部敏感，但整段喂进去收益递减、延迟线性涨。 */
export const MAX_DOC_CHARS = 512;

/** 查询短于这个长度不重排（「嗯」「好」这类）。 */
const MIN_QUERY_CHARS = 4;

/** 降级 warn 的节流窗口：模型缺失时每轮都 warn 会把日志刷满。 */
const WARN_INTERVAL_MS = 5 * 60_000;
let lastWarnAt = 0;

/** 超时哨兵 —— 用独立对象，避免与合法返回值（数组 / 错误对象）混淆。 */
const TIMEOUT = Symbol("rerank-timeout");

function warnOnce(log, msg) {
  const now = Date.now();
  if (now - lastWarnAt < WARN_INTERVAL_MS) return;
  lastWarnAt = now;
  log?.warn?.(msg);
}

/** 调试用：把节流窗口清零（测试脚本需要连续断言日志时用）。 */
export function _resetWarnThrottle() {
  lastWarnAt = 0;
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/** 把一条命中压成一行纯文本；空白折叠避免 \n 白白吃掉 token。 */
function docText(hit) {
  return String(hit?.content ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_DOC_CHARS);
}

/**
 * 对候选命中做重排。
 *
 * @param {string} query 用户原句
 * @param {Array<{id:number, content:string, score:number}>} hits 候选（按原序，分数是余弦）
 * @param {object} opt
 * @param {boolean|Function} [opt.enabled]   总开关（函数则现读，配置是 volatile）
 * @param {number} [opt.topK=6]              重排后保留几条（最终注入量）
 * @param {number} [opt.candidates=12]       送去打分的最多条数
 * @param {number} [opt.timeoutMs=400]       打分阶段硬超时
 * @param {Function} [opt.rank]              (query, documents) => Promise<number[] | {error}>
 * @param {object} [opt.log]
 * @returns {Promise<Array>} 元素额外带 rerankScore / reranked；降级时原样返回入参数组
 */
export async function rerankHits(query, hits, opt = {}) {
  const list = Array.isArray(hits) ? hits : [];
  const log = opt.log || null;

  // ① early return 全在「碰任何东西」之前 —— 开关关着时这段函数体只花几次比较
  const enabled = typeof opt.enabled === "function" ? opt.enabled() === true : opt.enabled === true;
  if (!enabled) return list;
  if (list.length < MIN_CANDIDATES) return list;
  const q = String(query ?? "").trim();
  if (q.length < MIN_QUERY_CHARS) return list;
  const rank = typeof opt.rank === "function" ? opt.rank : null;
  if (!rank) return list;

  const timeoutMs = clamp(Number(opt.timeoutMs) || 400, 100, 3000);
  const candN = clamp(Number(opt.candidates) || list.length, MIN_CANDIDATES, list.length);
  const topK = clamp(Number(opt.topK) || list.length, 1, list.length);
  const pool = list.slice(0, candN);
  const docs = pool.map(docText);

  // ② 先起打分，再起超时；超时到点直接走开，不去 await 落败的那个
  const t0 = Date.now();
  let timer = null;
  const timeoutP = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT), timeoutMs);
  });
  const rankP = Promise.resolve()
    .then(() => rank(q, docs))
    .then((v) => ({ value: v }), (e) => ({ thrown: e }));
  // loser 的 catch 必须挂在这里：超时分支不等它，未处理的拒绝会冒到进程级
  rankP.catch(() => {});

  const raced = await Promise.race([rankP, timeoutP]);
  clearTimeout(timer);

  if (raced === TIMEOUT) {
    warnOnce(log, `[vec] rerank 降级：超时（${timeoutMs}ms），按原序注入 ${list.length} 条`);
    return list;
  }

  const raw = raced?.thrown ? { error: { code: "eval_failed", message: String(raced.thrown?.message || raced.thrown) } } : raced?.value;
  /*
   * 只认「数组」或「带 scores 的壳」两种形状。
   * EmbedClient.rerank 返回的是 {scores, ms} / {error}；
   * 这里原来只认裸数组，于是每次都被判成 unavailable、静默走原序
   * （2026-12-14 实测：预加载成功 1280ms，紧接着仍报「rerank 不可用」）。
   */
  const scores = Array.isArray(raw) ? raw : Array.isArray(raw?.scores) ? raw.scores : null;

  if (!scores) {
    const code = raw?.error?.code || "unavailable";
    const detail = raw?.error?.message ? `：${raw.error.message}` : "";
    warnOnce(log, `[vec] rerank 不可用（${code}）${detail}，语义注入改用原序 ${list.length} 条`);
    return list;
  }
  if (scores.length !== pool.length) {
    warnOnce(log, `[vec] rerank 降级：返回 ${scores.length} 个分数但送了 ${pool.length} 条，按原序注入`);
    return list;
  }

  const origTop = Number(pool[0]?.score);
  const reranked = pool
    .map((h, i) => {
      const s = Number(scores[i]);
      return {
        ...h,
        // score 被覆写成 rerank 分：下游 renderHits 只读 h.score，零改动
        score: Number.isFinite(s) ? s : 0,
        rerankScore: Number.isFinite(s) ? s : 0,
        vecScore: typeof h.score === "number" ? h.score : null,
        reranked: true,
      };
    })
    .sort((a, b) => b.rerankScore - a.rerankScore);

  // 没进候选池的尾巴（候选池比 candidates 大）原序贴在后面，再统一截到 topK
  const out = [...reranked, ...list.slice(candN)].slice(0, topK);

  const newTop = out[0]?.rerankScore;
  log?.info?.(
    `[vec] rerank 完成 ${pool.length} 条 → 保留 ${out.length} 条，耗时 ${Date.now() - t0}ms，` +
    `最高分 ${Number(newTop ?? 0).toFixed(3)}（原首位 ${Number.isFinite(origTop) ? origTop.toFixed(3) : "?"}）`
  );
  return out;
}
