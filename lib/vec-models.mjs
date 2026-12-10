/**
 * vec-models.mjs —— 嵌入 / 重排模型清单（纯数据 + 纯函数）
 *
 * 为什么单独成文件：`vec-store.mjs` 与 `vec-embed-child.mjs` 原本各写死一份
 * DIM/MODEL 常量（已经是两份拷贝），前端又拿不到服务端文件，清单只能由 RPC 下发。
 * 这里只依赖 node 内置模块，不 import 任何原生绑定 —— 谁都能安全加载。
 *
 * 字段见各条注释；id 一旦写进配置与 vec_state.model 就**永不改名**。
 */

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_EMBED_MODEL = "bge-m3-q8";
export const DEFAULT_RERANK_MODEL = "bge-reranker-v2-m3-q8";

/** 本地文件完整性下限：低于这个大小一律当作下载残片（实测 q4_k_m 只有 15 字节）。 */
export const MIN_MODEL_BYTES = 50 * 1024 * 1024;

/** EmbeddingGemma 是任务前缀模型：文档与查询必须用不同前缀，否则召回静默变差。 */
const GEMMA_PREFIX = {
  document: (t) => `title: none | text: ${t}`,
  query: (t) => `task: search result | query: ${t}`,
};

/**
 * @typedef {object} ModelSpec
 * @property {string} id        稳定标识（写进 semanticModelId / vec_state.model）
 * @property {string} label     下拉框显示名
 * @property {"embed"|"rerank"} kind
 * @property {number|null} dim  向量维度；rerank 为 null
 * @property {string} repo      HuggingFace 仓库
 * @property {string} file      仓库内文件名
 * @property {string[]} aliases 本地探测用的其它文件名
 * @property {number} bytes     期望字节数（下载估算 + 完整性下限参考）
 * @property {string} sizeLabel 人读大小
 * @property {"plain"|"gemma"} prompt 是否需要任务前缀
 * @property {number} maxChars  单条嵌入截断上限
 * @property {string} note      备注（直接显示在 hint 里）
 */

