# 方案：检索链路调优（短词 / 兜底 / LIKE 分数）

> 状态：**待实施**，2026-11-29 起草。动手顺序见 §7。
>
> 缘起：2026-11-29 用查询「米家 登录 扫码 passToken 新加坡 代理」检索，
> **没能召回 2026-11-21 的对话**（那晚已跑通过米家登录、验证过 passToken 可静默续期）。
> 但那些消息**确实在库里、内容完整**。排查后确认是**四个独立问题**。
>
> 前置文档：`vector-memory-plan.md` v3（定稿，`fff7362`）—— 本文的 `minScore`、
> 权重、候选池全部沿用那份的实测参数，不重新标定。

---

## 一、背景：一条查不回来的记录

| 现象 | 数据 |
|---|---|
| 六词查询召回 | **7 条**，`via` 全是 `like`，时间全在 **11-29** |
| 单词 `passToken` | **40 条**，`via` 全是 `fts`，11-21 的 **#50569 排第 3** |

同一批消息、同一个库，**只因为查询里多了几个短词，就把整条关键词路废掉了**。
四个问题彼此独立，修一个不会掩盖另一个。

---

## 二、问题一：短词把长词拖下水

### 现状（代码路径）

| 位置 | 代码在做什么 |
|---|---|
| `lib/db.mjs:166-168` | `hasShortCjkToken(q)` —— 任一 token 是「CJK 且字数 < 3」即返真 |
| `lib/db.mjs:174-178` | `trigramRouteOk(q)` —— 含短 CJK token 就直接 false |
| `lib/db.mjs:690-691` | `ftsEligible = … && (!cjk \|\| (trigramRouteOk(q) && !wantsToolRows))` |
| `lib/db.mjs:750-756` | `ftsEligible` 为假 → 落到 LIKE 分支（`0 AS score` 在第 751 行） |
| `lib/db.mjs:243` | LIKE 分支内部**全词 AND**：`clauses.join(" AND ")` |
| `lib/db.mjs:722` | OR 松弛的前置条件里有 `!cjk` —— 中文多词的 relaxed **永久关死** |

**这条链是单向的**：一个 2 字词 → `trigramRouteOk` false → `ftsEligible` false →
整串查询（含 `passToken` 这种本该高命中的词）一起掉进 LIKE。

**为什么短词救不回来**：trigram 索引是 **3 字符滑动窗口**，2 个汉字技术上建不出
trigram。短词走不了 FTS 是硬限制，不是配置问题。

### 改法

**短词从「参与检索」降级为「结果过滤」。**

1. 丢掉 < 3 字的 token，用剩下的长词（`passToken`、`新加坡`）进 trigram 取候选
2. 短词（`米家`、`登录`、`扫码`、`代理`）在**候选集上**后置过滤
3. `hasShortCjkToken` 不再一票否决整个 `ftsEligible` —— 它的用途从「能否检索」
   变成「哪些词不参与检索」

⚠️ 实现注意：`lib/db.mjs:689` 是 `const ftsTable = cjk ? "messages_fts_trigram" : "messages_fts"` ——
**CJK 词与非 CJK 词分属两张表**。`passToken` 走 `messages_fts`，`新加坡` 走
`messages_fts_trigram`，两者不是一次 MATCH 能解决的。动手时要先定：是分两路取候选再合并，
还是只用其中一路（推荐两路，合并逻辑复用 §3 的池）。

⚠️ 后置过滤必须保留取反语义：`lib/db.mjs:164-165` 的注释已经写明，取反词表达不了时
会静默变成「不排除」，比报错更糟。

**验收**：同一个六词查询，`via` 不再是清一色 `like`；11-21 那批能进候选池。

---

## 三、问题二：不达标就丢，没有兜底

### 现状

```js
// lib/vec-hybrid.mjs:137
if (score < minScore) continue;
```

不达标**直接丢弃**，不留池。一旦向量分落在 0.566/0.581 这种位置（11-21 那批实测就是这个区间），
关键词路又因为 §2 已经废掉，结果就是**两路同时归零**。

### OpenClaw 的做法（已核对原文）

出处：`/Users/fatatalia/Downloads/openclaw-main/extensions/memory-core/src/memory/manager.ts:805-840`

```ts
const strict = merged.filter((entry) => entry.score >= minScore);
if (strict.length > 0 || keywordResults.length === 0) {
  return strict.slice(0, maxResults);
}
const relaxedMinScore = 0;
return this.selectScoredResults(merged.filter(命中 keywordKeys 的), maxResults, minScore, relaxedMinScore);
```

三层语义：

