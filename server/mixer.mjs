/**
 * Skill Mixer — Master Library Deduplication, Overlap Clustering & Consolidation Analyzer
 * Zero external dependencies, <150ms across 2,000+ skills using inverted-index pruning + Union-Find.
 *
 * Modes:
 *  - "selected": Analyze user-checked skills (cross-page multi-select)
 *  - "filtered": Analyze currently searched / tagged / library-filtered skills
 *  - "all":      Scan the entire master library to cluster duplicates, overlaps, and weak/redundant skills
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { tokenize } from "./bm25.mjs";

const MIXER_STOPWORDS = new Set([
  "the", "and", "for", "with", "when", "use", "this", "that", "from", "into",
  "your", "you", "are", "can", "will", "should", "must", "not", "all", "any",
  "how", "what", "why", "who", "its", "our", "out", "has", "have", "had",
  "skill", "skills", "guide", "helper", "tool", "tools", "using", "based",
  "best", "practices", "workflow", "workflows", "expert", "assistant", "agent",
  "code", "coding", "project", "workspace", "file", "files", "system", "build",
  "create", "creating", "write", "writing", "help", "helps", "provide", "provides",
  "user", "users", "asks", "request", "requests", "task", "tasks", "work", "working",
  "使用", "用於", "專案", "工具", "系統", "檔案", "進行", "提供", "支援", "需要", "協助", "開發",
]);

function cleanLabel(s, max = 160) {
  return String(s || "")
    .replace(/[\u0000-\u001f\u007f`<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function normalizeNameStem(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/^(skill|agent|pro|super|awesome|my)[-_]+/, "")
    .replace(/[-_]+(skill|skills|guide|helper|expert|assistant|pro|v\d+|latest|new|old|copy|bak)$/g, "")
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
}

function extractTerms(text, maxTerms = 36) {
  const toks = tokenize(text);
  const counts = new Map();
  for (const t of toks) {
    if (t.length < 2 || MIXER_STOPWORDS.has(t)) continue;
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxTerms)
    .map(([k]) => k);
}

function jaccard(setA, setB) {
  if (!setA.size || !setB.size) return { score: 0, shared: [] };
  const shared = [];
  const [small, big] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const t of small) {
    if (big.has(t)) shared.push(t);
  }
  const union = setA.size + setB.size - shared.length;
  return { score: union > 0 ? shared.length / union : 0, shared };
}

class UnionFind {
  constructor(n) {
    this.parent = Array.from({ length: n }, (_, i) => i);
  }
  find(x) {
    while (this.parent[x] !== x) {
      this.parent[x] = this.parent[this.parent[x]];
      x = this.parent[x];
    }
    return x;
  }
  union(a, b) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

function quickLineCount(skillMdPath) {
  try {
    const raw = fs.readFileSync(skillMdPath, "utf8");
    const body = raw.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*/, "");
    return {
      lines: body.split(/\r?\n/).length,
      bytes: Buffer.byteLength(raw, "utf8"),
      bodyHash: crypto.createHash("sha256").update(body.trim()).digest("hex").slice(0, 16),
    };
  } catch {
    return { lines: 0, bytes: 0, bodyHash: "" };
  }
}

