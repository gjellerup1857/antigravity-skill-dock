#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const bundledJs = await esbuild.build({
  entryPoints: [path.join(__dirname, "src", "app.js")],
  bundle: true,
  format: "esm",
  minify: true,
  target: ["es2022"],
  write: false,
});

const cssText = fs.readFileSync(path.join(__dirname, "src", "styles.css"), "utf8");
const template = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
const jsCode = bundledJs.outputFiles[0].text;

// Safely embed JS & CSS without allowing </script> breakout
const safeJs = jsCode.replace(/<\/script>/gi, "<\\/script>");
const finalHtml = template
  .replace("/*__INLINE_CSS__*/", () => cssText)
  .replace("/*__INLINE_JS__*/", () => safeJs);

fs.mkdirSync(path.join(root, "dist"), { recursive: true });
const outPath = path.join(root, "dist", "app.html");
fs.writeFileSync(outPath, finalHtml, "utf8");

const kb = (Buffer.byteLength(finalHtml, "utf8") / 1024).toFixed(1);
console.log(`Built single-file MCP App UI -> ${outPath} (${kb} KB)`);
