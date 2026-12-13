/**
 * Skill Dock Core Engine
 * - Safe workspace skill & rule inspection
 * - Multi-library skill catalog discovery + Chinese/English BM25 indexing
 * - On-demand full-directory copy into <workspace>/.agents/skills/<name>
 * - SHA-256 tree hashing & line-level Unified Diff against master library
 * - Atomic sync-back to master library & guarded deletion from workspace
 *
 * Security invariants (hardened against CR-01..CR-06):
 * - Strict slug validation & realpath containment checks on every write/delete
 * - Metadata sanitization against indirect prompt injection & delimiter breaks
 * - Dereferenced copy into workspace so local edits never silently mutate library via symlinks
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SkillBM25Index } from "./bm25.mjs";
import { DEFAULT_TAG_LIST, TAG_COLORS, inferSkillTags, resolveSkillTags } from "./tagger.mjs";
import { auditWorkspaceCustomizations } from "./auditor.mjs";
import { analyzeLibrarySkillsForMixer } from "./mixer.mjs";

export const META_FILENAME = ".skill-dock-meta.json";
export const SUPPORTED_LOCALES = ["en", "zh-TW", "zh-CN", "ja", "ko"];
const DISABLED_DIRNAME = ".skill-dock-disabled";
const DISABLED_MANIFEST = "manifest.json";
const IGNORED_NAMES = new Set([META_FILENAME, ".DS_Store", "Thumbs.db", ".git", "node_modules"]);

const WINDOWS_BATCH_META_RE = /[&|^%<>!"\r\n]/;

/**
 * Validate a Windows .cmd/.bat executable path before passing it to `cmd.exe /c`.
 * Pure helper exported for cross-platform unit verification (DT-03).
 */
export function assertSafeWindowsBatchBinary(binPath) {
  const s = String(binPath || "").trim();
  if (!s) {
    throw new Error("Security block: empty Windows batch binary path.");
  }
  if (WINDOWS_BATCH_META_RE.test(s)) {
    throw new Error(`Security block: unsafe cmd.exe metacharacters in binary path "${s}".`);
  }
  return s;
}

function ensureDirMode(dir, dirMode = null) {
  fs.mkdirSync(dir, dirMode ? { recursive: true, mode: dirMode } : { recursive: true });
  if (dirMode && process.platform !== "win32") {
    try {
      fs.chmodSync(dir, dirMode);
    } catch {}
  }
}

function resolveAgyBinary() {
  const home = os.homedir();
  const isWin = process.platform === "win32";
  const candidates = isWin
    ? [
        path.join(home, ".local", "bin", "agy.exe"),
        path.join(home, ".local", "bin", "agy.cmd"),
        path.join(process.env.LOCALAPPDATA || "", "Programs", "antigravity", "agy.exe"),
        path.join(process.env.LOCALAPPDATA || "", "antigravity", "agy.exe"),
      ]
    : [
        path.join(home, ".local", "bin", "agy"),
        "/opt/homebrew/bin/agy",
        "/usr/local/bin/agy",
      ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return isWin ? "agy.exe" : "agy";
}
const TEXT_EXTS = new Set([
  ".md", ".markdown", ".txt", ".json", ".jsonc", ".yaml", ".yml", ".toml",
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".sh", ".bash", ".zsh",
  ".css", ".html", ".htm", ".svg", ".xml", ".sql", ".go", ".rs", ".rb", ".php",
]);
const WORKSPACE_SKILL_REL_DIRS = [
  ".agents/skills",
  ".agent/skills",
  "_agents/skills",
  "_agent/skills",
];
const SAFE_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function expandUserPath(rawPath, baseDir = null) {
  if (!rawPath) return "";
  let p = String(rawPath).trim();
  if (p === "~") {
    p = os.homedir();
  } else if (p.startsWith("~/") || p.startsWith("~\\")) {
    p = path.join(os.homedir(), p.slice(2));
  }
  if (!path.isAbsolute(p) && baseDir) {
    p = path.resolve(baseDir, p);
  }
  return path.resolve(p);
}

export function assertSafeSkillName(name) {
  const s = String(name || "").trim();
  if (!SAFE_SLUG_RE.test(s) || s === "." || s === ".." || s.includes("/") || s.includes("\\")) {
    throw new Error(`Invalid skill directory name: ${JSON.stringify(name)}`);
  }
  return s;
}

export function assertPathInside(candidate, rootDir) {
  const resolvedRoot = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
  const resolvedCand = fs.existsSync(candidate)
    ? fs.realpathSync(candidate)
    : path.resolve(resolvedRoot, path.relative(path.resolve(rootDir), path.resolve(candidate)));
  const rel = path.relative(resolvedRoot, resolvedCand);
  if (!rel || rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Security block: path "${candidate}" escapes root "${rootDir}"`);
  }
  return resolvedCand;
}

export function assertPathInsideOrEqual(candidate, rootDir) {
  const resolvedRoot = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
  const resolvedCand = fs.existsSync(candidate)
    ? fs.realpathSync(candidate)
    : path.resolve(resolvedRoot, path.relative(path.resolve(rootDir), path.resolve(candidate)));
  const rel = path.relative(resolvedRoot, resolvedCand);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Security block: path "${candidate}" escapes root "${rootDir}"`);
  }
  return resolvedCand;
}

/**
 * Safely resolve a `storedRel` entry from a disabled manifest inside `rootDir`.
 * Blocks relative traversal, absolute paths, and symlink escapes (both leaf and parent).
 */
export function resolveSafeManifestStoredPath(rootDir, storedRel, { requireExists = false } = {}) {
  if (typeof storedRel !== "string" || !storedRel.trim()) {
    throw new Error(`Security block: invalid manifest storedRel ${JSON.stringify(storedRel)}`);
  }
  if (path.isAbsolute(storedRel)) {
    throw new Error(`Security block: absolute storedRel "${storedRel}" is not allowed`);
  }
  const logicalRoot = path.resolve(rootDir);
  const candidate = path.resolve(logicalRoot, storedRel);
  const logicalRel = path.relative(logicalRoot, candidate);
  if (!logicalRel || logicalRel.startsWith("..") || path.isAbsolute(logicalRel)) {
    throw new Error(`Security block: manifest path "${storedRel}" escapes "${rootDir}"`);
  }
  let lstat = null;
  try {
    lstat = fs.lstatSync(candidate);
  } catch {
    lstat = null;
  }
  if (!lstat) {
    if (requireExists) return null;
    return candidate;
  }
  if (lstat.isSymbolicLink()) {
    throw new Error(`Security block: refusing symlink entry "${candidate}" in disabled stash`);
  }
  return assertPathInside(candidate, rootDir);
}

function safeRemoveManifestBackup(rootDir, storedRel) {
  const safeAbs = resolveSafeManifestStoredPath(rootDir, storedRel, { requireExists: true });
  if (!safeAbs) return false;
  fs.rmSync(safeAbs, { recursive: true, force: true });
  return true;
}

export function assertDirectChildOfRoot(childPath, rootDir) {
  const resolvedRoot = fs.realpathSync(rootDir);
  const parentReal = fs.realpathSync(path.dirname(childPath));
  if (parentReal !== resolvedRoot) {
    throw new Error(`Security block: "${childPath}" is not a direct entry of "${rootDir}"`);
  }
  assertSafeSkillName(path.basename(childPath));
}

/**
 * Strip control chars, newlines, HTML comments, and backticks from untrusted SKILL.md metadata
 * before returning to LLM tool results (CR-01 defense against Indirect Prompt Injection).
 */
export function sanitizeMetadata(raw, maxLen = 220) {
  if (!raw) return "";
  const cleaned = String(raw)
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/[`|<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen - 1).trimEnd() + "…";
}

export function estimateTokens(text) {
  if (!text) return 0;
  // Calibrated against Antigravity Settings token counter (~3.025 UTF-8 bytes/token)
  return Math.max(1, Math.ceil(Buffer.byteLength(String(text), "utf8") / 3.025));
}

export const MCP_MANAGED_PREFIX = "sd-mcp-";
const SENSITIVE_ARG_FLAG_RE = /^(-{1,2}(api[-_]?key|token|secret|password|passwd|pwd|auth|bearer|header|cookie|key|cred|client[-_]?secret)|-H|-k|-p)$/i;
const SENSITIVE_VALUE_RE = /(api[-_]?key|token|secret|password|passwd|bearer|authorization|cookie|cred|sk-[a-z0-9]|ghp_|gho_|ghu_|github_pat_|xox[baprs]-|AIza[0-9A-Za-z_-]{10})/i;

export function toManagedMcpPluginDir(serverName, sourcePluginDir = "") {
  const safe = assertSafeSkillName(serverName);
  const toSlug = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/-{2,}/g, "-")
      .replace(/^-+|-+$/g, "");
  const serverSlug = toSlug(safe) || "server";
  const pluginSlug = sourcePluginDir ? toSlug(assertSafeSkillName(sourcePluginDir)) : "";
  const combined =
    pluginSlug && serverSlug !== pluginSlug && !serverSlug.includes(pluginSlug)
      ? `${pluginSlug}-${serverSlug}`
      : serverSlug;
  const dir = `${MCP_MANAGED_PREFIX}${combined}`;
  return assertSafeSkillName(dir);
}

export function toDisambiguatedMcpPluginDir(serverName, sourcePluginDir = "") {
  const base = toManagedMcpPluginDir(serverName, sourcePluginDir);
  const hash8 = crypto
    .createHash("sha256")
    .update(`${String(sourcePluginDir || "")}\0${String(serverName || "")}`)
    .digest("hex")
    .slice(0, 8);
  const trimmedBase = base.length > 118 ? base.slice(0, 118).replace(/-+$/g, "") : base;
  return assertSafeSkillName(`${trimmedBase}-${hash8}`);
}

const PLUGIN_ROOT_VAR_RE = /\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|AGY_PLUGIN_ROOT)\}/g;

/**
 * Resolve plugin-relative placeholders (${PLUGIN_ROOT}, ${CLAUDE_PLUGIN_ROOT}, ${AGY_PLUGIN_ROOT})
 * and relative file paths (e.g. "mcp/dist/index.js") against the original plugin directory so a
 * standalone project-scoped sd-mcp-* wrapper can still launch scripts living inside the source plugin.
 * Strictly blocks traversal outside `origPluginDir` (both via relative paths and placeholder expansion),
 * while allowing `cwd: "."` / `"./"` equal to `origPluginDir`.
 */
export function resolvePluginRelativeMcpConfig(cfg, origPluginDir) {
  const copy = JSON.parse(JSON.stringify(cfg || {}));
  if (!origPluginDir) return copy;
  const root = path.resolve(origPluginDir);
  const hasRootVar = (val) => typeof val === "string" && /\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|AGY_PLUGIN_ROOT)\}/.test(val);
  const replaceVars = (val) =>
    typeof val === "string" ? val.replace(PLUGIN_ROOT_VAR_RE, root) : val;
  const assertContained = (cand, { allowEqualRoot = false } = {}) =>
    allowEqualRoot ? assertPathInsideOrEqual(cand, root) : assertPathInside(cand, root);

  if (typeof copy.command === "string") {
    const hadVar = hasRootVar(copy.command);
    let cmd = replaceVars(copy.command);
    if (hadVar) {
      const normalized = path.resolve(cmd);
      assertContained(normalized, { allowEqualRoot: false });
      cmd = normalized;
    } else if (!path.isAbsolute(cmd) && (cmd.includes("/") || cmd.includes("\\"))) {
      const cand = path.resolve(root, cmd);
      assertContained(cand, { allowEqualRoot: false });
      if (fs.existsSync(cand)) cmd = cand;
    }
    copy.command = cmd;
  }
  if (typeof copy.cwd === "string") {
    const hadVar = hasRootVar(copy.cwd);
    let cwd = replaceVars(copy.cwd);
    if (hadVar) {
      const normalized = path.resolve(cwd);
      assertContained(normalized, { allowEqualRoot: true });
      cwd = normalized;
    } else if (cwd.trim() && !path.isAbsolute(cwd)) {
      const cand = path.resolve(root, cwd);
      assertContained(cand, { allowEqualRoot: true });
      if (fs.existsSync(cand)) cwd = cand;
    }
    copy.cwd = cwd;
  }
  if (Array.isArray(copy.args)) {
    copy.args = copy.args.map((raw) => {
      if (typeof raw !== "string") return raw;
      const hadVar = hasRootVar(raw);
      let a = replaceVars(raw);
      if (hadVar) {
        // Check whole-value paths or `--flag=<path>` expansions against root boundary
        const eqIdx = a.startsWith("-") ? a.indexOf("=") : -1;
        const pathPart = eqIdx > 0 ? a.slice(eqIdx + 1) : a;
        if (path.isAbsolute(pathPart)) {
          const normalized = path.resolve(pathPart);
          assertContained(normalized, { allowEqualRoot: true });
          a = eqIdx > 0 ? `${a.slice(0, eqIdx + 1)}${normalized}` : normalized;
        }
      } else if (
        !a.startsWith("-") &&
        !a.includes("://") &&
        !path.isAbsolute(a) &&
        (a.includes("/") || a.includes("\\"))
      ) {
        const cand = path.resolve(root, a);
        assertContained(cand, { allowEqualRoot: true });
        if (fs.existsSync(cand)) a = cand;
      }
      return a;
    });
  }
  if (copy.env && typeof copy.env === "object" && !Array.isArray(copy.env)) {
    for (const [k, v] of Object.entries(copy.env)) {
      if (typeof v === "string") {
        const hadVar = hasRootVar(v);
        const nextVal = replaceVars(v);
        if (hadVar && !nextVal.includes(path.delimiter) && path.isAbsolute(nextVal)) {
          assertContained(path.resolve(nextVal), { allowEqualRoot: true });
        }
        copy.env[k] = nextVal;
      }
    }
  }
  return copy;
}

function sanitizeHttpEndpoint(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    const cleanPath = u.pathname && u.pathname !== "/" ? u.pathname : "";
    return sanitizeMetadata(`${u.origin}${cleanPath}`, 140);
  } catch {
    const stripped = s.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/@]+@/, "https://").split(/[?#]/)[0];
    return sanitizeMetadata(stripped, 140);
  }
}

function sanitizeStdioPreview(command, args) {
  const cmdBase = path.basename(String(command || "").trim());
  if (!cmdBase) return "";
  const list = Array.isArray(args) ? args : [];
  const safeArgs = [];
  let redactNext = false;
  for (const rawArg of list) {
    if (safeArgs.length >= 2) break;
    const a = String(rawArg ?? "").trim();
    if (!a) continue;
    if (redactNext) {
      safeArgs.push("***");
      redactNext = false;
      continue;
    }
    if (SENSITIVE_ARG_FLAG_RE.test(a)) {
      safeArgs.push(a);
      redactNext = true;
      continue;
    }
    const eqIdx = a.indexOf("=");
    if (eqIdx > 0) {
      const k = a.slice(0, eqIdx);
      const v = a.slice(eqIdx + 1);
      if (SENSITIVE_ARG_FLAG_RE.test(k) || SENSITIVE_VALUE_RE.test(k) || SENSITIVE_VALUE_RE.test(v)) {
        safeArgs.push(`${k}=***`);
        continue;
      }
    }
    if (SENSITIVE_VALUE_RE.test(a)) {
      safeArgs.push("***");
      continue;
    }
    // Avoid leaking full local home directory paths in preview while preserving package names like @scope/pkg
    if ((a.startsWith("/") || /^[A-Za-z]:\\/.test(a)) && a.length > 28) {
      safeArgs.push(`…/${path.basename(a)}`);
    } else {
      safeArgs.push(a);
    }
  }
  return sanitizeMetadata([cmdBase, ...safeArgs].join(" "), 140);
}

function countMcpSchemaTools(candidates = []) {
  for (const dir of candidates) {
    if (!dir || !fs.existsSync(dir)) continue;
    try {
      const st = fs.statSync(dir);
      if (!st.isDirectory()) continue;
      const count = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((ent) => ent.isFile() && ent.name.endsWith(".json") && !ent.name.startsWith(".")).length;
      return count;
    } catch {
      // ignore unreadable schema cache
    }
  }
  return null;
}

/**
 * Produce a strictly secret-free summary of an MCP server configuration.
 * NEVER returns values of `env`, `headers`, URL query strings/credentials, or sensitive CLI arguments.
 */
export function summarizeMcpServerConfig(serverName, cfg, { schemaDirCandidates = [] } = {}) {
  const safeCfg = cfg && typeof cfg === "object" ? cfg : {};
  const rawUrl = safeCfg.url || safeCfg.serverUrl || "";
  const transport = rawUrl ? "http" : "stdio";
  const endpointPreview =
    transport === "http"
      ? sanitizeHttpEndpoint(rawUrl)
      : sanitizeStdioPreview(safeCfg.command, safeCfg.args);
  const envKeys =
    safeCfg.env && typeof safeCfg.env === "object" && !Array.isArray(safeCfg.env)
      ? Object.keys(safeCfg.env).sort()
      : [];
  const headerKeys =
    safeCfg.headers && typeof safeCfg.headers === "object" && !Array.isArray(safeCfg.headers)
      ? Object.keys(safeCfg.headers).sort()
      : [];
  const toolsCount = countMcpSchemaTools(schemaDirCandidates);
  const tokensEst = toolsCount !== null ? 10 + toolsCount * 7 : 24;
  return {
    name: sanitizeMetadata(serverName, 128),
    transport,
    endpointPreview,
    envKeys,
    headerKeys,
    toolsCount,
    tokensEst,
  };
}

function validateMcpServerEntry(name, cfg) {
  const safeName = assertSafeSkillName(name);
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    throw new Error(`Invalid MCP config for "${safeName}": expected an object.`);
  }
  const hasCmd = typeof cfg.command === "string" && cfg.command.trim().length > 0;
  const rawUrl = typeof cfg.url === "string" ? cfg.url.trim() : typeof cfg.serverUrl === "string" ? cfg.serverUrl.trim() : "";
  const hasUrl = rawUrl.length > 0;
  if (!hasCmd && !hasUrl) {
    throw new Error(`Invalid MCP config for "${safeName}": must define "command" (Stdio) or "url" (HTTP).`);
  }
  if (hasUrl) {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`Invalid MCP URL for "${safeName}".`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Unsupported MCP URL protocol for "${safeName}": only http/https allowed.`);
    }
  }
  if (cfg.args !== undefined && (!Array.isArray(cfg.args) || !cfg.args.every((x) => typeof x === "string"))) {
    throw new Error(`Invalid MCP config for "${safeName}": "args" must be a string array.`);
  }
  if (cfg.env !== undefined && (!cfg.env || typeof cfg.env !== "object" || Array.isArray(cfg.env))) {
    throw new Error(`Invalid MCP config for "${safeName}": "env" must be an object.`);
  }
  if (cfg.headers !== undefined && (!cfg.headers || typeof cfg.headers !== "object" || Array.isArray(cfg.headers))) {
    throw new Error(`Invalid MCP config for "${safeName}": "headers" must be an object.`);
  }
  return safeName;
}

export function parseMcpImportJson(jsonText) {
  const raw = String(jsonText || "").trim();
  if (!raw) throw new Error("JSON content is empty.");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON syntax: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error('JSON must be an object like { "mcpServers": { "my-mcp": { "command": "npx", ... } } }.');
  }

  let map = null;
  if (parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)) {
    map = parsed.mcpServers;
  } else if (!("command" in parsed) && !("url" in parsed) && !("serverUrl" in parsed)) {
    // Support shorthand paste: { "my-mcp": { "command": ... } }
    map = parsed;
  } else {
    throw new Error('Please wrap the server with a name key, e.g. { "mcpServers": { "my-mcp": { ... } } }.');
  }

  const entries = Object.entries(map);
  if (!entries.length) {
    throw new Error("No MCP servers found in JSON.");
  }
  const normalized = {};
  for (const [name, cfg] of entries) {
    const safeName = validateMcpServerEntry(name, cfg);
    normalized[safeName] = JSON.parse(JSON.stringify(cfg));
  }
  return normalized;
}

