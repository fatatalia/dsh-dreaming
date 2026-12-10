/**
 * dsh-dreaming — 语义索引的定时同步器
 *
 * 职责：把 messages 表里还没向量化的消息，切成若干段后补进 chunks_vec。
 * 生命周期完全跟着 dsh 走 —— dsh 退出它就停，dsh 起来它自己接着补。
 * **不依赖任何系统级守护进程**（launchd / systemd / cron 都不需要）。
 *
 * 设计要点：
 *   · 两趟建库（近期优先），与 scripts/vec-backfill.mjs 的语义完全一致
 *   · 每 CHUNK 条推进一次水位线 —— 崩溃最多重算一个 chunk
 *   · 暂停只存内存，重启自动续跑（不做跨重启持久化：那会造出
 *     「重启后仍是暂停、你以为坏了」的难排查状态）
 *   · 单次 tick 有时间预算，到点就停，不阻塞事件循环
 */

import * as V from "./vec-store.mjs";
import { chunkText } from "./vec-chunk.mjs";

/** 第 1 趟覆盖的比例与上限 —— 比例/上限，不是绝对条数（公共插件不能写死）。 */
const WARMUP_RATIO = 0.2;
const WARMUP_CAP = 5000;

/** 事务粒度 = 水位线推进粒度。与回填脚本保持一致。 */
const CHUNK = 200;

/**
 * 单次 embed 请求最多送多少段。
 *
 * 一条消息切块后段数会膨胀（30 条消息可能变成 60+ 段），一次性全送会让
 * requestTimeoutFor 把超时拉到几分钟，而 2 核机上串行嵌入本来就慢。
 * 40 段 × ~400ms ≈ 16 秒，安全。
 */
// 换 M4 + Metal 后从 40 提到 200：GPU 单条 12.5ms，200 段约 2.5 秒，
// 一次 IPC 序列化 200×1024 float ≈ 800KB，开销可忽略。
const EMBED_BATCH = 200;

/** 单次 tick 的处理量上限与时间预算。到任一上限就收工，下个 tick 接着来。 */
const TICK_MAX_ITEMS = 1000;
const TICK_BUDGET_MS = 90_000;

/** 追平期（首次建库 / 刚补上大量积压）用短间隔，追平后回到正常间隔。 */
const CATCHUP_MS = 30_000;

export class VectorSync {
  /**
   * @param {object} opts
   * @param {import("node:sqlite").DatabaseSync} opts.db  已加载 vec0、已建表的裸连接
   * @param {{embed:(t:string[])=>Promise<Float32Array[]|null>, start:()=>Promise<boolean>}} opts.embed
   * @param {object} opts.log
   * @param {number} [opts.intervalMs]  正常间隔（默认 2 分钟）
   */
  constructor({ db, embed, log, intervalMs = 2 * 60_000 }) {
    this.db = db;
    this.embed = embed;
    this.log = log;
    this.intervalMs = intervalMs;

    this._timer = null;
    this._paused = false;
    this._running = false;
    this._disposed = false;
    /*
     * 重建标记（2026-12-09 加）。
     * 换模型/换维度时 memory.rebuildVectors 会先 pause → DROP → 建表 → resume，
     * 这段窗口里水位线是 0，不加标记的话 status 会落进 warming，
     * 页面上看起来像「首次建索引」而不是「正在重建」。
     */
    this._rebuilding = false;

    // 只用于展示，不参与正确性
    this._lastSyncAt = null;
    this._lastBatchMs = null;
    this._lastSyncedCount = 0;
  }

  /* ─────────────────────────── 生命周期 ─────────────────────────── */

  start() {
    if (this._disposed) return;
    this._schedule(0); // 立刻跑第一次，不必等满一个间隔
  }

  dispose() {
    this._disposed = true;
    this._clear();
  }

  /**
   * 重建窗口标记。只影响 status().phase，不影响排程 ——
   * 真正的停写由 pause() 负责，两者必须成对使用。
   */
  markRebuilding(on) {
    this._rebuilding = !!on;
  }

