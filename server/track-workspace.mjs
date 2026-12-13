#!/usr/bin/env node
/**
 * Ultra-fast PreInvocation Hook (0 Model Token overhead).
 * Records the active conversation's workspacePaths[0] into ${PLUGIN_DATA}/active-workspace.json
 * so Skill Dock always defaults to the exact project folder where the user is working.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    process.stdout.write("{}\n");
    return;
  }

  const ws =
    (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
    payload.cwd ||
    "";

  if (ws && fs.existsSync(ws)) {
    const dataDir = process.env.PLUGIN_DATA || path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "skill-dock");
    let tmp = "";
    try {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(dataDir, 0o700);
        } catch {}
      }
      const target = path.join(dataDir, "active-workspace.json");
      tmp = path.join(dataDir, `.active-workspace.json.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
      fs.writeFileSync(
        tmp,
        JSON.stringify(
          {
            workspace: path.resolve(ws),
            conversationId: payload.conversationId || "",
            hookEvent: payload.hookEventName || "PreInvocation",
            updatedAt: new Date().toISOString(),
          },
          null,
          2
        ) + "\n",
        { encoding: "utf8", mode: 0o600 }
      );
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(tmp, 0o600);
        } catch {}
      }
      fs.renameSync(tmp, target);
    } catch {
      try {
        if (tmp && fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {}
      // Never block invocation on tracking error
    }
  }

  process.stdout.write("{}\n");
}

main().catch(() => {
  process.stdout.write("{}\n");
});
