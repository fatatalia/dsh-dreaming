/**
 * vec-embed-child.mjs —— 嵌入子进程 worker
 *
 * ⚠️ 为什么必须独立进程：`node-llama-cpp` 是 C++ 原生绑定，
 *    崩了会一起带走整个 dsh 进程（所有会话全断）。隔离在这个进程里，
 *    它炸了只是向量功能停摆，主库和其他插件照常。
 *
 * 协议（父进程 ←→ 本进程）：
 *   父 → 子  { type: "embed", id: <请求号>, texts: string[], role?: "query" | "document" }
 *   子 → 父  { type: "ready", dim, model, device: "metal" | "cpu", fallback: boolean }
 *            { type: "result", id, vectors: number[][], ms: number }
 *            { type: "error", id, message }
 *            { type: "fatal", error?, message }
 *
 * 重排（2026-12-09 第 8 步，与嵌入**共用本进程**）：
 *   父 → 子  { type: "rerank", id, query, documents: string[], model?: "<清单 id>" }
 *   子 → 父  { type: "rank_result", id, scores: number[], ms }
 *            { type: "rank_error",  id, code: "no_model" | "load_failed" | "eval_failed", message }
 *   ⚠️ 重排是**可选锦上添花**：它的任何失败都只回 rank_error，**绝不发 fatal、
 *      绝不让本进程退出** —— 嵌入必须照常活着。模型懒加载，开关关着时根本不加载。
 *
 * 设备（DSH_VEC_DEVICE）：
 *   auto（默认）先试 Metal，失败静默回落 CPU（ready.fallback=true）
 *   gpu         只试 Metal，失败发 fatal gpu_unavailable（不回落）
 *   cpu         直接 gpu:false + gpuLayers:0
 *
 * 任务前缀（role）：gemma 系必须区分 query/document，bge-m3 原样传。
 * 截断上限（maxChars）按模型清单，gemma 比 bge 低。
 *
 * 串行处理：一次只算一批，不并发 —— 2 核机器上并发只会互相拖慢。
 */

import { existsSync } from "node:fs";
import { findModel, promptText, DEFAULT_EMBED_MODEL, DEFAULT_RERANK_MODEL } from "./vec-models.mjs";

const VALID_DEVICES = new Set(["auto", "gpu", "cpu"]);

/** DSH_VEC_DEVICE：非法值按 auto（宁可回落，不要起不来）。 */
function readDevice() {
  const v = String(process.env.DSH_VEC_DEVICE || "").trim().toLowerCase();
  return VALID_DEVICES.has(v) ? v : "auto";
}

/** DSH_VEC_MODEL_ID：清单 id，缺省 bge-m3-q8。 */
function readModelId() {
  return process.env.DSH_VEC_MODEL_ID || DEFAULT_EMBED_MODEL;
}

/**
 * 模型文件：DSH_VEC_MODEL 绝对路径优先（父进程 fork 时传），
 * 否则按清单在模型目录探测（含 aliases 与完整性下限）。
 */
function resolveModelPath(spec) {
  const explicit = process.env.DSH_VEC_MODEL;
  if (explicit && existsSync(explicit)) return explicit;
  return spec?.localPath || null;
}

let llama = null;
let model = null;
let embeddingCtx = null;
let spec = null;
let usedDevice = "cpu";
let didFallback = false;

/* ─────────────────────── 重排（懒加载，独立失败域）─────────────────────── */

/**
 * rerank 的上下文长度。方案里写的是 512，这里取 1024 留余量：
 * `rankAll()` 对**任何一个**输入超过 contextSize 就直接抛错（LlamaRankingContext.js:52），
 * 中文 512 字符常常压到 450+ token，加上 query 就顶到 512 边界 —— 一旦抛错
 * 整批降级，表现为「重排永远不生效」。文档侧已按 512 字符截断，不会失控。
 */
const RERANK_CONTEXT_SIZE = 1024;
/** 单条文档字符上限（与 vec-rerank.mjs 的 MAX_DOC_CHARS 对齐，双保险）。 */
const RERANK_DOC_CHARS = 512;
/** 查询侧上限：正常一句话几百字就够，恶意长文别撑爆批处理。 */
const RERANK_QUERY_CHARS = 512;

let rankModel = null;
let rankCtx = null;
/** 当前已加载的 reranker 清单 id；与请求不一致时要换模型。 */
let rankId = null;
/** 加载中的 promise，用于去重（并发来的第二条请求等同一份加载）。 */
let rankBooting = null;
/** 上一次加载失败的原因 —— 只回给请求方，不放进程。 */
let rankError = null;

/** DSH_RERANK_MODEL：父进程 fork 时传的绝对路径（优先）。 */
function resolveRerankPath(s) {
  const explicit = process.env.DSH_RERANK_MODEL;
  if (explicit && existsSync(explicit)) return explicit;
  return s?.localPath || null;
}

