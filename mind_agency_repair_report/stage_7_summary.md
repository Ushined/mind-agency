# P7: RAG BM25+RRF 优化 — 阶段总结

## 阶段目标

将 Mind Agency 的 RAG 搜索从 inline BM25（仅限于向量搜索结果）升级为全语料 BM25 + RRF（Reciprocal Rank Fusion）融合搜索。激活已存在但未接入的 `bm25-index.ts` 和 `rag-eval.ts` 模块，建立 **向量检索 + BM25 全语料检索 → RRF 融合** 的双通道搜索管道。

**核心原则：** Full-corpus BM25 + RRF fusion > inline BM25 over vector results.

## 实现思路

### 问题诊断

代码探索发现 RAG 系统存在"建好但未接入"的问题：

```
现有管道 (active):
  relay.ts → ragQuery() → search() → [向量搜索 → inline BM25 (仅限向量结果) → reranker]
                                        ↑ BM25 无法发现向量搜索遗漏的文档

增强管道 (built, not connected):
  rag-enhanced.ts → enhancedSearch()
    → [查询缓存]
    → rag.ts search() [纯向量]
    → bm25Index.search() [全语料 BM25]
    → reciprocalRankFusion() [RRF 融合]
    → [缓存存储]
```

**核心问题：** inline BM25 只在向量搜索已检索的 topK*2 结果上计算 BM25 分数，无法发现向量搜索遗漏的文档。这违背了混合搜索的初衷——BM25 应该在全语料上搜索，发现向量搜索的盲区。

### 设计决策

**选择：修改 rag.ts 主管道 vs 替换为 rag-enhanced.ts**

| 方案 | 优点 | 缺点 |
|------|------|------|
| 修改 rag.ts | 所有调用者自动获益；向后兼容；单一入口 | 修改核心文件 |
| 替换为 enhanced | 使用已测试的增强管道 | 需修改所有调用者；破坏现有API |

**选择修改 rag.ts 主管道**：直接在 `search()` 函数中集成 BM25+RRF，所有调用者（relay.ts、route.ts、mcp-runtime.ts）自动获得增强搜索，无需修改导入。三级降级策略确保向后兼容。

### 三级降级策略

```
search(query, {hybrid: true})
  │
  ├── Level 1: BM25+RRF (最佳)
  │   条件: bm25-index 模块可用 && BM25 索引有文档 (totalDocs > 0)
  │   流程: 向量搜索(topK*2) + BM25全语料搜索(topK*2) → RRF融合(k=60)
  │   输出: RAGResult[] with scoreBreakdown {bm25, neural, fused}
  │
  ├── Level 2: Inline Hybrid (降级)
  │   条件: BM25 索引为空 或 增强模块不可用
  │   流程: 向量搜索(topK*2) → hybridScore (inline BM25 over results)
  │   输出: RAGResult[] with inline BM25+neural fusion
  │
  └── Level 3: 纯向量搜索 (最终降级)
      条件: hybrid=false
      流程: 向量搜索(topK) → rerank
      输出: RAGResult[] with neural scores only
```

## 文件清单

| 文件 | 类型 | 说明 |
|------|------|------|
| `src/lib/rag.ts` | 修改 | 5处修改：模块加载、search() BM25+RRF、indexDocument() BM25写入、deleteDocument() BM25清理、rebuildBM25Index+getBM25Stats |
| `mind_agency_repair_report/repair_trajectory/p7_rag_bm25_rrf.json` | 新建 | P7 修复轨迹 |

## 搜索管道对比

### Before (Inline BM25)

```
查询 → BGE-small-zh 嵌入 → LanceDB 向量搜索 (topK*2)
                                    │
                                    ▼
                          inline BM25 计算 (仅限已检索结果)
                                    │
                                    ▼
                          0.4*BM25 + 0.6*neural 加权
                                    │
                                    ▼
                          截断到 topK → reranker
```

**问题：** BM25 只在向量搜索结果上计算，无法发现向量搜索遗漏的文档。如果向量嵌入质量差（BGE-small-zh 是 24M 参数的小模型），BM25 也无法补救。

### After (BM25+RRF)

