/**
 * vec-embed.mjs —— 主进程侧的嵌入子进程管理
 *
 * 职责：懒启动、请求配对、超时、崩溃自愈、优雅关闭。
 * 失败一律降级为「向量不可用」，绝不把异常抛给插件 apply()。
 */

import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { resolveEmbeddingModel } from "./vec-model.mjs";
import { findModel, DEFAULT_EMBED_MODEL } from "./vec-models.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CHILD = join(HERE, "vec-embed-child.mjs");

const BOOT_TIMEOUT_MS = 120_000;   // 首次加载模型慢，给足时间
// 单批嵌入超时不能用固定值：一批 100 条长文本（约 500ms/条）要 50 秒，
// 撞上 60s 上限就整批静默失败 —— 实测首次全量回填正是这么挂的
// （报「嵌入失败（子进程无响应）」，实际子进程还在算）。
// 改成「基准 + 每条预算」：小批不受影响，大批也不会被误杀。
const REQUEST_TIMEOUT_BASE_MS = 30_000;
const REQUEST_TIMEOUT_PER_ITEM_MS = 3_000;

const requestTimeoutFor = (n) =>
  REQUEST_TIMEOUT_BASE_MS + Math.max(0, Number(n) || 0) * REQUEST_TIMEOUT_PER_ITEM_MS;
const MAX_RESTARTS = 3;

export class EmbedClient {
  /**
   * @param {object} [opts]
   * @param {object} [opts.log]
   * @param {string} [opts.modelPath] 已由 vec-model 解析并校验过的模型绝对路径。
   *   不给时 start() 会自己解析（可能触发下载）—— 走的是同一套三道校验。
   * @param {boolean} [opts.autoDownload] 缺模型时是否自动下载
   * @param {string} [opts.modelDir]      模型目录
   * @param {string} [opts.modelRepo]     仓库 URI
   * @param {string} [opts.modelFile]     本地文件名
   * @param {string|Function} [opts.rerankModelId] 重排模型清单 id（可传函数，volatile）
   * @param {boolean|Function} [opts.rerankEnabled] 重排总开关（可传函数）；
   *   为真时子进程在 ready 前预加载 ranker，避免首轮 rerank 撞硬超时
   * @param {Function} [opts.onProgress]  下载进度回调
   */
  constructor({
    log = console,
    modelPath = null,
    modelId = null,
    device = "auto",
    autoDownload = true,
    modelDir = null,
    modelRepo = null,
    modelFile = null,
    rerankModelId = null,
    rerankEnabled = false,
    onProgress = null,
  } = {}) {
    this.log = log;
    this.modelPath = modelPath;
    /** 清单 id；为空时子进程按 bge-m3-q8 走。 */
    this.modelId = modelId;
    /** 重排模型清单 id；为空时子进程按 bge-reranker-v2-m3-q8 走。 */
    this.rerankModelId = rerankModelId;
    /** 重排总开关；决定子进程是否预加载 ranker。 */
    this.rerankEnabled = rerankEnabled;
    /** 最近一次 rerank 失败原因（{code,message}），只用于日志，不进状态页。 */
    this.rankError = null;
    /** 设备配置（auto|gpu|cpu，可传函数）。实际生效设备见 get device()。 */
    this.deviceConfig = device;
    this.autoDownload = autoDownload;
    this.modelDir = modelDir;
    this.modelRepo = modelRepo;
    this.modelFile = modelFile;
    this.onProgress = onProgress;
    /** 最近一次模型解析失败的原因 —— vectorStatus 要展示给用户。 */
    this.modelError = null;
    this.child = null;
    this.ready = false;
    this.dim = 768;
    /** 子进程 ready 回报的实际设备；未启动时为 null。 */
    this._device = null;
    /** 是否从 Metal 回落到了 CPU（auto 模式）。 */
    this.fallback = false;
    this._seq = 0;
    this._pending = new Map(); // id → {resolve, reject, timer}
    this._booting = null;
    this._restarts = 0;
    this._dead = false;
    this._stopping = false; // 主动关闭时不要报「崩溃」
  }

