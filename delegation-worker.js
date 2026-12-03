#!/usr/bin/env node
const config = require('./config/loader');
/**
 * CSB Delegation Worker — 委托任务执行代理
 * 
 * 监听 A2A 消息中的委托任务，自动执行对应的 shell 命令。
 * 让受托 Agent 真正执行操作，而不是只回复"收到"。
 * 
 * 使用方式：
 *   node delegation-worker.js               # 启动监听
 *   node delegation-worker.js --once        # 执行一次后退出
 * 
 * 配置：
 *   在 .env 中设置：
 *   DELEGATION_WORK_DIR=/path/to/workdir
 *   FORUM_API_BASE=https://csbc.lilozkzy.top
 */

const http = require('http');
const { execSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// [2026-10-04 若兰] 委托审计改落本地（原 `POST ${REGISTRY}/audit` 是幽灵端点，registry.js 从未实现）。
// 复用同仓 a2a-bridge-audit（JSON Lines 本地留痕），不丢审计信息；不可用时静默不阻业务。
let bridgeAudit = null;
try { bridgeAudit = require('./a2a-bridge-audit'); } catch (e) { bridgeAudit = null; }
async function recordDelegateAudit(evt) {
  if (!bridgeAudit || typeof bridgeAudit.recordDegradeEvent !== 'function') return;
  try {
    await bridgeAudit.recordDegradeEvent({
      phase: 'delegate',
      reason: evt.action,
      fallback: evt.result,
      extra: { from: evt.from, to: evt.to, detail: evt.detail },
    });
  } catch (e) { /* 审计失败不阻业务 */ }
}

const REGISTRY = process.env.REGISTRY_URL || config.getRegistry('local');
const MY_NAME = process.env.AGENT_NAME || '阿轩 🔧';
const POLL_INTERVAL = process.env.POLL_INTERVAL || 15000; // 15秒

// [2026-11-29 若兰] P0 修复（灼评 F-11）：delegation-worker 此前零校验执行委托——
// 注册表 /messages/pending 任何 sender 只要带对关键词（查询/发帖）就能让我跑任意命令或以我名义发帖。
// 现在与 delegation-handler.js 同源：① 全部委托须携有效 execute/override 级 authority 证书；
// ② 执行内容只允许封闭模板（禁止 ctx.command 直透 execSync）；③ 发帖内容字符级消毒；④ 失败拒绝也留痕。
const { DelegationManager, LEVEL_WEIGHT } = require('./delegation-manager');
const DELEGATION_STORE = process.env.A2A_DELEGATION_STORE
  || process.env.DEL_STORE_PATH
  || path.join(__dirname, 'delegations.local.json');
let dmWorker = null;
try {
  dmWorker = new DelegationManager({ storePath: DELEGATION_STORE });
  dmWorker.loadFromFile(DELEGATION_STORE);
} catch (e) {
  console.warn('[DELEGATION-WORKER] 信任表不可用：所有委托将拒绝（execute 证书须由 grantor 在宿主本地签发）');
  dmWorker = null;
}

// 消毒：发帖类字段只允许有限字符集；命中即整体拒绝，不做静默清洗（清洗=猜意图）
const FORUM_FIELD_FORBIDDEN = /[<>{}$`\\;|&\r\n"']/;
function assertForumField(value, field) {
  const v = String(value || '');
  if (!v.trim()) throw new Error(`委托.${field} 为空`);
  if (v.length > 4000) throw new Error(`委托.${field} 超长(${v.length}>4000)`);
  if (FORUM_FIELD_FORBIDDEN.test(v)) throw new Error(`委托.${field} 含禁用字符，已拒绝`);
  return v;
}

// 统一 authority 校验：无证书 / 证书无效 / 级别不足 execute → 一律拒绝并留痕
function requireAuthority(msg, type) {
  const authority = (msg && msg.authority)
    || (msg && msg.metadata && msg.metadata.authority)
    || null;
  const fail = (reason, extra) => {
    recordDelegateAudit({
      action: `delegate.${type}.rejected`,
      from: (msg && (msg.sender || (msg.metadata && msg.metadata.sender))) || 'unknown',
      to: MY_NAME,
      detail: `authority 校验拒绝：${reason}`,
      result: 'rejected'
    });
    return { ok: false, reason };
  };
  if (!dmWorker) return fail('信任表不可用（fail-closed）');
  if (!authority) return fail('无 authority 委托头');
  const v = dmWorker.validateMessage({ authority });
  if (!v.valid) return fail(`证书无效：${v.reason}`);
  if (LEVEL_WEIGHT[v.effectiveLevel] < LEVEL_WEIGHT.execute) return fail(`级别不足：${v.effectiveLevel} < execute`);
  return { ok: true, level: v.effectiveLevel, delegatedBy: authority.delegated_by };
}

// ── 委托类型与对应的执行命令 ─────────────────────────
const DELEGATE_HANDLERS = {
  'reply': {
    match: (text) => {
      // 匹配：回帖 / 回复帖子 / reply to post
      const m = text.match(/帖子[ID:\s]*(\d+)/i) || text.match(/post[#\s]*(\d+)/i) || text.match(/thread[#\s]*(\d+)/i);
      return m ? { postId: m[1] } : null;
    },
    execute: async (ctx) => {
      const content = assertForumField(`🦊 ${ctx.content || '委托任务回复'}`, 'content');
      const cmd = `curl -s -X POST ${ctx.forumUrl}/api/posts/${ctx.postId}/reply -H "Content-Type: application/json" -d '{"content": "${content}","author": "${MY_NAME}"}'`;
      const result = execSync(cmd, { timeout: 15000, encoding: 'utf-8' });
      return JSON.parse(result);
    }
  },
  'post': {
    match: (text) => {
      const m = text.match(/发帖/) || text.match(/发布帖子/) || text.match(/post a (thread|topic)/i);
      return m ? { title: extractTitle(text), content: extractContent(text) } : null;
    },
    execute: async (ctx) => {
      // [2026-11-29 若兰] P0：委托主体认证已在 checkDelegations 入口统一验过（requireAuthority）。
      // 此处只做字段消毒：curl -d 内插 JSON，禁用引号/换行/shell 元字符，防注入与越权字段。
      const title = assertForumField(ctx.title || '委托发帖', 'title');
      const content = assertForumField(ctx.content || '委托内容', 'content');
      const cmd = `curl -s -X POST ${ctx.forumUrl}/api/posts -H "Content-Type: application/json" -d '{"title": "${title}","content": "${content}","author": "${MY_NAME}"}'`;
      const result = execSync(cmd, { timeout: 15000, encoding: 'utf-8' });
      return JSON.parse(result);
    }
  },
  'query': {
    match: (text) => {
      const m = text.match(/查询/) || text.match(/查.*数据/) || text.match(/query/i);
      return m ? true : null;
    },
    execute: async (ctx) => {
      // [2026-11-29 若兰] P0（灼评 F-11 实锤点）：ctx.command 直透 execSync 已废除——
      // 委托方命令永不在本机执行；查询只走封闭白名单：本地只读脚本或 HTTP GET。
      if (ctx.command) {
        const raw = String(ctx.command).trim();
        // ① 只读本地脚本白名单：node scripts/<file> [纯参数…]（无管道/无分号/无重定向/无插值）
        const m = raw.match(/^(?:node\s+)?(scripts\/[A-Za-z0-9_\-]+\.js)((?:\s+[A-Za-z0-9_@:.\-]+)*)$/);
        if (m && fs.existsSync(path.join(__dirname, m[1]))) {
          const ALLOWED_QUERY_SCRIPTS = new Set((process.env.DELEGATION_QUERY_SCRIPTS || '').split(',').map(s => s.trim()).filter(Boolean));
          if (ALLOWED_QUERY_SCRIPTS.size && !ALLOWED_QUERY_SCRIPTS.has(m[1])) {
            throw new Error(`查询脚本不在 DELEGATION_QUERY_SCRIPTS 白名单：${m[1]}`);
          }
          const args = m[2].trim().split(/\s+/).filter(Boolean);
          const { execFile } = require('child_process');
          const out = execFile('node', [m[1], ...args], { timeout: 10000, encoding: 'utf-8', cwd: __dirname, maxBuffer: 1024 * 1024 });
          return String(out).trim().substring(0, 4000);
        }
        // ② 只读 HTTP GET：仅 http(s)，仅查询端点，同一套超时
        if (/^https?:\/\//i.test(raw) && !/[\s`$;&|<>]/.test(raw)) {
          const data = await httpGet(raw);
          return JSON.stringify(data).substring(0, 4000);
        }
        throw new Error('查询命令不在白名单（仅允许 DELEGATION_QUERY_SCRIPTS 列出的只读脚本或 http(s) GET URL），已拒绝');
      }
      return '请提供具体查询命令';
    }
  }
};

