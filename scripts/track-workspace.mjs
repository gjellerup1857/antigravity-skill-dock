#!/usr/bin/env node
import o from"node:fs";import s from"node:path";import c from"node:os";async function p(){let e="";for await(let r of process.stdin)e+=r;let t={};try{t=e.trim()?JSON.parse(e):{}}catch{process.stdout.write(`{}
`);return}let n=Array.isArray(t.workspacePaths)&&t.workspacePaths[0]||t.cwd||"";if(n&&o.existsSync(n)){let r=process.env.PLUGIN_DATA||s.join(c.homedir(),".gemini","antigravity","plugin_data","skill-dock");try{o.mkdirSync(r,{recursive:!0});let i=s.join(r,"active-workspace.json"),a=`${i}.tmp-${process.pid}`;o.writeFileSync(a,JSON.stringify({workspace:s.resolve(n),conversationId:t.conversationId||"",hookEvent:t.hookEventName||"PreInvocation",updatedAt:new Date().toISOString()},null,2)+`
`,"utf8"),o.renameSync(a,i)}catch{}}process.stdout.write(`{}
`)}p().catch(()=>{process.stdout.write(`{}
`)});