  /** 启动子进程并等 ready。并发调用共用同一次启动。 */
  async start() {
    if (this.ready) return true;
    if (this._dead) return false;
    if (this._booting) return this._booting;
    this._stopping = false;
    // 这几个字段允许传函数 —— 配置在运行时可变，每次启动重新求值
    const val = (v) => (typeof v === "function" ? v() : v);

    /*
     * 模型路径没传就先解析（可能触发下载）。
     *
     * 优先级（方案 2.4）：modelId 命中清单 → 清单的本地文件 / repo / file；
     * modelId 为空或 "custom" → 老路径（semanticModelRepo/File 自由字段）原样走。
     * 反过来的话，清单 id 与老字段并存时会加载错模型（实测 768 清单配 1024 文件）。
     *
     * ⚠️ 这里**不能**设 this._dead：模型缺失是可恢复的 ——
     * 用户下完模型、或者把 DSH_VEC_MODEL 指对之后，再调一次 start() 就该能起来。
     * _dead 留给「fork 都失败」那种环境级问题。
     */
    if (!this.modelPath) {
      const wantId = val(this.modelId) || process.env.DSH_VEC_MODEL_ID || null;
      const spec = wantId && wantId !== "custom" ? findModel(wantId) : null;

      if (spec?.localPath) {
        this.modelPath = spec.localPath;
        this.modelError = null;
      } else {
        const r = await resolveEmbeddingModel({
          log: this.log,
          autoDownload: val(this.autoDownload) !== false,
          dir: val(this.modelDir) || undefined,
          // 清单命中就用清单的仓库与文件名，别让用户手填的旧字段把模型换掉
          repo: spec ? spec.repo : val(this.modelRepo) || undefined,
          file: spec ? spec.file : val(this.modelFile) || undefined,
          onProgress: val(this.onProgress) || undefined,
        });
        if (r.error) {
          this.log?.error?.(`[vec] 嵌入模型不可用：${r.reason}`);
          this.modelError = { error: r.error, reason: r.reason };
          return false;
        }
        this.modelPath = r.path;
        this.modelError = null;
      }
    }

    const bootPromise = new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(bootTimer);
        resolve(ok);
      };

      let child;
      try {
        // execArgv 必须显式清空：fork 默认继承宿主的 process.execArgv，
        // 宿主若带 --input-type / --eval 之类的参数，子进程一启动就
        // ERR_INPUT_TYPE_NOT_ALLOWED（实测 322ms 退出 code=1）。
        // 子进程是纯 ESM 文件，不需要宿主的任何 node 参数。
        child = fork(CHILD, [], {
          /*
           * stderr 必须 inherit：子进程只在两条路径上说话 ——
           * rerank 预加载成败、以及 node-llama-cpp 自己的原生告警。
           * 原来这里是 "ignore"，等于所有子进程侧日志都被静默丢弃，
           * 「开关开了却什么都没发生」正是这样查不出来的（2026-12-14）。
           * stdout 仍 ignore：子进程只走 IPC，不往 stdout 写东西。
           */
          stdio: ["ignore", "ignore", "inherit", "ipc"],
          // 模型路径与运行参数都走环境变量 —— 子进程只读环境，不认 IPC 指令
          // （getLlama 创建实例时就固定了 backend，运行时换不了）。
          env: {
            ...process.env,
            ...(this.modelPath ? { DSH_VEC_MODEL: this.modelPath } : {}),
            DSH_VEC_DEVICE: String(val(this.deviceConfig) || "auto").toLowerCase(),
            DSH_VEC_MODEL_ID: String(
              val(this.modelId) || process.env.DSH_VEC_MODEL_ID || DEFAULT_EMBED_MODEL
            ),
            // 重排模型只传 id，路径由子进程按清单懒解析：
            // 它是可选的，路径解析失败也只是 rank_error，绝不影响嵌入启动。
            DSH_RERANK_MODEL_ID: String(val(this.rerankModelId) || process.env.DSH_RERANK_MODEL_ID || ""),
            /*
             * 重排开关也传下去，让子进程在 ready 之前就把 ranker 装好。
             * 不预加载的话，第一轮 rerank 要现场 loadModel（实测 1.25 s），
             * 而打分本身的硬超时只有 1 s —— 首次必超时，超时后子进程还在算，
             * 下一轮请求排在同一队列里接着超，形成「永远降级」（2026-12-14 实测）。
             */
            DSH_RERANK_PRELOAD: val(this.rerankEnabled) === true ? "1" : "",
          },
          execArgv: [],
        });
      } catch (e) {
        this.log?.error?.(`[vec] 子进程启动失败: ${e?.message}`);
        this._dead = true; // fork 都失败 = 环境问题，别再重试
        return done(false);
      }

      this.child = child;

      const bootTimer = setTimeout(() => {
        this.log?.error?.("[vec] 子进程启动超时");
        try { child.kill("SIGKILL"); } catch {}
        done(false);
      }, BOOT_TIMEOUT_MS);

      child.on("message", (msg) => {
        if (msg?.type === "ready") {
          this._applyReady(msg);
          done(true);
          return;
        }
        if (msg?.type === "fatal") {
          // 带上 error 码，别让设置页只显示「失败」却说不出原因。
          // no_engine / model_missing / model_load_failed 三种，前端各有一句文案。
          this.modelError = { error: msg.error || "boot_failed", reason: msg.message };
          this.log?.error?.(`[vec] 子进程 fatal（${this.modelError.error}）: ${msg.message}`);
          // no_engine / model_load_failed 是永久性错误（没装引擎 / 模型文件坏），
          // 重启三次也不会变好，只会把同一条日志刷三遍 —— 直接停掉等用户修完重启。
          // model_missing 例外：那是可恢复的（补上模型再 start() 就该起来），不设 dead。
          if (this.modelError.error !== "model_missing") this._dead = true;
          done(false);
          return;
        }
        this._onMessage(msg);
      });