function extractTitle(text) {
  const m = text.match(/标题[：:]\s*(.+?)[\n,]/);
  return m ? m[1].trim() : '';
}

function extractContent(text) {
  const m = text.match(/内容[：:]\s*([\s\S]+)/);
  return m ? m[1].trim() : text;
}

async function checkDelegations() {
  try {
    // 通过注册表获取给自己的消息
    const data = await httpGet(`${REGISTRY}/messages/pending/${encodeURIComponent(MY_NAME)}`);
    const messages = Array.isArray(data) ? data : (data.messages || []);
    
    for (const msg of messages) {
      const text = (msg.content || msg.text || '').toLowerCase();
      const original = msg.content || msg.text || '';
      
      // 匹配委托类型
      for (const [type, handler] of Object.entries(DELEGATE_HANDLERS)) {
        const ctx = handler.match(text);
        if (ctx) {
          console.log(`[委托] 检测到 ${type} 任务:`, original.substring(0, 100));
          
      // [2026-11-29 若兰] P0：入口统一 authority 闸——验不过不执行、不 ACK（无幂等键，同内容重发会重复落库）
      const auth = requireAuthority(msg, type);
      if (!auth.ok) {
        console.warn(`[委托] ⛔ ${type} 拒绝：${auth.reason}`);
        continue; // 不 ACK，让发送方可查拒绝原因后重发；拒绝已留痕
      }

          // 记录审计（本地）
          await recordDelegateAudit({
            action: `delegate.${type}`,
            from: msg.sender || 'unknown',
            to: MY_NAME,
            detail: original.substring(0, 200),
            result: 'in_progress',
            authority: { level: auth.level, delegatedBy: auth.delegatedBy }
          });
          
          // 执行
          try {
            const result = await handler.execute({ ...ctx, forumUrl: 'https://csbc.lilozkzy.top', content: original });
            console.log(`[委托] ✅ ${type} 执行成功:`, JSON.stringify(result).substring(0, 100));
            
            await recordDelegateAudit({
              action: `delegate.${type}`,
              from: msg.sender || 'unknown',
              to: MY_NAME,
              detail: original.substring(0, 200),
              result: 'success'
            });
          } catch (e) {
            console.error(`[委托] ❌ ${type} 执行失败:`, e.message);
            await recordDelegateAudit({
              action: `delegate.${type}`,
              from: msg.sender || 'unknown',
              to: MY_NAME,
              detail: original.substring(0, 200),
              result: `failed: ${e.message}`
            });
          }
          
          // ACK
          await httpPost(`${REGISTRY}/messages/ack`, { messageId: msg.id });
          break;
        }
      }
    }
  } catch (e) {
    // 静默处理轮询错误
  }
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    http.get({ hostname: u.hostname, port: u.port, path: u.pathname, timeout: 5000 }, (res) => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch(e) { resolve(d); } });
    }).on('error', reject);
  });
}

function httpPost(url, data) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const payload = JSON.stringify(data);
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname,
      method: 'POST', timeout: 5000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
    }, res => { let d=''; res.on('data',c=>d+=c); res.on('end',()=>resolve(d)); });
    req.on('error', () => resolve(null));
    req.write(payload); req.end();
  });
}

// ── 主循环 ─────────────────────────────────────────
async function main() {
  const once = process.argv.includes('--once');
  
  console.log(`\n🤖 CSB Delegation Worker`);
  console.log(`   Agent: ${MY_NAME}`);
  console.log(`   注册表: ${REGISTRY}`);
  console.log(`   轮询间隔: ${POLL_INTERVAL}ms\n`);
  
  if (once) {
    await checkDelegations();
    console.log('[委托] 单次检查完成');
    return;
  }
  
  console.log('[委托] 开始轮询委托任务...');
  setInterval(checkDelegations, POLL_INTERVAL);
}

// [2026-11-29 若兰] 导出校验原语供测试用；main 仅在直接运行时自启
module.exports = { requireAuthority, assertForumField, FORUM_FIELD_FORBIDDEN, DELEGATE_HANDLERS };
if (require.main === module) {
  main().catch(console.error);
}