| 层 | 条件 | 行为 |
|---|---|---|
| ① | `strict` 非空 **或** 关键词路也空 | 直接返回 `strict`（`\|\|` 意味着两路都空 → 返回空，不放水） |
| ② | 只有「`strict` 全空 **且** 关键词路非空」 | 才进兜底 |
| ③ | 池内再按 `minScore` 筛一次 | 非空返那撮；否则返回 `>= 0` 的，截断 `maxResults` |

**关键点：分数保留原分，不赋固定值** —— 所以兜底进来的条目不会挤掉已合格的 strict 条目。

### 改法

| 位置 | 动作 |
|---|---|
| `lib/vec-hybrid.mjs:129` 旁 | 新增 `const lexical = []` |
| `lib/vec-hybrid.mjs:137` | `continue` 拆两路：达标 → `scored`；不达标但被关键词命中 → `lexical` |
| `lib/vec-hybrid.mjs:139` 后 | 加「`scored` 为空且 `lexical` 非空 → 用 `lexical`」 |
| `lib/vec-hybrid.mjs:71-79`（`ensure()` 建条目处） | 加 `hitText: false` |
| `lib/vec-hybrid.mjs:92-96`（关键词循环） | 命中时置 `hitText = true` |

**为什么用 `hitText` 而不是 `e.txt > 0`**：`textScoreOf` 对极端入参可能返 0
（`lib/vec-hybrid.mjs:29-33`，`bm25RankToScore` 是 `1/(1+rank)`，入参异常时不可靠），
用布尔标记更稳。

### ⚠️ 已知风险

LIKE 分支是 `ORDER BY timestamp DESC` 截断候选池（`lib/db.mjs:684` 定义 `orderLike`，
`:754` 实际使用）。兜底一开，**可能把「最近但无关」的消息顶进注入**。

这条风险和 §2 是耦合的：§2 不修，LIKE 仍是主力路径，兜底就等于给噪音开后门。
**所以必须先 §2 后 §3**，不能反过来。

---

## 四、问题三：LIKE 分数硬编码 0.25

### 现状

```js
// lib/vec-hybrid.mjs:31
if (row.via === "like") return 0.25;
```

**来源**：`db.search` 的 LIKE 分支 `score` 硬编码 0（`lib/db.mjs:751`），
而 `bm25RankToScore(0) = 1.0` 是**满分**。不降权的话，噪音会盖过真命中。

**为什么是 0.25 而不是 0.2**：代码和文档**一个字都没写**，是随手挑的。

### 关键：0.25 低于所有及格线，等于把这条路判死

`minScore = 0.62`，0.25 永远过不去。**LIKE 路现在实际贡献为零条**。

同型问题 OpenClaw 也有：纯 BM25 命中 = `0.3 × 1.0 = 0.30 < 0.35`，
**数学上不可能过线**（社区 issue #25183 点破的），它靠 §3 的兜底救。

### 三个候选改法

| # | 改法 | 评价 |
|---|---|---|
| 1 | 换成能过线的固定分（如 **0.5**） | 一行改动，最快，但**没有区分度** |
| 2 | 按命中词数比例给分 | LIKE 是全词 AND，命中词数恒定，**同样没有区分度** |
| 3 | **（推荐）** LIKE 只负责找候选，分数由向量重算 | 有区分度，成本低，见下 |

### 方案 3 的成本（已核实）

查询向量**只编码一次（69ms）**；消息向量是入库时算好的，存在 `msg_chunks` / `chunks_vec`。
所以只需要「查现成向量 → 和查询向量做点积」——**768 维乘加是微秒级，不需要重新 embedding**。

唯一前提：那条消息**有向量**。`tool` / `system` 类消息按设计没有向量，方案 3 对它们无效，
需要保留一个固定分兜底。

### 顺序建议

**先上方案 1（0.5）让它能跑，等评测集建好再上方案 3。**
理由：方案 1 一行就能验证 §2/§3 的修复效果，方案 3 需要向量可用性检查，属于第二阶段。

---

## 五、问题四：0.62 标定不全 —— **今天先不动**

### 出处

`fff7362`（2026-11-21 13:47）的 `vector-memory-plan.md`，专章「minScore 为什么是 0.62」。

### 方法

24 个真实历史提问，排除查询自身所在消息，每查 top6 → **144 条分数**。
**中位 0.705，最低 0.584**。

结论：`minScore = 0.62`（原文：「0.35 时 5 个测试查询只有 1 个达标，0.62 时 3/5」）。

### 文档自己承认的局限

- 「0.60 和 0.62 结果完全一样」
- 「泛查询结果全挤在 0.63–0.69，和精确命中 0.64–0.68 重叠，**任何阈值都切不开**」
- 「24 个真实样本里**一个泛查询都没有**」

### 标定脚本还在