  /** 暂停：不排下一次；当前正在跑的那一批会跑完再停（不半途丢弃）。 */
  pause() {
    if (this._paused) return;
    this._paused = true;
    this._clear();
    this.log?.info?.("语义索引已暂停");
  }

  /** 继续：重新排程。重启后不会保持暂停 —— 状态只在内存里。 */
  resume() {
    if (!this._paused) return;
    this._paused = false;
    this.log?.info?.("语义索引已继续");
    if (!this._disposed) this._schedule(0);
  }

  /* ─────────────────────────── 排程 ─────────────────────────── */

  _clear() {
    if (this._timer !== null) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  /** 跑完再排，不堆积 —— 照抄 dream-engine 的 scheduleNext。 */
  _schedule(delayMs) {
    this._clear();
    if (this._disposed || this._paused) return;
    this._timer = setTimeout(async () => {
      this._timer = null;
      let caughtUp = false;
      try {
        const r = await this.syncOnce();
        caughtUp = r.caughtUp;
      } catch (e) {
        this.log?.error?.(`语义索引本轮失败：${e instanceof Error ? e.message : e}`);
      }
      if (this._disposed || this._paused) return;
      // 还有积压 → 短间隔追平；已追平 → 回到正常间隔
      this._schedule(caughtUp ? this.intervalMs : CATCHUP_MS);
    }, delayMs);
  }

  /* ─────────────────────────── 核心同步 ─────────────────────────── */

  /**
   * 单次同步。返回 { done, caughtUp }。
   * done=本轮处理条数，caughtUp=是否已经没有积压。
   */
  async syncOnce() {
    if (this._running) { return { done: 0, caughtUp: false }; } // 上一轮仍在跑，静默跳过
    this._running = true;
    const t0 = Date.now();
    let done = 0;

    try {
      /* ① 首次建库：第 1 趟，近期优先 */
      if (V.getHotMaxId(this.db) === 0) {
        const warm = this._warmSlice();
        if (warm.length > 0) {
          const n = await this._process(warm, { advanceWatermark: false, limit: TICK_MAX_ITEMS });
          done += n;
          // 每轮把游标推过已处理的部分 —— 这是「不重算」的关键
          if (n > 0) V.setWarmCursor(this.db, warm[n - 1].id);
          // 本段全部处理完 且 没有更老的了 ⇒ 第 1 趟收尾
          const finished = n === warm.length && this._warmSlice().length === 0;
          if (finished) {
            const hotMax = V.getWarmFloor(this.db) - 1;
            V.setHotMaxId(this.db, hotMax);
            // ⚠️ watermark 必须留在 0 —— 第 2 趟要补的是 (0, hotMax] 这一段，
            //    靠 beforeId 限上界。若在这里把 watermark 推到 hotMax，
            //    第 2 趟就再也取不到历史部分了。
            this.log?.info?.(`[dr] 语义索引第 1 趟完成：近期 ${n} 条，hot_max_id=${hotMax}`);
          }
        }
        this._touch(done, t0);
        if (done === 0) {
          this.log?.warn?.(
            `语义索引第 1 趟空转：warm 切片 ${warm.length} 条，但一条都没写成`
          );
        }
        return { done, caughtUp: false };
      }

      /*
       * ②③④⑤ 第 2 趟 / 增量：从旧往新，正序推进水位线。
       * 第 2 趟有上界 hotMax —— 那之上是第 1 趟已经建好的近期部分。
       * 水位线推到 hotMax 之后，上界自然失效，转入纯增量。
       */
      const wm = V.getWatermark(this.db);
      const hotMax = V.getHotMaxId(this.db);
      const upperBound = wm < hotMax ? hotMax : null;
      const rows = V.collectMessages(this.db, {
        afterId: wm,
        beforeId: upperBound,
        limit: TICK_MAX_ITEMS,
        // 跳过已有向量的：增量阶段水位线会越过第 1 趟索引过的区间，
        // 不跳就会把 2945 条重嵌一遍（≈23 分钟白烧 CPU，且不报错）
        onlyMissing: true,
      });
      this.log?.info?.(`[dr] 增量取数 ${rows.length} 条（wm=${wm} hotMax=${hotMax} upper=${upperBound}）`);
      if (rows.length === 0) {
        /*
         * 第 2 趟取空了，但水位线还没到 hotMax —— 说明这段区间**全被 PENDING_WHERE 滤掉**
         * （工具消息、空内容、checkpoint 之类），本来就不该索引。
         *
         * 不把水位线推过去会永久卡死：syncOnce 每轮都从同一个 watermark 重新取，
         * 每次都空，增量分支永远拿不到机会跑 —— 结果是「历史已跑完，但待补数一直不减」，
         * 状态还一直显示「补历史中」。
         */
        if (wm < hotMax) {
          V.setWatermark(this.db, hotMax);
          this.log?.info?.(
            `[dr] 语义索引第 2 趟跳过 ${wm + 1}–${hotMax}（无可索引内容），转入增量`
          );
          this._touch(0, t0);
          // caughtUp=false：让调度器按追平节奏立刻再跑一轮，去处理增量
          return { done: 0, caughtUp: false };
        }
        this._touch(0, t0);
        return { done: 0, caughtUp: true };
      }
      done = await this._process(rows, { advanceWatermark: true });
      this._touch(done, t0);
      /*
       * 「追平」要同时满足两件事：
       *   ① 取到的不足满额 —— 后面已经没有可取的了
       *   ② 取到的全都处理完了 —— 没有因为预算到点而半途停下
       *
       * 只看 ① 会漏掉「待补不足 300 但预算先到点」这种情况（实测待补 267、
       * 只写完 180 就因为 TICK_BUDGET_MS 停），然后误判追平、白等十分钟。
       * 只看处理数则会被 ② 的反面骗到 —— 上一版就是这么错的。
       */
      const exhausted = rows.length < TICK_MAX_ITEMS && done === rows.length;
      return { done, caughtUp: exhausted };
    } finally {
      this._running = false;
    }
  }

  /** 第 1 趟要覆盖的条数：最近 WARMUP_RATIO，上限 WARMUP_CAP。 */
  _warmWant() {
    const total = V.countEligible(this.db);
    if (total === 0) return 0;
    return Math.min(Math.ceil(total * WARMUP_RATIO), WARMUP_CAP);
  }

  /**
   * 第 1 趟的下边界：最近 want 条里最老的那条 id。
   * 只在开始时算一次、存库 —— 边跑边算会随着新消息进来漂移。
   */
  _ensureWarmFloor() {
    let floor = V.getWarmFloor(this.db);
    if (floor > 0) return floor;
    const want = this._warmWant();
    if (want === 0) return 0;
    const tail = V.collectMessages(this.db, { afterId: 0, limit: want, desc: true });
    if (tail.length === 0) return 0;
    floor = tail[tail.length - 1].id; // 降序尾巴 = 最老
    V.setWarmFloor(this.db, floor);
    return floor;
  }

  /**
   * 第 1 趟本轮要处理的一段：[floor, cursor) 降序（最新优先），最多 TICK_MAX_ITEMS 条。
   * cursor 是「已处理到的最小 id」，每轮往下推进，绝不回退重算。
   */
  _warmSlice() {
    const floor = this._ensureWarmFloor();
    if (floor === 0) return [];
    const cursor = V.getWarmCursor(this.db);
    if (cursor > 0 && cursor <= floor) return []; // 已经推进到底
    return V.collectMessages(this.db, {
      afterId: floor - 1,
      beforeId: cursor > 0 ? cursor - 1 : null,
      limit: TICK_MAX_ITEMS,
      desc: true, // 近期优先：从最新的往下推，游标随之下移
      onlyMissing: true, // 重启后别把已索引的重来一遍
    });
  }

  /**
   * 处理一批：按 CHUNK 切、逐块嵌入 + 事务写 + 推进水位线。
   * @returns {Promise<number>} 实际处理条数
   */
  async _process(rows, { advanceWatermark, limit = Number.POSITIVE_INFINITY }) {
    const t0 = Date.now();
    let done = 0;

    for (let i = 0; i < rows.length && done < limit; i += CHUNK) {
      if (this._paused || this._disposed) break;          // 暂停：这批写完就停
      if (Date.now() - t0 > TICK_BUDGET_MS) break;         // 预算到点，下轮继续

      const slice = rows.slice(i, Math.min(i + CHUNK, i + (limit - done)));
      if (slice.length === 0) break;

      // ① 切分：一条长消息拆成多段，每段单独嵌入。
      //    不切的话，一批里只要有 1 条超上下文，整批 30 条全废（2026-11-23 栽的）。
      const piecesPerMsg = slice.map((r) => {
        const ps = chunkText(r.content);
        return ps.length > 0 ? ps : [r.content];
      });
      const flat = piecesPerMsg.flat();

      // ② 分批嵌入：段数会膨胀，不能一次全送
      const vecs = [];
      let embedFailed = false;
      for (let s = 0; s < flat.length; s += EMBED_BATCH) {
        const part = flat.slice(s, s + EMBED_BATCH);
        const got = await this.embed.embed(part);
        if (!got || got.length !== part.length) { embedFailed = true; break; }
        for (const v of got) vecs.push(v);
      }
      if (embedFailed) {
        // 嵌入失败：不推进水位线，本批丢弃，下轮重试。不抛 —— 别把同步器搞死。
        this.log?.warn?.(`语义索引嵌入失败，本批 ${slice.length} 条留待下轮`);
        break;
      }

      this.db.exec("BEGIN IMMEDIATE");
      try {
        // ③ 回填：把 flat 的向量按段数分回每条消息
        let cursor = 0;
        for (let j = 0; j < slice.length; j++) {
          const n = piecesPerMsg[j].length;
          V.putMessageChunks(this.db, slice[j].id, vecs.slice(cursor, cursor + n));
          cursor += n;
        }
        if (advanceWatermark) {
          V.setWatermark(this.db, slice[slice.length - 1].id);
        }
        this.db.exec("COMMIT");
      } catch (e) {
        try { this.db.exec("ROLLBACK"); } catch {}
        throw e;
      }

      done += slice.length;
      // 每批一条：没有它就只能靠猜「同步器活没活」—— 2026-11-21 卡在这上面半小时。
      this.log?.info?.(
        `语义索引写入 ${done} 条（本批 ${slice.length}，` +
        `${((Date.now() - t0) / done).toFixed(0)}ms/条）`
      );
    }

    if (done > 0) this._lastBatchMs = Date.now() - t0;
    return done;
  }

  _touch(done, t0) {
    this._lastSyncedCount = done;
    if (done > 0) this._lastSyncAt = new Date().toISOString();
    void t0;
  }

  /* ─────────────────────────── 状态 ─────────────────────────── */

  /**
   * 给 UI 用的状态快照。字段与方案 §八 一致。
   * 全部从库里现算 —— 不缓存，避免「显示的和实际不一致」。
   */
  status(extra = {}) {
    const total = V.countEligible(this.db);
    const indexed = Number(V.countVectors(this.db));
    const hotMax = V.getHotMaxId(this.db);
    const watermark = V.getWatermark(this.db);
    const maxId = V.maxMessageId(this.db);
    const pending = V.countMissing(this.db);

    let phase;
    if (this._rebuilding) phase = "rebuilding";      // 重建窗口优先于 paused
    else if (this._paused) phase = "paused";
    else if (hotMax === 0) phase = "warming";        // 第 1 趟还没跑完
    else if (pending > 0 && watermark < hotMax) phase = "building";  // 第 2 趟补历史
    else if (pending > 0) phase = "updating";        // 只是在追新消息
    else phase = "idle";

    const avgMs = this._lastBatchMs !== null && this._lastSyncedCount > 0
      ? Math.round(this._lastBatchMs / this._lastSyncedCount)
      : null;

    return {
      ...extra,
      paused: this._paused,
      running: this._running,
      phase,
      pending,
      indexed,
      total,
      watermark,
      hotMax,
      maxId,
      lastSyncAt: this._lastSyncAt,
      avgMsPerItem: avgMs,
      etaMinutes: avgMs !== null && pending > 0
        ? Math.ceil((pending * avgMs) / 60_000)
        : null,
    };
  }
}