/** 放掉旧的 reranker；换模型与 shutdown 都走这里。 */
async function disposeRanker() {
  const ctx = rankCtx;
  const m = rankModel;
  rankCtx = null;
  rankModel = null;
  rankId = null;
  try { await ctx?.dispose?.(); } catch {}
  try { await m?.dispose?.(); } catch {}
}

/**
 * 懒加载 reranker。**失败只记 rankError，绝不 fatal、绝不退出进程。**
 * 模型文件缺失时不下载（635 MB 的重动作必须由用户点「下载」触发）。
 */
async function ensureRanker(wantId) {
  const id = wantId || process.env.DSH_RERANK_MODEL_ID || DEFAULT_RERANK_MODEL;
  if (rankCtx && rankId === id) return rankCtx;
  if (rankBooting) return rankBooting;

  rankBooting = (async () => {
    const s = findModel(id);
    if (!s) {
      rankError = { code: "no_model", message: `模型清单里没有 ${id}` };
      return null;
    }
    const path = resolveRerankPath(s);
    if (!path) {
      rankError = { code: "no_model", message: `未找到 ${s.file}（需手动下载，不会自动下）` };
      return null;
    }
    if (!llama) {
      rankError = { code: "load_failed", message: "嵌入引擎未就绪" };
      return null;
    }
    try {
      await disposeRanker();
      rankModel = await llama.loadModel({
        modelPath: path,
        gpuLayers: usedDevice === "metal" ? "auto" : 0,
      });
      // ⚠️ 绝不传 template：该版本 template 分支会把 end token unshift 到序列**开头**
      //    （LlamaRankingContext.js:104）。不传即走 bos+query+eos+sep+doc+eos 的正确分支。
      rankCtx = await rankModel.createRankingContext({
        contextSize: RERANK_CONTEXT_SIZE,
        batchSize: RERANK_CONTEXT_SIZE,
        threads: 4,
      });
      rankId = s.id;
      rankError = null;
      return rankCtx;
    } catch (e) {
      rankError = { code: "load_failed", message: e?.message || String(e) };
      // 半成品要清掉，否则下次进来 rankCtx 是 null 但 rankModel 还占着 635 MB
      try { await rankModel?.dispose?.(); } catch {}
      rankCtx = null;
      rankModel = null;
      rankId = null;
      return null;
    }
  })().finally(() => { rankBooting = null; });

  return rankBooting;
}

async function boot() {
  spec = findModel(readModelId()) || findModel(DEFAULT_EMBED_MODEL);
  if (!spec) {
    send({
      type: "fatal",
      error: "unknown_model",
      message: `模型清单里没有 ${readModelId()}`,
    });
    return false;
  }

  const modelPath = resolveModelPath(spec);
  if (!modelPath) {
    send({
      type: "fatal",
      error: "model_missing",
      message: `找不到嵌入模型 ${spec.file}（可设 DSH_VEC_MODEL 指定路径，或下载到模型目录）`,
    });
    return false;
  }

  /*
   * 分两段兜底，别让裸 import 把子进程崩掉。
   * 为什么重要：`node-llama-cpp` 是 optionalDependencies，装失败时 npm 不报错。
   * 裸 await import() 抛异常 → 子进程退出 → 主进程只看到「反复崩溃（已 N 次）」，
   * 看不出真正原因是「引擎没装」。分清楚才能给用户一句能照着做的话。
   */
  let getLlama;
  try {
    ({ getLlama } = await import("node-llama-cpp"));
  } catch (err) {
    send({
      type: "fatal",
      error: "no_engine",
      message: `node-llama-cpp 不可用（${err?.message || err}）。语义检索需要它，请重新安装插件依赖`,
    });
    return false;
  }

  // 引擎在、但加载失败：模型文件损坏 / 内存不够 / 不支持的量化格式都落这里
  try {
    /*
     * 设备在 getLlama() 时就固定了：它持有已加载的 backend 与显存分配策略，
     * 运行时换不了 —— 所以设备只能靠重启子进程 + 环境变量切换。
     */
    const want = readDevice();
    if (want === "cpu") {
      llama = await getLlama({ gpu: false });
      usedDevice = "cpu";
    } else if (want === "gpu") {
      try {
        llama = await getLlama({ gpu: "metal" });
        usedDevice = "metal";
      } catch (err) {
        send({
          type: "fatal",
          error: "gpu_unavailable",
          message: `GPU 不可用（设备设为 gpu，不回落 CPU）：${err?.message || err}`,
        });
        return false;
      }
    } else {
      try {
        llama = await getLlama({ gpu: "metal" });
        usedDevice = "metal";
      } catch {
        llama = await getLlama({ gpu: false });
        usedDevice = "cpu";
        didFallback = true; // 静默回落，不写 warn —— 由 ready 字段告诉父进程
      }
    }

    // CPU 模式显式 0 层上 GPU：消掉「模型说在 GPU、其实在 CPU」的日志歧义
    model = await llama.loadModel({
      modelPath,
      gpuLayers: usedDevice === "metal" ? "auto" : 0,
    });
    embeddingCtx = await model.createEmbeddingContext();
  } catch (err) {
    send({
      type: "fatal",
      error: "model_load_failed",
      message: `嵌入模型加载失败：${err?.message || err}`,
    });
    return false;
  }

  /*
   * 重排模型预加载（2026-12-14）。
   * ranker 原本是懒加载，第一轮 rerank 才现场 loadModel（实测 metal 1.25 s），
   * 而 vec-rerank.mjs 那层的硬超时只有 1 s —— 首轮必超时；超时只是父进程不等，
   * 子进程仍在算，下一轮请求排在同一个 IPC 队列里接着超，于是「永远降级」。
   * 开关为真时在 ready 之前装好，让第一轮打分就只是打分。
   * 失败不 fatal：ensureRanker 自己只记 rankError，绝不退出进程。
   */
  if (process.env.DSH_RERANK_PRELOAD === "1") {
    const t0 = Date.now();
    const ctx = await ensureRanker();
    // 子进程没有 log 助手，走 stderr —— launchd 会把 err.log 收走，父进程不必再转一层
    const msg = ctx
      ? `[vec] rerank 预加载完成，耗时 ${Date.now() - t0}ms`
      : `[vec] rerank 预加载失败（${rankError?.code || "unknown"}），运行期再试`;
    process.stderr.write(msg + "\n");
  }

  send({
    type: "ready",
    dim: spec.dim,
    model: spec.id,
    device: usedDevice,
    fallback: didFallback,
  });
  return true;
}