export function parseSkillFrontmatter(skillMdPath) {
  let raw = "";
  try {
    const fd = fs.openSync(skillMdPath, "r");
    try {
      const buf = Buffer.alloc(12000);
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
      raw = buf.toString("utf8", 0, bytes);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }

  const dirName = path.basename(path.dirname(skillMdPath));
  let name = dirName;
  let description = "";
  let manualOnly = false;

  const fmMatch = raw.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (fmMatch) {
    const fm = fmMatch[1];
    const nm = fm.match(/^name:\s*(.+)$/m);
    if (nm) name = nm[1].trim().replace(/^["']|["']$/g, "");
    if (/^disable-model-invocation:\s*true\b/m.test(fm)) manualOnly = true;

    const dm = fm.match(/^description:\s*(.*)$/m);
    if (dm) {
      const val = dm[1].trim();
      if (val === ">-" || val === ">" || val === "|" || val === "|-" || val === "") {
        const after = fm.slice(dm.index + dm[0].length).split(/\r?\n/);
        const lines = [];
        for (const ln of after) {
          if (!ln.trim()) {
            if (lines.length) break;
            continue;
          }
          if (/^\s+/.test(ln)) {
            lines.push(ln.trim());
          } else {
            break;
          }
        }
        description = lines.join(" ");
      } else {
        description = val.replace(/^["']|["']$/g, "");
      }
    }
  }

  if (!description) {
    const body = raw.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*/, "");
    for (const ln of body.split(/\r?\n/)) {
      const s = ln.trim();
      if (s && !s.startsWith("#") && !s.startsWith("```") && !s.startsWith(">")) {
        description = s;
        break;
      }
    }
  }

  const parent = path.dirname(skillMdPath);
  const companions = ["scripts", "references", "resources", "examples", "templates", "docs"].filter((sub) => {
    try {
      return fs.statSync(path.join(parent, sub)).isDirectory();
    } catch {
      return false;
    }
  });

  const cleanDesc = description.replace(/\s+/g, " ").trim();
  const resolvedName = name || dirName;
  return {
    name: resolvedName,
    dirName,
    description: cleanDesc,
    shortDescription: sanitizeMetadata(cleanDesc, 160),
    manualOnly,
    companions,
    frontmatterTokensEst: estimateTokens(`- ${resolvedName} (${skillMdPath}): ${cleanDesc}`),
  };
}

export function hashFileSha256(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

/**
 * Recursively collect relative file paths and SHA-256 hashes inside a skill directory.
 * Follows symlinks inside a skill only up to a depth cap and prevents directory loops.
 */
export function snapshotSkillTree(skillDir, { maxFiles = 500 } = {}) {
  const files = {};
  if (!fs.existsSync(skillDir)) {
    return { files, treeHash: "", fileCount: 0, totalBytes: 0 };
  }
  const rootReal = fs.realpathSync(skillDir);
  let totalBytes = 0;
  let count = 0;
  const visitedDirs = new Set([rootReal]);

  function walk(currDir, relPrefix) {
    const entries = fs.readdirSync(currDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (IGNORED_NAMES.has(ent.name)) continue;
      if (count >= maxFiles) break;
      const full = path.join(currDir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      let st;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        const realSub = fs.realpathSync(full);
        if (visitedDirs.has(realSub)) continue;
        visitedDirs.add(realSub);
        walk(full, rel);
      } else if (st.isFile()) {
        count++;
        totalBytes += st.size;
        files[rel] = {
          sha256: hashFileSha256(full),
          size: st.size,
        };
      }
    }
  }

  walk(skillDir, "");
  const treeHasher = crypto.createHash("sha256");
  for (const rel of Object.keys(files).sort()) {
    treeHasher.update(`${rel}:${files[rel].sha256}\n`);
  }
  return {
    files,
    treeHash: treeHasher.digest("hex"),
    fileCount: count,
    totalBytes,
  };
}

/**
 * Compute a concise Unified Diff between two text strings using standard LCS DP.
 */
export function buildUnifiedDiff(oldText, newText, oldLabel = "library", newLabel = "workspace", contextLines = 2) {
  const a = String(oldText || "").replace(/\r\n/g, "\n").split("\n");
  const b = String(newText || "").replace(/\r\n/g, "\n").split("\n");

  // Guard huge files from quadratic DP blowup
  if (a.length * b.length > 2_000_000) {
    return `--- ${oldLabel}\n+++ ${newLabel}\n@@ file too large for inline line-diff (${a.length} vs ${b.length} lines) @@`;
  }

  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ type: " ", line: a[i], ai: i + 1, bi: j + 1 });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: "-", line: a[i], ai: i + 1, bi: j + 1 });
      i++;
    } else {
      ops.push({ type: "+", line: b[j], ai: i + 1, bi: j + 1 });
      j++;
    }
  }
  while (i < m) {
    ops.push({ type: "-", line: a[i], ai: i + 1, bi: j + 1 });
    i++;
  }
  while (j < n) {
    ops.push({ type: "+", line: b[j], ai: i + 1, bi: j + 1 });
    j++;
  }

  const changedIdx = [];
  ops.forEach((op, idx) => {
    if (op.type !== " ") changedIdx.push(idx);
  });
  if (!changedIdx.length) return "";

  const hunks = [];
  let start = Math.max(0, changedIdx[0] - contextLines);
  let end = Math.min(ops.length - 1, changedIdx[0] + contextLines);
  for (let k = 1; k < changedIdx.length; k++) {
    const nextStart = Math.max(0, changedIdx[k] - contextLines);
    if (nextStart <= end + 1) {
      end = Math.min(ops.length - 1, changedIdx[k] + contextLines);
    } else {
      hunks.push([start, end]);
      start = nextStart;
      end = Math.min(ops.length - 1, changedIdx[k] + contextLines);
    }
  }
  hunks.push([start, end]);

  const out = [`--- ${oldLabel}`, `+++ ${newLabel}`];
  for (const [hs, he] of hunks) {
    const slice = ops.slice(hs, he + 1);
    const aStart = slice[0].ai;
    const bStart = slice[0].bi;
    const aCount = slice.filter((x) => x.type !== "+").length;
    const bCount = slice.filter((x) => x.type !== "-").length;
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);
    for (const op of slice) {
      out.push(`${op.type}${op.line}`);
    }
  }
  return out.join("\n");
}

function isLikelyTextFile(relPath, filePath) {
  const ext = path.extname(relPath).toLowerCase();
  if (TEXT_EXTS.has(ext)) return true;
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(512);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      for (let i = 0; i < n; i++) {
        if (buf[i] === 0) return false;
      }
      return true;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export function getDefaultSettings() {
  const home = os.homedir();
  const primaryLib = path.join(home, ".skill-dock", "library");
  try {
    fs.mkdirSync(primaryLib, { recursive: true });
  } catch {
    // non-fatal if home dir is read-only
  }
  const candidates = [
    {
      id: "agents-master",
      name: "Skill Dock Library (~/.skill-dock/library)",
      path: primaryLib,
      enabled: true,
    },
    {
      id: "claude-skills",
      name: "Claude Skills (~/.claude/skills)",
      path: path.join(home, ".claude", "skills"),
      enabled: false,
    },
    {
      id: "codex-skills",
      name: "Codex Skills (~/.codex/skills)",
      path: path.join(home, ".codex", "skills"),
      enabled: false,
    },
  ];
  // Only include optional default entries that actually exist on disk (always keep primary master library)
  const libraries = candidates.filter((c, i) => i === 0 || fs.existsSync(c.path));
  return {
    version: 1,
    defaultWorkspace: home,
    recentWorkspaces: [],
    libraries,
    customTags: {},
    recentlyDisabledPlugins: [],
    dismissedChangeFingerprints: {},
    themePreference: "auto",
    locale: "en",
  };
}

export function loadAntigravityProjects(projectsDir = path.join(os.homedir(), ".gemini", "config", "projects")) {
  const projects = [];
  if (!fs.existsSync(projectsDir)) return projects;
  let files = [];
  try {
    files = fs.readdirSync(projectsDir).filter((f) => f.endsWith(".json"));
  } catch {
    return projects;
  }
  for (const fn of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(projectsDir, fn), "utf8"));
      const resources = data?.projectResources?.resources || [];
      const folders = [];
      for (const r of resources) {
        if (typeof r?.folderUri === "string" && r.folderUri.startsWith("file://")) {
          try {
            const p = fileURLToPath(r.folderUri);
            if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
              folders.push(path.resolve(p));
            }
          } catch {
            // skip malformed URI
          }
        }
      }
      if (folders.length > 0) {
        projects.push({
          id: String(data.id || path.basename(fn, ".json")),
          name: String(data.name || path.basename(folders[0])),
          folders,
        });
      }
    } catch {
      // skip invalid project file
    }
  }
  projects.sort((a, b) => a.name.localeCompare(b.name));
  return projects;
}

export class SkillDockManager {
  constructor({
    dataDir,
    initialWorkspace = null,
    projectsDir = null,
    geminiRoot = null,
    pluginRunner = null,
    libraryRulesDir = null,
    libraryAgentsDir = null,
    pluginLibraryDir = null,
    mcpLibraryPath = null,
    mcpSchemaRoot = null,
  } = {}) {
    this.dataDir = dataDir ? expandUserPath(dataDir) : path.join(os.homedir(), ".skill-dock");
    this.geminiRoot = geminiRoot ? expandUserPath(geminiRoot) : path.join(os.homedir(), ".gemini");
    this.projectsDir = projectsDir ? expandUserPath(projectsDir) : path.join(this.geminiRoot, "config", "projects");
    this.pluginRunner = pluginRunner;
    this.libraryRulesDir = libraryRulesDir
      ? expandUserPath(libraryRulesDir)
      : path.join(os.homedir(), ".skill-dock", "library-rules");
    this.libraryAgentsDir = libraryAgentsDir
      ? expandUserPath(libraryAgentsDir)
      : path.join(os.homedir(), ".skill-dock", "library-agents");
    this.pluginLibraryDir = pluginLibraryDir
      ? expandUserPath(pluginLibraryDir)
      : path.join(os.homedir(), ".skill-dock", "plugin-library");
    this.mcpLibraryPath = mcpLibraryPath
      ? expandUserPath(mcpLibraryPath)
      : path.join(os.homedir(), ".skill-dock", "mcp-library", "mcp_library.json");
    this.mcpSchemaRoot = mcpSchemaRoot
      ? expandUserPath(mcpSchemaRoot)
      : path.join(this.geminiRoot, "antigravity", "mcp");
    this.disabledGlobalDir = path.join(this.dataDir, "disabled-global");
    this.disabledGlobalMcpPath = path.join(this.disabledGlobalDir, "mcp_disabled.json");
    this.baselinesPath = path.join(this.dataDir, "session-baselines.json");
    this.settingsPath = path.join(this.dataDir, "settings.json");
    this.hookWorkspacePath = path.join(this.dataDir, "active-workspace.json");
    this.settings = this._loadSettings();
    this.activeWorkspace = initialWorkspace
      ? expandUserPath(initialWorkspace)
      : this._pickInitialWorkspace();
    this.workspaceDetectionSource = initialWorkspace ? "explicit" : "default";
    this._libraryCache = null;
    this._libraryCacheAt = 0;
  }

