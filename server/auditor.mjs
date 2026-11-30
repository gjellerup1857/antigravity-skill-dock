/**
 * Deterministic Workspace Customization Auditor (Skills + Rules + Agents)
 * Zero external dependencies, <20ms runtime.
 *
 * Detects:
 *  1. Overlapping / redundant skill pairs (name + description + body token Jaccard & shared tags)
 *  2. Overlapping / duplicate rules (e.g., AGENTS.md vs GEMINI.md vs CLAUDE.md)
 *  3. Skill <-> Agent responsibility overlaps
 *  4. Bloated SKILL.md (>150 lines) or heavy frontmatter descriptions (>180 tokens)
 *  5. Missing negative trigger boundaries ("Not for" / "不適用") among same-tag skills
 *  6. Broken relative links (./scripts/..., ./references/...) inside SKILL.md
 *  7. Rules nearing or exceeding Antigravity's 24 KB per-file truncation cap
 *
 * Also synthesizes a compact, path-anchored optimization prompt ready to send directly
 * into the owning Antigravity conversation via `app.sendMessage()`.
 */

import fs from "node:fs";
import path from "node:path";
import { tokenize } from "./bm25.mjs";

const STOPWORDS = new Set([
  "the", "and", "for", "with", "when", "use", "this", "that", "from", "into",
  "your", "you", "are", "can", "will", "should", "must", "not", "all", "any",
  "skill", "skills", "rule", "rules", "agent", "agents", "user", "asks", "file",
  "files", "code", "project", "workspace", "tool", "tools", "using", "based",
  "使用", "用於", "專案", "工具", "系統", "檔案", "進行", "提供", "支援", "需要",
]);

