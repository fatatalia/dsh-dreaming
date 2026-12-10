/**
 * vec-download.mjs —— 语义模型的手工下载器（单例）
 *
 * 为什么单独成文件：`vec-models.mjs` 只管「清单 + 本地有没有」；
 * 下载是**运行时长活**（HTTP、临时文件、进度），塞进 index.js 会把
 * 那个 989 行的文件再撑长一截，也没法单独跑脚本验证。
 *
 * 三条硬约束（2026-12-09 与代码东确认）：
 *   1. 同一时刻**只允许一个下载** —— 本机 2 物理核 16GB，并发下载会互相抢带宽、
 *      写盘打架，跑崩了没得换。
 *   2. **不做断点续传** —— 失败就重来。ipull 的临时文件在失败时主动删掉，
 *      否则反复失败会在 ~/.node-llama-cpp/models 里堆 .part 垃圾。
 *   3. `onProgress` 是 ipull 的 `progress` 事件，**回调频率不受控**（高频、可能每
 *      数据块一次），所以内部状态最多每 `THROTTLE_MS` 写一次，对外只给快照。
 *
 * 不 import node-llama-cpp 到顶层：那是原生绑定，只有在用户真点「下载」时
 * 才动态 import 一次。设置页打开、清单轮询都不该为它付启动成本。
 */

import { findModel, modelDir as defaultModelDir } from "./vec-models.mjs";
import { existsSync, statSync } from "node:fs";

/** 内存状态的最短更新间隔：500ms。前端 1.2s 轮询，500ms 足够平滑且不烧 CPU。 */
const THROTTLE_MS = 500;

/** 空闲 / 未开始时的快照形状。字段一次定死，前端不必判 undefined。 */
function idleSnapshot() {
  return {
    modelId: null,
    label: null,
    state: "idle", // idle | downloading | done | error
    receivedBytes: 0,
    totalBytes: 0,
    percent: 0,
    speed: 0, // 字节/秒，最近一次刷新窗口的瞬时速率
    etaSeconds: null,
    error: null,
    filePath: null,
    startedAt: null,
    finishedAt: null,
  };
}

/** 当前/最近一次下载任务的对外快照（唯一真相）。 */
let snapshot = idleSnapshot();

/** 进行中任务的内部计时器状态，任务结束即置 null。 */
let inflight = null;

/** 对外快照，深拷一层 —— 调用方改返回值不能污染单例。 */
export function downloadStatus() {
  return { ...snapshot };
}

export function isDownloading() {
  return snapshot.state === "downloading";
}

/**
 * 启动一次下载。
 *
 * @param {object} opts
 * @param {string} opts.modelId   MODEL_CATALOG 的 id
 * @param {string} [opts.dir]     模型目录（默认 ~/.node-llama-cpp/models）
 * @param {(st:object)=>void} [opts.onDone]  结束回调（done 或 error 都会调一次）
 * @returns {{started:boolean, reason?:string, status:object}}
 */
export function startDownload({ modelId, dir, onDone } = {}) {
  if (!modelId || typeof modelId !== "string") {
    return { started: false, reason: "缺少 modelId", status: downloadStatus() };
  }
  if (isDownloading()) {
    return { started: false, reason: `已有下载在进行中（${snapshot.modelId}）`, status: downloadStatus() };
  }
  const targetDir = dir || defaultModelDir();
  const spec = findModel(modelId, targetDir);
  if (!spec) {
    return { started: false, reason: `不在模型清单里：${modelId}`, status: downloadStatus() };
  }
  if (spec.available === true) {
    return { started: false, reason: `${spec.label} 本机已就绪，无需下载`, status: downloadStatus() };
  }

  snapshot = {
    ...idleSnapshot(),
    modelId: spec.id,
    label: spec.label,
    state: "downloading",
    totalBytes: spec.bytes || 0,
    startedAt: Date.now(),
  };
  inflight = {
    spec,
    dir: targetDir,
    lastFlushAt: 0, // 0 = 尚未刷过一次，第一帧不节流
    lastBytes: 0,
    lastAt: Date.now(),
    downloader: null,
  };
  run(inflight, onDone).catch((e) => {
    // run() 内部已经 catch 过了；这里兜底，绝不产生未处理的 rejection
    if (snapshot.state === "downloading") {
      snapshot = { ...snapshot, state: "error", error: e instanceof Error ? e.message : String(e), finishedAt: Date.now() };
    }
  });
  return { started: true, status: downloadStatus() };
}