```
查询 → BGE-small-zh 嵌入 → LanceDB 向量搜索 (topK*2)
  │                                    │
  │                                    ▼
  │                          向量排名列表 [{id, score}]
  │
  └──→ BM25 全语料搜索 (topK*2)
                │
                ▼
          BM25 排名列表 [{docId, score}]
                │
                ▼
    ┌─ RRF 融合 (k=60) ──────────────────────┐
    │  RRF_score(d) = Σ 1/(k + rank_i(d))    │
    │  对每个文档: 1/(60+向量排名) + 1/(60+BM25排名) │
    └─────────────────────────────────────────┘
                │
                ▼
          融合排名列表 [{id, fused_score}]
                │
                ▼
    映射回 RAGResult[] (含 scoreBreakdown)
                │
                ▼
          截断到 topK → reranker
```

**改进：** BM25 在全语料上独立搜索，可以发现向量搜索遗漏的文档。RRF 融合是信息检索中成熟的排名融合方法，比简单分数加权更鲁棒（不依赖分数归一化）。

## RRF 融合算法

```
Reciprocal Rank Fusion (RRF):

  RRF_score(d) = Σ  1 / (k + rank_i(d))
                 i∈lists

  其中:
  - k = 60 (标准值，平衡头部和尾部排名)
  - rank_i(d) = 文档 d 在第 i 个排名列表中的位置 (1-based)
  - lists = [向量搜索排名, BM25搜索排名]

  示例:
  文档A: 向量排名=1, BM25排名=3 → RRF = 1/61 + 1/63 = 0.0323
  文档B: 向量排名=3, BM25排名=1 → RRF = 1/63 + 1/61 = 0.0323
  文档C: 向量排名=2, BM25未找到 → RRF = 1/62 + 0 = 0.0161
  文档D: 向量未找到, BM25排名=2 → RRF = 0 + 1/62 = 0.0161

  → 文档A和B排名相同（RRF 的公平性）
  → 文档C和D也能被检索到（RRF 的召回能力）
```

## 索引同步

### indexDocument() 同步流程

```
indexDocument(doc)
  │
  ├──→ chunkText(doc.content) → chunks[]
  ├──→ embedBatch(chunks) → embeddings[]
  ├──→ LanceDB 写入 (records)
  │
  └──→ BM25 索引同步 (P7 新增)
       ├──→ 删除旧块: bm25Index.removeDocument(chunkId) for each chunk
       ├──→ 添加新块: bm25Index.addDocument(chunkId, chunkText) for each chunk
       └──→ 持久化: bm25Index.save()
```

### rebuildBM25Index() 迁移流程

```
rebuildBM25Index()
  │
  ├──→ bm25Index.clear()
  ├──→ LanceDB 读取所有行 (tbl.query().limit(100000))
  ├──→ 逐行添加到 BM25 索引: bm25Index.addDocument(docId, content)
  └──→ bm25Index.save()
```

## 遗留问题

1. **BM25-only 结果内容缺失：** 当 BM25 找到了向量搜索未找到的文档时，由于内容不在向量搜索结果中，目前跳过这些结果。未来改进：通过 LanceDB 查询按 docId 获取内容。

2. **测试未运行：** Node.js 未安装在当前环境中。需要在有 LanceDB 和 @lancedb/lancedb 包的环境中运行测试。

3. **BM25 索引需要初始化：** 现有 LanceDB 数据不会自动进入 BM25 索引。需要调用 `rebuildBM25Index()` 一次性迁移，之后新索引的文档会自动同步。

4. **查询缓存未集成：** rag-cache.ts 的查询缓存和嵌入缓存尚未接入主管道。未来可在 search() 入口处添加缓存检查。

5. **rag-enhanced.ts 仍为独立模块：** 虽然 rag.ts 已集成了 BM25+RRF 核心功能，但 rag-enhanced.ts 的额外特性（缓存、SimHash 持久化、文件变更检测）尚未集成。

## 与前后阶段的衔接

### P6 → P7 衔接
- P6 的通信协议消息可作为 RAG 索引内容（Agent 间对话是有价值的知识）
- P7 的 BM25+RRF 搜索可用于检索相关的历史对话
- 通信协议的 metadata 字段可存储 RAG 检索上下文

### P7 → P8 衔接
- P7 的 RAG 搜索结果（含 scoreBreakdown）为 P8 的 Trajectory 记录提供检索质量数据
- P8 的完整 Trajectory 记录可包含 RAG 搜索的 scoreBreakdown，用于分析检索质量对 Agent 决策的影响
- BM25 索引统计（totalDocs/totalTerms/avgDocLength）可作为 Trajectory 记录的系统状态指标