  _readJsonStrict(filePath) {
    let rawText;
    try {
      rawText = fs.readFileSync(filePath, "utf8");
    } catch (err) {
      if (err && err.code === "ENOENT") {
        return { status: "missing", data: null, rawText: null, error: null, errorCode: "ENOENT" };
      }
      return {
        status: "unreadable",
        data: null,
        rawText: null,
        error: err?.message || String(err),
        errorCode: err?.code || "READ_ERROR",
      };
    }
    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          status: "corrupted",
          data: null,
          rawText,
          error: "JSON root must be a plain object",
          errorCode: "INVALID_SHAPE",
        };
      }
      return { status: "ok", data: parsed, rawText, error: null, errorCode: null };
    } catch (err) {
      return {
        status: "corrupted",
        data: null,
        rawText,
        error: err?.message || "Invalid JSON",
        errorCode: "SYNTAX_ERROR",
      };
    }
  }

  _backupCorruptedFile(filePath, rawText, reason = "corrupted") {
    if (typeof rawText !== "string") return "";
    try {
      ensureDirMode(this.dataDir, 0o700);
      const backupsDir = path.join(this.dataDir, "backups");
      ensureDirMode(backupsDir, 0o700);
      const base = path.basename(filePath).replace(/[^a-z0-9._-]/gi, "_");
      const hash8 = crypto.createHash("sha256").update(rawText).digest("hex").slice(0, 8);
      const backupPath = path.join(backupsDir, `${base}.${reason}.${hash8}.bak`);
      if (!fs.existsSync(backupPath)) {
        const tmp = path.join(
          backupsDir,
          `.${path.basename(backupPath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`
        );
        try {
          fs.writeFileSync(tmp, rawText, { encoding: "utf8", mode: 0o600 });
          if (process.platform !== "win32") {
            try {
              fs.chmodSync(tmp, 0o600);
            } catch {}
          }
          fs.renameSync(tmp, backupPath);
        } catch (err) {
          try {
            if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
          } catch {}
          throw err;
        }
      } else if (process.platform !== "win32") {
        try {
          fs.chmodSync(backupPath, 0o600);
        } catch {}
      }
      // Retain most recent 20 backups
      try {
        const files = fs
          .readdirSync(backupsDir)
          .filter((f) => f.endsWith(".bak"))
          .map((f) => {
            const p = path.join(backupsDir, f);
            return { p, mtime: fs.statSync(p).mtimeMs };
          })
          .sort((a, b) => b.mtime - a.mtime);
        for (const old of files.slice(20)) {
          try {
            fs.unlinkSync(old.p);
          } catch {}
        }
      } catch {}
      return backupPath;
    } catch {
      return "";
    }
  }

  _readJsonForMutation(filePath, fallback = {}, label = "JSON config") {
    const res = this._readJsonStrict(filePath);
    if (res.status === "ok") return res.data;
    if (res.status === "missing") return JSON.parse(JSON.stringify(fallback));
    if (res.status === "unreadable") {
      throw new Error(`無法讀取 ${label}「${filePath}」（${res.errorCode}：${res.error}），為防資料遺失已拒絕覆寫。`);
    }
    const backupPath = this._backupCorruptedFile(filePath, res.rawText, "corrupted");
    throw new Error(
      `${label}「${filePath}」JSON 損壞（${res.error}），已保留原檔禁止覆寫${backupPath ? `（備份於 ${backupPath}）` : ""}。`
    );
  }

  _readJsonObject(filePath, fallback = {}) {
    const res = this._readJsonStrict(filePath);
    if (res.status === "ok") return res.data;
    return JSON.parse(JSON.stringify(fallback));
  }

  _writeJsonAtomic(filePath, obj, { mode = null, dirMode = null } = {}) {
    const dir = path.dirname(filePath);
    ensureDirMode(dir, dirMode);
    const tmp = path.join(
      dir,
      `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`
    );
    try {
      const text = JSON.stringify(obj, null, 2) + "\n";
      fs.writeFileSync(tmp, text, mode ? { encoding: "utf8", mode } : "utf8");
      if (mode && process.platform !== "win32") {
        try {
          fs.chmodSync(tmp, mode);
        } catch {}
      }
      fs.renameSync(tmp, filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {}
      throw err;
    }
  }

  readHookActiveWorkspace() {
    try {
      if (!fs.existsSync(this.hookWorkspacePath)) return null;
      const data = JSON.parse(fs.readFileSync(this.hookWorkspacePath, "utf8"));
      if (data?.workspace && fs.existsSync(data.workspace) && fs.statSync(data.workspace).isDirectory()) {
        return {
          workspace: path.resolve(data.workspace),
          conversationId: data.conversationId || "",
          updatedAt: data.updatedAt ? Date.parse(data.updatedAt) : 0,
        };
      }
    } catch {
      // ignore unreadable hook state
    }
    return null;
  }

  /**
   * Automatically resolve the user's current active project folder using prioritized live signals:
   *  1. Explicit workspace argument (if passed)
   *  2. Live MCP client roots (if host supplies workspace roots)
   *  3. Latest of (Antigravity Hook active-workspace.json) vs (ConversationService active conversation projectId)
   *  4. Fallback to settings/defaultWorkspace
   */
  resolveAutoWorkspace({ explicitWorkspace = "", mcpRoots = [], lsConversation = null } = {}) {
    const projects = loadAntigravityProjects(this.projectsDir);
    const projectById = new Map(projects.map((p) => [p.id, p]));
    const projectNameFor = (wsPath) => {
      const norm = path.resolve(wsPath);
      const found = projects.find((p) => p.folders.includes(norm));
      return found?.name || path.basename(norm);
    };

    if (explicitWorkspace) {
      const resolved = expandUserPath(explicitWorkspace);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        this.activeWorkspace = resolved;
        this.workspaceDetectionSource = "explicit";
        return { workspace: resolved, source: "explicit", projectName: projectNameFor(resolved) };
      }
    }

    // Check live MCP roots (only trust when a single concrete project root is reported)
    const validRoots = [];
    for (const r of mcpRoots || []) {
      const uri = typeof r === "string" ? r : r?.uri;
      if (typeof uri === "string" && uri.startsWith("file://")) {
        try {
          const p = path.resolve(fileURLToPath(uri));
          if (fs.existsSync(p) && fs.statSync(p).isDirectory()) validRoots.push(p);
        } catch {
          // ignore
        }
      }
    }

    const hookSignal = this.readHookActiveWorkspace();
    let lsSignal = null;
    if (lsConversation?.projectId && projectById.has(lsConversation.projectId)) {
      const proj = projectById.get(lsConversation.projectId);
      if (proj.folders[0]) {
        lsSignal = {
          workspace: proj.folders[0],
          projectName: proj.name,
          updatedAt: lsConversation.updateTime ? Date.parse(lsConversation.updateTime) : 0,
          isRunning: lsConversation.runState === "RUN_STATE_RUNNING",
        };
      }
    }

    // Prefer whichever live signal (hook vs LS conversation) is fresher; if neither exists, use MCP roots
    const liveCandidates = [];
    if (hookSignal) {
      liveCandidates.push({
        workspace: hookSignal.workspace,
        source: "hook_active_session",
        updatedAt: hookSignal.updatedAt || 0,
        priority: 2,
      });
    }
    if (lsSignal) {
      liveCandidates.push({
        workspace: lsSignal.workspace,
        source: "antigravity_active_conversation",
        updatedAt: lsSignal.updatedAt || 0,
        priority: lsSignal.isRunning ? 3 : 1,
      });
    }

    if (liveCandidates.length > 0) {
      liveCandidates.sort((a, b) => (b.updatedAt - a.updatedAt) || (b.priority - a.priority));
      const best = liveCandidates[0];
      this.activeWorkspace = best.workspace;
      this.workspaceDetectionSource = best.source;
      return { workspace: best.workspace, source: best.source, projectName: projectNameFor(best.workspace) };
    }

    if (validRoots.length > 0) {
      this.activeWorkspace = validRoots[0];
      this.workspaceDetectionSource = "mcp_roots";
      return { workspace: validRoots[0], source: "mcp_roots", projectName: projectNameFor(validRoots[0]) };
    }

    const fallback = this._pickInitialWorkspace();
    this.activeWorkspace = fallback;
    this.workspaceDetectionSource = "fallback";
    return { workspace: fallback, source: "fallback", projectName: projectNameFor(fallback) };
  }

  _loadSettings() {
    const res = this._readJsonStrict(this.settingsPath);
    if (res.status === "ok" && Array.isArray(res.data.libraries)) {
      return {
        ...getDefaultSettings(),
        ...res.data,
      };
    }
    const defaults = getDefaultSettings();
    if (res.status === "missing") {
      try {
        this._saveSettings(defaults);
      } catch {
        // Non-fatal if dataDir is read-only
      }
      return defaults;
    }
    if (res.status === "corrupted") {
      this._backupCorruptedFile(this.settingsPath, res.rawText, "settings");
    } else if (res.status === "ok") {
      // Valid JSON but unexpected shape: backup without clobbering disk
      this._backupCorruptedFile(this.settingsPath, res.rawText, "settings_shape");
    }
    // Never overwrite unreadable or corrupted settings on disk; fall back in memory only
    return defaults;
  }

  _saveSettings(settings = this.settings) {
    this._writeJsonAtomic(this.settingsPath, settings, { mode: 0o600, dirMode: 0o700 });
  }

  _pickInitialWorkspace() {
    const envWs = process.env.ANTIGRAVITY_WORKSPACE || process.env.WORKSPACE_ROOT;
    if (envWs && fs.existsSync(expandUserPath(envWs))) return expandUserPath(envWs);
    const hookWs = this.readHookActiveWorkspace();
    if (hookWs?.workspace) return hookWs.workspace;
    if (this.settings.recentWorkspaces?.length) {
      const firstValid = this.settings.recentWorkspaces.find((p) => fs.existsSync(p));
      if (firstValid) return firstValid;
    }
    if (this.settings.defaultWorkspace && fs.existsSync(this.settings.defaultWorkspace)) {
      return this.settings.defaultWorkspace;
    }
    return process.cwd();
  }

  setWorkspace(workspacePath, source = "manual") {
    const resolved = expandUserPath(workspacePath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Workspace directory does not exist: ${resolved}`);
    }
    this.activeWorkspace = resolved;
    this.workspaceDetectionSource = source;
    const recent = [resolved, ...(this.settings.recentWorkspaces || []).filter((p) => p !== resolved)].slice(0, 12);
    this.settings.recentWorkspaces = recent;
    this._saveSettings();
    return resolved;
  }

  listCandidateWorkspaces(currentWs = this.activeWorkspace) {
    const projects = loadAntigravityProjects(this.projectsDir);
    const labelByPath = new Map();
    for (const p of projects) {
      for (const f of p.folders) {
        if (!labelByPath.has(f)) labelByPath.set(f, p.name);
      }
    }

    const orderedPaths = [];
    const seen = new Set();
    const add = (p) => {
      if (!p) return;
      const norm = path.resolve(p);
      if (seen.has(norm)) return;
      if (!fs.existsSync(norm)) return;
      seen.add(norm);
      orderedPaths.push(norm);
    };

    add(currentWs);
    // Include all registered Antigravity projects first
    for (const p of projects) {
      for (const f of p.folders) add(f);
    }
    for (const r of this.settings.recentWorkspaces || []) add(r);

    const parentRoot = this.settings.defaultWorkspace;
    if (parentRoot && fs.existsSync(parentRoot)) {
      add(parentRoot);
      try {
        for (const ent of fs.readdirSync(parentRoot, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
          add(path.join(parentRoot, ent.name));
        }
      } catch {
        // ignore unreadable parent
      }
    }

    return orderedPaths.slice(0, 40).map((p) => ({
      path: p,
      label: labelByPath.get(p) || path.basename(p),
    }));
  }

  setThemePreference(theme) {
    const val = String(theme || "auto").trim().toLowerCase();
    if (val !== "auto" && val !== "light" && val !== "dark") {
      throw new Error(`Invalid theme preference: ${theme}`);
    }
    this.settings.themePreference = val;
    this._saveSettings();
    return { ok: true, themePreference: val };
  }

  setLocale(locale) {
    const raw = String(locale || "en").trim();
    const matched = SUPPORTED_LOCALES.find((l) => l.toLowerCase() === raw.toLowerCase());
    if (!matched) {
      throw new Error(`Invalid locale: ${locale}`);
    }
    this.settings.locale = matched;
    this._saveSettings();
    return { ok: true, locale: matched };
  }

  getLibraries() {
    return (this.settings.libraries || []).map((lib) => ({
      ...lib,
      exists: fs.existsSync(lib.path),
    }));
  }

  updateLibraries({ action, id, name, libPath, enabled }) {
    const libs = [...(this.settings.libraries || [])];
    if (action === "add") {
      const resolved = expandUserPath(libPath);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        throw new Error(`Library folder does not exist: ${resolved}`);
      }
      const slug =
        (id && SAFE_SLUG_RE.test(id) ? id : path.basename(resolved).toLowerCase().replace(/[^a-z0-9]+/g, "-")) +
        "-" +
        crypto.createHash("sha1").update(resolved).digest("hex").slice(0, 5);
      if (!libs.some((l) => path.resolve(l.path) === resolved)) {
        libs.push({
          id: slug,
          name: sanitizeMetadata(name || path.basename(resolved), 60) || path.basename(resolved),
          path: resolved,
          enabled: true,
        });
      }
    } else if (action === "toggle") {
      for (const l of libs) {
        if (l.id === id) l.enabled = enabled !== undefined ? Boolean(enabled) : !l.enabled;
      }
    } else if (action === "remove") {
      const idx = libs.findIndex((l) => l.id === id);
      if (idx !== -1) libs.splice(idx, 1);
    } else {
      throw new Error(`Unknown library action: ${action}`);
    }
    this.settings.libraries = libs;
    this._saveSettings();
    this._libraryCache = null;
    return this.getLibraries();
  }

  setSkillTags({ skillName, tags = [], resetToAuto = false }) {
    const safeName = assertSafeSkillName(skillName);
    if (!this.settings.customTags || typeof this.settings.customTags !== "object") {
      this.settings.customTags = {};
    }
    if (resetToAuto) {
      delete this.settings.customTags[safeName];
    } else {
      const cleaned = Array.from(
        new Set(
          (Array.isArray(tags) ? tags : [])
            .map((t) => sanitizeMetadata(t, 28))
            .filter(Boolean)
        )
      ).slice(0, 8);
      if (cleaned.length) {
        this.settings.customTags[safeName] = cleaned;
      } else {
        delete this.settings.customTags[safeName];
      }
    }
    this._saveSettings();
    this._libraryCache = null;
    return {
      ok: true,
      skillName: safeName,
      customTags: this.settings.customTags[safeName] || null,
    };
  }

  /**
   * Scan all enabled master libraries, deduplicate identical realPaths, compute automatic + custom tags,
   * and build an in-memory BM25 index (cached for 15s).
   */
  getLibraryIndex({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && this._libraryCache && now - this._libraryCacheAt < 15_000) {
      return this._libraryCache;
    }

    const items = [];
    const byDirName = new Map();
    const byRealPath = new Map();
    const customTagsMap = this.settings.customTags || {};
    const enabledLibs = (this.settings.libraries || []).filter((l) => l.enabled && fs.existsSync(l.path));

    for (const lib of enabledLibs) {
      let entries = [];
      try {
        entries = fs.readdirSync(lib.path, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (ent.name.startsWith(".")) continue;
        const skillDir = path.join(lib.path, ent.name);
        let isDir = ent.isDirectory();
        let isSymlink = ent.isSymbolicLink();
        if (isSymlink) {
          try {
            isDir = fs.statSync(skillDir).isDirectory();
          } catch {
            isDir = false;
          }
        }
        if (!isDir) continue;
        const skillMd = path.join(skillDir, "SKILL.md");
        if (!fs.existsSync(skillMd)) continue;

        const info = parseSkillFrontmatter(skillMd);
        if (!info) continue;
        let realPath = skillDir;
        try {
          realPath = fs.realpathSync(skillDir);
        } catch {
          // keep skillDir
        }

        // Deduplicate entries pointing to the exact same physical skill directory (e.g., symlinked in both libraries)
        const existingByReal = byRealPath.get(realPath);
        if (existingByReal) {
          if (!existingByReal.alsoInLibraries.includes(lib.name) && existingByReal.libraryName !== lib.name) {
            existingByReal.alsoInLibraries.push(lib.name);
          }
          if (!byDirName.has(ent.name)) {
            byDirName.set(ent.name, existingByReal);
          }
          continue;
        }

        const autoTags = inferSkillTags({
          name: info.name,
          dirName: ent.name,
          description: info.description,
        });
        const override = customTagsMap[ent.name] || customTagsMap[info.name] || null;
        const tags = resolveSkillTags(autoTags, override);

        const record = {
          id: `${lib.id}:${ent.name}`,
          libraryId: lib.id,
          libraryName: lib.name,
          libraryRoot: lib.path,
          alsoInLibraries: [],
          dirName: ent.name,
          name: info.name,
          description: info.description,
          shortDescription: info.shortDescription,
          manualOnly: info.manualOnly,
          companions: info.companions,
          tokensEst: info.frontmatterTokensEst,
          path: skillDir,
          realPath,
          skillMdPath: skillMd,
          isSymlink,
          autoTags,
          tags,
          hasCustomTags: Boolean(override),
        };
        items.push(record);
        byRealPath.set(realPath, record);
        if (!byDirName.has(ent.name)) {
          byDirName.set(ent.name, record);
        }
      }
    }

    items.sort((a, b) => a.name.localeCompare(b.name));
    const tagCountsMap = new Map();
    for (const it of items) {
      for (const t of it.tags) {
        tagCountsMap.set(t, (tagCountsMap.get(t) || 0) + 1);
      }
    }
    const tagCounts = Array.from(tagCountsMap.entries())
      .map(([tag, count]) => ({ tag, count, color: TAG_COLORS[tag] || "custom" }))
      .sort((a, b) => {
        if (a.tag === "其他") return 1;
        if (b.tag === "其他") return -1;
        return b.count - a.count || a.tag.localeCompare(b.tag);
      });

    const bm25 = new SkillBM25Index(items);
    this._libraryCache = { items, byDirName, bm25, tagCounts, scannedAt: now };
    this._libraryCacheAt = now;
    return this._libraryCache;
  }

  searchLibrary({ query = "", libraryId = "", tag = "", workspace = this.activeWorkspace, limit = 40, offset = 0, forceRefresh = false } = {}) {
    const idx = this.getLibraryIndex({ forceRefresh });
    const activeSkills = this.scanWorkspaceSkills(workspace);
    const activeByDir = new Map(activeSkills.map((s) => [s.dirName, s]));

    const t0 = performance.now();
    let results;
    if (query && query.trim()) {
      results = idx.bm25.search(query, { limit: 400 });
    } else {
      results = idx.items;
    }
    if (libraryId) {
      results = results.filter((r) => r.libraryId === libraryId);
    }
    if (tag && tag.trim()) {
      const targetTag = tag.trim();
      results = results.filter((r) => Array.isArray(r.tags) && r.tags.includes(targetTag));
    }
    const elapsedMs = Number((performance.now() - t0).toFixed(2));
    const totalMatched = results.length;
    const page = results.slice(offset, offset + limit).map((r) => {
      const active = activeByDir.get(r.dirName);
      return {
        ...r,
        isEnabledInWorkspace: Boolean(active),
        workspaceSyncStatus: active ? active.syncStatus : null,
      };
    });

    return {
      totalInLibraries: idx.items.length,
      totalMatched,
      elapsedMs,
      offset,
      limit,
      tagCounts: idx.tagCounts,
      defaultTags: DEFAULT_TAG_LIST,
      tagColors: TAG_COLORS,
      items: page,
    };
  }

  /**
   * Scan active skills inside current workspace (.agents/skills, .agent/skills, etc.)
   * and compare each against its tracked/matching master library copy.
   */
  scanWorkspaceSkills(workspace = this.activeWorkspace) {
    const ws = expandUserPath(workspace);
    const idx = this.getLibraryIndex();
    const results = [];
    const seenReal = new Set();

    for (const relBase of WORKSPACE_SKILL_REL_DIRS) {
      const skillsRoot = path.join(ws, relBase);
      if (!fs.existsSync(skillsRoot)) continue;
      let entries = [];
      try {
        entries = fs.readdirSync(skillsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        continue;
      }

      for (const ent of entries) {
        if (ent.name.startsWith(".")) continue;
        const fullDir = path.join(skillsRoot, ent.name);
        let isDir = ent.isDirectory();
        let isSymlink = ent.isSymbolicLink();
        if (isSymlink) {
          try {
            isDir = fs.statSync(fullDir).isDirectory();
          } catch {
            isDir = false;
          }
        }
        if (!isDir) continue;
        const skillMd = path.join(fullDir, "SKILL.md");
        if (!fs.existsSync(skillMd)) continue;
        const real = fs.realpathSync(fullDir);
        if (seenReal.has(real)) continue;
        seenReal.add(real);

        const info = parseSkillFrontmatter(skillMd);
        if (!info) continue;

        const metaPath = path.join(fullDir, META_FILENAME);
        let meta = null;
        if (fs.existsSync(metaPath)) {
          try {
            meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
          } catch {
            meta = null;
          }
        }

        // Resolve matching library source
        let libMatch = null;
        if (meta?.sourcePath && fs.existsSync(meta.sourcePath)) {
          libMatch = {
            libraryId: meta.sourceLibraryId || "tracked",
            libraryName: meta.sourceLibraryName || path.basename(path.dirname(meta.sourcePath)),
            path: meta.sourcePath,
            realPath: fs.realpathSync(meta.sourcePath),
          };
        } else if (idx.byDirName.has(ent.name)) {
          const found = idx.byDirName.get(ent.name);
          libMatch = {
            libraryId: found.libraryId,
            libraryName: found.libraryName,
            path: found.path,
            realPath: found.realPath,
          };
        }

        const wsSnap = snapshotSkillTree(fullDir);
        let syncStatus = "local-only";
        let changedFileCount = 0;

        if (libMatch && fs.existsSync(libMatch.path)) {
          const libSnap = snapshotSkillTree(libMatch.path);
          if (wsSnap.treeHash === libSnap.treeHash) {
            syncStatus = "synced";
          } else {
            syncStatus = "modified";
            const allKeys = new Set([...Object.keys(wsSnap.files), ...Object.keys(libSnap.files)]);
            for (const k of allKeys) {
              if (wsSnap.files[k]?.sha256 !== libSnap.files[k]?.sha256) {
                changedFileCount++;
              }
            }
          }
        } else if (meta?.sourcePath) {
          syncStatus = "source-missing";
        }

        const customTagsMap = this.settings.customTags || {};
        const autoTags = inferSkillTags({
          name: info.name,
          dirName: ent.name,
          description: info.description,
        });
        const override = customTagsMap[ent.name] || customTagsMap[info.name] || null;
        const tags = resolveSkillTags(autoTags, override);

        results.push({
          dirName: ent.name,
          name: info.name,
          description: info.description,
          shortDescription: info.shortDescription,
          manualOnly: info.manualOnly,
          companions: info.companions,
          tokensEst: info.frontmatterTokensEst,
          relBase,
          path: fullDir,
          skillMdPath: skillMd,
          isSymlink,
          managedByDock: Boolean(meta),
          copiedAt: meta?.copiedAt || null,
          fileCount: wsSnap.fileCount,
          syncStatus, // 'synced' | 'modified' | 'local-only' | 'source-missing'
          changedFileCount,
          librarySource: libMatch,
          autoTags,
          tags,
          hasCustomTags: Boolean(override),
          scope: "workspace",
          enabled: true,
          canToggle: true,
          toggleId: `ws:skill:${relBase}/${ent.name}`,
        });
      }
    }

    // Append workspace skills temporarily disabled via switch (kept in .agents/.skill-dock-disabled)
    const wsDisabledRoot = path.join(ws, ".agents", DISABLED_DIRNAME);
    const manifest = this._readDisabledManifest(wsDisabledRoot);
    for (const [id, rec] of Object.entries(manifest.items || {})) {
      if (rec?.kind !== "skill") continue;
      let storedAbs;
      try {
        storedAbs = resolveSafeManifestStoredPath(wsDisabledRoot, rec.storedRel, { requireExists: true });
      } catch {
        continue;
      }
      if (!storedAbs) continue;
      const skillMd = path.join(storedAbs, "SKILL.md");
      if (!fs.existsSync(skillMd)) continue;
      const info = parseSkillFrontmatter(skillMd);
      if (!info) continue;
      const dirName = rec.dirName || path.basename(rec.originalRelPath || storedAbs);
      const customTagsMap = this.settings.customTags || {};
      const autoTags = inferSkillTags({ name: info.name, dirName, description: info.description });
      const override = customTagsMap[dirName] || customTagsMap[info.name] || null;
      const tags = resolveSkillTags(autoTags, override);
      results.push({
        dirName,
        name: info.name,
        description: info.description,
        shortDescription: info.shortDescription,
        manualOnly: info.manualOnly,
        companions: info.companions,
        tokensEst: info.frontmatterTokensEst,
        relBase: path.dirname(rec.originalRelPath || `.agents/skills/${dirName}`),
        path: storedAbs,
        skillMdPath: skillMd,
        isSymlink: false,
        managedByDock: true,
        copiedAt: null,
        fileCount: 1,
        syncStatus: "synced",
        changedFileCount: 0,
        librarySource: null,
        autoTags,
        tags,
        hasCustomTags: Boolean(override),
        scope: "workspace",
        enabled: false,
        canToggle: true,
        toggleId: id,
      });
    }

    return results;
  }

  /**
   * Scan active workspace rules (GEMINI.md, AGENTS.md, .agents/rules/*.md, skills.json, plugins.json).
   */
  scanWorkspaceRules(workspace = this.activeWorkspace) {
    const ws = expandUserPath(workspace);
    const rules = [];
    const seen = new Set();

    const addFile = (filePath, kind) => {
      if (!fs.existsSync(filePath)) return;
      const real = fs.realpathSync(filePath);
      if (seen.has(real)) return;
      seen.add(real);
      try {
        const st = fs.statSync(filePath);
        if (!st.isFile()) return;
        const text = fs.readFileSync(filePath, "utf8");
        const firstHeading = (text.match(/^#\s+(.+)$/m)?.[1] || "").trim();
        const relName = path.relative(ws, filePath);
        rules.push({
          name: relName,
          kind,
          path: filePath,
          bytes: st.size,
          tokensEst: estimateTokens(text),
          over24KbCap: st.size > 24000,
          summary: sanitizeMetadata(firstHeading || text.slice(0, 140), 120),
          scope: "workspace",
          enabled: true,
          canToggle: true,
          toggleId: `ws:rule:${relName}`,
        });
      } catch {
        // ignore unreadable rule
      }
    };

    addFile(path.join(ws, "AGENTS.md"), "rule");
    addFile(path.join(ws, "GEMINI.md"), "rule");
    addFile(path.join(ws, "CLAUDE.md"), "rule");

    for (const dotDir of [".agents", ".agent", "_agents", "_agent"]) {
      const rulesDir = path.join(ws, dotDir, "rules");
      if (fs.existsSync(rulesDir)) {
        try {
          for (const ent of fs.readdirSync(rulesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (ent.isFile() && ent.name.endsWith(".md")) {
              addFile(path.join(rulesDir, ent.name), "rule");
            }
          }
        } catch {
          // ignore
        }
      }
      addFile(path.join(ws, dotDir, "rules.json"), "config");
      addFile(path.join(ws, dotDir, "skills.json"), "config");
      addFile(path.join(ws, dotDir, "plugins.json"), "config");
      addFile(path.join(ws, dotDir, "hooks.json"), "hook");
    }

    // Append workspace rules temporarily disabled via switch
    const wsDisabledRoot = path.join(ws, ".agents", DISABLED_DIRNAME);
    const manifest = this._readDisabledManifest(wsDisabledRoot);
    for (const [id, rec] of Object.entries(manifest.items || {})) {
      if (rec?.kind !== "rule") continue;
      let storedAbs;
      try {
        storedAbs = resolveSafeManifestStoredPath(wsDisabledRoot, rec.storedRel, { requireExists: true });
      } catch {
        continue;
      }
      if (!storedAbs) continue;
      try {
        const st = fs.statSync(storedAbs);
        const text = fs.readFileSync(storedAbs, "utf8");
        const firstHeading = (text.match(/^#\s+(.+)$/m)?.[1] || "").trim();
        rules.push({
          name: rec.originalRelPath || rec.name || path.basename(storedAbs),
          kind: rec.ruleKind || "rule",
          path: storedAbs,
          bytes: st.size,
          tokensEst: estimateTokens(text),
          over24KbCap: st.size > 24000,
          summary: sanitizeMetadata(firstHeading || text.slice(0, 140), 120),
          scope: "workspace",
          enabled: false,
          canToggle: true,
          toggleId: id,
        });
      } catch {
        // ignore
      }
    }

    return rules;
  }

  /**
   * Scan active workspace custom subagents (.agents/agents/*.md, .claude/agents/*.md, etc.).
   */
  scanWorkspaceAgents(workspace = this.activeWorkspace) {
    const ws = expandUserPath(workspace);
    const agents = [];
    const seen = new Set();

    for (const relDir of [
      ".agents/agents",
      ".agent/agents",
      "_agents/agents",
      "_agent/agents",
      ".claude/agents",
    ]) {
      const dir = path.join(ws, relDir);
      if (!fs.existsSync(dir)) continue;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
        const fp = path.join(dir, ent.name);
        let real = fp;
        try {
          real = fs.realpathSync(fp);
        } catch {
          continue;
        }
        if (seen.has(real)) continue;
        seen.add(real);

        try {
          const text = fs.readFileSync(fp, "utf8");
          const st = fs.statSync(fp);
          const fmMatch = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
          let name = path.basename(ent.name, ".md");
          let description = "";
          let model = "";
          if (fmMatch) {
            const fm = fmMatch[1];
            const nm = fm.match(/^name:\s*(.+)$/m);
            if (nm) name = nm[1].trim().replace(/^["']|["']$/g, "");
            const mm = fm.match(/^model:\s*(.+)$/m);
            if (mm) model = mm[1].trim().replace(/^["']|["']$/g, "");
            const dm = fm.match(/^description:\s*(.*)$/m);
            if (dm) {
              const val = dm[1].trim();
              if (val === ">-" || val === ">" || val === "|" || val === "|-" || val === "") {
                const after = fm.slice(dm.index + dm[0].length).split(/\r?\n/);
                const buf = [];
                for (const ln of after) {
                  if (!ln.trim()) {
                    if (buf.length) break;
                    continue;
                  }
                  if (/^\s+/.test(ln)) buf.push(ln.trim());
                  else break;
                }
                description = buf.join(" ");
              } else {
                description = val.replace(/^["']|["']$/g, "");
              }
            }
          }
          const relPath = path.relative(ws, fp);
          agents.push({
            name,
            fileName: ent.name,
            relPath,
            path: fp,
            model,
            description: description.replace(/\s+/g, " ").trim(),
            shortDescription: sanitizeMetadata(description || text.slice(0, 140), 150),
            bytes: st.size,
            tokensEst: estimateTokens(text),
            scope: "workspace",
            enabled: true,
            canToggle: true,
            toggleId: `ws:agent:${relPath}`,
          });
        } catch {
          // skip unreadable agent file
        }
      }
    }

    // Append workspace agents temporarily disabled via switch
    const wsDisabledRoot = path.join(ws, ".agents", DISABLED_DIRNAME);
    const manifest = this._readDisabledManifest(wsDisabledRoot);
    for (const [id, rec] of Object.entries(manifest.items || {})) {
      if (rec?.kind !== "agent") continue;
      let storedAbs;
      try {
        storedAbs = resolveSafeManifestStoredPath(wsDisabledRoot, rec.storedRel, { requireExists: true });
      } catch {
        continue;
      }
      if (!storedAbs) continue;
      try {
        const text = fs.readFileSync(storedAbs, "utf8");
        const st = fs.statSync(storedAbs);
        agents.push({
          name: rec.name || path.basename(storedAbs, ".md"),
          fileName: path.basename(rec.originalRelPath || storedAbs),
          relPath: rec.originalRelPath || path.basename(storedAbs),
          path: storedAbs,
          model: "",
          description: "",
          shortDescription: sanitizeMetadata(text.slice(0, 140), 150),
          bytes: st.size,
          tokensEst: estimateTokens(text),
          scope: "workspace",
          enabled: false,
          canToggle: true,
          toggleId: id,
        });
      } catch {
        // ignore
      }
    }

    return agents;
  }

  /**
   * Scan read-only global effective customizations inherited by every Antigravity project:
   *  - Global Skills: ~/.gemini/config/skills, ~/.agents/skills, ~/.gemini/config/skills.json,
   *                   enabled plugins under ~/.gemini/config/plugins, and builtin skills.
   *  - Global Rules:  ~/.gemini/GEMINI.md, ~/.gemini/AGENTS.md, ~/.gemini/config/rules/*.md,
   *                   and enabled plugin rules/*.md.
   *  - Global Agents: ~/.gemini/config/agents/*.md and enabled plugin agents/*.md.
   */
  scanGlobalEffectiveCustomizations() {
    const gRoot = this.geminiRoot;
    const cfgDir = path.join(gRoot, "config");
    const home = os.homedir();

    // Load plugin enable/disable overrides from config.json (read-only)
    let plugOverrides = {};
    try {
      const cfgPath = path.join(cfgDir, "config.json");
      if (fs.existsSync(cfgPath)) {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
        if (parsed && typeof parsed.plugins === "object") plugOverrides = parsed.plugins;
      }
    } catch {
      // ignore unreadable config.json
    }

    const globalSkills = [];
    const builtinSkills = [];
    const globalRules = [];
    const globalAgents = [];
    const globalMcps = [];

    const seenSkillReal = new Set();
    const seenSkillName = new Set();
    const seenRuleReal = new Set();
    const seenAgentName = new Set();
    const seenGlobalStandaloneMcp = new Set();

    const addGlobalSkill = (
      skillDir,
      { sourceKind, sourceLabel, pluginDir = "", pluginItemCount = 1, isBuiltin = false, enabled = true, toggleId = "" }
    ) => {
      const skillMd = path.join(skillDir, "SKILL.md");
      if (!fs.existsSync(skillMd)) return;
      let real = skillDir;
      try {
        real = fs.realpathSync(skillDir);
      } catch {
        return;
      }
      if (seenSkillReal.has(real)) return;
      const info = parseSkillFrontmatter(skillMd);
      if (!info) return;
      // Builtin slash-only skills (disable-model-invocation: true, e.g. /swarm) are not counted in Settings Skills list
      if (isBuiltin && info.manualOnly) return;
      const normName = String(info.name || "").toLowerCase();
      if (enabled && seenSkillName.has(normName)) return;
      seenSkillReal.add(real);
      if (enabled) seenSkillName.add(normName);

      const tags = inferSkillTags({
        name: info.name,
        dirName: path.basename(skillDir),
        description: info.description,
      });

      const canToggle = isBuiltin
        ? false
        : sourceKind === "plugin"
        ? pluginDir !== "skill-dock"
        : sourceKind !== "skills-json";

      const entry = {
        dirName: path.basename(skillDir),
        name: info.name,
        description: info.description,
        shortDescription: info.shortDescription,
        manualOnly: info.manualOnly,
        companions: info.companions,
        tokensEst: info.frontmatterTokensEst,
        path: skillDir,
        skillMdPath: skillMd,
        scope: isBuiltin ? "builtin" : "global",
        readOnly: isBuiltin,
        isBuiltin,
        enabled,
        canToggle,
        toggleId: toggleId || (sourceKind === "plugin" ? `plugin:${pluginDir}` : `global:skill:${skillDir}`),
        sourceKind,
        sourceLabel,
        pluginDir,
        pluginItemCount,
        tags,
      };
      if (isBuiltin) builtinSkills.push(entry);
      else globalSkills.push(entry);
    };

    const scanFlatSkillDir = (dirPath, meta) => {
      if (!fs.existsSync(dirPath)) return;
      try {
        for (const ent of fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (ent.name.startsWith(".")) continue;
          const full = path.join(dirPath, ent.name);
          let isDir = ent.isDirectory();
          if (ent.isSymbolicLink()) {
            try {
              isDir = fs.statSync(full).isDirectory();
            } catch {
              isDir = false;
            }
          }
          if (isDir) addGlobalSkill(full, meta);
        }
      } catch {
        // ignore unreadable dir
      }
    };

    const addGlobalRule = (
      fp,
      { sourceKind, sourceLabel, displayName = "", pluginDir = "", pluginItemCount = 1, enabled = true, toggleId = "" }
    ) => {
      if (!fs.existsSync(fp)) return;
      let real = fp;
      try {
        real = fs.realpathSync(fp);
      } catch {
        return;
      }
      if (seenRuleReal.has(real)) return;
      try {
        const st = fs.statSync(fp);
        if (!st.isFile()) return;
        seenRuleReal.add(real);
        const text = fs.readFileSync(fp, "utf8");
        const firstHeading = (text.match(/^#\s+(.+)$/m)?.[1] || "").trim();
        const canToggle = sourceKind === "plugin-rule" ? pluginDir !== "skill-dock" : true;
        globalRules.push({
          name: displayName || path.basename(fp),
          kind: "rule",
          path: fp,
          bytes: st.size,
          tokensEst: estimateTokens(text),
          over24KbCap: st.size > 24000,
          summary: sanitizeMetadata(firstHeading || text.slice(0, 140), 120),
          scope: "global",
          readOnly: false,
          enabled,
          canToggle,
          toggleId: toggleId || (sourceKind === "plugin-rule" ? `plugin:${pluginDir}` : `global:rule:${fp}`),
          sourceKind,
          sourceLabel,
          pluginDir,
          pluginItemCount,
        });
      } catch {
        // ignore
      }
    };

    const addGlobalAgentFile = (
      fp,
      { sourceKind, sourceLabel, pluginDir = "", pluginItemCount = 1, enabled = true, toggleId = "" }
    ) => {
      if (!fs.existsSync(fp)) return;
      try {
        const text = fs.readFileSync(fp, "utf8");
        const st = fs.statSync(fp);
        if (!st.isFile()) return;
        const fmMatch = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
        let name = path.basename(fp, ".md");
        let description = "";
        let model = "";
        if (fmMatch) {
          const fm = fmMatch[1];
          const nm = fm.match(/^name:\s*(.+)$/m);
          if (nm) name = nm[1].trim().replace(/^["']|["']$/g, "");
          const mm = fm.match(/^model:\s*(.+)$/m);
          if (mm) model = mm[1].trim().replace(/^["']|["']$/g, "");
          const dm = fm.match(/^description:\s*(.*)$/m);
          if (dm) {
            const val = dm[1].trim();
            if (val === ">-" || val === ">" || val === "|" || val === "|-" || val === "") {
              const after = fm.slice(dm.index + dm[0].length).split(/\r?\n/);
              const buf = [];
              for (const ln of after) {
                if (!ln.trim()) {
                  if (buf.length) break;
                  continue;
                }
                if (/^\s+/.test(ln)) buf.push(ln.trim());
                else break;
              }
              description = buf.join(" ");
            } else {
              description = val.replace(/^["']|["']$/g, "");
            }
          }
        }
        const norm = name.toLowerCase();
        if (enabled && seenAgentName.has(norm)) return;
        if (enabled) seenAgentName.add(norm);
        const canToggle = sourceKind === "plugin-agent" ? pluginDir !== "skill-dock" : true;
        globalAgents.push({
          name,
          fileName: path.basename(fp),
          relPath: fp.startsWith(home) ? "~" + fp.slice(home.length) : fp,
          path: fp,
          model,
          description: description.replace(/\s+/g, " ").trim(),
          shortDescription: sanitizeMetadata(description || text.slice(0, 140), 150),
          bytes: st.size,
          tokensEst: estimateTokens(text),
          scope: "global",
          readOnly: false,
          enabled,
          canToggle,
          toggleId: toggleId || (sourceKind === "plugin-agent" ? `plugin:${pluginDir}` : `global:agent:${fp}`),
          sourceKind,
          sourceLabel,
          pluginDir,
          pluginItemCount,
        });
      } catch {
        // ignore
      }
    };

    // 1. Global personal skills (~/.gemini/config/skills & ~/.agents/skills when using real home)
    scanFlatSkillDir(path.join(cfgDir, "skills"), { sourceKind: "global-dir", sourceLabel: "全域個人 (~/.gemini/config/skills)" });
    if (gRoot === path.join(home, ".gemini")) {
      scanFlatSkillDir(path.join(home, ".agents", "skills"), { sourceKind: "global-agents", sourceLabel: "全域 ~/.agents/skills" });
    }

    // 2. Declared global skills.json
    const skillsJsonPath = path.join(cfgDir, "skills.json");
    if (fs.existsSync(skillsJsonPath)) {
      try {
        const sj = JSON.parse(fs.readFileSync(skillsJsonPath, "utf8"));
        for (const entry of sj.entries || []) {
          if (!entry?.path) continue;
          const dir = expandUserPath(entry.path, cfgDir);
          scanFlatSkillDir(dir, { sourceKind: "skills-json", sourceLabel: "全域 skills.json" });
        }
      } catch {
        // ignore malformed skills.json
      }
    }

    // 3. Global personal rules & agents
    addGlobalRule(path.join(gRoot, "GEMINI.md"), { sourceKind: "global-rule", sourceLabel: "全域規則", displayName: "~/.gemini/GEMINI.md" });
    addGlobalRule(path.join(gRoot, "AGENTS.md"), { sourceKind: "global-rule", sourceLabel: "全域規則", displayName: "~/.gemini/AGENTS.md" });
    addGlobalRule(path.join(cfgDir, "GEMINI.md"), { sourceKind: "global-rule", sourceLabel: "全域規則", displayName: "~/.gemini/config/GEMINI.md" });
    addGlobalRule(path.join(cfgDir, "AGENTS.md"), { sourceKind: "global-rule", sourceLabel: "全域規則", displayName: "~/.gemini/config/AGENTS.md" });
    const globalRulesDir = path.join(cfgDir, "rules");
    if (fs.existsSync(globalRulesDir)) {
      try {
        for (const ent of fs.readdirSync(globalRulesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (ent.isFile() && ent.name.endsWith(".md")) {
            addGlobalRule(path.join(globalRulesDir, ent.name), {
              sourceKind: "global-rule",
              sourceLabel: "全域規則",
              displayName: `~/.gemini/config/rules/${ent.name}`,
            });
          }
        }
      } catch {
        // ignore
      }
    }
    const globalAgentsDir = path.join(cfgDir, "agents");
    if (fs.existsSync(globalAgentsDir)) {
      try {
        for (const ent of fs.readdirSync(globalAgentsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (ent.isFile() && ent.name.endsWith(".md")) {
            addGlobalAgentFile(path.join(globalAgentsDir, ent.name), {
              sourceKind: "global-agent",
              sourceLabel: "全域 Agent",
            });
          }
        }
      } catch {
        // ignore
      }
    }

    // 4. Enabled Global Plugins + recently disabled plugins (so user can flip them back ON)
    const recentlyDisabledSet = new Set(this.settings.recentlyDisabledPlugins || []);
    const pluginsDir = path.join(cfgDir, "plugins");
    if (fs.existsSync(pluginsDir)) {
      try {
        const pluginDirs = fs
          .readdirSync(pluginsDir, { withFileTypes: true })
          .filter((ent) => ent.isDirectory() && !ent.name.startsWith("."))
          .sort((a, b) => a.name.localeCompare(b.name));

        const scanPluginBundle = (ent, isEnabled) => {
          const pDir = path.join(pluginsDir, ent.name);
          const pjPath = path.join(pDir, "plugin.json");
          if (!fs.existsSync(pjPath)) return;
          let pMeta = {};
          try {
            pMeta = JSON.parse(fs.readFileSync(pjPath, "utf8"));
          } catch {
            pMeta = {};
          }
          const pLabel = pMeta.displayName || pMeta.name || ent.name;

          // Count total items inside this plugin bundle so UI can warn accurately before bundle toggle
          let bundleCount = 0;
          const psDir = path.join(pDir, "skills");
          const prDir = path.join(pDir, "rules");
          const paDir = path.join(pDir, "agents");
          let pluginMcpPath = "";
          let pluginMcpServersObj = {};
          for (const mf of ["mcp_config.json", ".mcp.json", "mcp.json"]) {
            const mp = path.join(pDir, mf);
            if (fs.existsSync(mp)) {
              try {
                const parsed = JSON.parse(fs.readFileSync(mp, "utf8"));
                if (parsed?.mcpServers && typeof parsed.mcpServers === "object" && Object.keys(parsed.mcpServers).length) {
                  pluginMcpPath = mp;
                  pluginMcpServersObj = parsed.mcpServers;
                  break;
                }
              } catch {
                // ignore malformed mcp json
              }
            }
          }
          try {
            if (fs.existsSync(psDir)) {
              bundleCount += fs
                .readdirSync(psDir, { withFileTypes: true })
                .filter((x) => !x.name.startsWith(".") && fs.existsSync(path.join(psDir, x.name, "SKILL.md"))).length;
            }
            if (fs.existsSync(prDir)) {
              bundleCount += fs
                .readdirSync(prDir, { withFileTypes: true })
                .filter((x) => x.isFile() && (x.name.endsWith(".md") || x.name.endsWith(".mdc"))).length;
            }
            if (fs.existsSync(paDir)) {
              bundleCount += fs
                .readdirSync(paDir, { withFileTypes: true })
                .filter((x) => x.isFile() && x.name.endsWith(".md")).length;
            }
            bundleCount += Object.keys(pluginMcpServersObj).length;
          } catch {
            bundleCount = 1;
          }
          const pluginItemCount = Math.max(1, bundleCount);

          scanFlatSkillDir(psDir, {
            sourceKind: "plugin",
            sourceLabel: `外掛: ${pLabel}`,
            pluginDir: ent.name,
            pluginItemCount,
            enabled: isEnabled,
          });
          if (fs.existsSync(prDir)) {
            for (const rf of fs.readdirSync(prDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
              if (rf.isFile() && (rf.name.endsWith(".md") || rf.name.endsWith(".mdc"))) {
                addGlobalRule(path.join(prDir, rf.name), {
                  sourceKind: "plugin-rule",
                  sourceLabel: `外掛: ${pLabel}`,
                  displayName: `${ent.name}/rules/${rf.name}`,
                  pluginDir: ent.name,
                  pluginItemCount,
                  enabled: isEnabled,
                });
              }
            }
          }
          if (fs.existsSync(paDir)) {
            for (const af of fs.readdirSync(paDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
              if (af.isFile() && af.name.endsWith(".md")) {
                addGlobalAgentFile(path.join(paDir, af.name), {
                  sourceKind: "plugin-agent",
                  sourceLabel: `外掛: ${pLabel}`,
                  pluginDir: ent.name,
                  pluginItemCount,
                  enabled: isEnabled,
                });
              }
            }
          }
          for (const [srvName, srvCfg] of Object.entries(pluginMcpServersObj).sort(([a], [b]) => a.localeCompare(b))) {
            const summary = summarizeMcpServerConfig(srvName, srvCfg, {
              schemaDirCandidates: [
                path.join(this.mcpSchemaRoot, `${ent.name}_${srvName}`),
                path.join(this.mcpSchemaRoot, srvName),
              ],
            });
            globalMcps.push({
              ...summary,
              serverName: srvName,
              path: pluginMcpPath,
              scope: "global",
              readOnly: false,
              enabled: isEnabled,
              canToggle: ent.name !== "skill-dock",
              canMoveToLibrary: false,
              toggleId: `plugin:${ent.name}`,
              sourceKind: "plugin-mcp",
              sourceLabel: `外掛: ${pLabel}`,
              pluginDir: ent.name,
              pluginDisplayName: pLabel,
              pluginItemCount,
            });
          }
        };

        const enabledEntries = [];
        const disabledRecentEntries = [];
        for (const ent of pluginDirs) {
          const pDir = path.join(pluginsDir, ent.name);
          const pjPath = path.join(pDir, "plugin.json");
          if (!fs.existsSync(pjPath)) continue;
          let pMeta = {};
          try {
            pMeta = JSON.parse(fs.readFileSync(pjPath, "utf8"));
          } catch {
            pMeta = {};
          }
          const ov = plugOverrides[ent.name] || plugOverrides[pMeta.name];
          const isEnabled =
            ov && typeof ov === "object" && typeof ov.enabled === "boolean"
              ? ov.enabled
              : !Boolean(pMeta.disabled);
          if (isEnabled) enabledEntries.push(ent);
          else if (recentlyDisabledSet.has(ent.name)) disabledRecentEntries.push(ent);
        }
        // Scan enabled plugins first so deduplication never shadows active plugins with disabled ones
        for (const ent of enabledEntries) scanPluginBundle(ent, true);
        for (const ent of disabledRecentEntries) scanPluginBundle(ent, false);
      } catch {
        // ignore
      }
    }

    // 4b. Append global personal items temporarily disabled via switch
    const globalDisabledManifest = this._readDisabledManifest(this.disabledGlobalDir);
    for (const [id, rec] of Object.entries(globalDisabledManifest.items || {})) {
      let storedAbs;
      try {
        storedAbs = resolveSafeManifestStoredPath(this.disabledGlobalDir, rec.storedRel, { requireExists: true });
      } catch {
        continue;
      }
      if (!storedAbs) continue;
      if (rec.kind === "skill") {
        addGlobalSkill(storedAbs, {
          sourceKind: rec.sourceKind || "global-dir",
          sourceLabel: rec.sourceLabel || "全域個人",
          enabled: false,
          toggleId: id,
        });
      } else if (rec.kind === "rule") {
        addGlobalRule(storedAbs, {
          sourceKind: "global-rule",
          sourceLabel: rec.sourceLabel || "全域規則",
          displayName: rec.displayName || path.basename(rec.originalPath || storedAbs),
          enabled: false,
          toggleId: id,
        });
      } else if (rec.kind === "agent") {
        addGlobalAgentFile(storedAbs, {
          sourceKind: "global-agent",
          sourceLabel: rec.sourceLabel || "全域 Agent",
          enabled: false,
          toggleId: id,
        });
      }
    }

    // 4c. Global standalone MCP servers (~/.gemini/config/mcp_config.json + temporarily disabled stash)
    const globalMcpPath = path.join(cfgDir, "mcp_config.json");
    if (fs.existsSync(globalMcpPath)) {
      const parsedGlobalMcp = this._readJsonObject(globalMcpPath, { mcpServers: {} });
      const serversObj =
        parsedGlobalMcp?.mcpServers && typeof parsedGlobalMcp.mcpServers === "object"
          ? parsedGlobalMcp.mcpServers
          : {};
      for (const [srvName, srvCfg] of Object.entries(serversObj).sort(([a], [b]) => a.localeCompare(b))) {
        seenGlobalStandaloneMcp.add(srvName);
        const summary = summarizeMcpServerConfig(srvName, srvCfg, {
          schemaDirCandidates: [path.join(this.mcpSchemaRoot, srvName)],
        });
        globalMcps.push({
          ...summary,
          serverName: srvName,
          path: globalMcpPath,
          scope: "global",
          readOnly: false,
          enabled: true,
          canToggle: true,
          canMoveToLibrary: true,
          toggleId: `global:mcp:${srvName}`,
          sourceKind: "global-mcp",
          sourceLabel: "全域 mcp_config",
          pluginDir: "",
          pluginDisplayName: "",
          pluginItemCount: 1,
        });
      }
    }
    if (fs.existsSync(this.disabledGlobalMcpPath)) {
      const disabledMcpObj = this._readJsonObject(this.disabledGlobalMcpPath, { mcpServers: {} });
      const serversObj =
        disabledMcpObj?.mcpServers && typeof disabledMcpObj.mcpServers === "object"
          ? disabledMcpObj.mcpServers
          : {};
      for (const [srvName, srvCfg] of Object.entries(serversObj).sort(([a], [b]) => a.localeCompare(b))) {
        if (seenGlobalStandaloneMcp.has(srvName)) continue;
        const summary = summarizeMcpServerConfig(srvName, srvCfg, {
          schemaDirCandidates: [path.join(this.mcpSchemaRoot, srvName)],
        });
        globalMcps.push({
          ...summary,
          serverName: srvName,
          path: this.disabledGlobalMcpPath,
          scope: "global",
          readOnly: false,
          enabled: false,
          canToggle: true,
          canMoveToLibrary: true,
          toggleId: `global:mcp:${srvName}`,
          sourceKind: "global-mcp",
          sourceLabel: "全域 mcp_config",
          pluginDir: "",
          pluginDisplayName: "",
          pluginItemCount: 1,
        });
      }
    }

    // 5. Builtin Antigravity Skills (exempt from 20K budget)
    scanFlatSkillDir(path.join(gRoot, "antigravity", "builtin", "skills"), {
      sourceKind: "builtin",
      sourceLabel: "系統內建 (免計費)",
      isBuiltin: true,
      enabled: true,
    });

    globalSkills.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
    globalRules.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
    globalAgents.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
    globalMcps.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
    builtinSkills.sort((a, b) => a.name.localeCompare(b.name));

    return {
      globalSkills,
      builtinSkills,
      globalRules,
      globalAgents,
      globalMcps,
    };
  }

  prepareSkillMixer({ mode = "all", selectedSkills = [], query = "", libraryId = "", tag = "" } = {}) {
    const idx = this.getLibraryIndex();
    let targetItems = [];
    let filterSummary = "";

    if (mode === "selected") {
      const selSet = new Set((selectedSkills || []).map((s) => String(s || "").trim()).filter(Boolean));
      targetItems = idx.items.filter((it) => selSet.has(it.dirName) || selSet.has(it.name));
      filterSummary = `手動選取 ${targetItems.length} 個 Skills`;
    } else if (mode === "filtered") {
      const res = this.searchLibrary({
        query: query || "",
        libraryId: libraryId || "",
        tag: tag || "",
        workspace: this.activeWorkspace,
        limit: Math.max(10000, idx.items.length),
        offset: 0,
      });
      // Map back to full library items so descriptions/alsoIn stay complete
      const byKey = new Map(idx.items.map((it) => [`${it.libraryId}:${it.dirName}`, it]));
      targetItems = res.items.map((r) => byKey.get(`${r.libraryId}:${r.dirName}`) || r);
      const parts = [];
      if (libraryId) {
        const lib = (this.settings.libraries || []).find((l) => l.id === libraryId);
        parts.push(`總庫：${lib?.name || libraryId}`);
      }
      if (tag) parts.push(`標籤：#${tag}`);
      if (query) parts.push(`關鍵字：「${query}」`);
      filterSummary = parts.length ? parts.join(" · ") : "全部總庫";
    } else {
      targetItems = idx.items;
      filterSummary = "全部已啟用總庫";
    }

    return analyzeLibrarySkillsForMixer({
      items: targetItems,
      mode,
      filterSummary,
      reportDir: path.join(this.dataDir, "mixer-reports"),
    });
  }

  auditWorkspace({ workspace = this.activeWorkspace } = {}) {
    const ws = expandUserPath(workspace);
    const wsPlugins = this.scanWorkspacePlugins(ws).filter((p) => p.enabled !== false);
    const activeSkills = [
      ...this.scanWorkspaceSkills(ws).filter((x) => x.enabled !== false),
      ...wsPlugins.flatMap((p) => p.skills),
    ];
    const activeRules = [
      ...this.scanWorkspaceRules(ws).filter((x) => x.enabled !== false),
      ...wsPlugins.flatMap((p) => p.rules),
    ];
    const activeAgents = [
      ...this.scanWorkspaceAgents(ws).filter((x) => x.enabled !== false),
      ...wsPlugins.flatMap((p) => p.agents),
    ];
    const activeMcps = wsPlugins.flatMap((p) => p.mcps || []);
    const globalEff = this.scanGlobalEffectiveCustomizations();
    return auditWorkspaceCustomizations({
      workspace: ws,
      activeSkills,
      activeRules,
      activeAgents,
      activeMcps,
      globalSkills: globalEff.globalSkills.filter((x) => x.enabled !== false),
      globalRules: globalEff.globalRules.filter((x) => x.enabled !== false),
      globalAgents: globalEff.globalAgents.filter((x) => x.enabled !== false),
      globalMcps: (globalEff.globalMcps || []).filter((x) => x.enabled !== false),
    });
  }

  /**
   * Copy a skill folder from a configured master library into <workspace>/.agents/skills/<dirName>.
   * Always dereferences symlinks so workspace edits remain isolated from the master library.
   */
  enableSkillInWorkspace({ workspace = this.activeWorkspace, skillName, libraryId = "" }) {
    const ws = expandUserPath(workspace);
    const safeName = assertSafeSkillName(skillName);
    const idx = this.getLibraryIndex();

    const libItem = libraryId
      ? idx.items.find((x) => x.libraryId === libraryId && x.dirName === safeName)
      : idx.byDirName.get(safeName);

    if (!libItem) {
      throw new Error(`Skill "${safeName}" not found in enabled libraries.`);
    }

    // Security check: source entry must be a direct child of configured libraryRoot
    // (allows legitimate library symlinks while copying dereferenced files)
    assertDirectChildOfRoot(libItem.path, libItem.libraryRoot);

    const targetRoot = path.join(ws, ".agents", "skills");
    fs.mkdirSync(targetRoot, { recursive: true });
    const destDir = path.join(targetRoot, safeName);
    assertPathInside(destDir, targetRoot);

    if (fs.existsSync(destDir)) {
      throw new Error(`Skill "${safeName}" is already active in workspace: ${destDir}`);
    }

    const srcSnap = snapshotSkillTree(libItem.path);
    fs.cpSync(libItem.path, destDir, {
      recursive: true,
      dereference: true,
      filter: (src) => !IGNORED_NAMES.has(path.basename(src)),
    });

    const meta = {
      version: 1,
      skillName: safeName,
      sourceLibraryId: libItem.libraryId,
      sourceLibraryName: libItem.libraryName,
      sourceLibraryRoot: libItem.libraryRoot,
      sourcePath: libItem.path,
      sourceRealPath: libItem.realPath,
      copiedAt: new Date().toISOString(),
      baseTreeHash: srcSnap.treeHash,
      baseFiles: srcSnap.files,
    };
    fs.writeFileSync(path.join(destDir, META_FILENAME), JSON.stringify(meta, null, 2) + "\n", "utf8");

    return {
      ok: true,
      skillName: safeName,
      workspacePath: destDir,
      sourcePath: libItem.path,
      fileCount: srcSnap.fileCount,
    };
  }

  /**
   * Batch copy multiple selected skills from master libraries into <workspace>/.agents/skills/.
   * Safely skips already-active workspace skills (never overwrites local edits) and isolates per-item errors.
   */
  enableSkillsBatchInWorkspace({ workspace = this.activeWorkspace, items = [] }) {
    const ws = expandUserPath(workspace);
    const list = Array.isArray(items) ? items : [];
    if (!list.length) {
      throw new Error("No skills provided for batch enable.");
    }

    const targetRoot = path.join(ws, ".agents", "skills");
    const seen = new Set();
    const enabled = [];
    const skipped = [];
    const failed = [];

    for (const rawItem of list) {
      const rawName = typeof rawItem === "string" ? rawItem : rawItem?.skillName;
      const libraryId = typeof rawItem === "string" ? "" : String(rawItem?.libraryId || "");
      let safeName;
      try {
        safeName = assertSafeSkillName(rawName);
      } catch (err) {
        failed.push({ skillName: String(rawName || ""), error: err.message });
        continue;
      }

      if (seen.has(safeName)) continue;
      seen.add(safeName);

      const destDir = path.join(targetRoot, safeName);
      if (fs.existsSync(destDir)) {
        skipped.push(safeName);
        continue;
      }

      try {
        const res = this.enableSkillInWorkspace({ workspace: ws, skillName: safeName, libraryId });
        enabled.push(res.skillName);
      } catch (err) {
        failed.push({ skillName: safeName, error: err instanceof Error ? err.message : String(err) });
      }
    }

    return {
      ok: true,
      enabled,
      skipped,
      failed,
      enabledCount: enabled.length,
      skippedCount: skipped.length,
      failedCount: failed.length,
    };
  }

  /**
   * Compute full file-level diff and Unified Diff patches between workspace copy and master library.
   */
  diffWorkspaceSkill({ workspace = this.activeWorkspace, skillName }) {
    const ws = expandUserPath(workspace);
    const safeName = assertSafeSkillName(skillName);
    const activeList = this.scanWorkspaceSkills(ws);
    const skill = activeList.find((s) => s.dirName === safeName);
    if (!skill) {
      throw new Error(`Skill "${safeName}" is not active in workspace ${ws}`);
    }

    const wsSnap = snapshotSkillTree(skill.path);
    const libPath = skill.librarySource?.path || null;
    const hasLibrary = Boolean(libPath && fs.existsSync(libPath));
    const libSnap = hasLibrary ? snapshotSkillTree(libPath) : { files: {}, treeHash: "" };

    const allFiles = Array.from(new Set([...Object.keys(wsSnap.files), ...Object.keys(libSnap.files)])).sort();
    const changes = [];

    for (const rel of allFiles) {
      const inWs = wsSnap.files[rel];
      const inLib = libSnap.files[rel];
      if (inWs && inLib && inWs.sha256 === inLib.sha256) continue;

      let status = "modified";
      if (inWs && !inLib) status = "added";
      else if (!inWs && inLib) status = "deleted";

      const wsFile = path.join(skill.path, rel);
      const libFile = hasLibrary ? path.join(libPath, rel) : null;
      let patch = "";

      if (status === "modified") {
        if (isLikelyTextFile(rel, wsFile) && isLikelyTextFile(rel, libFile)) {
          patch = buildUnifiedDiff(
            fs.readFileSync(libFile, "utf8"),
            fs.readFileSync(wsFile, "utf8"),
            `library/${rel}`,
            `workspace/${rel}`
          );
        } else {
          patch = `Binary file differs (${inLib.size} bytes in library vs ${inWs.size} bytes in workspace)`;
        }
      } else if (status === "added") {
        if (isLikelyTextFile(rel, wsFile)) {
          patch = buildUnifiedDiff("", fs.readFileSync(wsFile, "utf8"), "/dev/null", `workspace/${rel}`);
        } else {
          patch = `New binary file in workspace (${inWs.size} bytes)`;
        }
      } else if (status === "deleted") {
        if (isLikelyTextFile(rel, libFile)) {
          patch = buildUnifiedDiff(fs.readFileSync(libFile, "utf8"), "", `library/${rel}`, "/dev/null");
        } else {
          patch = `Deleted binary file from workspace (${inLib.size} bytes in library)`;
        }
      }

      changes.push({
        file: rel,
        status,
        workspaceSize: inWs?.size ?? null,
        librarySize: inLib?.size ?? null,
        patch: patch.slice(0, 12000),
      });
    }

    return {
      skillName: safeName,
      workspacePath: skill.path,
      libraryPath: libPath,
      syncStatus: skill.syncStatus,
      hasDifferences: changes.length > 0 || !hasLibrary,
      changesCount: changes.length,
      changes,
    };
  }

  /**
   * Sync a modified or local-only workspace skill back into the master library atomically.
   * Optionally removes the workspace copy right after successful library replacement.
   */
  syncSkillToLibrary({
    workspace = this.activeWorkspace,
    skillName,
    targetLibraryId = "",
    removeFromWorkspace = false,
  }) {
    const ws = expandUserPath(workspace);
    const safeName = assertSafeSkillName(skillName);
    const activeList = this.scanWorkspaceSkills(ws);
    const skill = activeList.find((s) => s.dirName === safeName);
    if (!skill) {
      throw new Error(`Active workspace skill not found: ${safeName}`);
    }

    // Determine authorized target library root & destination folder
    let destRoot = null;
    let destDir = null;
    let libName = "";
    let libId = "";

    const libs = this.settings.libraries || [];
    if (targetLibraryId) {
      const lib = libs.find((l) => l.id === targetLibraryId);
      if (!lib) throw new Error(`Target library not found: ${targetLibraryId}`);
      destRoot = lib.path;
      destDir = path.join(lib.path, safeName);
      libName = lib.name;
      libId = lib.id;
    } else if (skill.librarySource?.path) {
      const matchingLib = libs.find((l) => {
        try {
          const r = fs.realpathSync(l.path);
          const p = fs.existsSync(skill.librarySource.path)
            ? fs.realpathSync(path.dirname(skill.librarySource.path))
            : path.resolve(path.dirname(skill.librarySource.path));
          return r === p;
        } catch {
          return false;
        }
      });
      if (!matchingLib) {
        throw new Error(`Refusing to write outside configured libraries: ${skill.librarySource.path}`);
      }
      destRoot = matchingLib.path;
      // If library entry is a symlink, write atomically into its real target directory if inside an authorized root,
      // otherwise replace the directory itself directly inside destRoot.
      const candidatePath = skill.librarySource.path;
      if (fs.existsSync(candidatePath) && fs.lstatSync(candidatePath).isSymbolicLink()) {
        const realTarget = fs.realpathSync(candidatePath);
        const authorizedReal = libs.some((l) => {
          try {
            assertPathInside(realTarget, l.path);
            return true;
          } catch {
            return false;
          }
        });
        if (authorizedReal) {
          destDir = realTarget;
          destRoot = path.dirname(realTarget);
        } else {
          throw new Error(
            `Library entry "${candidatePath}" is a symlink pointing outside configured libraries ("${realTarget}"). Add its parent library or choose another target library.`
          );
        }
      } else {
        destDir = candidatePath;
      }
      libName = matchingLib.name;
      libId = matchingLib.id;
    } else {
      const primary = libs.find((l) => l.enabled && fs.existsSync(l.path));
      if (!primary) throw new Error("No enabled master library available to publish into.");
      destRoot = primary.path;
      destDir = path.join(primary.path, safeName);
      libName = primary.name;
      libId = primary.id;
    }

    assertPathInside(destDir, destRoot);

    // Stage copy in sibling temp dir for atomic replacement (never leave half-copied skill in library!)
    const parentOfDest = path.dirname(destDir);
    fs.mkdirSync(parentOfDest, { recursive: true });
    const stageDir = path.join(parentOfDest, `.skill-dock-stage-${safeName}-${process.pid}-${Date.now()}`);
    const backupDir = path.join(parentOfDest, `.skill-dock-bak-${safeName}-${process.pid}-${Date.now()}`);

    try {
      fs.cpSync(skill.path, stageDir, {
        recursive: true,
        dereference: true,
        filter: (src) => !IGNORED_NAMES.has(path.basename(src)),
      });

      const hadOld = fs.existsSync(destDir);
      if (hadOld) {
        fs.renameSync(destDir, backupDir);
      }
      try {
        fs.renameSync(stageDir, destDir);
      } catch (err) {
        if (hadOld && fs.existsSync(backupDir) && !fs.existsSync(destDir)) {
          fs.renameSync(backupDir, destDir);
        }
        throw err;
      }
      if (hadOld && fs.existsSync(backupDir)) {
        fs.rmSync(backupDir, { recursive: true, force: true });
      }
    } finally {
      if (fs.existsSync(stageDir)) {
        fs.rmSync(stageDir, { recursive: true, force: true });
      }
    }

    this._libraryCache = null;

    let removed = false;
    if (removeFromWorkspace) {
      this._deleteWorkspaceSkillVerified(ws, skill);
      removed = true;
    } else {
      // Refresh local .skill-dock-meta.json to mark as synced
      const snap = snapshotSkillTree(destDir);
      const meta = {
        version: 1,
        skillName: safeName,
        sourceLibraryId: libId,
        sourceLibraryName: libName,
        sourceLibraryRoot: destRoot,
        sourcePath: destDir,
        sourceRealPath: fs.realpathSync(destDir),
        copiedAt: new Date().toISOString(),
        baseTreeHash: snap.treeHash,
        baseFiles: snap.files,
      };
      fs.writeFileSync(path.join(skill.path, META_FILENAME), JSON.stringify(meta, null, 2) + "\n", "utf8");
    }

    return {
      ok: true,
      skillName: safeName,
      syncedTo: destDir,
      removedFromWorkspace: removed,
    };
  }

  _deleteWorkspaceSkillVerified(ws, skill) {
    const skillRoot = path.join(ws, skill.relBase);
    assertPathInside(skill.path, skillRoot);
    // Double verification: must look like a genuine skill directory
    const hasSkillMd = fs.existsSync(path.join(skill.path, "SKILL.md"));
    const hasMeta = fs.existsSync(path.join(skill.path, META_FILENAME));
    if (!hasSkillMd && !hasMeta) {
      throw new Error(`Refusing to delete "${skill.path}": missing SKILL.md and ${META_FILENAME}`);
    }
    fs.rmSync(skill.path, { recursive: true, force: true });
  }

  /**
   * Remove an active skill from workspace.
   * Refuses deletion without force=true when local differences exist vs master library!
   */
  disableSkillInWorkspace({ workspace = this.activeWorkspace, skillName, force = false }) {
    const ws = expandUserPath(workspace);
    const safeName = assertSafeSkillName(skillName);
    const activeList = this.scanWorkspaceSkills(ws);
    const skill = activeList.find((s) => s.dirName === safeName);
    if (!skill) {
      return { ok: true, alreadyRemoved: true, skillName: safeName };
    }

    if (!force && skill.syncStatus !== "synced") {
      const diff = this.diffWorkspaceSkill({ workspace: ws, skillName: safeName });
      return {
        ok: false,
        blocked: true,
        reason: "unsynced_changes",
        skillName: safeName,
        syncStatus: skill.syncStatus,
        diff,
      };
    }

    this._deleteWorkspaceSkillVerified(ws, skill);
    return { ok: true, removed: true, skillName: safeName, path: skill.path };
  }

  /**
   * Close-project / cleanup review: execute per-skill user decisions safely in batch.
   * decisions: [{ skillName, action: "sync_and_remove" | "sync_only" | "delete_only" | "keep", targetLibraryId? }]
   */
  batchCleanupWorkspace({ workspace = this.activeWorkspace, decisions = [] }) {
    const ws = expandUserPath(workspace);
    const results = [];
    for (const d of decisions) {
      const name = assertSafeSkillName(d.skillName);
      const action = d.action;
      if (action === "keep") {
        results.push({ skillName: name, action, ok: true });
      } else if (action === "sync_and_remove") {
        const r = this.syncSkillToLibrary({
          workspace: ws,
          skillName: name,
          targetLibraryId: d.targetLibraryId || "",
          removeFromWorkspace: true,
        });
        results.push({ skillName: name, action, ...r });
      } else if (action === "sync_only") {
        const r = this.syncSkillToLibrary({
          workspace: ws,
          skillName: name,
          targetLibraryId: d.targetLibraryId || "",
          removeFromWorkspace: false,
        });
        results.push({ skillName: name, action, ...r });
      } else if (action === "delete_only") {
        const r = this.disableSkillInWorkspace({ workspace: ws, skillName: name, force: true });
        results.push({ skillName: name, action, ...r });
      } else {
        throw new Error(`Unsupported cleanup action: ${action}`);
      }
    }
    return { ok: true, workspace: ws, processed: results.length, results };
  }

  _readDisabledManifest(rootDir, { strict = false } = {}) {
    const mp = path.join(rootDir, DISABLED_MANIFEST);
    const res = this._readJsonStrict(mp);
    if (res.status === "ok" && res.data && typeof res.data.items === "object" && !Array.isArray(res.data.items)) {
      return res.data;
    }
    if (res.status === "missing") {
      return { version: 1, items: {} };
    }
    if (strict) {
      if (res.status === "unreadable") {
        throw new Error(`無法讀取停用清單「${mp}」（${res.errorCode}：${res.error}），為防既有停用項目成為孤兒已拒絕覆寫。`);
      }
      const backupPath = this._backupCorruptedFile(mp, res.rawText, "manifest");
      throw new Error(
        `停用清單「${mp}」JSON 損壞或格式異常，已保留原檔禁止覆寫${backupPath ? `（備份於 ${backupPath}）` : ""}。`
      );
    }
    return { version: 1, items: {} };
  }

  _writeDisabledManifest(rootDir, manifest) {
    const mp = path.join(rootDir, DISABLED_MANIFEST);
    const isGlobalDisabled = path.resolve(rootDir) === path.resolve(this.disabledGlobalDir);
    this._writeJsonAtomic(mp, manifest, {
      mode: 0o600,
      dirMode: isGlobalDisabled ? 0o700 : null,
    });
  }

  _safeMovePath(src, dest) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try {
      fs.renameSync(src, dest);
    } catch (err) {
      if (err && err.code === "EXDEV") {
        fs.cpSync(src, dest, { recursive: true, dereference: false });
        fs.rmSync(src, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
  }

  _canonicalPath(absPath) {
    const target = path.resolve(absPath);
    if (fs.existsSync(target)) {
      try {
        return fs.realpathSync(target);
      } catch {
        return target;
      }
    }
    const tail = [];
    let cur = target;
    while (!fs.existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
    try {
      return path.join(fs.realpathSync(cur), ...tail);
    } catch {
      return target;
    }
  }

  _assertAllowedGlobalPersonalPath(absPath) {
    const resolved = this._canonicalPath(absPath);
    const home = os.homedir();
    const pluginsDir = this._canonicalPath(path.join(this.geminiRoot, "config", "plugins"));
    const builtinDir = this._canonicalPath(path.join(this.geminiRoot, "antigravity", "builtin"));
    const cfgJson = this._canonicalPath(path.join(this.geminiRoot, "config", "config.json"));
    if (resolved === cfgJson || resolved.startsWith(pluginsDir + path.sep) || resolved.startsWith(builtinDir + path.sep)) {
      throw new Error(`Security block: cannot directly move protected system/plugin file "${absPath}"`);
    }
    const allowedRoots = [
      this._canonicalPath(this.geminiRoot),
      this._canonicalPath(path.join(home, ".agents", "skills")),
    ];
    const ok = allowedRoots.some((root) => resolved.startsWith(root + path.sep));
    if (!ok) {
      throw new Error(`Security block: global toggle target "${absPath}" is outside allowed global roots`);
    }
    return resolved;
  }

  _runPluginToggle(pluginDir, enable) {
    const safePlugin = assertSafeSkillName(pluginDir);
    const pluginsRoot = path.join(this.geminiRoot, "config", "plugins");
    const fullPluginDir = path.join(pluginsRoot, safePlugin);
    assertPathInside(fullPluginDir, pluginsRoot);
    if (!fs.existsSync(path.join(fullPluginDir, "plugin.json"))) {
      throw new Error(`Plugin "${safePlugin}" not found under ${pluginsRoot}`);
    }
    if (safePlugin === "skill-dock" && !enable) {
      throw new Error("無法在 Skill Dock 內部關閉自身外掛，請至 Customizations 管理。");
    }
    if (typeof this.pluginRunner === "function") {
      this.pluginRunner(safePlugin, Boolean(enable));
      return;
    }
    const bin = resolveAgyBinary();
    const cmd = enable ? "enable" : "disable";
    try {
      if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
        assertSafeWindowsBatchBinary(bin);
        if (!fs.existsSync(bin)) {
          throw new Error(`Security block: Windows batch binary does not exist at "${bin}".`);
        }
        execFileSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", bin, "plugin", cmd, safePlugin], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 15000,
          windowsHide: true,
        });
      } else {
        execFileSync(bin, ["plugin", cmd, safePlugin], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 15000,
          windowsHide: true,
        });
      }
    } catch (err) {
      const stderr = String(err?.stderr || err?.message || "").trim();
      throw new Error(`執行 agy plugin ${cmd} ${safePlugin} 失敗：${stderr || "未知錯誤"}`);
    }
  }

  /**
   * Real on/off toggle for workspace items, global personal files, and global plugins (bundle via agy CLI).
   * Builtin system skills cannot be toggled off.
   */
  toggleItem({
    workspace = this.activeWorkspace,
    kind,
    scope,
    sourceKind = "",
    itemPath = "",
    dirName = "",
    pluginDir = "",
    toggleId = "",
    enable,
  }) {
    const wantEnable = Boolean(enable);
    if (scope === "builtin" || sourceKind === "builtin") {
      throw new Error("系統內建項目受 Antigravity 保護，無法關閉。");
    }

    // 0. Project-scoped plugin bundle toggle (isolated inside <workspace>/.agents/plugins/ <-> .skill-dock-disabled/)
    if (sourceKind === "workspace-plugin" || String(toggleId).startsWith("ws:plugin:")) {
      const ws = expandUserPath(workspace);
      const safePlugin = assertSafeSkillName(pluginDir || String(toggleId).replace(/^ws:plugin:/, ""));
      const wsPluginsRoot = path.join(ws, ".agents", "plugins");
      const disabledRoot = path.join(ws, ".agents", DISABLED_DIRNAME);
      const manifest = this._readDisabledManifest(disabledRoot, { strict: true });
      const id = `ws:plugin:${safePlugin}`;

      if (!wantEnable) {
        const activeDir = path.join(wsPluginsRoot, safePlugin);
        assertPathInside(activeDir, wsPluginsRoot);
        if (!fs.existsSync(activeDir)) {
          throw new Error(`找不到要停用的專案外掛：${safePlugin}`);
        }
        const storedRel = path.join("plugins", safePlugin);
        const storedAbs = resolveSafeManifestStoredPath(disabledRoot, storedRel);
        safeRemoveManifestBackup(disabledRoot, storedRel);
        this._safeMovePath(activeDir, storedAbs);
        manifest.items[id] = {
          id,
          kind: "plugin",
          name: safePlugin,
          dirName: safePlugin,
          originalRelPath: path.join(".agents", "plugins", safePlugin),
          storedRel,
          disabledAt: new Date().toISOString(),
        };
        this._writeDisabledManifest(disabledRoot, manifest);
        return { ok: true, toggled: "workspace-plugin", pluginDir: safePlugin, enabled: false };
      } else {
        const rec = manifest.items[id];
        if (!rec) {
          throw new Error(`找不到已停用的專案外掛紀錄：${safePlugin}`);
        }
        const storedAbs = resolveSafeManifestStoredPath(disabledRoot, rec.storedRel);
        const activeDir = path.join(wsPluginsRoot, safePlugin);
        assertPathInside(activeDir, wsPluginsRoot);
        if (!fs.existsSync(storedAbs)) {
          delete manifest.items[id];
          this._writeDisabledManifest(disabledRoot, manifest);
          throw new Error(`專案外掛暫存備份不存在：${storedAbs}`);
        }
        if (fs.existsSync(activeDir)) {
          throw new Error(`專案外掛目錄已存在同名外掛：${safePlugin}`);
        }
        this._safeMovePath(storedAbs, activeDir);
        delete manifest.items[id];
        this._writeDisabledManifest(disabledRoot, manifest);
        return { ok: true, toggled: "workspace-plugin", pluginDir: safePlugin, enabled: true };
      }
    }

    // 0b. Global standalone MCP toggle (~/.gemini/config/mcp_config.json <-> disabled-global/mcp_disabled.json)
    if (sourceKind === "global-mcp" || String(toggleId).startsWith("global:mcp:")) {
      const serverName = assertSafeSkillName(dirName || String(toggleId).replace(/^global:mcp:/, ""));
      const globalMcpPath = path.join(this.geminiRoot, "config", "mcp_config.json");
      const globalDoc = this._readJsonForMutation(globalMcpPath, { mcpServers: {} }, "全域 MCP 設定");
      if (!globalDoc.mcpServers || typeof globalDoc.mcpServers !== "object" || Array.isArray(globalDoc.mcpServers)) {
        globalDoc.mcpServers = {};
      }
      const disabledDoc = this._readJsonForMutation(
        this.disabledGlobalMcpPath,
        { mcpServers: {} },
        "全域已停用 MCP 暫存檔"
      );
      if (!disabledDoc.mcpServers || typeof disabledDoc.mcpServers !== "object" || Array.isArray(disabledDoc.mcpServers)) {
        disabledDoc.mcpServers = {};
      }

      if (!wantEnable) {
        if (!Object.prototype.hasOwnProperty.call(globalDoc.mcpServers, serverName)) {
          throw new Error(`找不到要停用的全域 MCP：${serverName}`);
        }
        const cfgCopy = JSON.parse(JSON.stringify(globalDoc.mcpServers[serverName]));
        // Save backup first before removing from live config so secrets/config are never lost on crash
        disabledDoc.mcpServers[serverName] = cfgCopy;
        this._writeJsonAtomic(this.disabledGlobalMcpPath, disabledDoc, { mode: 0o600, dirMode: 0o700 });
        delete globalDoc.mcpServers[serverName];
        this._writeJsonAtomic(globalMcpPath, globalDoc, { mode: 0o600 });
        return { ok: true, toggled: "global-mcp", serverName, enabled: false };
      } else {
        if (!Object.prototype.hasOwnProperty.call(disabledDoc.mcpServers, serverName)) {
          throw new Error(`找不到已停用的全域 MCP 備份：${serverName}`);
        }
        if (Object.prototype.hasOwnProperty.call(globalDoc.mcpServers, serverName)) {
          throw new Error(`全域 mcp_config.json 已存在同名 MCP：${serverName}`);
        }
        const cfgCopy = JSON.parse(JSON.stringify(disabledDoc.mcpServers[serverName]));
        globalDoc.mcpServers[serverName] = cfgCopy;
        this._writeJsonAtomic(globalMcpPath, globalDoc, { mode: 0o600 });
        delete disabledDoc.mcpServers[serverName];
        this._writeJsonAtomic(this.disabledGlobalMcpPath, disabledDoc, { mode: 0o600, dirMode: 0o700 });
        return { ok: true, toggled: "global-mcp", serverName, enabled: true };
      }
    }

    // 1. Global Plugin bundle toggle via official `agy plugin enable/disable`
    if (
      sourceKind === "plugin" ||
      sourceKind === "plugin-rule" ||
      sourceKind === "plugin-agent" ||
      sourceKind === "plugin-mcp" ||
      String(toggleId).startsWith("plugin:")
    ) {
      const targetPlugin = pluginDir || String(toggleId).replace(/^plugin:/, "");
      this._runPluginToggle(targetPlugin, wantEnable);
      const list = new Set(this.settings.recentlyDisabledPlugins || []);
      if (wantEnable) list.delete(targetPlugin);
      else list.add(targetPlugin);
      this.settings.recentlyDisabledPlugins = Array.from(list);
      this._saveSettings();
      return {
        ok: true,
        toggled: "plugin",
        pluginDir: targetPlugin,
        enabled: wantEnable,
      };
    }

    // 2. Workspace item toggle (move to/from <workspace>/.agents/.skill-dock-disabled without losing edits)
    if (scope === "workspace") {
      const ws = expandUserPath(workspace);
      const disabledRoot = path.join(ws, ".agents", DISABLED_DIRNAME);
      const manifest = this._readDisabledManifest(disabledRoot, { strict: true });

      if (!wantEnable) {
        const targetAbs = expandUserPath(itemPath);
        assertPathInside(targetAbs, ws);
        if (!fs.existsSync(targetAbs)) {
          throw new Error(`找不到要停用的專案項目：${targetAbs}`);
        }
        const origRel = path.relative(ws, targetAbs);
        const hash8 = crypto.createHash("sha256").update(origRel).digest("hex").slice(0, 8);
        const base = path.basename(targetAbs);
        const storedRel = path.join(`${kind}s`, `${hash8}-${base}`);
        const storedAbs = resolveSafeManifestStoredPath(disabledRoot, storedRel);
        this._safeMovePath(targetAbs, storedAbs);
        const id = toggleId || `ws:${kind}:${origRel}`;
        manifest.items[id] = {
          id,
          kind,
          name: dirName || base,
          dirName: dirName || base,
          originalRelPath: origRel,
          storedRel,
          disabledAt: new Date().toISOString(),
        };
        this._writeDisabledManifest(disabledRoot, manifest);
        return { ok: true, toggled: "workspace", id, enabled: false };
      } else {
        const rec = manifest.items[toggleId];
        if (!rec) {
          throw new Error(`找不到已停用的專案項目紀錄：${toggleId}`);
        }
        const storedAbs = resolveSafeManifestStoredPath(disabledRoot, rec.storedRel);
        const origAbs = path.join(ws, rec.originalRelPath);
        assertPathInside(origAbs, ws);
        if (!fs.existsSync(storedAbs)) {
          delete manifest.items[toggleId];
          this._writeDisabledManifest(disabledRoot, manifest);
          throw new Error(`已停用備份不存在：${storedAbs}`);
        }
        if (fs.existsSync(origAbs)) {
          throw new Error(`原位置已存在同名項目，無法自動啟用：${rec.originalRelPath}`);
        }
        this._safeMovePath(storedAbs, origAbs);
        delete manifest.items[toggleId];
        this._writeDisabledManifest(disabledRoot, manifest);
        return { ok: true, toggled: "workspace", id: toggleId, enabled: true };
      }
    }

    // 3. Global personal file/skill toggle (move to/from <dataDir>/disabled-global safely)
    if (scope === "global") {
      const disabledRoot = this.disabledGlobalDir;
      const manifest = this._readDisabledManifest(disabledRoot, { strict: true });

      if (!wantEnable) {
        const targetAbs = expandUserPath(itemPath);
        this._assertAllowedGlobalPersonalPath(targetAbs);
        if (!fs.existsSync(targetAbs)) {
          throw new Error(`找不到要停用的全域項目：${targetAbs}`);
        }
        const hash8 = crypto.createHash("sha256").update(targetAbs).digest("hex").slice(0, 8);
        const base = path.basename(targetAbs);
        const storedRel = path.join(`${kind}s`, `${hash8}-${base}`);
        const storedAbs = resolveSafeManifestStoredPath(disabledRoot, storedRel);
        this._safeMovePath(targetAbs, storedAbs);
        const id = toggleId || `global:${kind}:${hash8}`;
        const home = os.homedir();
        manifest.items[id] = {
          id,
          kind,
          sourceKind,
          displayName: targetAbs.startsWith(home) ? "~" + targetAbs.slice(home.length) : targetAbs,
          originalPath: targetAbs,
          storedRel,
          disabledAt: new Date().toISOString(),
        };
        this._writeDisabledManifest(disabledRoot, manifest);
        return { ok: true, toggled: "global", id, enabled: false };
      } else {
        const rec = manifest.items[toggleId];
        if (!rec) {
          throw new Error(`找不到已停用的全域項目紀錄：${toggleId}`);
        }
        const storedAbs = resolveSafeManifestStoredPath(disabledRoot, rec.storedRel);
        const origAbs = rec.originalPath;
        this._assertAllowedGlobalPersonalPath(origAbs);
        if (!fs.existsSync(storedAbs)) {
          delete manifest.items[toggleId];
          this._writeDisabledManifest(disabledRoot, manifest);
          throw new Error(`已停用備份不存在：${storedAbs}`);
        }
        if (fs.existsSync(origAbs)) {
          throw new Error(`原全域路徑已存在同名檔案，無法自動啟用：${origAbs}`);
        }
        this._safeMovePath(storedAbs, origAbs);
        delete manifest.items[toggleId];
        this._writeDisabledManifest(disabledRoot, manifest);
        return { ok: true, toggled: "global", id: toggleId, enabled: true };
      }
    }

    throw new Error(`不支援切換此來源的開關：${scope}/${sourceKind}`);
  }

  _readBaselines() {
    try {
      if (fs.existsSync(this.baselinesPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.baselinesPath, "utf8"));
        if (parsed && typeof parsed.workspaces === "object") return parsed;
      }
    } catch {
      // ignore corrupted baselines
    }
    return { version: 1, workspaces: {} };
  }

  _writeBaselines(data) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.baselinesPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, this.baselinesPath);
  }

  _safeFlatAssetFileName(relPath) {
    const norm = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
    const base = path.basename(norm);
    const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_");
    if (!cleaned || cleaned === "." || cleaned === "..") {
      throw new Error(`Invalid asset filename: ${relPath}`);
    }
    return cleaned;
  }

  /**
   * Collect all modified/unsynced workspace Skills, Rules, and Agents vs master library (or session baseline).
   * Global items are intentionally excluded because edits to global items persist directly to their global originals.
   */
  getWorkspacePendingChanges({ workspace = this.activeWorkspace } = {}) {
    const ws = expandUserPath(workspace);
    const activeSkills = this.scanWorkspaceSkills(ws).filter((s) => s.enabled !== false);
    const activeRules = this.scanWorkspaceRules(ws).filter((r) => r.enabled !== false && r.kind === "rule");
    const activeAgents = this.scanWorkspaceAgents(ws).filter((a) => a.enabled !== false);

    const items = [];
    const baselines = this._readBaselines();
    if (!baselines.workspaces[ws]) baselines.workspaces[ws] = {};
    const wsBase = baselines.workspaces[ws];
    let baselinesDirty = false;

    // 1. Workspace Skills with differences against library or local-only
    for (const sk of activeSkills) {
      if (sk.syncStatus !== "modified" && sk.syncStatus !== "local-only" && sk.syncStatus !== "source-missing") {
        continue;
      }
      const diff = this.diffWorkspaceSkill({ workspace: ws, skillName: sk.dirName });
      if (!diff.hasDifferences) continue;
      const hashInput = diff.changes.map((c) => `${c.file}:${c.status}:${c.workspaceSize}:${c.patch.length}`).join("|");
      items.push({
        id: `skill:${sk.dirName}`,
        kind: "skill",
        name: sk.dirName,
        displayName: sk.name,
        status: sk.syncStatus,
        workspacePath: sk.path,
        libraryPath: diff.libraryPath,
        hasLibraryOriginal: Boolean(diff.libraryPath && fs.existsSync(diff.libraryPath)),
        changesCount: diff.changesCount,
        changes: diff.changes,
        contentHash: crypto.createHash("sha256").update(hashInput).digest("hex").slice(0, 16),
      });
    }

    // Helper for workspace single-file Rules & Agents
    const inspectSingleFileAsset = (kind, assetName, absPath, libDir) => {
      if (!fs.existsSync(absPath)) return;
      const currentText = fs.readFileSync(absPath, "utf8");
      const currentHash = crypto.createHash("sha256").update(currentText).digest("hex");
      const flatName = this._safeFlatAssetFileName(assetName);
      const libFile = path.join(libDir, flatName);
      const hasLib = fs.existsSync(libFile);
      const baseKey = `${kind}:${assetName}`;

      if (hasLib) {
        const libText = fs.readFileSync(libFile, "utf8");
        const libHash = crypto.createHash("sha256").update(libText).digest("hex");
        if (currentHash !== libHash) {
          const patch = buildUnifiedDiff(libText, currentText, `library/${flatName}`, `workspace/${assetName}`);
          items.push({
            id: baseKey,
            kind,
            name: assetName,
            displayName: assetName,
            status: "modified",
            workspacePath: absPath,
            libraryPath: libFile,
            hasLibraryOriginal: true,
            changesCount: 1,
            changes: [
              {
                file: assetName,
                status: "modified",
                workspaceSize: Buffer.byteLength(currentText, "utf8"),
                librarySize: Buffer.byteLength(libText, "utf8"),
                patch: patch.slice(0, 12000),
              },
            ],
            contentHash: currentHash.slice(0, 16),
          });
        }
        return;
      }

      // Not in master library yet: compare against first-seen baseline snapshot in this dataDir
      const prev = wsBase[baseKey];
      if (!prev) {
        wsBase[baseKey] = {
          hash: currentHash,
          content: currentText.length <= 200000 ? currentText : currentText.slice(0, 200000),
          recordedAt: new Date().toISOString(),
        };
        baselinesDirty = true;
        return;
      }
      if (prev.hash !== currentHash) {
        const origText = prev.content ?? "";
        const patch = buildUnifiedDiff(origText, currentText, `original/${assetName}`, `workspace/${assetName}`);
        items.push({
          id: baseKey,
          kind,
          name: assetName,
          displayName: assetName,
          status: "modified-local",
          workspacePath: absPath,
          libraryPath: libFile,
          hasLibraryOriginal: false,
          changesCount: 1,
          changes: [
            {
              file: assetName,
              status: "modified",
              workspaceSize: Buffer.byteLength(currentText, "utf8"),
              librarySize: Buffer.byteLength(origText, "utf8"),
              patch: patch.slice(0, 12000),
            },
          ],
          contentHash: currentHash.slice(0, 16),
        });
      }
    };

    for (const r of activeRules) {
      inspectSingleFileAsset("rule", r.name, r.path, this.libraryRulesDir);
    }
    for (const a of activeAgents) {
      inspectSingleFileAsset("agent", a.relPath || a.fileName, a.path, this.libraryAgentsDir);
    }

    if (baselinesDirty) {
      this._writeBaselines(baselines);
    }

    const fingerprint = items.length
      ? crypto
          .createHash("sha256")
          .update(items.map((x) => `${x.id}:${x.contentHash}`).sort().join("|"))
          .digest("hex")
          .slice(0, 16)
      : "";
    const dismissedFp = this.settings.dismissedChangeFingerprints?.[ws] || "";

    return {
      workspace: ws,
      count: items.length,
      fingerprint,
      dismissed: Boolean(fingerprint && dismissedFp === fingerprint),
      items,
    };
  }

  /**
   * Apply user decisions from the change review modal across Skills, Rules, and Agents.
   * action: "overwrite_library" | "overwrite_and_remove" | "revert_to_original" | "keep_project"
   */
  applyPendingChangeDecisions({ workspace = this.activeWorkspace, decisions = [], dismissFingerprint = "" } = {}) {
    const ws = expandUserPath(workspace);
    const baselines = this._readBaselines();
    if (!baselines.workspaces[ws]) baselines.workspaces[ws] = {};
    const wsBase = baselines.workspaces[ws];
    let baselinesDirty = false;
    const results = [];

    for (const d of decisions || []) {
      const kind = d.kind || "skill";
      const name = String(d.name || d.skillName || "").trim();
      const action = d.action;
      if (!name || !action) continue;

      if (kind === "skill") {
        if (action === "overwrite_library") {
          const r = this.syncSkillToLibrary({ workspace: ws, skillName: name, removeFromWorkspace: false });
          results.push({ kind, name, action, ...r });
        } else if (action === "overwrite_and_remove") {
          const r = this.syncSkillToLibrary({ workspace: ws, skillName: name, removeFromWorkspace: true });
          results.push({ kind, name, action, ...r });
        } else if (action === "revert_to_original") {
          const activeList = this.scanWorkspaceSkills(ws).filter((s) => s.enabled !== false);
          const sk = activeList.find((s) => s.dirName === name);
          if (!sk || !sk.librarySource?.path || !fs.existsSync(sk.librarySource.path)) {
            throw new Error(`找不到總庫原始檔，無法還原 Skill：${name}`);
          }
          this._deleteWorkspaceSkillVerified(ws, sk);
          const r = this.enableSkillInWorkspace({
            workspace: ws,
            skillName: name,
            libraryId: sk.librarySource.libraryId || "",
          });
          results.push({ kind, name, action, ...r });
        } else if (action === "keep_project") {
          results.push({ kind, name, action, ok: true });
        }
      } else if (kind === "rule" || kind === "agent") {
        const wsFile = path.resolve(ws, name);
        assertPathInside(wsFile, ws);
        const libDir = kind === "rule" ? this.libraryRulesDir : this.libraryAgentsDir;
        const flatName = this._safeFlatAssetFileName(name);
        const libFile = path.join(libDir, flatName);
        const baseKey = `${kind}:${name}`;

        if (action === "overwrite_library" || action === "overwrite_and_remove") {
          if (!fs.existsSync(wsFile)) throw new Error(`找不到專案檔案：${wsFile}`);
          fs.mkdirSync(libDir, { recursive: true });
          assertPathInside(libFile, libDir);
          const content = fs.readFileSync(wsFile, "utf8");
          const tmp = `${libFile}.tmp-${process.pid}-${Date.now()}`;
          fs.writeFileSync(tmp, content, "utf8");
          fs.renameSync(tmp, libFile);
          wsBase[baseKey] = {
            hash: crypto.createHash("sha256").update(content).digest("hex"),
            content: content.length <= 200000 ? content : content.slice(0, 200000),
            recordedAt: new Date().toISOString(),
          };
          baselinesDirty = true;
          let removed = false;
          if (action === "overwrite_and_remove") {
            fs.unlinkSync(wsFile);
            removed = true;
          }
          results.push({ kind, name, action, ok: true, syncedTo: libFile, removedFromWorkspace: removed });
        } else if (action === "revert_to_original") {
          let origContent = null;
          if (fs.existsSync(libFile)) {
            origContent = fs.readFileSync(libFile, "utf8");
          } else if (wsBase[baseKey]?.content !== undefined) {
            origContent = wsBase[baseKey].content;
          }
          if (origContent === null) {
            throw new Error(`找不到原始版本，無法還原：${name}`);
          }
          const tmp = `${wsFile}.tmp-${process.pid}-${Date.now()}`;
          fs.writeFileSync(tmp, origContent, "utf8");
          fs.renameSync(tmp, wsFile);
          results.push({ kind, name, action, ok: true, reverted: true });
        } else if (action === "keep_project") {
          if (fs.existsSync(wsFile) && !fs.existsSync(libFile)) {
            const content = fs.readFileSync(wsFile, "utf8");
            wsBase[baseKey] = {
              hash: crypto.createHash("sha256").update(content).digest("hex"),
              content: content.length <= 200000 ? content : content.slice(0, 200000),
              recordedAt: new Date().toISOString(),
            };
            baselinesDirty = true;
          }
          results.push({ kind, name, action, ok: true });
        }
      }
    }

    if (baselinesDirty) {
      this._writeBaselines(baselines);
    }

    if (dismissFingerprint) {
      if (!this.settings.dismissedChangeFingerprints) this.settings.dismissedChangeFingerprints = {};
      this.settings.dismissedChangeFingerprints[ws] = dismissFingerprint;
      this._saveSettings();
    }

    return { ok: true, workspace: ws, processed: results.length, results };
  }

  _inspectPluginDirectory(pDir, dirName, { enabled = true, scope = "workspace", ws = "" } = {}) {
    const pjPath = path.join(pDir, "plugin.json");
    if (!fs.existsSync(pjPath)) return null;
    let pMeta = {};
    try {
      pMeta = JSON.parse(fs.readFileSync(pjPath, "utf8"));
    } catch {
      pMeta = {};
    }
    const displayName = String(pMeta.displayName || pMeta.name || dirName);
    const description = sanitizeMetadata(pMeta.description || "", 180);

    // Check MCP servers declared by plugin
    let mcpServers = [];
    let mcpConfigPath = "";
    let mcpServersObj = {};
    for (const mf of ["mcp_config.json", ".mcp.json", "mcp.json"]) {
      const mp = path.join(pDir, mf);
      if (fs.existsSync(mp)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(mp, "utf8"));
          const keys = Object.keys(parsed?.mcpServers || {});
          if (keys.length) {
            mcpServers = keys;
            mcpConfigPath = mp;
            mcpServersObj = parsed.mcpServers;
            break;
          }
        } catch {
          // ignore malformed mcp json
        }
      }
    }

    const skills = [];
    const rules = [];
    const agents = [];
    const mcps = [];
    const isManagedMcpPlugin = dirName.startsWith(MCP_MANAGED_PREFIX);
    for (const [srvName, srvCfg] of Object.entries(mcpServersObj).sort(([a], [b]) => a.localeCompare(b))) {
      const summary = summarizeMcpServerConfig(srvName, srvCfg, {
        schemaDirCandidates: [
          path.join(this.mcpSchemaRoot, `${dirName}_${srvName}`),
          path.join(this.mcpSchemaRoot, srvName),
        ],
      });
      mcps.push({
        ...summary,
        serverName: srvName,
        path: mcpConfigPath,
        scope,
        enabled,
        canToggle: true,
        canMoveToLibrary: false,
        isManagedMcp: isManagedMcpPlugin,
        sourceKind: "workspace-plugin",
        sourceLabel: isManagedMcpPlugin ? "專案 MCP" : `專案外掛: ${displayName}`,
        pluginDir: dirName,
        pluginDisplayName: displayName,
        toggleId: `ws:plugin:${dirName}`,
      });
    }

    const psDir = path.join(pDir, "skills");
    if (fs.existsSync(psDir)) {
      try {
        for (const ent of fs.readdirSync(psDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (ent.name.startsWith(".")) continue;
          const full = path.join(psDir, ent.name);
          const skillMd = path.join(full, "SKILL.md");
          if (!fs.existsSync(skillMd)) continue;
          const info = parseSkillFrontmatter(skillMd);
          if (!info) continue;
          const tags = inferSkillTags({ name: info.name, dirName: ent.name, description: info.description });
          skills.push({
            dirName: ent.name,
            name: info.name,
            description: info.description,
            shortDescription: info.shortDescription,
            manualOnly: info.manualOnly,
            companions: info.companions,
            tokensEst: info.frontmatterTokensEst,
            relBase: ws ? path.relative(ws, psDir) : `.agents/plugins/${dirName}/skills`,
            path: full,
            skillMdPath: skillMd,
            isSymlink: false,
            managedByDock: true,
            fileCount: 1,
            syncStatus: "synced",
            changedFileCount: 0,
            librarySource: null,
            autoTags: tags,
            tags,
            hasCustomTags: false,
            scope,
            enabled,
            canToggle: true,
            sourceKind: "workspace-plugin",
            sourceLabel: `專案外掛: ${displayName}`,
            pluginDir: dirName,
            toggleId: `ws:plugin:${dirName}`,
          });
        }
      } catch {
        // ignore
      }
    }

    const prDir = path.join(pDir, "rules");
    if (fs.existsSync(prDir)) {
      try {
        for (const rf of fs.readdirSync(prDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (!rf.isFile() || (!rf.name.endsWith(".md") && !rf.name.endsWith(".mdc"))) continue;
          const fp = path.join(prDir, rf.name);
          const st = fs.statSync(fp);
          const text = fs.readFileSync(fp, "utf8");
          const firstHeading = (text.match(/^#\s+(.+)$/m)?.[1] || "").trim();
          rules.push({
            name: `${dirName}/rules/${rf.name}`,
            kind: "rule",
            path: fp,
            bytes: st.size,
            tokensEst: estimateTokens(text),
            over24KbCap: st.size > 24000,
            summary: sanitizeMetadata(firstHeading || text.slice(0, 140), 120),
            scope,
            enabled,
            canToggle: true,
            sourceKind: "workspace-plugin",
            sourceLabel: `專案外掛: ${displayName}`,
            pluginDir: dirName,
            toggleId: `ws:plugin:${dirName}`,
          });
        }
      } catch {
        // ignore
      }
    }

    const paDir = path.join(pDir, "agents");
    if (fs.existsSync(paDir)) {
      try {
        for (const af of fs.readdirSync(paDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (!af.isFile() || !af.name.endsWith(".md")) continue;
          const fp = path.join(paDir, af.name);
          const st = fs.statSync(fp);
          const text = fs.readFileSync(fp, "utf8");
          const fmMatch = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
          const nm = fmMatch?.[1]?.match(/^name:\s*(.+)$/m);
          const name = nm ? nm[1].trim().replace(/^["']|["']$/g, "") : path.basename(af.name, ".md");
          agents.push({
            name,
            fileName: af.name,
            relPath: ws ? path.relative(ws, fp) : `.agents/plugins/${dirName}/agents/${af.name}`,
            path: fp,
            model: "",
            description: "",
            shortDescription: sanitizeMetadata(text.slice(0, 140), 150),
            bytes: st.size,
            tokensEst: estimateTokens(text),
            scope,
            enabled,
            canToggle: true,
            sourceKind: "workspace-plugin",
            sourceLabel: `專案外掛: ${displayName}`,
            pluginDir: dirName,
            toggleId: `ws:plugin:${dirName}`,
          });
        }
      } catch {
        // ignore
      }
    }

    const totalItems = Math.max(1, skills.length + rules.length + agents.length + mcps.length);
    for (const s of skills) s.pluginItemCount = totalItems;
    for (const r of rules) r.pluginItemCount = totalItems;
    for (const a of agents) a.pluginItemCount = totalItems;
    for (const m of mcps) m.pluginItemCount = totalItems;

    const tokensEst =
      skills.reduce((acc, s) => acc + s.tokensEst, 0) +
      rules.reduce((acc, r) => acc + r.tokensEst, 0) +
      agents.reduce((acc, a) => acc + a.tokensEst, 0) +
      mcps.reduce((acc, m) => acc + m.tokensEst, 0);

    return {
      dirName,
      name: String(pMeta.name || dirName),
      displayName,
      description,
      path: pDir,
      enabled,
      skillsCount: skills.length,
      rulesCount: rules.length,
      agentsCount: agents.length,
      mcpsCount: mcps.length,
      totalItems,
      hasMcp: mcpServers.length > 0,
      isManagedMcp: isManagedMcpPlugin,
      mcpServers,
      skillsPreview: skills.slice(0, 5).map((s) => s.name),
      tokensEst,
      skills,
      rules,
      agents,
      mcps,
    };
  }

  scanPluginLibrary() {
    const out = [];
    if (!fs.existsSync(this.pluginLibraryDir)) return out;
    try {
      for (const ent of fs.readdirSync(this.pluginLibraryDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
        const pDir = path.join(this.pluginLibraryDir, ent.name);
        const item = this._inspectPluginDirectory(pDir, ent.name, { enabled: true, scope: "library" });
        if (item) {
          out.push({
            dirName: item.dirName,
            name: item.name,
            displayName: item.displayName,
            description: item.description,
            path: item.path,
            skillsCount: item.skillsCount,
            rulesCount: item.rulesCount,
            agentsCount: item.agentsCount,
            totalItems: item.totalItems,
            hasMcp: item.hasMcp,
            mcpServers: item.mcpServers,
            skillsPreview: item.skillsPreview,
            tokensEst: item.tokensEst,
          });
        }
      }
    } catch {
      // ignore
    }
    return out;
  }

  scanWorkspacePlugins(workspace = this.activeWorkspace) {
    const ws = expandUserPath(workspace);
    const results = [];
    const seen = new Set();

    const wsPluginsDir = path.join(ws, ".agents", "plugins");
    if (fs.existsSync(wsPluginsDir)) {
      try {
        for (const ent of fs.readdirSync(wsPluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
          const pDir = path.join(wsPluginsDir, ent.name);
          const item = this._inspectPluginDirectory(pDir, ent.name, { enabled: true, scope: "workspace", ws });
          if (item) {
            seen.add(ent.name);
            results.push(item);
          }
        }
      } catch {
        // ignore
      }
    }

    // Also include project plugins temporarily disabled via switch
    const wsDisabledRoot = path.join(ws, ".agents", DISABLED_DIRNAME);
    const manifest = this._readDisabledManifest(wsDisabledRoot);
    for (const rec of Object.values(manifest.items || {})) {
      if (rec?.kind !== "plugin" || !rec.dirName || seen.has(rec.dirName)) continue;
      let storedAbs;
      try {
        storedAbs = resolveSafeManifestStoredPath(wsDisabledRoot, rec.storedRel, { requireExists: true });
      } catch {
        continue;
      }
      if (!storedAbs) continue;
      const item = this._inspectPluginDirectory(storedAbs, rec.dirName, { enabled: false, scope: "workspace", ws });
      if (item) results.push(item);
    }

    return results;
  }

  /**
   * Copy a plugin bundle from ~/.skill-dock/plugin-library/<pluginDir> into <workspace>/.agents/plugins/<pluginDir>.
   * Isolated strictly to this workspace; dynamically binds WORKSPACE_ROOT if declared in mcp_config.json.
   */
  mountPluginInWorkspace({ workspace = this.activeWorkspace, pluginDir }) {
    const ws = expandUserPath(workspace);
    const safeName = assertSafeSkillName(pluginDir);
    const srcDir = path.join(this.pluginLibraryDir, safeName);
    if (!fs.existsSync(path.join(srcDir, "plugin.json"))) {
      throw new Error(`外掛總庫中找不到外掛：${safeName}`);
    }
    assertDirectChildOfRoot(srcDir, this.pluginLibraryDir);

    const destRoot = path.join(ws, ".agents", "plugins");
    fs.mkdirSync(destRoot, { recursive: true });
    const destDir = path.join(destRoot, safeName);
    assertPathInside(destDir, destRoot);

    if (fs.existsSync(destDir)) {
      throw new Error(`此專案已掛載外掛「${safeName}」。`);
    }

    // Clear stale disabled backup with same name if present
    const wsDisabledRoot = path.join(ws, ".agents", DISABLED_DIRNAME);
    const manifest = this._readDisabledManifest(wsDisabledRoot, { strict: true });
    const disId = `ws:plugin:${safeName}`;
    if (manifest.items[disId]) {
      safeRemoveManifestBackup(wsDisabledRoot, manifest.items[disId].storedRel);
      delete manifest.items[disId];
      this._writeDisabledManifest(wsDisabledRoot, manifest);
    }

    fs.cpSync(srcDir, destDir, {
      recursive: true,
      dereference: true,
      filter: (s) => !IGNORED_NAMES.has(path.basename(s)),
    });

    // Dynamically bind WORKSPACE_ROOT to current workspace (fixes hardcoded paths like code-graph-nexus)
    const mcpPath = path.join(destDir, "mcp_config.json");
    if (fs.existsSync(mcpPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(mcpPath, "utf8"));
        let mutated = false;
        for (const srv of Object.values(parsed?.mcpServers || {})) {
          if (srv && typeof srv.env === "object" && "WORKSPACE_ROOT" in srv.env) {
            srv.env.WORKSPACE_ROOT = ws;
            mutated = true;
          }
        }
        if (mutated) {
          this._writeJsonAtomic(mcpPath, parsed, { mode: 0o600 });
        } else if (process.platform !== "win32") {
          try {
            fs.chmodSync(mcpPath, 0o600);
          } catch {}
        }
      } catch {
        // leave mcp_config untouched if non-standard JSON
      }
    }

    return { ok: true, mounted: true, pluginDir: safeName, workspacePath: destDir };
  }

  /**
   * Remove a mounted (or temporarily disabled) project-scoped plugin from <workspace>/.agents/plugins/<pluginDir>.
   */
  unmountPluginFromWorkspace({ workspace = this.activeWorkspace, pluginDir }) {
    const ws = expandUserPath(workspace);
    const safeName = assertSafeSkillName(pluginDir);
    const destRoot = path.join(ws, ".agents", "plugins");
    const destDir = path.join(destRoot, safeName);

    let removed = false;
    if (fs.existsSync(destDir)) {
      assertPathInside(destDir, destRoot);
      if (!fs.existsSync(path.join(destDir, "plugin.json"))) {
        throw new Error(`Refusing to remove "${destDir}": missing plugin.json`);
      }
      fs.rmSync(destDir, { recursive: true, force: true });
      removed = true;
    }

    // Also remove from disabled stash if user unmounts a disabled project plugin
    const wsDisabledRoot = path.join(ws, ".agents", DISABLED_DIRNAME);
    const manifest = this._readDisabledManifest(wsDisabledRoot, { strict: true });
    const disId = `ws:plugin:${safeName}`;
    if (manifest.items[disId]) {
      safeRemoveManifestBackup(wsDisabledRoot, manifest.items[disId].storedRel);
      delete manifest.items[disId];
      this._writeDisabledManifest(wsDisabledRoot, manifest);
      removed = true;
    }

    return { ok: true, removed, pluginDir: safeName };
  }

  /**
   * Scan all local MCP catalog sources and return strictly sanitized summaries:
   *  1. Skill Dock MCP Library (~/.skill-dock/mcp-library/mcp_library.json)
   *  2. Global standalone MCPs (~/.gemini/config/mcp_config.json + disabled stash)
   *  3. All installed native global plugins' MCPs (~/.gemini/config/plugins/*, including disabled plugins!)
   */
  scanMcpLibrary(wsPlugins = null) {
    const plugins = Array.isArray(wsPlugins) ? wsPlugins : this.scanWorkspacePlugins(this.activeWorkspace);
    const out = [];
    const GENERIC_MCP_NAMES = /^(mcp|server|default|index)$/i;

    const findWorkspaceMount = (srvName, managedDir, sourcePluginDir = "") => {
      const disambiguatedDir = toDisambiguatedMcpPluginDir(srvName, sourcePluginDir);
      const managedMatch = plugins.find(
        (p) =>
          (p.dirName === managedDir ||
            p.dirName === disambiguatedDir ||
            (p.dirName.startsWith(MCP_MANAGED_PREFIX) &&
              (!GENERIC_MCP_NAMES.test(srvName) ||
                (sourcePluginDir && p.dirName.toLowerCase().includes(sourcePluginDir.toLowerCase()))))) &&
          (p.mcpServers || []).includes(srvName)
      );
      if (managedMatch) return { match: managedMatch, isManaged: true };

      const isGeneric = GENERIC_MCP_NAMES.test(srvName);
      const otherMatch =
        plugins.find((p) => {
          if (!(p.mcpServers || []).includes(srvName)) return false;
          if (!isGeneric) return true;
          // For generic names like "mcp" (e.g. wordpress), require plugin dir name hint to avoid cross-plugin collision
          return sourcePluginDir ? p.dirName.toLowerCase().includes(sourcePluginDir.toLowerCase()) : false;
        }) || null;
      return { match: otherMatch, isManaged: false };
    };

    const pushCatalogEntry = ({
      srvName,
      srvCfg,
      sourceType,
      sourceLabel,
      sourcePluginDir = "",
      sourcePluginName = "",
      globalEnabled = null,
      configPath = "",
      schemaDirCandidates = [],
    }) => {
      let managedDir = "";
      try {
        managedDir = toManagedMcpPluginDir(srvName, sourcePluginDir);
      } catch {
        return;
      }
      const { match, isManaged } = findWorkspaceMount(srvName, managedDir, sourcePluginDir);
      const summary = summarizeMcpServerConfig(srvName, srvCfg, {
        schemaDirCandidates: [
          ...schemaDirCandidates,
          path.join(this.mcpSchemaRoot, `${managedDir}_${srvName}`),
          path.join(this.mcpSchemaRoot, srvName),
        ],
      });
      const displayName =
        sourceType === "global-plugin" && GENERIC_MCP_NAMES.test(srvName) && sourcePluginName
          ? `${sourcePluginName} (${srvName})`
          : summary.name;
      out.push({
        ...summary,
        displayName,
        serverName: srvName,
        catalogId: `${sourceType}:${sourcePluginDir ? `${sourcePluginDir}:` : ""}${srvName}`,
        sourceType,
        sourceLabel,
        sourcePluginDir,
        sourcePluginName,
        globalEnabled,
        managedPluginDir: managedDir,
        configPath,
        libraryPath: this.mcpLibraryPath,
        canDeleteFromLibrary: sourceType === "library",
        canMoveToLibrary: sourceType === "global-mcp",
        isMountedInWorkspace: Boolean(match),
        isEnabledInWorkspace: Boolean(match && match.enabled !== false),
        mountedPluginDir: match ? match.dirName : "",
        isManagedMount: isManaged,
      });
    };

    // 1. Skill Dock MCP Library (~/.skill-dock/mcp-library/mcp_library.json)
    const libDoc = this._readJsonObject(this.mcpLibraryPath, { mcpServers: {} });
    const libServers =
      libDoc?.mcpServers && typeof libDoc.mcpServers === "object" && !Array.isArray(libDoc.mcpServers)
        ? libDoc.mcpServers
        : {};
    for (const [srvName, srvCfg] of Object.entries(libServers).sort(([a], [b]) => a.localeCompare(b))) {
      pushCatalogEntry({
        srvName,
        srvCfg,
        sourceType: "library",
        sourceLabel: "MCP 總庫",
        configPath: this.mcpLibraryPath,
      });
    }

    // 2. Native global standalone MCPs (~/.gemini/config/mcp_config.json + disabled stash)
    const cfgDir = path.join(this.geminiRoot, "config");
    const globalMcpPath = path.join(cfgDir, "mcp_config.json");
    const seenGlobalStandalone = new Set();
    if (fs.existsSync(globalMcpPath)) {
      const gDoc = this._readJsonObject(globalMcpPath, { mcpServers: {} });
      const gServers =
        gDoc?.mcpServers && typeof gDoc.mcpServers === "object" && !Array.isArray(gDoc.mcpServers)
          ? gDoc.mcpServers
          : {};
      for (const [srvName, srvCfg] of Object.entries(gServers).sort(([a], [b]) => a.localeCompare(b))) {
        seenGlobalStandalone.add(srvName);
        pushCatalogEntry({
          srvName,
          srvCfg,
          sourceType: "global-mcp",
          sourceLabel: "全域 mcp_config",
          globalEnabled: true,
          configPath: globalMcpPath,
        });
      }
    }
    if (fs.existsSync(this.disabledGlobalMcpPath)) {
      const dDoc = this._readJsonObject(this.disabledGlobalMcpPath, { mcpServers: {} });
      const dServers =
        dDoc?.mcpServers && typeof dDoc.mcpServers === "object" && !Array.isArray(dDoc.mcpServers)
          ? dDoc.mcpServers
          : {};
      for (const [srvName, srvCfg] of Object.entries(dServers).sort(([a], [b]) => a.localeCompare(b))) {
        if (seenGlobalStandalone.has(srvName)) continue;
        pushCatalogEntry({
          srvName,
          srvCfg,
          sourceType: "global-mcp",
          sourceLabel: "全域 mcp_config",
          globalEnabled: false,
          configPath: this.disabledGlobalMcpPath,
        });
      }
    }

    // 3. All installed native global plugins' MCPs (~/.gemini/config/plugins/*, including disabled plugins!)
    let plugOverrides = {};
    const cfgJsonPath = path.join(cfgDir, "config.json");
    if (fs.existsSync(cfgJsonPath)) {
      const cfgJson = this._readJsonObject(cfgJsonPath, {});
      if (cfgJson?.plugins && typeof cfgJson.plugins === "object") plugOverrides = cfgJson.plugins;
    }
    const pluginsDir = path.join(cfgDir, "plugins");
    if (fs.existsSync(pluginsDir)) {
      try {
        const ents = fs
          .readdirSync(pluginsDir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "skill-dock")
          .sort((a, b) => a.name.localeCompare(b.name));
        for (const ent of ents) {
          const pDir = path.join(pluginsDir, ent.name);
          const pjPath = path.join(pDir, "plugin.json");
          if (!fs.existsSync(pjPath)) continue;
          const pMeta = this._readJsonObject(pjPath, {});
          const pLabel = String(pMeta.displayName || pMeta.name || ent.name);
          const ov = plugOverrides[ent.name] || plugOverrides[pMeta.name];
          const isEnabled =
            ov && typeof ov === "object" && typeof ov.enabled === "boolean"
              ? ov.enabled
              : !Boolean(pMeta.disabled);

          let mcpPath = "";
          let mcpServersObj = null;
          for (const mf of ["mcp_config.json", ".mcp.json", "mcp.json"]) {
            const mp = path.join(pDir, mf);
            if (!fs.existsSync(mp)) continue;
            const parsed = this._readJsonObject(mp, null);
            if (parsed?.mcpServers && typeof parsed.mcpServers === "object" && Object.keys(parsed.mcpServers).length) {
              mcpPath = mp;
              mcpServersObj = parsed.mcpServers;
              break;
            }
          }
          if (!mcpServersObj) continue;

          for (const [srvName, srvCfg] of Object.entries(mcpServersObj).sort(([a], [b]) => a.localeCompare(b))) {
            pushCatalogEntry({
              srvName,
              srvCfg,
              sourceType: "global-plugin",
              sourceLabel: `外掛: ${pLabel}`,
              sourcePluginDir: ent.name,
              sourcePluginName: pLabel,
              globalEnabled: isEnabled,
              configPath: mcpPath,
              schemaDirCandidates: [
                path.join(this.mcpSchemaRoot, `${ent.name}_${srvName}`),
                path.join(this.mcpSchemaRoot, ent.name),
              ],
            });
          }
        }
      } catch {
        // ignore unreadable plugins directory
      }
    }

    const srcOrder = { library: 0, "global-mcp": 1, "global-plugin": 2 };
    out.sort(
      (a, b) =>
        (srcOrder[a.sourceType] ?? 9) - (srcOrder[b.sourceType] ?? 9) ||
        a.displayName.localeCompare(b.displayName)
    );
    return out;
  }

  _resolveMcpSourceConfig({ serverName, sourceType = "", sourcePluginDir = "" }) {
    const safeName = assertSafeSkillName(serverName);
    const cfgDir = path.join(this.geminiRoot, "config");

    const fromLibrary = () => {
      const doc = this._readJsonObject(this.mcpLibraryPath, { mcpServers: {} });
      const raw = doc?.mcpServers?.[safeName];
      if (raw && typeof raw === "object") {
        return { rawCfg: raw, resolvedSourceType: "library", origPluginDir: "", sourcePluginDir: "", sourceLabel: "MCP 總庫" };
      }
      return null;
    };

    const fromGlobalMcp = () => {
      const globalMcpPath = path.join(cfgDir, "mcp_config.json");
      const gDoc = this._readJsonObject(globalMcpPath, { mcpServers: {} });
      if (gDoc?.mcpServers && Object.prototype.hasOwnProperty.call(gDoc.mcpServers, safeName)) {
        return {
          rawCfg: gDoc.mcpServers[safeName],
          resolvedSourceType: "global-mcp",
          origPluginDir: "",
          sourcePluginDir: "",
          sourceLabel: "全域 mcp_config",
        };
      }
      const dDoc = this._readJsonObject(this.disabledGlobalMcpPath, { mcpServers: {} });
      if (dDoc?.mcpServers && Object.prototype.hasOwnProperty.call(dDoc.mcpServers, safeName)) {
        return {
          rawCfg: dDoc.mcpServers[safeName],
          resolvedSourceType: "global-mcp",
          origPluginDir: "",
          sourcePluginDir: "",
          sourceLabel: "全域 mcp_config",
        };
      }
      return null;
    };

    const fromGlobalPlugin = (targetPlugDir = "") => {
      const pluginsRoot = path.join(cfgDir, "plugins");
      if (!fs.existsSync(pluginsRoot)) return null;
      const candidates = targetPlugDir
        ? [assertSafeSkillName(targetPlugDir)]
        : fs
            .readdirSync(pluginsRoot, { withFileTypes: true })
            .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "skill-dock")
            .map((e) => e.name)
            .sort();
      for (const pName of candidates) {
        if (pName === "skill-dock") continue;
        const pDir = path.join(pluginsRoot, pName);
        if (!fs.existsSync(pDir)) continue;
        assertPathInside(pDir, pluginsRoot);
        for (const mf of ["mcp_config.json", ".mcp.json", "mcp.json"]) {
          const mp = path.join(pDir, mf);
          if (!fs.existsSync(mp)) continue;
          const parsed = this._readJsonObject(mp, null);
          if (parsed?.mcpServers && Object.prototype.hasOwnProperty.call(parsed.mcpServers, safeName)) {
            const pMeta = this._readJsonObject(path.join(pDir, "plugin.json"), {});
            return {
              rawCfg: parsed.mcpServers[safeName],
              resolvedSourceType: "global-plugin",
              origPluginDir: pDir,
              sourcePluginDir: pName,
              sourceLabel: String(pMeta.displayName || pMeta.name || pName),
            };
          }
        }
      }
      return null;
    };

    if (sourceType === "library") return fromLibrary();
    if (sourceType === "global-mcp") return fromGlobalMcp();
    if (sourceType === "global-plugin") return fromGlobalPlugin(sourcePluginDir);
    return fromLibrary() || fromGlobalMcp() || fromGlobalPlugin(sourcePluginDir);
  }

  /**
   * Parse and merge one or more MCP server configs (from pasted JSON) into ~/.skill-dock/mcp-library/mcp_library.json.
   */
  addMcpsToLibrary({ jsonText }) {
    const incoming = parseMcpImportJson(jsonText);
    const doc = this._readJsonForMutation(this.mcpLibraryPath, { mcpServers: {} }, "MCP 總庫");
    if (!doc.mcpServers || typeof doc.mcpServers !== "object" || Array.isArray(doc.mcpServers)) {
      doc.mcpServers = {};
    }
    const added = [];
    const updated = [];
    for (const [srvName, srvCfg] of Object.entries(incoming)) {
      if (Object.prototype.hasOwnProperty.call(doc.mcpServers, srvName)) {
        updated.push(srvName);
      } else {
        added.push(srvName);
      }
      doc.mcpServers[srvName] = srvCfg;
    }
    this._writeJsonAtomic(this.mcpLibraryPath, doc, { mode: 0o600, dirMode: 0o700 });
    return {
      ok: true,
      added,
      updated,
      totalAdded: added.length,
      totalUpdated: updated.length,
      libraryPath: this.mcpLibraryPath,
    };
  }

  /**
   * Remove an MCP server definition from ~/.skill-dock/mcp-library/mcp_library.json.
   */
  removeMcpFromLibrary({ serverName }) {
    const safeName = assertSafeSkillName(serverName);
    const doc = this._readJsonForMutation(this.mcpLibraryPath, { mcpServers: {} }, "MCP 總庫");
    if (!doc.mcpServers || !Object.prototype.hasOwnProperty.call(doc.mcpServers, safeName)) {
      throw new Error(`MCP 總庫中找不到伺服器：${safeName}`);
    }
    delete doc.mcpServers[safeName];
    this._writeJsonAtomic(this.mcpLibraryPath, doc, { mode: 0o600, dirMode: 0o700 });
    return { ok: true, removed: true, serverName: safeName };
  }

  _readPluginMcpServerNames(pluginDirAbs) {
    if (!pluginDirAbs || !fs.existsSync(pluginDirAbs)) return [];
    for (const mf of ["mcp_config.json", ".mcp.json", "mcp.json"]) {
      const mp = path.join(pluginDirAbs, mf);
      if (!fs.existsSync(mp)) continue;
      const res = this._readJsonStrict(mp);
      if (res.status === "ok" && res.data?.mcpServers && typeof res.data.mcpServers === "object") {
        return Object.keys(res.data.mcpServers);
      }
    }
    return [];
  }

  _findManagedMcpMountsForServer(ws, serverName, sourcePluginDir = "") {
    const destRoot = path.join(ws, ".agents", "plugins");
    const wsDisabledRoot = path.join(ws, ".agents", DISABLED_DIRNAME);
    const preferredOrder = [
      toManagedMcpPluginDir(serverName, sourcePluginDir),
      toDisambiguatedMcpPluginDir(serverName, sourcePluginDir),
    ];
    const matches = [];
    const seen = new Set();

    // 1. Scan active managed directories under .agents/plugins/sd-mcp-*
    if (fs.existsSync(destRoot)) {
      let entries = [];
      try {
        entries = fs.readdirSync(destRoot, { withFileTypes: true });
      } catch {}
      const names = entries
        .filter((e) => e.isDirectory() && e.name.startsWith(MCP_MANAGED_PREFIX))
        .map((e) => e.name)
        .sort((a, b) => {
          const ia = preferredOrder.indexOf(a);
          const ib = preferredOrder.indexOf(b);
          if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
          return a.localeCompare(b);
        });
      for (const dirName of names) {
        const dirAbs = path.join(destRoot, dirName);
        const srvNames = this._readPluginMcpServerNames(dirAbs);
        if (srvNames.includes(serverName)) {
          seen.add(dirName);
          matches.push({ pluginDir: dirName, active: true, dirAbs });
        }
      }
    }

    // 2. Scan disabled managed plugin backups under .agents/.skill-dock-disabled/
    const manifest = this._readDisabledManifest(wsDisabledRoot);
    for (const rec of Object.values(manifest.items || {})) {
      if (rec?.kind !== "plugin" || !rec.dirName || !rec.dirName.startsWith(MCP_MANAGED_PREFIX)) continue;
      if (seen.has(rec.dirName)) continue;
      let storedAbs;
      try {
        storedAbs = resolveSafeManifestStoredPath(wsDisabledRoot, rec.storedRel, { requireExists: true });
      } catch {
        continue;
      }
      if (!storedAbs) continue;
      const srvNames = this._readPluginMcpServerNames(storedAbs);
      if (srvNames.includes(serverName)) {
        seen.add(rec.dirName);
        matches.push({ pluginDir: rec.dirName, active: false, dirAbs: storedAbs });
      }
    }

    return matches;
  }

  /**
   * Mount a single MCP server (from MCP library, global standalone mcp_config, or any installed native global plugin)
   * strictly into <workspace>/.agents/plugins/sd-mcp-<slug>/ using an Antigravity-compliant plugin wrapper.
   */
  mountMcpInWorkspace({ workspace = this.activeWorkspace, serverName, sourceType = "", sourcePluginDir = "" }) {
    const ws = expandUserPath(workspace);
    const safeName = assertSafeSkillName(serverName);
    const resolved = this._resolveMcpSourceConfig({
      serverName: safeName,
      sourceType,
      sourcePluginDir,
    });
    if (!resolved || !resolved.rawCfg || typeof resolved.rawCfg !== "object") {
      throw new Error(`找不到 MCP 伺服器設定：${safeName}`);
    }

    const destRoot = path.join(ws, ".agents", "plugins");
    fs.mkdirSync(destRoot, { recursive: true });
    const wsDisabledRoot = path.join(ws, ".agents", DISABLED_DIRNAME);
    const manifest = this._readDisabledManifest(wsDisabledRoot, { strict: true });

    // Check if this exact serverName is already actively mounted (under either legacy or disambiguated dir)
    const existingForServer = this._findManagedMcpMountsForServer(ws, safeName, resolved.sourcePluginDir);
    const activeExisting = existingForServer.find((m) => m.active);
    if (activeExisting) {
      throw new Error(`此專案已掛載 MCP「${safeName}」（${activeExisting.pluginDir}）。`);
    }

    // Choose default `sd-mcp-<slug>` when uncontested (preserving 100% compatibility with existing
    // uppercase/legacy projects), and switch to `sd-mcp-<slug>-<hash8>` if occupied by a different serverName
    const basePluginDir = toManagedMcpPluginDir(safeName, resolved.sourcePluginDir);
    const isOccupiedByOtherServer = (candidateDir) => {
      const candActive = path.join(destRoot, candidateDir);
      if (fs.existsSync(candActive)) {
        const keys = this._readPluginMcpServerNames(candActive);
        return !keys.includes(safeName);
      }
      const disRec = manifest.items[`ws:plugin:${candidateDir}`];
      if (disRec) {
        try {
          const storedAbs = resolveSafeManifestStoredPath(wsDisabledRoot, disRec.storedRel, { requireExists: true });
          if (storedAbs) {
            const keys = this._readPluginMcpServerNames(storedAbs);
            return keys.length > 0 && !keys.includes(safeName);
          }
        } catch {
          return true;
        }
      }
      return false;
    };

    let pluginDir = basePluginDir;
    if (isOccupiedByOtherServer(basePluginDir)) {
      pluginDir = toDisambiguatedMcpPluginDir(safeName, resolved.sourcePluginDir);
    }

    const destDir = path.join(destRoot, pluginDir);
    assertPathInside(destDir, destRoot);

    if (fs.existsSync(destDir)) {
      throw new Error(`此專案已掛載 MCP「${safeName}」（${pluginDir}）。`);
    }

    // Clear stale disabled backup belonging to THIS exact serverName/pluginDir if present
    const disId = `ws:plugin:${pluginDir}`;
    if (manifest.items[disId]) {
      safeRemoveManifestBackup(wsDisabledRoot, manifest.items[disId].storedRel);
      delete manifest.items[disId];
      this._writeDisabledManifest(wsDisabledRoot, manifest);
    }

    const cfgCopy = resolved.origPluginDir
      ? resolvePluginRelativeMcpConfig(resolved.rawCfg, resolved.origPluginDir)
      : JSON.parse(JSON.stringify(resolved.rawCfg));
    if (cfgCopy.env && typeof cfgCopy.env === "object" && "WORKSPACE_ROOT" in cfgCopy.env) {
      cfgCopy.env.WORKSPACE_ROOT = ws;
    }

    const displayLabel =
      resolved.resolvedSourceType === "global-plugin" && resolved.sourceLabel && resolved.sourceLabel.toLowerCase() !== safeName.toLowerCase()
        ? `MCP: ${resolved.sourceLabel} (${safeName})`
        : `MCP: ${safeName}`;
    const pluginMeta = {
      name: pluginDir,
      displayName: displayLabel,
      version: "1.0.0",
      description: `Project-scoped MCP server (${safeName}) managed by Skill Dock.`,
    };
    const mcpConfig = {
      mcpServers: {
        [safeName]: cfgCopy,
      },
    };

    const stageDir = path.join(destRoot, `.sd-mcp-stage-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
    try {
      fs.mkdirSync(stageDir, { recursive: true });
      fs.writeFileSync(path.join(stageDir, "plugin.json"), JSON.stringify(pluginMeta, null, 2) + "\n", "utf8");
      const stageMcpPath = path.join(stageDir, "mcp_config.json");
      fs.writeFileSync(stageMcpPath, JSON.stringify(mcpConfig, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(stageMcpPath, 0o600);
        } catch {}
      }
      fs.renameSync(stageDir, destDir);
    } finally {
      if (fs.existsSync(stageDir)) {
        fs.rmSync(stageDir, { recursive: true, force: true });
      }
    }

    return {
      ok: true,
      mounted: true,
      serverName: safeName,
      sourceType: resolved.resolvedSourceType,
      sourcePluginDir: resolved.sourcePluginDir,
      pluginDir,
      workspacePath: destDir,
    };
  }

  /**
   * Unmount a Skill-Dock-managed project MCP wrapper (.agents/plugins/sd-mcp-<slug>/) from the workspace.
   * Always verifies the target wrapper actually owns `serverName` (across active & disabled states)
   * so colliding slugs (e.g. `a.b` vs `a_b`) never remove each other.
   */
  unmountMcpFromWorkspace({ workspace = this.activeWorkspace, serverName, pluginDir = "", sourcePluginDir = "" }) {
    const ws = expandUserPath(workspace);
    const safeName = assertSafeSkillName(serverName);
    const destRoot = path.join(ws, ".agents", "plugins");
    const wsDisabledRoot = path.join(ws, ".agents", DISABLED_DIRNAME);

    let targetDir = "";
    if (pluginDir) {
      targetDir = assertSafeSkillName(pluginDir);
      if (!targetDir.startsWith(MCP_MANAGED_PREFIX)) {
        throw new Error(`Security block: refusing to unmount non-Skill-Dock MCP plugin "${targetDir}"`);
      }
      // Verify ownership before removing when mcp_config.json exists in active or disabled stash
      const activeAbs = path.join(destRoot, targetDir);
      if (fs.existsSync(activeAbs)) {
        const keys = this._readPluginMcpServerNames(activeAbs);
        if (keys.length > 0 && !keys.includes(safeName)) {
          throw new Error(
            `Security block: managed plugin "${targetDir}" owns [${keys.join(", ")}], not "${safeName}".`
          );
        }
      } else {
        const manifest = this._readDisabledManifest(wsDisabledRoot, { strict: true });
        const disRec = manifest.items[`ws:plugin:${targetDir}`];
        if (disRec) {
          const storedAbs = resolveSafeManifestStoredPath(wsDisabledRoot, disRec.storedRel, { requireExists: true });
          const keys = storedAbs ? this._readPluginMcpServerNames(storedAbs) : [];
          if (keys.length > 0 && !keys.includes(safeName)) {
            throw new Error(
              `Security block: disabled plugin "${targetDir}" owns [${keys.join(", ")}], not "${safeName}".`
            );
          }
        }
      }
    } else {
      const matches = this._findManagedMcpMountsForServer(ws, safeName, sourcePluginDir);
      if (matches.length === 0) {
        return {
          ok: true,
          removed: false,
          serverName: safeName,
          pluginDir: toManagedMcpPluginDir(safeName, sourcePluginDir),
        };
      }
      targetDir = matches[0].pluginDir;
    }
    const res = this.unmountPluginFromWorkspace({ workspace: ws, pluginDir: targetDir });
    return { ok: true, removed: res.removed, serverName: safeName, pluginDir: targetDir };
  }

  /**
   * Move a global standalone MCP server (~/.gemini/config/mcp_config.json or disabled stash) into the MCP library,
   * safely freeing global context budget. Optionally mounts it strictly into the current workspace right away.
   */
  moveGlobalMcpToLibrary({ workspace = this.activeWorkspace, serverName, mountInWorkspace = false }) {
    const ws = expandUserPath(workspace);
    const safeName = assertSafeSkillName(serverName);
    const globalMcpPath = path.join(this.geminiRoot, "config", "mcp_config.json");
    const globalDoc = this._readJsonForMutation(globalMcpPath, { mcpServers: {} }, "全域 MCP 設定");
    const disabledDoc = this._readJsonForMutation(
      this.disabledGlobalMcpPath,
      { mcpServers: {} },
      "全域已停用 MCP 暫存檔"
    );

    let sourceKind = "";
    let cfg = null;
    if (globalDoc?.mcpServers && Object.prototype.hasOwnProperty.call(globalDoc.mcpServers, safeName)) {
      sourceKind = "live";
      cfg = JSON.parse(JSON.stringify(globalDoc.mcpServers[safeName]));
    } else if (disabledDoc?.mcpServers && Object.prototype.hasOwnProperty.call(disabledDoc.mcpServers, safeName)) {
      sourceKind = "disabled";
      cfg = JSON.parse(JSON.stringify(disabledDoc.mcpServers[safeName]));
    } else {
      throw new Error(`全域 MCP 設定中找不到伺服器：${safeName}`);
    }

    // 1. Write into MCP library FIRST so config/secrets are safely preserved before removing from global config
    const libDoc = this._readJsonForMutation(this.mcpLibraryPath, { mcpServers: {} }, "MCP 總庫");
    if (!libDoc.mcpServers || typeof libDoc.mcpServers !== "object" || Array.isArray(libDoc.mcpServers)) {
      libDoc.mcpServers = {};
    }
    libDoc.mcpServers[safeName] = cfg;
    this._writeJsonAtomic(this.mcpLibraryPath, libDoc, { mode: 0o600, dirMode: 0o700 });

    // 2. Remove from global source
    if (sourceKind === "live") {
      delete globalDoc.mcpServers[safeName];
      this._writeJsonAtomic(globalMcpPath, globalDoc, { mode: 0o600 });
    } else {
      delete disabledDoc.mcpServers[safeName];
      this._writeJsonAtomic(this.disabledGlobalMcpPath, disabledDoc, { mode: 0o600, dirMode: 0o700 });
    }

    // 3. Optionally mount into current workspace immediately (check actual server ownership, not bare slug)
    let mountedResult = null;
    if (mountInWorkspace) {
      const existingMounts = this._findManagedMcpMountsForServer(ws, safeName);
      if (!existingMounts.some((m) => m.active)) {
        mountedResult = this.mountMcpInWorkspace({ workspace: ws, serverName: safeName });
      }
    }

    return {
      ok: true,
      moved: true,
      serverName: safeName,
      fromGlobal: sourceKind,
      mountedInWorkspace: Boolean(mountedResult?.mounted),
      libraryPath: this.mcpLibraryPath,
    };
  }

  getFullState({ workspace = this.activeWorkspace, forceRefresh = false } = {}) {
    const ws = expandUserPath(workspace);
    if (fs.existsSync(ws) && fs.statSync(ws).isDirectory()) {
      this.activeWorkspace = ws;
    }
    const idx = this.getLibraryIndex({ forceRefresh });
    const standaloneWsSkills = this.scanWorkspaceSkills(this.activeWorkspace);
    const standaloneWsRules = this.scanWorkspaceRules(this.activeWorkspace);
    const standaloneWsAgents = this.scanWorkspaceAgents(this.activeWorkspace);
    const wsPlugins = this.scanWorkspacePlugins(this.activeWorkspace);
    const pluginLibItems = this.scanPluginLibrary();
    const mcpCatalog = this.scanMcpLibrary(wsPlugins);
    const globalEff = this.scanGlobalEffectiveCustomizations();
    const pendingChanges = this.getWorkspacePendingChanges({ workspace: this.activeWorkspace });

    const activeSkills = [...standaloneWsSkills, ...wsPlugins.flatMap((p) => p.skills)];
    const activeRules = [...standaloneWsRules, ...wsPlugins.flatMap((p) => p.rules)];
    const activeAgents = [...standaloneWsAgents, ...wsPlugins.flatMap((p) => p.agents)];
    const activeMcps = wsPlugins.flatMap((p) => p.mcps || []);
    const globalMcps = globalEff.globalMcps || [];

    const wsPluginMap = new Map(wsPlugins.map((p) => [p.dirName, p]));
    const pluginCatalog = pluginLibItems.map((pl) => {
      const mounted = wsPluginMap.get(pl.dirName);
      return {
        ...pl,
        isMountedInWorkspace: Boolean(mounted),
        isEnabledInWorkspace: Boolean(mounted && mounted.enabled !== false),
      };
    });

    const enabledWsSkills = activeSkills.filter((s) => s.enabled !== false);
    const enabledWsRules = activeRules.filter((r) => r.enabled !== false);
    const enabledWsAgents = activeAgents.filter((a) => a.enabled !== false);
    const enabledWsMcps = activeMcps.filter((m) => m.enabled !== false);
    const enabledGlobalSkills = globalEff.globalSkills.filter((s) => s.enabled !== false);
    const enabledGlobalRules = globalEff.globalRules.filter((r) => r.enabled !== false);
    const enabledGlobalAgents = globalEff.globalAgents.filter((a) => a.enabled !== false);
    const enabledGlobalMcps = globalMcps.filter((m) => m.enabled !== false);

    const modifiedCount = standaloneWsSkills.filter(
      (s) => s.enabled !== false && (s.syncStatus === "modified" || s.syncStatus === "local-only")
    ).length;

    const totalSkillTokens = enabledWsSkills.reduce((acc, s) => acc + s.tokensEst, 0);
    const totalRuleTokens = enabledWsRules.reduce((acc, r) => acc + r.tokensEst, 0);
    const totalAgentTokens = enabledWsAgents.reduce((acc, a) => acc + a.tokensEst, 0);
    const totalMcpTokens = enabledWsMcps.reduce((acc, m) => acc + m.tokensEst, 0);
    const globalSkillTokens = enabledGlobalSkills.reduce((acc, s) => acc + s.tokensEst, 0);
    const globalRuleTokens = enabledGlobalRules.reduce((acc, r) => acc + r.tokensEst, 0);
    const globalAgentTokens = enabledGlobalAgents.reduce((acc, a) => acc + a.tokensEst, 0);
    const globalMcpTokens = enabledGlobalMcps.reduce((acc, m) => acc + m.tokensEst, 0);

    return {
      workspace: this.activeWorkspace,
      workspaceDetectionSource: this.workspaceDetectionSource,
      candidateWorkspaces: this.listCandidateWorkspaces(this.activeWorkspace),
      activeSkills,
      activeRules,
      activeAgents,
      activeMcps,
      workspacePlugins: wsPlugins.map((p) => ({
        dirName: p.dirName,
        name: p.name,
        displayName: p.displayName,
        description: p.description,
        enabled: p.enabled,
        skillsCount: p.skillsCount,
        rulesCount: p.rulesCount,
        agentsCount: p.agentsCount,
        mcpsCount: p.mcpsCount || 0,
        hasMcp: p.hasMcp,
        isManagedMcp: Boolean(p.isManagedMcp),
        mcpServers: p.mcpServers,
        tokensEst: p.tokensEst,
      })),
      pluginCatalog,
      mcpCatalog,
      globalSkills: globalEff.globalSkills,
      builtinSkills: globalEff.builtinSkills,
      globalRules: globalEff.globalRules,
      globalAgents: globalEff.globalAgents,
      globalMcps,
      libraries: this.getLibraries(),
      themePreference: this.settings.themePreference || "auto",
      locale: SUPPORTED_LOCALES.includes(this.settings.locale) ? this.settings.locale : "en",
      pendingChangesSummary: {
        count: pendingChanges.count,
        fingerprint: pendingChanges.fingerprint,
        dismissed: pendingChanges.dismissed,
      },
      summary: {
        activeSkillsCount: enabledWsSkills.length,
        activeRulesCount: enabledWsRules.length,
        activeAgentsCount: enabledWsAgents.length,
        activeMcpsCount: enabledWsMcps.length,
        activePluginsCount: wsPlugins.filter((p) => p.enabled !== false).length,
        pluginLibraryCount: pluginCatalog.length,
        mcpLibraryCount: mcpCatalog.length,
        globalSkillsCount: enabledGlobalSkills.length,
        builtinSkillsCount: globalEff.builtinSkills.length,
        globalRulesCount: enabledGlobalRules.length,
        globalAgentsCount: enabledGlobalAgents.length,
        globalMcpsCount: enabledGlobalMcps.length,
        unsyncedSkillsCount: modifiedCount,
        pendingChangesCount: pendingChanges.count,
        libraryTotalSkills: idx.items.length,
        workspaceSkillsTokensEst: totalSkillTokens,
        workspaceRulesTokensEst: totalRuleTokens,
        workspaceAgentsTokensEst: totalAgentTokens,
        workspaceMcpsTokensEst: totalMcpTokens,
        globalSkillsTokensEst: globalSkillTokens,
        globalRulesTokensEst: globalRuleTokens,
        globalAgentsTokensEst: globalAgentTokens,
        globalMcpsTokensEst: globalMcpTokens,
        totalEffectiveTokensEst:
          totalSkillTokens +
          totalRuleTokens +
          totalAgentTokens +
          totalMcpTokens +
          globalSkillTokens +
          globalRuleTokens +
          globalAgentTokens +
          globalMcpTokens,
      },
    };
  }
}
