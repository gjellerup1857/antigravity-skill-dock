# Security Policy

## Supported Versions

Security updates are provided for the latest minor release line of **Antigravity Skill Dock** (`antigravity-skill-dock`).

| Version | Supported          |
| ------- | ------------------ |
| 1.1.x   | :white_check_mark: |
| < 1.1.0 | :x:                |

## Security Architecture & Guarantees

- **100% Local Execution (Zero Network Calls)**: The Skill Dock MCP server (`dist/server.mjs`) and its hooks operate strictly on the local filesystem. It makes **zero outbound network requests** and does not collect telemetry or analytics.
- **Zero Credential Environment Reads**: Workspace detection uses Antigravity host metadata (`_meta`), MCP `roots`, local hook state, and local `~/.gemini/config/projects/` files without reading session or CSRF tokens.
- **Least-Privilege Surface & Secret Redaction**: Only 2 read-only tools (`open_skill_dock`, `search_library_skills`) are exposed to the LLM. All mutating and MCP-management tools are scoped strictly to `visibility: ["app"]`, and MCP configuration secrets are redacted before returning UI previews.
- **Explicit MCP Tool Annotations**: Every registered tool declares all four standard MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) so MCP hosts can apply accurate safety warnings.
- **Zero Runtime Dependencies**: Shipped server and hook artifacts are pre-bundled with esbuild; production installs require no third-party runtime `node_modules`.

## Reporting a Vulnerability

If you discover a security vulnerability in **antigravity-skill-dock**, please **do not** disclose it in a public GitHub issue.

1. Use GitHub's **Private Vulnerability Reporting** under the repository's **Security → Advisories** tab:
   `https://github.com/gjellerup1857/antigravity-skill-dock/security/advisories/new`
2. Include a clear description of the issue, affected version, reproduction steps, and potential impact.

### Response Timeline

- **Acknowledgment**: Within 48 hours of submission.
- **Initial Assessment**: Within 7 days, including severity triage and remediation plan.
- **Fix & Disclosure**: Security fixes are released as a patch update as soon as verified, with coordinated disclosure credit if desired.