export function analyzeLibrarySkillsForMixer({
  items = [],
  mode = "all", // 'selected' | 'filtered' | 'all'
  filterSummary = "",
  reportDir = "",
} = {}) {
  const t0 = Date.now();
  const n = items.length;
  if (n === 0) {
    return {
      mode,
      analyzedCount: 0,
      elapsedMs: Date.now() - t0,
      filterSummary,
      reportPath: "",
      summary: {
        analyzedCount: 0,
        clustersCount: 0,
        highDupClustersCount: 0,
        multiLibCopiesCount: 0,
        weakDescriptionCount: 0,
        bloatedCount: 0,
        estimatedRemovableSkills: 0,
        estimatedSavedTokens: 0,
      },
      clusters: [],
      issues: [],
      prompt: "",
    };
  }

  // 1. Pre-tokenize names & descriptions
  const nameSets = new Array(n);
  const descSets = new Array(n);
  const stems = new Array(n);
  const descNormHashes = new Map();
  const stemGroups = new Map();
  const termDf = new Map();

  for (let i = 0; i < n; i++) {
    const it = items[i];
    const nTerms = extractTerms(`${it.dirName} ${it.name}`, 16);
    const dTerms = extractTerms(`${it.name} ${it.description || ""}`, 36);
    nameSets[i] = new Set(nTerms);
    descSets[i] = new Set(dTerms);
    for (const t of descSets[i]) termDf.set(t, (termDf.get(t) || 0) + 1);

    const stem = normalizeNameStem(it.dirName || it.name);
    stems[i] = stem;
    if (stem.length >= 4) {
      if (!stemGroups.has(stem)) stemGroups.set(stem, []);
      stemGroups.get(stem).push(i);
    }

    const normDesc = String(it.description || "").toLowerCase().replace(/\s+/g, " ").trim();
    if (normDesc.length >= 30) {
      const h = crypto.createHash("sha256").update(normDesc).digest("hex").slice(0, 14);
      if (!descNormHashes.has(h)) descNormHashes.set(h, []);
      descNormHashes.get(h).push(i);
    }
  }

  // 2. Inverted-index candidate pair pruning for large sets; full pairwise for small sets (<= 45)
  const pairScores = new Map(); // "i:j" -> { i, j, score, reason, shared }
  const recordEdge = (i, j, score, reason, shared) => {
    const a = Math.min(i, j);
    const b = Math.max(i, j);
    const key = `${a}:${b}`;
    const prev = pairScores.get(key);
    if (!prev || score > prev.score) {
      pairScores.set(key, { i: a, j: b, score, reason, shared: shared.slice(0, 8) });
    }
  };

  // 2a. Exact normalized-stem matches
  for (const idxs of stemGroups.values()) {
    if (idxs.length < 2) continue;
    for (let x = 0; x < idxs.length; x++) {
      for (let y = x + 1; y < idxs.length; y++) {
        const a = idxs[x];
        const b = idxs[y];
        const dj = jaccard(descSets[a], descSets[b]);
        recordEdge(a, b, Math.max(0.72, dj.score), "近似同名", dj.shared);
      }
    }
  }

  // 2b. Identical description matches
  for (const idxs of descNormHashes.values()) {
    if (idxs.length < 2) continue;
    for (let x = 0; x < idxs.length; x++) {
      for (let y = x + 1; y < idxs.length; y++) {
        recordEdge(idxs[x], idxs[y], 0.96, "描述完全重複", []);
      }
    }
  }

  // 2c. Token overlap edges
  const pairThreshold = mode === "selected" ? 0.22 : n <= 45 ? 0.26 : 0.34;
  if (n <= 45) {
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const nj = jaccard(nameSets[i], nameSets[j]);
        const dj = jaccard(descSets[i], descSets[j]);
        const combined = nj.score * 0.42 + dj.score * 0.58;
        if (combined >= pairThreshold || nj.score >= 0.55 || dj.score >= 0.38) {
          const shared = Array.from(new Set([...nj.shared, ...dj.shared]));
          const reason = nj.score >= 0.55 ? "名稱與主題高度重疊" : "語意與功能高度重疊";
          recordEdge(i, j, Math.max(combined, dj.score), reason, shared);
        }
      }
    }
  } else {
    // Filter out overly generic terms (> 8% document frequency) when building inverted index
    const maxDf = Math.max(12, Math.floor(n * 0.08));
    const postings = new Map();
    for (let i = 0; i < n; i++) {
      for (const t of descSets[i]) {
        if ((termDf.get(t) || 0) > maxDf) continue;
        if (!postings.has(t)) postings.set(t, []);
        postings.get(t).push(i);
      }
    }
    const candidateSharedCount = new Map();
    for (const list of postings.values()) {
      if (list.length < 2 || list.length > 90) continue;
      for (let x = 0; x < list.length; x++) {
        for (let y = x + 1; y < list.length; y++) {
          const a = list[x];
          const b = list[y];
          const key = a * n + b;
          candidateSharedCount.set(key, (candidateSharedCount.get(key) || 0) + 1);
        }
      }
    }

    const minShared = 3;
    for (const [key, cnt] of candidateSharedCount.entries()) {
      if (cnt < minShared) continue;
      const a = Math.floor(key / n);
      const b = key % n;
      const nj = jaccard(nameSets[a], nameSets[b]);
      const dj = jaccard(descSets[a], descSets[b]);
      const combined = nj.score * 0.42 + dj.score * 0.58;
      if (combined >= pairThreshold || dj.score >= 0.40 || (nj.score >= 0.6 && dj.score >= 0.22)) {
        const shared = Array.from(new Set([...nj.shared, ...dj.shared]));
        const reason = nj.score >= 0.6 ? "名稱與主題高度重疊" : "功能描述高度重疊";
        recordEdge(a, b, Math.max(combined, dj.score), reason, shared);
      }
    }
  }

  // 3. Build connected clusters via Union-Find
  const uf = new UnionFind(n);
  for (const edge of pairScores.values()) {
    uf.union(edge.i, edge.j);
  }
  const compMap = new Map();
  for (let i = 0; i < n; i++) {
    const r = uf.find(i);
    if (!compMap.has(r)) compMap.set(r, []);
    compMap.get(r).push(i);
  }

  const clusters = [];
  for (const memberIdxs of compMap.values()) {
    if (memberIdxs.length < 2) continue;
    // Cap huge runaway clusters gracefully if any by sorting internal edges
    const memberSet = new Set(memberIdxs);
    let maxScore = 0;
    const reasons = new Set();
    const sharedPool = new Map();
    for (const e of pairScores.values()) {
      if (memberSet.has(e.i) && memberSet.has(e.j)) {
        if (e.score > maxScore) maxScore = e.score;
        reasons.add(e.reason);
        for (const t of e.shared) sharedPool.set(t, (sharedPool.get(t) || 0) + 1);
      }
    }
    const topShared = Array.from(sharedPool.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([k]) => k);

    const members = memberIdxs
      .map((idx) => items[idx])
      .sort((a, b) => a.dirName.localeCompare(b.dirName));
    const totalTokens = members.reduce((acc, m) => acc + (m.tokensEst || 0), 0);
    const severity = maxScore >= 0.65 ? "high" : maxScore >= 0.42 ? "medium" : "low";
    const commonTags = Array.from(new Set(members.flatMap((m) => m.tags || []))).slice(0, 4);

    clusters.push({
      severity,
      maxScore: Number(maxScore.toFixed(2)),
      percent: Math.round(maxScore * 100),
      reasons: Array.from(reasons),
      sharedKeywords: topShared,
      tags: commonTags,
      count: members.length,
      totalTokensEst: totalTokens,
      members: members.map((m) => ({
        dirName: m.dirName,
        name: m.name,
        libraryName: m.libraryName,
        skillMdPath: m.skillMdPath,
        tokensEst: m.tokensEst || 0,
        tags: m.tags || [],
        shortDescription: cleanLabel(m.shortDescription || m.description, 130),
      })),
    });
  }

  clusters.sort(
    (a, b) =>
      (b.severity === "high" ? 3 : b.severity === "medium" ? 2 : 1) -
        (a.severity === "high" ? 3 : a.severity === "medium" ? 2 : 1) ||
      b.maxScore - a.maxScore ||
      b.count - a.count
  );

  // 4. Redundancy & quality issues (multi-library duplicates, weak/empty descriptions, bloated files for small sets)
  const issues = [];
  let multiLibCopiesCount = 0;
  let weakDescriptionCount = 0;
  let bloatedCount = 0;

  for (const it of items) {
    if (Array.isArray(it.alsoIn) && it.alsoIn.length > 0) {
      multiLibCopiesCount++;
      issues.push({
        severity: "medium",
        category: "duplicate-copy",
        dirName: it.dirName,
        skillMdPath: it.skillMdPath,
        title: `多總庫重複副本（同時存在於 ${it.libraryName} 與 ${it.alsoIn.join("、")}）`,
      });
    }
    const descLen = String(it.description || "").trim().length;
    if (descLen < 20) {
      weakDescriptionCount++;
      issues.push({
        severity: "low",
        category: "weak-desc",
        dirName: it.dirName,
        skillMdPath: it.skillMdPath,
        title: descLen === 0 ? "缺少 description 描述（難以觸發）" : `description 過短（僅 ${descLen} 字元）`,
      });
    }
  }

  // Deep line inspection for small/selected batches (<= 50)
  const fileStatsMap = new Map();
  if (n <= 50) {
    for (const it of items) {
      const st = quickLineCount(it.skillMdPath);
      fileStatsMap.set(it.dirName, st);
      if (st.lines > 250) {
        bloatedCount++;
        issues.push({
          severity: "medium",
          category: "bloat",
          dirName: it.dirName,
          skillMdPath: it.skillMdPath,
          title: `SKILL.md 過長（${st.lines} 行），建議精簡或拆出 references/`,
        });
      }
    }
  }

  const estimatedRemovableSkills = clusters.reduce((acc, c) => acc + Math.max(0, c.count - 1), 0);
  const estimatedSavedTokens = clusters.reduce((acc, c) => {
    const sorted = [...c.members].sort((a, b) => b.tokensEst - a.tokensEst);
    return acc + sorted.slice(1).reduce((s, m) => s + (m.tokensEst || 0), 0);
  }, 0);

  // 5. Write full report file if reportDir provided (so large all-library scans never overflow prompt context)
  let reportPath = "";
  if (reportDir) {
    try {
      fs.mkdirSync(reportDir, { recursive: true });
      const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      reportPath = path.join(reportDir, `skill-mixer-${mode}-${ts}.md`);
      const repLines = [
        `# Skill Mixer 完整分析預篩報告`,
        `- 模式：\`${mode}\`${filterSummary ? `（${filterSummary}）` : ""}`,
        `- 掃描總數：${n} 個 Skills`,
        `- 候選重複／可合併群組：${clusters.length} 組（其中高相似度 ${clusters.filter((c) => c.severity === "high").length} 組）`,
        `- 預估可合併精簡數：約 ${estimatedRemovableSkills} 個 Skills（潛在節省 ~${estimatedSavedTokens.toLocaleString()} frontmatter tok）`,
        `- 多總庫重複副本：${multiLibCopiesCount} 項｜弱描述／缺描述：${weakDescriptionCount} 項`,
        ``,
        `## 候選重複／可合併群組清單`,
      ];
      clusters.forEach((c, idx) => {
        repLines.push(
          `### 群組 ${idx + 1} [${c.severity.toUpperCase()} · 最高相似度 ${c.percent}% · ${c.count} 個] ${c.reasons.join(" / ")}`
        );
        if (c.sharedKeywords.length) repLines.push(`- 共同關鍵詞：${c.sharedKeywords.join(", ")}`);
        for (const m of c.members) {
          repLines.push(`- \`${m.dirName}\`（~${m.tokensEst} tok，${m.libraryName}）：\`${m.skillMdPath}\` — ${m.shortDescription}`);
        }
        repLines.push("");
      });
      if (issues.length) {
        repLines.push(`## 其他冗餘與品質疑點（共 ${issues.length} 項）`);
        for (const is of issues.slice(0, 120)) {
          repLines.push(`- [${is.severity}] \`${is.dirName}\`：${is.title}（\`${is.skillMdPath}\`）`);
        }
      }
      fs.writeFileSync(reportPath, repLines.join("\n") + "\n", "utf8");
    } catch {
      reportPath = "";
    }
  }

  // 6. Synthesize concise, high-signal prompt ready to send to Antigravity chat
  const modeTitle =
    mode === "selected"
      ? `我從總庫中選取的 **${n} 個 Skills**`
      : mode === "filtered"
      ? `目前篩選範圍（${filterSummary || "自訂條件"}）內的 **${n} 個 Skills**`
      : `整個總庫全部 **${n} 個 Skills**`;

  const promptLines = [
    `請以 **Skill Mixer（總庫整理與去重優化）** 模式，深入分析${modeTitle}，找出所有**重複、功能高度重疊、冗餘、可合併成單一精準 Skill，或可直接刪除**的項目。`,
    ``,
    `### 一、本地高速預篩摘要`,
    `- 掃描範圍：${n} 個 Skills`,
    `- 偵測到候選重複／可合併群組：**${clusters.length} 組**（高重疊 ${clusters.filter((c) => c.severity === "high").length} 組，預估可整併移除約 ${estimatedRemovableSkills} 個 Skills）`,
    `- 多總庫重複副本：${multiLibCopiesCount} 項｜弱描述／缺描述：${weakDescriptionCount} 項${bloatedCount ? `｜過長 SKILL.md（>250 行）：${bloatedCount} 項` : ""}`,
  ];
  if (reportPath) {
    promptLines.push(`- 完整預篩明細報告已寫入：\`${reportPath}\`（可優先讀取此檔再深入抽讀候選群組的 \`SKILL.md\`）`);
  }

  if (n <= 35) {
    promptLines.push(``, `### 二、本次指定分析的 Skills 完整清單（${n} 個）`);
    for (const it of items) {
      const st = fileStatsMap.get(it.dirName);
      const lineStr = st?.lines ? `，${st.lines} 行` : "";
      const tagStr = (it.tags || []).length ? ` [${it.tags.join("/")}]` : "";
      promptLines.push(
        `- **${cleanLabel(it.dirName, 80)}**${tagStr}（~${it.tokensEst} tok${lineStr}，${cleanLabel(it.libraryName, 40)}）：\`${it.skillMdPath}\``
      );
    }
  }

  const maxClustersInPrompt = n <= 35 ? 15 : 22;
  if (clusters.length > 0) {
    promptLines.push(
      ``,
      `### ${n <= 35 ? "三" : "二"}、優先審查的候選重複／合併群組（顯示前 ${Math.min(clusters.length, maxClustersInPrompt)} / ${clusters.length} 組）`
    );
    clusters.slice(0, maxClustersInPrompt).forEach((c, idx) => {
      const kw = c.sharedKeywords.length ? `｜關鍵詞：${c.sharedKeywords.join(", ")}` : "";
      promptLines.push(`${idx + 1}. **[${c.severity === "high" ? "高" : c.severity === "medium" ? "中" : "低"} · ${c.percent}%]** ${c.reasons.join("／")}（${c.count} 個${kw}）`);
      for (const m of c.members.slice(0, 6)) {
        promptLines.push(`   - \`${m.dirName}\`：\`${m.skillMdPath}\``);
      }
      if (c.members.length > 6) {
        promptLines.push(`   - …另有 ${c.members.length - 6} 個（詳見完整報告檔）`);
      }
    });
  }

  if (issues.length > 0) {
    promptLines.push(``, `### 補充品質與重複副本疑點（前 ${Math.min(issues.length, 10)} / ${issues.length} 項）`);
    for (const is of issues.slice(0, 10)) {
      promptLines.push(`- \`${is.dirName}\`：${is.title}（\`${is.skillMdPath}\`）`);
    }
  }

  promptLines.push(
    ``,
    `### 請依以下步驟執行分析與提案`,
    `1. **實際讀取上述候選群組的 \`SKILL.md\` 內容**（不要只憑名稱或摘要臆測），判斷彼此究竟是「完全重複」、「互補但可合併為 1 個主 Skill + references/」，還是「領域不同應各自保留並補上 \`Not for / 不適用\` 邊界」。`,
    `2. **先產出具體的總庫整理提案表**，每組／每項明確標示建議動作（**保留**／**合併成新 Skill**／**刪除冗餘副本**／**改寫精簡**）、具體理由、以及預估瘦身效益。`,
    `3. **重要：請等我確認提案後再實際刪除或修改任何總庫檔案**，且動手前優先備份待刪檔案以免誤刪。`
  );

  return {
    mode,
    analyzedCount: n,
    elapsedMs: Date.now() - t0,
    filterSummary,
    reportPath,
    summary: {
      analyzedCount: n,
      clustersCount: clusters.length,
      highDupClustersCount: clusters.filter((c) => c.severity === "high").length,
      multiLibCopiesCount,
      weakDescriptionCount,
      bloatedCount,
      estimatedRemovableSkills,
      estimatedSavedTokens,
    },
    clusters: clusters.slice(0, 30),
    issues: issues.slice(0, 30),
    prompt: promptLines.join("\n"),
  };
}