`scripts/vec-verify.mjs`：默认 `min-score 0.62`（`:35`），候选池 `pool 24`（`:36`），
12 条查询集（`:43-56`）就是当时那批。

### 为什么不照抄 OpenClaw 的 0.35

**两者量纲不同。**

| 单路命中 | 我们 | OpenClaw |
|---|---|---|
| 纯向量 | `score = e.vec` | `0.7 × v`（最高只有 0.7） |
| 纯关键词 | `score = e.txt` | `0.3 × t`（最高只有 0.3） |

出处：`lib/vec-hybrid.mjs:132-135` —— 我们**不做归一打折**。

换算后：**我们要求 cosine ≥ 0.62，OpenClaw 要求 ≥ 0.50。直接搬 0.35 等于换刻度。**

而且 0.35 本身也是无理由的默认值：`src/agents/memory-search.ts:122` 常量旁无注释，
`docs/reference/memory-config.md:343` 只写 `0.35`。

### 决定

**0.62 先留着不动**，等 §2–§4 落地后重新标定。

理由：**前三项都会改变分数分布**，现在定线等于给一个马上要变的分布划界。
**别为了让泛查询能进来，把精确查询搞坏。**

---

## 六、明确不做：换 RRF

### 调研依据

- LangChain `EnsembleRetriever` 与 LlamaIndex 都用 `k=60`
- Graphiti 用 `k=1`
- **没有任何一家拿绝对阈值去切融合后的 RRF 分**（mem0 的 0.1、Graphiti 的 0.6 都加在**单路**分数上）

### 不换的三条理由

1. `k=60` 时 rank1 = `1/61`、rank40 = `1/101`，**比值仅 1.65×** —— 等于把所有精度压到
   「几路命中」这一个信号上，而我们**候选池本来就小**（`vec-verify.mjs:36` 默认 24）
2. RRF **无法表达「这一路整体不可信」** —— 关键词路返回噪音时照样投票
3. RRF 分数落在 **0–0.033** 区间，`minScore` 这类参数**全部要重定**

---

## 七、执行顺序

**1 → 2 → 3 → 4。**

| 步 | 对应 | 性质 | 依据 |
|---|---|---|---|
| 1 | §2 短词 | **真 bug** | 一票否决整条 FTS 路，有代码链可循 |
| 2 | §3 兜底 | **真 bug** | 不达标即丢，两路归零后无退路 |
| 3 | §4 LIKE 分数 | 分数供给 | 0.25 数学上过不了 0.62 |
| 4 | §5 重标定 | 要数据 | 前三项改完分布才稳定 |

前两个是真 bug，第三个是分数供给，第四个要数据。
**每一步单独可验收**，别合并提交 —— §1 和 §2 耦合（§3 的风险取决于 §2 是否已修）。

---

## 八、关键对照数字（备查）

| 项目 | 我们 | OpenClaw |
|---|---|---|
| 向量权重 | 0.7 | 0.7（同） |
| 关键词权重 | 0.3 | 0.3（同） |
| 及格线 | **0.62** | **0.35** |
| 单路命中 | 归一拉满 | 统一打折 |
| 兜底 | **无** | strict 全空 → `relaxedMinScore = 0` |
| topK | 6 | `DEFAULT_MAX_RESULTS = 6` |
| 每会话配额 | **2** | 无 |

**OpenClaw 默认值出处**：`src/agents/memory-search.ts:116-126`（纯常量，无注释）、
`docs/reference/memory-config.md:343`。

**我们的对应位置**：`lib/vec-hybrid.mjs:41-45`（权重 0.7 / `minScore` 0.62 /
`perSessionLimit` 2 / `topK` 6）。

---

## 九、本文的核实边界

写这份文档时逐行核对过的：`lib/db.mjs` 的 `166-168`、`174-178`、`243`、`684`、
`690-691`、`722`、`750-756`；`lib/vec-hybrid.mjs` 的 `29-33`、`67-83`、`92-96`、
`129-139`、`132-135`；`scripts/vec-verify.mjs` 的 `35`、`36`、`43-56`；
OpenClaw 的 `manager.ts:805-840`、`memory-search.ts:121-122`、`memory-config.md:343`。

**沿用前一轮结论、本文未复跑的**：六词查询 7 条全 `via=like`、`passToken` 40 条
`via=fts`、#50569 排第 3、查询向量编码 69ms、768 维、24 查询 144 条分数的中位 0.705 / 最低 0.584。

**无法在代码里核实的**：「0.25 是随手挑的」（代码、注释、提交信息里都没有理由说明，
这是我的推断，不是记录）；社区 issue #25183；LangChain / LlamaIndex / Graphiti / mem0
的 RRF 参数（外部调研结论，本机无源码可查）。
