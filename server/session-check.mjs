#!/usr/bin/env node
/**
 * Antigravity SessionStart Hook (0 Model Token overhead).
 * 1. Records the session's workspacePaths[0] into ${PLUGIN_DATA}/active-workspace.json.
 * 2. Read-only check: if the workspace has modified or local-only skills under .agents/skills/,
 *    surfaces a compact UI-only markdown banner reminding the user to sync or clean up in Skill Dock.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { SkillDockManager } from "./core.mjs";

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

  if (!ws || !fs.existsSync(ws)) {
    process.stdout.write("{}\n");
    return;
  }

  const dataDir =
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "skill-dock");

  // Persist current session workspace for Skill Dock auto-detection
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
          hookEvent: "SessionStart",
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
    // Non-fatal
  }

  const mgr = new SkillDockManager({ dataDir, initialWorkspace: ws });
  const skills = mgr.scanWorkspaceSkills(ws);
  const unsynced = skills.filter((s) => s.syncStatus === "modified" || s.syncStatus === "local-only");

  if (!unsynced.length) {
    process.stdout.write("{}\n");
    return;
  }

  const names = unsynced
    .map((s) => `\`${s.dirName}\` (${s.syncStatus === "modified" ? "與總庫有差異" : "僅存於專案"})`)
    .join("、");
  const out = {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: {
            user_markdown: `> **Skill Dock 同步提醒**：此專案有 **${unsynced.length}** 個 Skill 與總庫不同步：${names}。需要收尾或回寫總庫時，請開啟右側 **Skill Dock** 面板檢視差異。`,
          },
        },
      },
    ],
  };
  process.stdout.write(JSON.stringify(out) + "\n");
}

main().catch(() => {
  process.stdout.write("{}\n");
});