function send(msg) {
  if (process.connected) process.send(msg);
}

/**
 * 逐条嵌入，串行。返回 number[][]。
 * @param {string[]} texts
 * @param {"query"|"document"} [role] 缺省 document（老调用方零改动）
 */
async function embedBatch(texts, role) {
  if (role !== undefined && role !== "query" && role !== "document") {
    throw new Error(`role 必须是 query 或 document，收到 ${role}`);
  }
  const r = role === "query" ? "query" : "document";
  const maxChars = spec?.maxChars || 1500;
  const dim = spec?.dim || 1024;

  const out = [];
  for (const raw of texts) {
    const text = String(raw ?? "").slice(0, maxChars);
    if (!text.trim()) {
      out.push(new Array(dim).fill(0));
      continue;
    }
    const emb = await embeddingCtx.getEmbeddingFor(promptText(spec, r, text));
    // getEmbeddingFor 返回的 vector 可能是 Float32Array 或 number[]
    const vec = Array.from(emb.vector);
    // 清单与文件不符时立刻炸，别让错误维度的向量流进库里
    if (vec.length !== dim) {
      throw new Error(`dim_mismatch: 模型实际输出 ${vec.length} 维，清单写 ${dim} 维`);
    }
    out.push(vec);
  }
  return out;
}

process.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "embed") {
    const t0 = Date.now();
    try {
      if (!embeddingCtx) throw new Error("模型未就绪");
      const vectors = await embedBatch(msg.texts || [], msg.role);
      send({ type: "result", id: msg.id, vectors, ms: Date.now() - t0 });
    } catch (e) {
      send({ type: "error", id: msg.id, message: e?.message || String(e) });
    }
    return;
  }

  if (msg.type === "rerank") {
    const t0 = Date.now();
    try {
      const ctx = await ensureRanker(msg.model);
      if (!ctx) {
        send({
          type: "rank_error",
          id: msg.id,
          code: rankError?.code || "load_failed",
          message: rankError?.message || "重排模型不可用",
        });
        return;
      }
      const query = String(msg.query ?? "").replace(/\s+/g, " ").trim().slice(0, RERANK_QUERY_CHARS);
      const documents = (Array.isArray(msg.documents) ? msg.documents : [])
        .map((d) => String(d ?? "").replace(/\s+/g, " ").trim().slice(0, RERANK_DOC_CHARS));
      if (documents.length === 0) {
        send({ type: "rank_result", id: msg.id, scores: [], ms: 0 });
        return;
      }
      // rankAll 内部对每条文档各算一次（withLock 串行），不要在这里再并发
      const scores = await ctx.rankAll(query, documents);
      send({
        type: "rank_result",
        id: msg.id,
        scores: Array.isArray(scores) ? scores.map((x) => Number(x)) : [],
        ms: Date.now() - t0,
      });
    } catch (e) {
      // 只有一种失败出口：rank_error。绝不发 fatal —— 嵌入还得继续用
      send({ type: "rank_error", id: msg.id, code: "eval_failed", message: e?.message || String(e) });
    }
    return;
  }

  if (msg.type === "shutdown") {
    try { await disposeRanker(); } catch {}
    try { await model?.dispose?.(); } catch {}
    process.exit(0);
  }
});

boot().then((ok) => {
  if (!ok) {
    // 起不来也别僵着 —— 父进程会收到 fatal 并降级
    setTimeout(() => process.exit(1), 100);
  }
}).catch((e) => {
  send({ type: "fatal", message: e?.message || String(e) });
  setTimeout(() => process.exit(1), 100);
});
