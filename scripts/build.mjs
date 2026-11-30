#!/usr/bin/env node
/**
 * Cross-platform zero-dependency bundler for Skill Dock.
 * Produces:
 *  - dist/app.html               (self-contained single-file MCP App UI)
 *  - dist/server.mjs             (zero-dependency bundled Node ESM MCP Server)
 *  - scripts/session-check.mjs   (zero-dependency bundled SessionStart hook)
 *  - scripts/track-workspace.mjs (zero-dependency bundled PreInvocation hook)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const ESM_CJS_SHIM =
  'import { createRequire as __sdCreateRequire } from "node:module";\n' +
  'const require = __sdCreateRequire(import.meta.url);\n';

fs.mkdirSync(path.join(root, "dist"), { recursive: true });
fs.mkdirSync(path.join(root, "scripts"), { recursive: true });

// 1. Bundle single-file MCP App UI (dist/app.html)
const bundledUiJs = await esbuild.build({
  entryPoints: [path.join(root, "ui", "src", "app.js")],
  bundle: true,
  format: "esm",
  minify: true,
  target: ["es2022"],
  write: false,
});
const cssText = fs.readFileSync(path.join(root, "ui", "src", "styles.css"), "utf8");
const htmlTemplate = fs.readFileSync(path.join(root, "ui", "index.html"), "utf8");
const safeJs = bundledUiJs.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");
const finalHtml = htmlTemplate
  .replace("/*__INLINE_CSS__*/", () => cssText)
  .replace("/*__INLINE_JS__*/", () => safeJs);
const outHtml = path.join(root, "dist", "app.html");
fs.writeFileSync(outHtml, finalHtml, "utf8");

// 2. Bundle zero-dependency MCP Server (dist/server.mjs)
const outServer = path.join(root, "dist", "server.mjs");
await esbuild.build({
  entryPoints: [path.join(root, "server", "index.mjs")],
  outfile: outServer,
  bundle: true,
  platform: "node",
  format: "esm",
  target: ["node18"],
  minify: true,
  banner: { js: ESM_CJS_SHIM },
});
try { fs.chmodSync(outServer, 0o755); } catch {}

// 3. Bundle zero-dependency cross-platform Hooks (scripts/session-check.mjs & scripts/track-workspace.mjs)
const outSessionHook = path.join(root, "scripts", "session-check.mjs");
await esbuild.build({
  entryPoints: [path.join(root, "server", "session-check.mjs")],
  outfile: outSessionHook,
  bundle: true,
  platform: "node",
  format: "esm",
  target: ["node18"],
  minify: true,
});
try { fs.chmodSync(outSessionHook, 0o755); } catch {}

const outTrackHook = path.join(root, "scripts", "track-workspace.mjs");
await esbuild.build({
  entryPoints: [path.join(root, "server", "track-workspace.mjs")],
  outfile: outTrackHook,
  bundle: true,
  platform: "node",
  format: "esm",
  target: ["node18"],
  minify: true,
});
try { fs.chmodSync(outTrackHook, 0o755); } catch {}

const fmtKb = (p) => `${(fs.statSync(p).size / 1024).toFixed(1)} KB`;
console.log(`Built dist/app.html               (${fmtKb(outHtml)})`);
console.log(`Built dist/server.mjs             (${fmtKb(outServer)})`);
console.log(`Built scripts/session-check.mjs   (${fmtKb(outSessionHook)})`);
console.log(`Built scripts/track-workspace.mjs (${fmtKb(outTrackHook)})`);
