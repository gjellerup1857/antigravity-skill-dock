/**
 * Bilingual (Traditional Chinese + English) automatic multi-label skill tagger.
 * Uses strict word-boundary matching for English terms to prevent false positives
 * (e.g. "ui" != "build", "jetpack compose" != WordPress Jetpack, "angular migration" != DB)
 * and weighted name (3x) vs description (1x) scoring. Keeps top-3 tags.
 */

export const TAG_TAXONOMY = [
  {
    tag: "前端",
    color: "frontend",
    keywords: [
      "frontend", "front-end", "react", "nextjs", "next.js", "vue", "nuxt", "svelte",
      "preact", "angular", "tailwind", "css", "scss", "html", "dom", "ui", "ux",
      "shadcn", "radix", "storybook", "a11y", "accessibility", "wcag", "lcp", "cls",
      "inp", "cwv", "core web vitals", "web component", "chrome extension", "browser",
      "devtools", "design system", "responsive", "typography", "animation",
      "motion", "framer", "gsap", "vite", "webpack", "spa", "ssr", "pwa", "hydration",
      "前端", "網頁", "介面", "切版", "響應式", "無障礙", "動畫", "元件", "設計系統", "克隆",
    ],
  },
  {
    tag: "後端",
    color: "backend",
    keywords: [
      "backend", "back-end", "api", "rest", "restful", "graphql", "grpc", "trpc",
      "microservice", "microservices", "express", "fastify", "nestjs", "fastapi", "django",
      "flask", "spring boot", "gin", "fiber", "actix", "axum", "rails", "laravel",
      "webhook", "websocket", "oauth", "jwt", "rbac", "middleware", "queue", "kafka",
      "rabbitmq", "celery", "openapi", "swagger", "rate limit", "golang", "rust",
      "nodejs", "node.js", "後端", "伺服器", "微服務", "端點", "介面契約",
    ],
  },
  {
    tag: "WordPress",
    color: "wordpress",
    keywords: [
      "wordpress", "woocommerce", "gutenberg", "wp-cli", "wpcli", "elementor",
      "block theme", "block.json", "wordpress jetpack", "yoast", "acf", "wp-json",
      "wordpress.com", "佈景主題", "區塊主題", "購物車", "結帳", "金流物流",
    ],
  },
  {
    tag: "SEO",
    color: "seo",
    keywords: [
      "seo", "search engine", "sitemap", "robots.txt", "schema.org", "json-ld",
      "structured data", "canonical", "open graph", "meta tag", "serp", "backlink",
      "keyword research", "organic traffic", "search console", "aeo",
      "cro", "conversion rate", "landing page", "copywriting", "marketing", "growth",
      "a/b test", "ab test", "google analytics", "funnel", "廣告", "行銷", "轉換率", "關鍵字", "搜尋引擎",
    ],
  },
  {
    tag: "區塊鏈",
    color: "blockchain",
    keywords: [
      "blockchain", "web3", "solidity", "ethereum", "solana", "smart contract",
      "defi", "nft", "evm", "foundry", "hardhat", "wagmi", "viem", "ethers.js",
      "metamask", "crypto wallet", "erc20", "erc-20", "erc721", "erc-721", "tokenomics",
      "dao", "zkp", "zero knowledge", "starknet", "arbitrum", "optimism", "polygon",
      "sui move", "aptos move", "solana anchor", "on-chain", "onchain", "uniswap",
      "區塊鏈", "智能合約", "鏈上", "去中心化", "錢包", "代幣",
    ],
  },
  {
    tag: "逆向",
    color: "reverse",
    keywords: [
      "reverse engineer", "reverse-engineer", "reverse engineering", "frida", "ghidra",
      "ida pro", "radare2", "binary analysis", "decompile", "disassemble", "apk",
      "smali", "jadx", "ipa", "mach-o", "elf binary", "ssl pinning", "unpinning",
      "obfuscation", "deobfuscate", "anti-debug", "hooking", "dynamic instrumentation",
      "blackbox", "black-box", "har file", "mitmproxy", "burp suite", "burpsuite",
      "wireshark", "pcap", "lldb", "gdb", "x64dbg", "il2cpp", "ollvm",
      "逆向", "反編譯", "脫殼", "插樁", "抓包", "側錄",
    ],
  },
  {
    tag: "資安",
    color: "security",
    keywords: [
      "security", "pentest", "penetration test", "vulnerability", "vuln", "owasp",
      "xss", "sqli", "sql injection", "csrf", "ssrf", "rce", "cve", "threat model",
      "threat modeling", "stride", "red team", "blue team", "appsec", "devsecops",
      "sast", "dast", "secret scan", "security audit", "hardening", "malware",
      "forensics", "incident response", "zero trust", "cryptography", "encryption",
      "passkey", "webauthn", "gdpr", "soc2", "hipaa", "資安", "滲透", "漏洞", "威脅建模", "加密", "防禦",
    ],
  },
  {
    tag: "資料庫",
    color: "database",
    keywords: [
      "database", "sql", "postgres", "postgresql", "mysql", "mariadb", "sqlite",
      "mongodb", "redis", "dynamodb", "cassandra", "clickhouse", "duckdb", "bigquery",
      "snowflake", "supabase", "firebase", "firestore", "prisma", "drizzle", "typeorm",
      "sqlalchemy", "db migration", "database migration", "schema migration", "etl",
      "dbt", "airflow", "spark", "parquet", "data warehouse", "olap",
      "資料庫", "資料倉儲", "查詢優化",
    ],
  },
  {
    tag: "行動端",
    color: "mobile",
    keywords: [
      "ios", "swift", "swiftui", "uikit", "xcode", "cocoapods", "android", "kotlin",
      "jetpack compose", "gradle", "flutter", "dart", "react native", "expo",
      "capacitor", "ionic", "mobile app", "app store", "play store", "行動端", "手機",
    ],
  },
  {
    tag: "雲端/DevOps",
    color: "devops",
    keywords: [
      "docker", "kubernetes", "k8s", "helm", "terraform", "pulumi", "ansible",
      "aws", "gcp", "google cloud", "gcloud", "azure", "cloudflare", "vercel",
      "netlify", "railway", "fly.io", "ci/cd", "github actions", "gitlab ci",
      "jenkins", "nginx", "caddy", "prometheus", "grafana", "opentelemetry", "sre",
      "devops", "cloud run", "gke", "lambda", "iam", "vpc", "linux", "systemd",
      "雲端", "部署", "容器", "自動化佈署",
    ],
  },
  {
    tag: "AI/Agent",
    color: "ai",
    keywords: [
      "llm", "ai", "agent", "multi-agent", "mcp", "model context protocol", "rag",
      "embedding", "vector db", "prompt", "gemini", "claude", "openai", "anthropic",
      "langchain", "langgraph", "llamaindex", "autogen", "crewai", "eval",
      "evals", "benchmark", "fine-tune", "finetune", "lora", "pytorch", "tensorflow",
      "huggingface", "vllm", "ollama", "tts", "stt", "whisper", "swarm",
      "antigravity", "codex", "cursor", "人工智慧", "提示詞", "代理", "多代理", "評測",
    ],
  },
  {
    tag: "測試/QA",
    color: "qa",
    keywords: [
      "testing", "tdd", "bdd", "unit test", "integration test", "e2e",
      "playwright", "cypress", "selenium", "vitest", "jest", "pytest", "mocha",
      "qa", "quality assurance", "fuzzing", "load test", "k6", "locust", "test coverage",
      "regression test", "測試", "自動化測試", "回歸測試", "驗收",
    ],
  },
  {
    tag: "3D/設計/影音",
    color: "creative",
    keywords: [
      "3d", "three.js", "threejs", "webgl", "webgpu", "glsl", "wgsl", "shader",
      "blender", "unity", "unreal", "godot", "cad", "freecad", "figma", "sketch",
      "canva", "svg", "canvas", "lottie", "video", "ffmpeg", "audio", "music",
      "image generation", "midjourney", "stable diffusion", "comfyui", "remotion",
      "brand", "logo", "illustration", "color palette", "設計", "繪圖", "影音", "圖片", "影片", "渲染",
    ],
  },
  {
    tag: "文件/辦公",
    color: "docs",
    keywords: [
      "pdf", "docx", "word", "excel", "xlsx", "csv", "pptx", "powerpoint", "slides",
      "google docs", "google sheets", "google drive", "gdocs", "gsheets", "gdrive",
      "markdown", "readme", "changelog", "documentation", "technical writing", "prd",
      "rfc", "legal", "contract", "invoice", "resume", "email", "newsletter",
      "blog", "prose", "humanize", "translate", "文件", "簡報", "試算表", "寫作", "合約", "翻譯", "報告",
    ],
  },
  {
    tag: "開發流程",
    color: "workflow",
    keywords: [
      "git", "github", "gitlab", "pull request", "pr review", "merge conflict", "rebase",
      "worktree", "code review", "refactor", "refactoring", "debugging", "architecture",
      "clean code", "solid", "ddd", "monorepo", "performance", "profiling", "memory leak",
      "eslint", "prettier", "typescript", "codegraph", "knowledge graph", "ast",
      "重構", "除錯", "架構", "程式碼審查", "效能", "工作流",
    ],
  },
];

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const COMPILED_RULES = TAG_TAXONOMY.map((entry) => ({
  tag: entry.tag,
  color: entry.color,
  matchers: entry.keywords.map((kw) => {
    const low = kw.toLowerCase();
    if (CJK_RE.test(low)) {
      return { kw: low, test: (txt) => txt.includes(low) };
    }
    const re = new RegExp(`(?<![a-z0-9])${escapeRegex(low)}(?![a-z0-9])`, "i");
    return { kw: low, test: (txt) => re.test(txt) };
  }),
}));