/** @type {ModelSpec[]} */
export const MODEL_CATALOG = [
  {
    id: "bge-m3-q8",
    label: "BGE-M3 · Q8_0",
    kind: "embed",
    dim: 1024,
    repo: "gpustack/bge-m3-GGUF",
    file: "bge-m3-Q8_0.gguf",
    aliases: ["bge-m3-q8_0.gguf"],
    bytes: 634553760,
    sizeLabel: "605 MiB",
    prompt: "plain",
    maxChars: 1500,
    note: "默认模型。本地已存在（bge-m3-q8_0.gguf，634553760 B 同字节）",
  },
  {
    id: "bge-m3-f16",
    label: "BGE-M3 · FP16",
    kind: "embed",
    dim: 1024,
    repo: "gpustack/bge-m3-GGUF",
    file: "bge-m3-FP16.gguf",
    aliases: ["bge-m3-f16.gguf"],
    bytes: 1157671200,
    sizeLabel: "1.08 GiB",
    prompt: "plain",
    maxChars: 1500,
    note: "本地已存在（bge-m3-f16.gguf）。精度最高，嵌入约慢 14%",
  },
  {
    id: "bge-m3-q4km",
    label: "BGE-M3 · Q4_K_M",
    kind: "embed",
    dim: 1024,
    repo: "gpustack/bge-m3-GGUF",
    file: "bge-m3-Q4_K_M.gguf",
    aliases: ["bge-m3-q4_k_m.gguf"],
    bytes: 437778496,
    sizeLabel: "417 MiB",
    prompt: "plain",
    maxChars: 1500,
    note: "需下载。本地那个 bge-m3-q4_k_m.gguf 只有 15 字节（HF 404 残片），会被完整性检查排除",
  },
  {
    id: "bge-m3-q6k",
    label: "BGE-M3 · Q6_K",
    kind: "embed",
    dim: 1024,
    repo: "gpustack/bge-m3-GGUF",
    file: "bge-m3-Q6_K.gguf",
    aliases: [],
    bytes: 499415104,
    sizeLabel: "476 MiB",
    prompt: "plain",
    maxChars: 1500,
    note: "需下载。精度与体积的折中",
  },
  {
    id: "gemma-300m-q8",
    label: "EmbeddingGemma 300M · Q8_0",
    kind: "embed",
    dim: 768,
    repo: "unsloth/embeddinggemma-300m-GGUF",
    file: "embeddinggemma-300M-Q8_0.gguf",
    aliases: ["embeddinggemma-300m-Q8_0.gguf"],
    bytes: 328577056,
    sizeLabel: "313 MiB",
    prompt: "gemma",
    maxChars: 1000,
    note: "本地已存在。768 维；必须带 query/document 前缀；单条上限比 bge 低（2048 token 上下文）",
  },
  {
    id: "gemma-300m-q4",
    label: "EmbeddingGemma 300M · Q4_0",
    kind: "embed",
    dim: 768,
    repo: "unsloth/embeddinggemma-300m-GGUF",
    file: "embeddinggemma-300m-Q4_0.gguf",
    aliases: [],
    bytes: 278000000,
    sizeLabel: "约 278 MB",
    prompt: "gemma",
    maxChars: 1000,
    note: "需下载。字节数为估算值，下载后以实际为准",
  },
  {
    id: "gemma-300m-bf16",
    label: "EmbeddingGemma 300M · BF16",
    kind: "embed",
    dim: 768,
    repo: "unsloth/embeddinggemma-300m-GGUF",
    file: "embeddinggemma-300M-BF16.gguf",
    aliases: [],
    bytes: 612000000,
    sizeLabel: "约 612 MB",
    prompt: "gemma",
    maxChars: 1000,
    note: "需下载。字节数为估算值；体积大、收益有限",
  },
  {
    id: "bge-reranker-v2-m3-q8",
    label: "BGE Reranker v2 m3 · Q8_0",
    kind: "rerank",
    dim: null,
    repo: "gpustack/bge-reranker-v2-m3-GGUF",
    file: "bge-reranker-v2-m3-Q8_0.gguf",
    aliases: [],
    bytes: 635000000,
    sizeLabel: "约 635 MB",
    prompt: "plain",
    maxChars: 1500,
    note: "默认重排模型。字节数为估算值，需下载",
  },
  {
    id: "bge-reranker-v2-m3-q4km",
    label: "BGE Reranker v2 m3 · Q4_K_M",
    kind: "rerank",
    dim: null,
    repo: "gpustack/bge-reranker-v2-m3-GGUF",
    file: "bge-reranker-v2-m3-Q4_K_M.gguf",
    aliases: [],
    bytes: 400000000,
    sizeLabel: "约 400 MB",
    prompt: "plain",
    maxChars: 1500,
    note: "节省显存的选择。字节数为估算值，需下载",
  },
];

/* ─────────────────────────── 纯函数 ─────────────────────────── */

/** 模型目录：环境变量可整体搬到外置盘。 */
export function modelDir() {
  return process.env.DSH_VEC_MODEL_DIR || join(homedir(), ".node-llama-cpp", "models");
}

/**
 * 找到可用的本地文件（file 与 aliases 都试，且必须通过完整性下限）。
 * @returns {string|null}
 */
export function localModelPath(spec, dir = modelDir()) {
  if (!spec) return null;
  for (const name of [spec.file, ...(spec.aliases || [])]) {
    const p = join(dir, name);
    try {
      if (existsSync(p) && statSync(p).size >= MIN_MODEL_BYTES) return p;
    } catch { /* 权限之类的读不到就当没有 */ }
  }
  return null;
}

export function isAvailable(spec, dir) {
  return !!localModelPath(spec, dir);
}

function enrich(spec, dir) {
  const p = localModelPath(spec, dir);
  return { ...spec, available: !!p, localPath: p };
}

/** 找不到返回 null，绝不抛。 */
export function findModel(id, dir) {
  if (!id) return null;
  const spec = MODEL_CATALOG.find((m) => m.id === id);
  return spec ? enrich(spec, dir) : null;
}

export function embedModels(dir) {
  return MODEL_CATALOG.filter((m) => m.kind === "embed").map((m) => enrich(m, dir));
}

export function rerankModels(dir) {
  return MODEL_CATALOG.filter((m) => m.kind === "rerank").map((m) => enrich(m, dir));
}

/**
 * 按模型类型与角色拼嵌入输入。
 *   gemma：document → `title: none | text: ...`，query → `task: search result | query: ...`
 *   plain：原样返回（bge-m3 不需要前缀）
 * @param {object} spec
 * @param {"query"|"document"} role
 * @param {string} text
 */
export function promptText(spec, role, text) {
  const r = role === "query" ? "query" : "document";
  if (spec?.prompt === "gemma") return GEMMA_PREFIX[r](text);
  return text;
}
