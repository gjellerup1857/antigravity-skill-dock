#!/usr/bin/env node
import t from"node:fs";import e from"node:path";import a from"node:os";import p from"node:crypto";async function m(){let c="";for await(let n of process.stdin)c+=n;let r={};try{r=c.trim()?JSON.parse(c):{}}catch{process.stdout.write(`{}
`);return}let s=Array.isArray(r.workspacePaths)&&r.workspacePaths[0]||r.cwd||"";if(s&&t.existsSync(s)){let n=process.env.PLUGIN_DATA||e.join(a.homedir(),".gemini","antigravity","plugin_data","skill-dock"),o="";try{if(t.mkdirSync(n,{recursive:!0,mode:448}),process.platform!=="win32")try{t.chmodSync(n,448)}catch{}let i=e.join(n,"active-workspace.json");if(o=e.join(n,`.active-workspace.json.tmp-${process.pid}-${p.randomBytes(4).toString("hex")}`),t.writeFileSync(o,JSON.stringify({workspace:e.resolve(s),conversationId:r.conversationId||"",hookEvent:r.hookEventName||"PreInvocation",updatedAt:new Date().toISOString()},null,2)+`
`,{encoding:"utf8",mode:384}),process.platform!=="win32")try{t.chmodSync(o,384)}catch{}t.renameSync(o,i)}catch{try{o&&t.existsSync(o)&&t.unlinkSync(o)}catch{}}}process.stdout.write(`{}
`)}m().catch(()=>{process.stdout.write(`{}
`)});
