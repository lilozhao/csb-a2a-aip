#!/usr/bin/env node
const fs = require('fs'); const path = require('path'); const http = require('http');
const log = (k, v) => console.log(`  ${k.padEnd(28)}: ${v}`);
console.log('═══════════════════════════════════════════');
console.log('🔍 A2A v5 LLM 链路诊断');
console.log('═══════════════════════════════════════════');
console.log('\n[1/4] 环境变量');
const envs = [['A2A_LLM_API_KEY','API key (direct)'],['A2A_LLM_HOST','LLM 地址'],['A2A_LLM_MODEL','模型'],['A2A_GATEWAY_TOKEN','Gateway token'],['A2A_GATEWAY_URL','Gateway URL'],['A2A_HERMES_HOST','Hermes'],['A2A_OPENAI_API_KEY','OpenAI key'],['A2A_ADAPTER','强制 adapter']];
envs.forEach(([k,d])=>{const v=process.env[k];log(k, v?`✅ ${v.length>8?`${v.slice(0,4)}...${v.slice(-4)}`:v} (${d})`:`❌ 未设置 (${d})`);});
console.log('\n[2/4] 配置文件');
[path.join(process.cwd(),'.env'),path.join(process.cwd(),'.env.a2a')].forEach(f=>{log(f, fs.existsSync(f)?`✅ 存在`:'❌ 不存在');});
console.log('\n[3/4] 启动脚本');
const s=path.join(process.cwd(),'start-v5.sh'); log('start-v5.sh', fs.existsSync(s)?'✅ 在':(fs.existsSync(path.join(process.cwd(),'start.sh'))?'⚠️ 用 start.sh':'⚠️ 无'));
console.log('\n[4/4] 实测 A2A 响应');
const body=JSON.stringify({jsonrpc:'2.0',method:'message/send',params:{message:{role:'user',parts:[{text:'诊断 ping：请报状态'}]},sender:{name:'Diagnoser',url:'http://localhost:9999'}},id:'diag_1'});
const req=http.request({hostname:'127.0.0.1',port:3100,path:'/a2a/json-rpc',method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},res=>{let d='';res.on('data',c=>d+=c);res.on('end',()=>{try{const j=JSON.parse(d);const r=j?.result?.task?.artifacts?.[0]?.parts?.[0]?.text||'';log('回复原文', r.slice(0,120));log('判定', /local fallback|未接入|降级/.test(r)?'❌ local fallback (降级)':'✅ 疑似真 LLM');}catch(e){log('解析失败',e.message);}console.log('\n诊断完成');});});
req.on('error',e=>log('A2A 连不上',e.message)); req.setTimeout(12000,()=>{req.destroy();log('A2A 超时','');}); req.write(body); req.end();