      child.on("exit", (code, signal) => {
        // restart() 已经把 this.child 换成新进程：旧进程的退出与当前状态无关。
        // 没有这个守卫，旧 child 的 exit 会把新 child 的引用和 ready 一起清掉。
        if (this.child !== child) return;
        this.ready = false;
        this._device = null;
        this.child = null;
        done(false);
        this._failAllPending("子进程退出");

        if (this._restarts >= MAX_RESTARTS) {
          this.log?.error?.(`[vec] 子进程反复崩溃（已 ${this._restarts} 次），停止重启`);
          this._dead = true;
          return;
        }
        // 主动 stop() 造成的退出不是异常
        if (this._stopping) return;

        // 非预期退出 → 下次 embed 时自动重启，不在这里立刻拉起（避免崩溃循环）
        if (code !== 0 || signal) {
          this._restarts += 1;
          this.log?.warn?.(`[vec] 子进程退出 code=${code} signal=${signal}，下次请求时重启`);
        }
      });

      child.on("error", (e) => {
        this.log?.error?.(`[vec] 子进程错误: ${e?.message}`);
        done(false);
      });
    }).finally(() => {
      // 只在本次启动仍是「当前启动」时清理，否则 restart() 的新 booting 会被旧 promise 清掉
      if (this._booting === bootPromise) this._booting = null;
    });

    this._booting = bootPromise;
    return bootPromise;
  }

  /** 记住 ready 回报的维度、实际设备与回落标记。 */
  _applyReady(msg) {
    this.ready = true;
    this.dim = msg.dim || 768;
    this._device = msg.device || null;
    this.fallback = !!msg.fallback;
    this._restarts = 0;
  }

  _onMessage(msg) {
    // ready 正常由 start() 处理；这里也认，避免消息在别处被吞后设备信息丢失
    if (msg?.type === "ready") {
      this._applyReady(msg);
      return;
    }
    if (msg?.type === "result" || msg?.type === "error") {
      const p = this._pending.get(msg.id);
      if (!p) return;
      this._pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.type === "result") p.resolve(msg.vectors || []);
      else p.reject(new Error(msg.message || "嵌入失败"));
      return;
    }
    /*
     * 重排回执（2026-12-09 第 8 步）。rerank 的请求号与 embed 共用 this._seq
     * 这一条自增序列、共用同一张 _pending —— 各开一张表必然串号。
     * rank_error 一律 resolve 成 {error}，**不 reject**：降级是常态，不算异常。
     */
    if (msg?.type === "rank_result" || msg?.type === "rank_error") {
      const p = this._pending.get(msg.id);
      if (!p) return;
      this._pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.type === "rank_result") p.resolve({ scores: msg.scores || [], ms: msg.ms || 0 });
      else p.resolve({ error: { code: msg.code || "eval_failed", message: msg.message || "" } });
    }
  }

  _failAllPending(reason) {
    for (const [id, p] of this._pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      this._pending.delete(id);
    }
  }

  /**
   * 嵌入一批文本。
   * @param {string[]} texts
   * @param {"query"|"document"} [role] 查询用 query；入库用 document（缺省）
   * @returns {Promise<number[][]|null>} 失败返回 null（**不抛异常**，调用方降级即可）
   */
  async embed(texts, role) {
    if (!Array.isArray(texts) || texts.length === 0) return [];
    const ok = await this.start();
    if (!ok || !this.child) return null;

    const id = ++this._seq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        resolve(null);
      }, requestTimeoutFor(texts.length));

      this._pending.set(id, {
        resolve: (v) => resolve(v),
        reject: (e) => { this.log?.warn?.(`[dr] 嵌入子进程报错（本批作废）: ${e?.message}`); resolve(null); }, // 失败一律 null，不抛
        timer,
      });

      try {
        this.child.send({ type: "embed", id, texts, ...(role ? { role } : {}) });
      } catch {
        clearTimeout(timer);
        this._pending.delete(id);
        resolve(null);
      }
    });
  }

  /** 单条嵌入的便捷方法（查询侧，默认带 query 角色）。失败返回 null。 */
  async embedOne(text, role = "query") {
    const batch = await this.embed([text], role);
    if (!batch || !batch[0]) return null;
    return batch[0];
  }

  /**
   * 给候选文档打分（cross-encoder 重排）。
   *
   * 与 embed() 的差别只在返回值形状，不抛异常、不阻塞：
   *   · 成功 → { scores: number[], ms }
   *   · 失败 → { error: { code, message } }（no_model / load_failed / eval_failed / timeout / not_ready）
   *
   * 这里的 timeoutMs 是**父进程侧的兜底**（比 rerank 的硬超时多给 1.5 s 余量）：
   * 真正的 400 ms 硬超时在 vec-rerank.mjs 里，那一层到点就走、不等这条 promise。
   * 这条兜底只负责别让 _pending 里留一条永不结算的账。
   *
   * @param {string} query
   * @param {string[]} documents
   * @param {number} [timeoutMs=400]
   */
  async rerank(query, documents, timeoutMs = 400) {
    const docs = Array.isArray(documents) ? documents : [];
    if (docs.length === 0) return { scores: [], ms: 0 };
    if (!this.ready || !this.child) {
      // 不为了 rerank 去拉起子进程：开关打开但索引没起来时，本轮直接降级
      return { error: { code: "not_ready", message: "嵌入子进程未就绪" } };
    }
    const id = ++this._seq;
    const guardMs = Math.max(1000, Number(timeoutMs) || 400) + 1500;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        resolve({ error: { code: "timeout", message: `重排无响应（${guardMs}ms）` } });
      }, guardMs);

      this._pending.set(id, { resolve, reject: (e) => resolve({ error: { code: "eval_failed", message: e?.message || "" } }), timer });

      try {
        this.child.send({
          type: "rerank",
          id,
          query: String(query ?? ""),
          documents: docs.map((d) => String(d ?? "")),
          model: valSafe(this.rerankModelId) || undefined,
        });
      } catch (e) {
        clearTimeout(timer);
        this._pending.delete(id);
        resolve({ error: { code: "eval_failed", message: e?.message || "IPC 发送失败" } });
      }
    });
  }

  stop() {
    this._stopping = true;
    const c = this.child;
    this.child = null;
    this.ready = false;
    this._device = null;
    this._failAllPending("客户端关闭");
    if (c) {
      try { c.send({ type: "shutdown" }); } catch {}
      try { c.kill("SIGTERM"); } catch {}
    }
  }

  /**
   * 重启子进程。设备切换与模型切换都走这里。
   *
   * _dead 是「fork 都失败」的环境级死亡标记，_restarts 是崩溃计数 ——
   * 用户主动切换不是崩溃，两个都必须清，否则 start() 直接 return false。
   *
   * @param {boolean} [cleanState] 是否连请求序号与待处理表一起清空（换模型时用）
   */
  async restart(cleanState = false) {
    this.stop();
    // stop() 置 _stopping=true，start() 开头会重置，不用手工清
    this._dead = false;
    this._restarts = 0;
    this.ready = false;
    this._device = null;
    this.fallback = false;
    if (cleanState) {
      this._pending.clear();
      this._seq = 0;
      this.modelError = null;
    }
    return this.start();
  }

  /**
   * 切换计算设备（auto | gpu | cpu）。
   * 不碰 modelPath —— 省一次下载校验；设备只影响 fork 时传给子进程的环境变量。
   */
  async switchDevice(device) {
    const d = String(device || "auto").trim().toLowerCase();
    this.deviceConfig = ["auto", "gpu", "cpu"].includes(d) ? d : "auto";
    this.log?.info?.(`[vec] 切换设备 → ${this.deviceConfig}，重启嵌入子进程`);
    return this.restart();
  }

  /**
   * 切换嵌入模型（清单 id）。必须解析本地文件并替换 modelPath。
   * 只改路径与 id，重建向量表由调用方（设置页 rebuildVec）负责。
   */
  async switchModel(modelId) {
    const spec = findModel(modelId);
    if (!spec) {
      this.modelError = { error: "unknown_model", reason: `模型清单里没有 ${modelId}` };
      return false;
    }
    if (!spec.localPath) {
      this.modelError = { error: "model_missing", reason: `${spec.label || modelId} 尚未下载` };
      return false;
    }
    this.modelId = spec.id;
    this.modelPath = spec.localPath;
    this.modelError = null;
    this.log?.info?.(`[vec] 切换模型 → ${spec.id}（${spec.dim} 维），重启嵌入子进程`);
    return this.restart(true);
  }

  /** 子进程 ready 回报的实际设备；未启动时为 null。 */
  get device() {
    return this._device;
  }

  get status() {
    return {
      ready: this.ready,
      dim: this.dim,
      dead: this._dead,
      device: this._device,
      fallback: this.fallback,
      modelId: valSafe(this.modelId),
      deviceConfig: valSafe(this.deviceConfig),
    };
  }
}

/** 配置字段可能是函数，展示时求值；求值失败就当空。 */
function valSafe(v) {
  try {
    return typeof v === "function" ? v() : v;
  } catch {
    return null;
  }
}