export const DEFAULT_TAG_LIST = TAG_TAXONOMY.map((t) => t.tag);
export const TAG_COLORS = Object.fromEntries(TAG_TAXONOMY.map((t) => [t.tag, t.color]));

export function inferSkillTags({ name = "", dirName = "", description = "" }, { maxTags = 3 } = {}) {
  const nameText = `${name} ${dirName}`.toLowerCase().replace(/[-_./]+/g, " ");
  const descText = String(description || "").toLowerCase();

  const scored = [];
  for (const rule of COMPILED_RULES) {
    let score = 0;
    let hits = 0;
    for (const m of rule.matchers) {
      if (m.test(nameText)) {
        score += 3;
        hits++;
      } else if (m.test(descText)) {
        score += 1;
        hits++;
      }
    }
    if (score > 0) {
      scored.push({ tag: rule.tag, score, hits });
    }
  }

  if (!scored.length) {
    return ["其他"];
  }

  scored.sort((a, b) => b.score - a.score || b.hits - a.hits || a.tag.localeCompare(b.tag));
  const topScore = scored[0].score;
  return scored
    .filter((s, idx) => idx === 0 || s.score >= 2 || s.score >= topScore * 0.4)
    .slice(0, maxTags)
    .map((s) => s.tag);
}

export function resolveSkillTags(autoTags, customOverride) {
  if (!customOverride) return autoTags;
  if (Array.isArray(customOverride)) {
    const clean = Array.from(new Set(customOverride.map((t) => String(t).trim()).filter(Boolean)));
    return clean.length ? clean : ["其他"];
  }
  return autoTags;
}