/**
 * 进度回调。**只有这里写 snapshot**，且至少间隔 THROTTLE_MS。
 *
 * onProgress 实参结构（读 node-llama-cpp@3.19.0 dist/utils/createModelDownloader.d.ts:31）：
 *   { totalSize: number, downloadedSize: number }
 * 没有速度、没有 ETA、没有百分比 —— 三个都得自己算。
 */
function onProgress(status) {
  const totalSize = Number(status?.totalSize) || 0;
  const downloadedSize = Number(status?.downloadedSize) || 0;
  if (!inflight) return;
  const now = Date.now();
  const dt = now - inflight.lastFlushAt;
  if (inflight.lastFlushAt !== 0 && dt < THROTTLE_MS) return; // 高频回调，丢掉这一帧

  // 速度用「上次刷新时的字节数」做窗口差分，别用总平均 —— 起步那几十秒会把均值拖死
  const dBytes = Math.max(0, downloadedSize - inflight.lastBytes);
  const dMs = Math.max(1, now - inflight.lastAt);
  const speed = inflight.lastFlushAt === 0 ? 0 : Math.round((dBytes / dMs) * 1000);
  const remain = Math.max(0, totalSize - downloadedSize);
  const etaSeconds = speed > 0 && totalSize > 0 ? Math.round(remain / speed) : null;
  const percent = totalSize > 0 ? Math.min(100, Math.round((downloadedSize / totalSize) * 1000) / 10) : 0;

  inflight.lastFlushAt = now;
  inflight.lastBytes = downloadedSize;
  inflight.lastAt = now;
  snapshot = { ...snapshot, state: "downloading", receivedBytes: downloadedSize, totalBytes: totalSize, percent, speed, etaSeconds };
}

async function run(task, onDone) {
  const { spec, dir } = task;
  let downloader = null;
  try {
    // 动态 import：只有真下载时才把原生绑定的 JS 层拉进来
    const { createModelDownloader } = await import("node-llama-cpp");
    /*
     * modelUri 用 hf: 形式（库自己按 endpoints 拼 huggingface.co / 镜像）。
     * `hf:<user>/<repo>/<file>` 是官方推荐的「指定单文件」写法。
     */
    downloader = await createModelDownloader({
      modelUri: `hf:${spec.repo}/${spec.file}`,
      dirPath: dir,
      /*
       * 必须显式给 fileName：hf: URI 默认会存成 `hf_<user>_<file>`（实测
       * hf_gpustack_bge-reranker-v2-m3-Q8_0.gguf），而 vec-models 的
       * localModelPath 只认 spec.file 与 aliases —— 名字差一个前缀，
       * 下完照样显示「需下载」，用户白等 600MB。
       */
      fileName: spec.file,
      onProgress,
      skipExisting: false, // 走到这里就是「本地没有」，不需要它再判一次
      parallelDownloads: 2, // 2 核机器，别开 4 路抢带宽
    });
    task.downloader = downloader;
    const filePath = await downloader.download();

    // 结束后强制写一帧 100%：最后一帧进度常被节流吃掉
    const sizeOnDisk = (() => {
      try {
        return existsSync(filePath) ? statSync(filePath).size : 0;
      } catch {
        return 0;
      }
    })();
    const total = snapshot.totalBytes || sizeOnDisk || spec.bytes || 0;
    snapshot = {
      ...snapshot,
      state: "done",
      receivedBytes: sizeOnDisk || total,
      totalBytes: total,
      percent: 100,
      speed: 0,
      etaSeconds: 0,
      filePath,
      finishedAt: Date.now(),
    };
  } catch (e) {
    /*
     * 失败就重来，所以把半截临时文件删掉，别让它占着几百 MB。
     * cancel() 对已结束的下载可能抛，包一层忽略。
     */
    try {
      if (downloader) await downloader.cancel({ deleteTempFile: true });
    } catch { /* 清不掉就算了，错误信息优先 */ }
    snapshot = {
      ...snapshot,
      state: "error",
      speed: 0,
      etaSeconds: null,
      error: e instanceof Error ? e.message : String(e),
      finishedAt: Date.now(),
    };
  } finally {
    inflight = null;
    if (typeof onDone === "function") {
      try {
        onDone(downloadStatus());
      } catch { /* 回调不能反过来把下载搞崩 */ }
    }
  }
}