const BOUNDARY_RE = /(not\s+for|don['’]?t\s+use|do\s+not\s+use|never\s+use|skip\s+when|avoid\s+when|out\s+of\s+scope|不適用|勿用於|不要用於|排除)/i;

function extractKeywordSet(text, maxTerms = 120) {
  const toks = tokenize(text);
  const counts = new Map();
  for (const t of toks) {
    if (t.length < 2 || STOPWORDS.has(t)) continue;
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  return new Set(
    Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxTerms)
      .map(([k]) => k)
  );
}

function jaccardSimilarity(setA, setB) {
  if (!setA.size || !setB.size) return { score: 0, shared: [] };
  const shared = [];
  for (const x of setA) {
    if (setB.has(x)) shared.push(x);
  }
  const union = setA.size + setB.size - shared.length;
  return {
    score: union > 0 ? shared.length / union : 0,
    shared: shared.slice(0, 10),
  };
}

function inspectSkillFile(skill) {
  let raw = "";
  try {
    raw = fs.readFileSync(skill.skillMdPath, "utf8");
  } catch {
    return { lines: 0, bytes: 0, brokenLinks: [], hasBoundary: false, tokenSet: new Set() };
  }
  const body = raw.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*/, "");
  const lines = body.split(/\r?\n/).length;
  const bytes = Buffer.byteLength(raw, "utf8");
  const hasBoundary = BOUNDARY_RE.test(skill.description || "");

  // Check relative links outside fenced code blocks
  const proseOnly = body.replace(/```[\s\S]*?```/g, "");
  const brokenLinks = [];
  const linkRe = /\[[^\]]+\]\((\.\/[^)#\s]+)\)/g;
  let m;
  while ((m = linkRe.exec(proseOnly)) !== null) {
    const rel = m[1];
    const resolved = path.resolve(path.dirname(skill.skillMdPath), rel);
    if (!fs.existsSync(resolved)) {
      brokenLinks.push(rel);
    }
  }

  const tokenSet = extractKeywordSet(`${skill.name} ${skill.dirName} ${skill.description} ${body.slice(0, 2000)}`);
  return { lines, bytes, brokenLinks, hasBoundary, tokenSet };
}

function inspectTextFile(filePath, extraMeta = "") {
  let raw = "";
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return { lines: 0, tokenSet: new Set() };
  }
  return {
    lines: raw.split(/\r?\n/).length,
    tokenSet: extractKeywordSet(`${extraMeta} ${raw.slice(0, 4000)}`),
  };
}

export function auditWorkspaceCustomizations({
  workspace,
  activeSkills = [],
  activeRules = [],
  activeAgents = [],
  activeMcps = [],
  globalSkills = [],
  globalRules = [],
  globalAgents = [],
  globalMcps = [],
}) {
  const findings = [];
  const overlaps = [];

  // 1. Inspect every active skill
  const skillMeta = activeSkills.map((s) => ({
    skill: s,
    info: inspectSkillFile(s),
  }));

  // Group by primary domain tag to detect boundary ambiguity
  const byTag = new Map();
  for (const { skill } of skillMeta) {
    for (const t of skill.tags || []) {
      if (t === "其他") continue;
      if (!byTag.has(t)) byTag.set(t, []);
      byTag.get(t).push(skill.dirName);
    }
  }

  for (const { skill, info } of skillMeta) {
    if (info.lines > 180) {
      findings.push({
        severity: "medium",
        category: "bloat",
        target: skill.dirName,
        kind: "skill",
        path: skill.skillMdPath,
        title: `SKILL.md 過長（${info.lines} 行）`,
        detail: `正文超過建議上限（~150 行），建議將詳細規範或範例抽離至 references/ 以符合漸進揭露並降低載入負擔。`,
      });
    }
    if (skill.tokensEst > 180) {
      findings.push({
        severity: "medium",
        category: "token",
        target: skill.dirName,
        kind: "skill",
        path: skill.skillMdPath,
        title: `描述過長（~${skill.tokensEst} tokens）`,
        detail: `description 在每輪對話都會載入；建議精簡為具體觸發詞與排除邊界，去除多餘流程摘要。`,
      });
    }
    if (info.brokenLinks.length > 0) {
      findings.push({
        severity: "high",
        category: "integrity",
        target: skill.dirName,
        kind: "skill",
        path: skill.skillMdPath,
        title: `含 ${info.brokenLinks.length} 個斷裂相對連結`,
        detail: `找不到連結目標：${info.brokenLinks.join(", ")}`,
      });
    }
    const sharesTagWithOthers = (skill.tags || []).some((t) => (byTag.get(t)?.length || 0) >= 2);
    if (sharesTagWithOthers && !info.hasBoundary) {
      findings.push({
        severity: "low",
        category: "trigger",
        target: skill.dirName,
        kind: "skill",
        path: skill.skillMdPath,
        title: `同領域多 Skill 卻缺少「Not for / 不適用」排除邊界`,
        detail: `此專案同標籤（${(skill.tags || []).join("、")}）有多個 Skill，未明寫排除條件容易互相搶觸發或誤觸發。`,
      });
    }
  }

  // 2. Pairwise Skill <-> Skill overlap detection
  for (let i = 0; i < skillMeta.length; i++) {
    for (let j = i + 1; j < skillMeta.length; j++) {
      const a = skillMeta[i];
      const b = skillMeta[j];
      const sim = jaccardSimilarity(a.info.tokenSet, b.info.tokenSet);
      const sharedTags = (a.skill.tags || []).filter((t) => t !== "其他" && (b.skill.tags || []).includes(t));
      const pct = Math.round(sim.score * 100);
      if (sim.score >= 0.24 || (sim.score >= 0.16 && sharedTags.length >= 1)) {
        const pair = {
          kind: "skill-skill",
          a: a.skill.dirName,
          b: b.skill.dirName,
          aPath: a.skill.skillMdPath,
          bPath: b.skill.skillMdPath,
          similarityPct: pct,
          sharedTags,
          sharedTerms: sim.shared,
        };
        overlaps.push(pair);
        findings.push({
          severity: sim.score >= 0.35 ? "high" : "medium",
          category: "overlap",
          target: `${a.skill.dirName} ↔ ${b.skill.dirName}`,
          kind: "skill-pair",
          path: a.skill.skillMdPath,
          title: `疑似重疊／可合併 Skills（詞彙相似度 ${pct}%）`,
          detail: `共同標籤：${sharedTags.join("、") || "無"}；共同關鍵詞：${sim.shared.slice(0, 6).join(", ")}`,
        });
      }
    }
  }

  // 3. Inspect Rules (24KB truncation cap + pairwise rule duplication)
  const ruleMeta = activeRules.map((r) => ({
    rule: r,
    info: inspectTextFile(r.path, r.name),
  }));

  for (const { rule } of ruleMeta) {
    if (rule.kind === "rule" && rule.bytes > 24000) {
      findings.push({
        severity: "high",
        category: "bloat",
        target: rule.name,
        kind: "rule",
        path: rule.path,
        title: `Rule 超過 Antigravity 24 KB 單檔上限（${(rule.bytes / 1024).toFixed(1)} KB）`,
        detail: `超過 24,000 bytes 的規則檔會被系統截斷，請拆分成多個精簡規則或轉移為按需 Skill。`,
      });
    } else if (rule.kind === "rule" && rule.bytes > 18000) {
      findings.push({
        severity: "medium",
        category: "bloat",
        target: rule.name,
        kind: "rule",
        path: rule.path,
        title: `Rule 接近 24 KB 單檔上限（${(rule.bytes / 1024).toFixed(1)} KB）`,
        detail: `建議檢視冗餘段落，避免日後新增內容觸發截斷。`,
      });
    }
  }

  const pureRules = ruleMeta.filter((x) => x.rule.kind === "rule");
  for (let i = 0; i < pureRules.length; i++) {
    for (let j = i + 1; j < pureRules.length; j++) {
      const a = pureRules[i];
      const b = pureRules[j];
      const sim = jaccardSimilarity(a.info.tokenSet, b.info.tokenSet);
      const pct = Math.round(sim.score * 100);
      if (sim.score >= 0.25) {
        overlaps.push({
          kind: "rule-rule",
          a: a.rule.name,
          b: b.rule.name,
          aPath: a.rule.path,
          bPath: b.rule.path,
          similarityPct: pct,
          sharedTags: [],
          sharedTerms: sim.shared,
        });
        findings.push({
          severity: "high",
          category: "overlap",
          target: `${a.rule.name} ↔ ${b.rule.name}`,
          kind: "rule-pair",
          path: a.rule.path,
          title: `專案規則檔內容高度重疊（${pct}%）`,
          detail: `兩份規則檔可能同時被載入並消耗雙倍 Rules 預算；建議合併為單一權威規則檔。`,
        });
      }
    }
  }

  // 4. Inspect Agents & check Agent <-> Skill overlaps
  const agentMeta = activeAgents.map((ag) => ({
    agent: ag,
    info: inspectTextFile(ag.path, `${ag.name} ${ag.description}`),
  }));

  for (const { agent } of agentMeta) {
    if (!agent.description) {
      findings.push({
        severity: "medium",
        category: "trigger",
        target: agent.name,
        kind: "agent",
        path: agent.path,
        title: `Agent 缺少 description 欄位`,
        detail: `沒有清楚的觸發說明會導致主模型難以判斷何時派發此子代理。`,
      });
    }
  }

  for (const { agent, info: agInfo } of agentMeta) {
    for (const { skill, info: skInfo } of skillMeta) {
      const sim = jaccardSimilarity(agInfo.tokenSet, skInfo.tokenSet);
      const pct = Math.round(sim.score * 100);
      if (sim.score >= 0.25) {
        overlaps.push({
          kind: "agent-skill",
          a: `Agent:${agent.name}`,
          b: `Skill:${skill.dirName}`,
          aPath: agent.path,
          bPath: skill.skillMdPath,
          similarityPct: pct,
          sharedTags: skill.tags || [],
          sharedTerms: sim.shared,
        });
        findings.push({
          severity: "medium",
          category: "overlap",
          target: `Agent:${agent.name} ↔ Skill:${skill.dirName}`,
          kind: "agent-skill",
          path: agent.path,
          title: `Agent 與 Skill 職責重疊（${pct}%）`,
          detail: `建議確認兩者分工（由 Agent 調用 Skill，或合併重複規則避免互相衝突）。`,
        });
      }
    }
  }

  // 5. Cross-scope duplicate/overlap check: Workspace Skills vs Global / Enabled Plugin Skills
  const globalSkillByName = new Map(globalSkills.map((g) => [String(g.name || "").toLowerCase(), g]));
  for (const { skill, info: skInfo } of skillMeta) {
    const exactGlobal =
      globalSkillByName.get(String(skill.name || "").toLowerCase()) ||
      globalSkillByName.get(String(skill.dirName || "").toLowerCase());
    if (exactGlobal) {
      overlaps.push({
        kind: "workspace-global-skill",
        a: `專案:${skill.dirName}`,
        b: `全域(${exactGlobal.sourceLabel}):${exactGlobal.name}`,
        aPath: skill.skillMdPath,
        bPath: exactGlobal.skillMdPath,
        similarityPct: 100,
        sharedTags: skill.tags || [],
        sharedTerms: [skill.name],
      });
      findings.push({
        severity: "high",
        category: "overlap",
        target: `${skill.dirName} ↔ 全域 (${exactGlobal.sourceLabel})`,
        kind: "workspace-global",
        path: skill.skillMdPath,
        title: `專案 Skill 與已啟用全域外掛／全域 Skill 同名重複`,
        detail: `全域來源「${exactGlobal.sourceLabel}」已掛載同名 Skill（唯讀）；建議移除專案副本，或至 Customizations 關閉該全域外掛避免重複佔用上下文。`,
      });
      continue;
    }
    // High semantic keyword overlap with a global plugin skill
    for (const g of globalSkills) {
      const gSet = extractKeywordSet(`${g.name} ${g.dirName} ${g.description}`);
      const sim = jaccardSimilarity(skInfo.tokenSet, gSet);
      const pct = Math.round(sim.score * 100);
      if (sim.score >= 0.34) {
        overlaps.push({
          kind: "workspace-global-skill",
          a: `專案:${skill.dirName}`,
          b: `全域(${g.sourceLabel}):${g.name}`,
          aPath: skill.skillMdPath,
          bPath: g.skillMdPath,
          similarityPct: pct,
          sharedTags: [],
          sharedTerms: sim.shared,
        });
        findings.push({
          severity: "medium",
          category: "overlap",
          target: `${skill.dirName} ↔ 全域:${g.name}`,
          kind: "workspace-global",
          path: skill.skillMdPath,
          title: `專案 Skill 與全域 (${g.sourceLabel}) 高度重疊（${pct}%）`,
          detail: `共同關鍵詞：${sim.shared.slice(0, 5).join(", ")}。請評估是否只保留其中之一或釐清觸發邊界。`,
        });
      }
    }
  }

  // 6. MCP Server duplicate & global context-bloat checks (strictly sanitized metadata only)
  const globalMcpByName = new Map(globalMcps.map((m) => [String(m.name || "").toLowerCase(), m]));
  for (const m of activeMcps) {
    const exactGlobal = globalMcpByName.get(String(m.name || "").toLowerCase());
    if (exactGlobal) {
      overlaps.push({
        kind: "workspace-global-mcp",
        a: `專案 MCP:${m.name}`,
        b: `全域 MCP(${exactGlobal.sourceLabel}):${exactGlobal.name}`,
        aPath: m.path || "",
        bPath: exactGlobal.path || "",
        similarityPct: 100,
        sharedTags: ["MCP"],
        sharedTerms: [m.name],
      });
      findings.push({
        severity: "high",
        category: "overlap",
        target: `MCP:${m.name} ↔ 全域 (${exactGlobal.sourceLabel})`,
        kind: "mcp",
        path: m.path || "",
        title: `專案 MCP 與全域 MCP 同名重複`,
        detail: `專案與全域來源「${exactGlobal.sourceLabel}」同時掛載同名 MCP，建議卸載專案副本，或將全域 MCP 移至總庫降載改為單專案按需掛載。`,
      });
    }
  }

  let globalMcpKnownTools = 0;
  for (const gm of globalMcps) {
    if (typeof gm.toolsCount === "number" && gm.toolsCount > 0) {
      globalMcpKnownTools += gm.toolsCount;
      if (gm.sourceKind === "global-mcp" && gm.toolsCount >= 20) {
        findings.push({
          severity: "medium",
          category: "token",
          target: `全域 MCP:${gm.name}`,
          kind: "mcp",
          path: gm.path || "",
          title: `全域常駐 MCP 工具數偏高（${gm.toolsCount} tools，~${gm.tokensEst} tok）`,
          detail: `此全域 MCP 在每個專案都會常駐；若僅特定專案會用到，建議在 Skill Dock 點「移至總庫」降載，再按需掛載至目標專案。`,
        });
      }
    }
  }
  if (globalMcpKnownTools >= 40) {
    findings.push({
      severity: "medium",
      category: "token",
      target: `全域常駐 MCP (${globalMcps.length} 個)`,
      kind: "mcp",
      path: "",
      title: `全域常駐 MCP 工具總數偏高（共 ${globalMcpKnownTools} tools）`,
      detail: `過多全域 MCP 工具定義會增加工具選擇雜訊與上下文負擔；建議將非日常必備的全域 MCP 移至 Skill Dock MCP 總庫，僅在需要的專案按需掛載。`,
    });
  }

  const sevRank = { high: 0, medium: 1, low: 2 };
  findings.sort((a, b) => (sevRank[a.severity] ?? 3) - (sevRank[b.severity] ?? 3));

  const workspaceTokens =
    activeSkills.reduce((acc, s) => acc + (s.tokensEst || 0), 0) +
    activeRules.reduce((acc, r) => acc + (r.tokensEst || 0), 0) +
    activeAgents.reduce((acc, a) => acc + (a.tokensEst || 0), 0) +
    activeMcps.reduce((acc, m) => acc + (m.tokensEst || 0), 0);
  const globalTokens =
    globalSkills.reduce((acc, s) => acc + (s.tokensEst || 0), 0) +
    globalRules.reduce((acc, r) => acc + (r.tokensEst || 0), 0) +
    globalAgents.reduce((acc, a) => acc + (a.tokensEst || 0), 0) +
    globalMcps.reduce((acc, m) => acc + (m.tokensEst || 0), 0);

  const summary = {
    workspace,
    skillsCount: activeSkills.length,
    rulesCount: activeRules.length,
    agentsCount: activeAgents.length,
    mcpsCount: activeMcps.length,
    globalSkillsCount: globalSkills.length,
    globalRulesCount: globalRules.length,
    globalAgentsCount: globalAgents.length,
    globalMcpsCount: globalMcps.length,
    workspaceTokensEst: workspaceTokens,
    globalTokensEst: globalTokens,
    totalTokensEst: workspaceTokens + globalTokens,
    findingsCount: findings.length,
    highCount: findings.filter((f) => f.severity === "high").length,
    mediumCount: findings.filter((f) => f.severity === "medium").length,
    lowCount: findings.filter((f) => f.severity === "low").length,
    overlapsCount: overlaps.length,
  };

  const prompt = buildOptimizationPrompt({
    workspace,
    skillMeta,
    activeRules,
    activeAgents,
    activeMcps,
    globalSkills,
    globalRules,
    globalAgents,
    globalMcps,
    findings,
    overlaps,
    summary,
  });

  return {
    summary,
    overlaps,
    findings,
    prompt,
  };
}

function buildOptimizationPrompt({
  workspace,
  skillMeta,
  activeRules,
  activeAgents,
  activeMcps = [],
  globalSkills = [],
  globalRules = [],
  globalAgents = [],
  globalMcps = [],
  findings,
  overlaps,
  summary,
}) {
  const lines = [
    `請幫我全面健檢並優化專案 \`${workspace}\` 內實際生效的 **Skills、Rules、Agents 與 MCP**（包含專案專屬與全域繼承的對照），找出所有重複、冗餘、矛盾、互相搶觸發或可合併瘦身的地方。`,
    "",
    "### 一、專案專屬掛載（可編輯）",
    `- **專案 Skills (${summary.skillsCount})**：合計 ~${skillMeta.reduce((a, x) => a + x.skill.tokensEst, 0)} frontmatter tokens`,
  ];

  if (skillMeta.length) {
    for (const { skill, info } of skillMeta) {
      lines.push(
        `  - \`${skill.dirName}\`（${(skill.tags || []).map((t) => `#${t}`).join(" ")}，正文 ${info.lines} 行，~${skill.tokensEst} tok）：\`${skill.skillMdPath}\``
      );
    }
  } else {
    lines.push("  - （目前無專案專屬 Skill）");
  }

  lines.push(`- **專案 Rules / Configs (${summary.rulesCount})**：`);
  if (activeRules.length) {
    for (const r of activeRules) {
      lines.push(`  - \`${r.name}\`（${r.kind}，${r.bytes.toLocaleString()} bytes，~${r.tokensEst} tok）：\`${r.path}\``);
    }
  } else {
    lines.push("  - （目前無專案專屬 Rule）");
  }

  lines.push(`- **專案 Agents (${summary.agentsCount})**：`);
  if (activeAgents.length) {
    for (const ag of activeAgents) {
      lines.push(`  - \`${ag.name}\`（${ag.relPath}，~${ag.tokensEst} tok）：\`${ag.path}\``);
    }
  } else {
    lines.push("  - （目前無專案專屬 Agent）");
  }

  lines.push(`- **專案 MCP (${summary.mcpsCount || 0})**：`);
  if (activeMcps.length) {
    for (const m of activeMcps) {
      const tLabel = m.transport === "http" ? "HTTP" : "Stdio";
      const toolsStr = typeof m.toolsCount === "number" ? `${m.toolsCount} tools，` : "";
      lines.push(`  - \`${m.name}\`（${tLabel}，${toolsStr}~${m.tokensEst} tok，${m.sourceLabel}）`);
    }
  } else {
    lines.push("  - （目前無專案專屬 MCP）");
  }

  lines.push(
    "",
    `### 二、同時繼承的全域掛載（🔒 唯讀，僅作重疊與外掛精簡對照，請勿直接修改原檔）`,
    `- **全域／外掛 Skills (${globalSkills.length})**：合計 ~${globalSkills.reduce((a, s) => a + s.tokensEst, 0)} tok`
  );
  if (globalSkills.length) {
    // Group global skills concisely by sourceLabel to keep prompt compact
    const bySrc = new Map();
    for (const g of globalSkills) {
      if (!bySrc.has(g.sourceLabel)) bySrc.set(g.sourceLabel, []);
      bySrc.get(g.sourceLabel).push(g.name);
    }
    for (const [src, names] of bySrc.entries()) {
      lines.push(`  - **${src}**（${names.length}）：${names.map((n) => `\`${n}\``).join(", ")}`);
    }
  }
  if (globalRules.length) {
    lines.push(`- **全域 Rules (${globalRules.length})**：`);
    for (const r of globalRules) {
      lines.push(`  - \`${r.name}\`（${r.sourceLabel}，${r.bytes.toLocaleString()} bytes，~${r.tokensEst} tok）：\`${r.path}\``);
    }
  }
  if (globalAgents.length) {
    lines.push(`- **全域 Agents (${globalAgents.length})**：${globalAgents.map((a) => `\`${a.name}\` (${a.sourceLabel})`).join("、")}`);
  }
  if (globalMcps.length) {
    lines.push(`- **全域 MCP (${globalMcps.length})**：合計 ~${globalMcps.reduce((a, m) => a + (m.tokensEst || 0), 0)} tok`);
    for (const m of globalMcps) {
      const tLabel = m.transport === "http" ? "HTTP" : "Stdio";
      const toolsStr = typeof m.toolsCount === "number" ? `${m.toolsCount} tools，` : "";
      lines.push(`  - \`${m.name}\`（${tLabel}，${toolsStr}~${m.tokensEst} tok，${m.sourceLabel}）`);
    }
  }

  lines.push("", "### 三、本地靜態預檢發現（供優先深挖）");
  if (!findings.length) {
    lines.push("- 本地規則預檢未發現明顯結構紅燈，請進一步做深層語意重疊、指令衝突與觸發邊界審查。");
  } else {
    for (const f of findings.slice(0, 18)) {
      lines.push(`- [${f.severity.toUpperCase()}] **${f.target}** — ${f.title}：${f.detail}`);
    }
    if (findings.length > 18) {
      lines.push(`- …其餘 ${findings.length - 18} 項請一併檢查。`);
    }
  }

  if (overlaps.length) {
    lines.push("", "### 三、疑似重疊配對清單");
    for (const ov of overlaps.slice(0, 12)) {
      lines.push(`- \`${ov.a}\` ↔ \`${ov.b}\`（相似度 ${ov.similarityPct}%，共同詞：${ov.sharedTerms.slice(0, 5).join(", ")}）`);
    }
  }

  lines.push(
    "",
    "### 四、請依以下步驟執行深度優化審查",
    "1. **實際讀取上述檔案內容**（不要只看摘要），逐一檢查 Skill ↔ Skill、Rule ↔ Rule、Skill ↔ Rule、Agent ↔ Skill 之間的：",
    "   - **重複／高度重疊**：哪些應合併為單一技能或改為「主技能 + references/」？",
    "   - **規則互相打架（矛盾矩陣）**：是否有前後衝突的規範或步驟？",
    "   - **觸發詞衝突**：相似技能的 frontmatter `description` 是否明確補上 `Not for / 不適用` 邊界，避免互搶觸發？",
    "   - **Token 瘦身**：超過 150 行的 `SKILL.md` 或過胖 Rule 檔，哪些內容應抽離或精簡？",
    "2. **先產出具體優化提案表**（列出每項「建議保留／合併／刪除／改寫」的原因與預估節省 Token 數），**等我確認後再動手修改檔案**。",
    "3. 修改完成後，若有值得回寫總庫的 Skill，請提醒我打開 Skill Dock 點「收尾／差異檢查」一鍵同步回總庫。"
  );

  return lines.join("\n");
}
