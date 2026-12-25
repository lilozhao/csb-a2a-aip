#!/usr/bin/env node
/**
 * tests/registry-edges.test.js — 工作项 01 `/edges` 的五条可复算验收
 *
 * 验收口径来自知微 2026-12-25 需求单 v1（工作项 01）：
 *   a) 带票 POST → 200；GET /edges?to=<AID> 回读同一 id 与字段
 *   b) 无票或 aud 不符 → 401/403，且**落一行拒绝账**
 *   c) PUT / DELETE → 404
 *   d) 同一 id 连置两次状态 → seq 递增、prev_hash 指向前行；
 *      改任一行后校验报 chain_broken（**不静默 0**）
 *   e) 文件读不到时接口给「原因」，不给 0
 *
 * 外加三条口径（已拍板）：
 *   f) 未获本人授权默认停 pending（开边即 pending，不自动 declined）
 *   g) accepted 只能本人签；无绑定人类的 agent 只能签 agent_accepted
 *   h) 两表隔离：写 /edges 不动 agents 的 endorsedBy / endorsementDepth
 *
 * 本测试起**真进程 + 真 HTTP + 真 AAT 票**（用本仓 a2a-aat 真实签发），
 * 不 mock —— mock 边界正是「测试绿、服务红」的藏身处。
 *
 * 跑法：node tests/registry-edges.test.js
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const REPO = path.join(__dirname, '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'edges-'));
const PORT = 39500 + Math.floor(Math.random() * 1500);   // 独立端口段：避开其它测试的 37000/38000 段
const EDGES_DIR = path.join(DATA, 'edges');

let pass = 0, fail = 0;
const lines = [];
function check(name, cond, detail) {
  if (cond) { pass++; lines.push(`  ✅ ${name}`); }
  else { fail++; lines.push(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
}

function req(method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({
      host: '127.0.0.1', port: PORT, path: p, method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers } : headers,
    }, (res) => {
      let buf = '';
      res.on('data', d => buf += d);
      res.on('end', () => { let j = null; try { j = JSON.parse(buf); } catch {} resolve({ status: res.statusCode, json: j, text: buf }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async function main() {
  // ── 准备：给三个 agent 签发真实 AAT 票 ──
  const aat = require(path.join(REPO, 'a2a-aat.js'));
  const crypto = require('crypto');
  const KEY_DIR = path.join(DATA, 'keys');
  fs.mkdirSync(KEY_DIR, { recursive: true });

  // 三个测试身份：介绍人 by / 被引方 to / 无关第三方
  const identities = ['by-agent', 'to-agent', 'third-agent'];
  const keys = {};
  for (const name of identities) {
    const kp = crypto.generateKeyPairSync('ed25519');
    const pem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' });
    const kf = path.join(KEY_DIR, `${name}.pem`);
    fs.writeFileSync(kf, pem, { mode: 0o600 });
    const jwk = kp.publicKey.export({ format: 'jwk' });
    keys[name] = { kid: name, x: jwk.x, crv: jwk.crv, kty: jwk.kty, file: kf };
  }

  // 把公钥 pin 进 config（registry 的验签走 pin 表）
  const cfgPath = path.join(REPO, 'config', 'agents.local.json');
  const cfgOrig = fs.readFileSync(cfgPath, 'utf8');
  const cfg = JSON.parse(cfgOrig);
  cfg.agents = cfg.agents || {};
  for (const name of identities) {
    // 注意：pin 表按 host 选钥。三个身份若同 host 不同钥，会触发「多主体歧义」拒绝
    //   （那是安全设计在正常工作）→ 这里给每个身份不同 host。
    cfg.agents['edges-' + name] = {
      name, host: `127.0.0.${identities.indexOf(name) + 1}`, port: 3100,
      aidPublicKey: { crv: keys[name].crv, x: keys[name].x, kty: keys[name].kty },
      agentId: `${name}@127.0.0.${identities.indexOf(name) + 1}:3100`,
    };
  }
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

  const child = spawn(process.execPath, [path.join(REPO, 'registry.js')], {
    env: {
      ...process.env, REGISTRY_PORT: String(PORT), A2A_DATA_DIR: DATA,
      A2A_EDGES_DIR: EDGES_DIR, REGISTRY_WRITE_AUTH: 'off',
      // 身份写者锁是**仓库级单例**（csb-identity/data/.writer.lock，不随 A2A_DATA_DIR 变），
      //   并行跑时多个 registry 抢同一把锁 → 抢不到的那个降级 → 本测试被环境拖红。
      A2A_IDENTITY_DATA: path.join(DATA, 'identity'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let boot = '';
  child.stdout.on('data', d => boot += d);
  child.stderr.on('data', d => boot += d);

  let up = false;
  for (let i = 0; i < 60; i++) {
    try { await req('GET', '/agents'); up = true; break; } catch { await sleep(120); }
  }
  if (!up) {
    console.error('❌ registry 起不来:\n' + boot.slice(-900));
    child.kill('SIGKILL');
    fs.writeFileSync(cfgPath, cfgOrig);
    process.exit(1);
  }

  // 签票工具：走 csb-security 的 createAAT（真实 Ed25519 签名，与生产同一套签发侧）
  const aatLib = require(path.join(REPO, '..', 'csb-security', 'lib', 'identity', 'aat.js'));
  const mint = (name, aud) => {
    const priv = crypto.createPrivateKey(fs.readFileSync(keys[name].file, 'utf8'));
    return aatLib.createAAT({
      privateKey: priv,
      issuer: `${name}@127.0.0.${identities.indexOf(name) + 1}:3100`,
      audience: aud,
      capabilities: ['registry.edges'],
      ttl: 120,
      kid: name,
    });
  };

  const EDGES_AUD = `registry@127.0.0.1:${PORT}`;
  const hBy = (name) => ({ 'x-csb-aat': mint(name, EDGES_AUD) });

  try {
    // ───────── a) 带票 POST → 200；GET 回读同一 id 与字段 ─────────
    let r = await req('POST', '/edges', {
      from: 'to-agent@127.0.0.2:3100',
      to: 'third-agent@127.0.0.3:3100',
      by: 'by-agent@127.0.0.1:3100',
      thread: 'https://csbc.lilozkzy.top/thread/1798091904259',
      note: '知微的借鉴卡 001',
      authorAgent: 'by-agent@127.0.0.1:3100',
    }, hBy('by-agent'));
    check('a1 带票 POST /edges → 200', r.status === 200, 'http=' + r.status + ' ' + (r.text || '').slice(0, 160));
    const edgeId = r.json && r.json.edge && r.json.edge.id;
    check('a2 返回里有 id 与 seq', !!edgeId && r.json.edge.seq === 1, JSON.stringify(r.json && r.json.edge));

    r = await req('GET', `/edges?to=third-agent@127.0.0.3:3100`);
    check('a3 GET /edges?to= 回读同一 id', r.status === 200 && (r.json.edges || []).some(e => e.id === edgeId),
      JSON.stringify(r.json && r.json.edges));
    const got = (r.json.edges || []).find(e => e.id === edgeId);
    check('a4 回读字段一致（from/to/by/thread/note）',
      got && got.from === 'to-agent@127.0.0.2:3100' && got.to === 'third-agent@127.0.0.3:3100'
      && got.by === 'by-agent@127.0.0.1:3100' && got.note === '知微的借鉴卡 001',
      JSON.stringify(got));

    // ───────── f) 未获本人授权默认停 pending（不自动 declined）─────────
    check('f1 开边即 pending（不自动 declined）', got && got.status === 'pending', String(got && got.status));

    // ───────── b) 无票 / aud 不符 → 401/403 + 落拒绝账 ─────────
    const rejBefore = (fs.existsSync(path.join(EDGES_DIR, 'rejections.jsonl'))
      ? fs.readFileSync(path.join(EDGES_DIR, 'rejections.jsonl'), 'utf8').split('\n').filter(Boolean).length : 0);
    r = await req('POST', '/edges', { from: 'a', to: 'b', by: 'c', authorAgent: 'by-agent@127.0.0.1:3100' });
    check('b1 无票 → 401', r.status === 401, 'http=' + r.status);
    const rejAfter = (fs.existsSync(path.join(EDGES_DIR, 'rejections.jsonl'))
      ? fs.readFileSync(path.join(EDGES_DIR, 'rejections.jsonl'), 'utf8').split('\n').filter(Boolean).length : 0);
    check('b2 拒绝落了账（kind 分科目）', rejAfter === rejBefore + 1, `${rejBefore} → ${rejAfter}`);
    const rejRows = fs.readFileSync(path.join(EDGES_DIR, 'rejections.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    check('b3 拒绝账带 edges.* 的 kind（不并进 endorsement）',
      rejRows.some(x => String(x.kind || '').startsWith('edges.')), JSON.stringify(rejRows.map(x => x.kind)));

    // aud 与署名主体不一致 → 403
    // aud 不锚定本注册表 → 403（票不是开给这里的）
    //   用 by-agent 自己的钥签（iss==authorAgent 过得去），只有 aud 这一项不对
    const badAud = mint('by-agent', 'someone-else@127.0.0.9:3100');
    r = await req('POST', '/edges', { from: 'x@127.0.0.9:3100', to: 'y@127.0.0.9:3100', by: 'by-agent@127.0.0.1:3100', authorAgent: 'by-agent@127.0.0.1:3100' },
      { 'x-csb-aat': badAud });
    check('b4 aud 不锚定本注册表 → 403', r.status === 403, 'http=' + r.status + ' ' + (r.text || '').slice(0, 140));
    check('b4b 拒因说的是「受众」', r.json && /受众|aud/i.test(String(r.json.reason || '')), String(r.json && r.json.reason));

    // by 与签名主体不一致 → 403（不能替别人声明「我介绍了」）
    r = await req('POST', '/edges', {
      from: 'p@127.0.0.9:3100', to: 'q@127.0.0.9:3100',
      by: 'third-agent@127.0.0.3:3100',                 // by 写的是别人
      authorAgent: 'by-agent@127.0.0.1:3100',          // 签名主体是 by-agent
    }, hBy('by-agent'));
    check('b5 by 与签名主体不一致 → 403（不能替别人声明介绍）', r.status === 403,
      'http=' + r.status + ' ' + (r.text || '').slice(0, 140));

    // ───────── c) PUT / DELETE → 404 ─────────
    r = await req('PUT', `/edges/${edgeId}`, { status: 'accepted' }, hBy('to-agent'));
    check('c1 PUT /edges/:id → 404', r.status === 404, 'http=' + r.status);
    r = await req('DELETE', `/edges/${edgeId}`, null, hBy('to-agent'));
    check('c2 DELETE /edges/:id → 404', r.status === 404, 'http=' + r.status);
    r = await req('PUT', '/edges', { status: 'accepted' }, hBy('to-agent'));
    check('c3 PUT /edges → 404', r.status === 404, 'http=' + r.status);

    // ───────── g) accepted 只能本人签 ─────────
    r = await req('POST', `/edges/${edgeId}/status`, { status: 'accepted', humanId: '某人类', authorAgent: 'by-agent@127.0.0.1:3100' }, hBy('by-agent'));
    check('g1 发起方替被引方签 accepted → 403', r.status === 403, 'http=' + r.status + ' ' + (r.text || '').slice(0, 120));

    // agent_accepted：被引方自签（无绑定人类）
    r = await req('POST', `/edges/${edgeId}/status`, { status: 'agent_accepted', authorAgent: 'third-agent@127.0.0.3:3100' }, hBy('third-agent'));
    check('g2 被引方自签 agent_accepted → 200', r.status === 200, 'http=' + r.status + ' ' + (r.text || '').slice(0, 160));
    const st2 = r.json && r.json.status;
    check('g3 状态行带 signedBy（agent: 前缀）', st2 && String(st2.signedBy).startsWith('agent:'), JSON.stringify(st2));
    // [2026-12-25 · 若兰口径] agent_accepted 的 signedBy 必须**带域标识**（含 host:port）
    check('g3b agent_accepted 的 signedBy 带域标识（若兰口径：agent:<AID>@<domain>）',
      st2 && /^agent:[^@]+@[^@]+:\d+$/.test(String(st2.signedBy)),
      String(st2 && st2.signedBy));

    // 无绑定人类却要 accepted → 403
    r = await req('POST', `/edges/${edgeId}/status`, { status: 'accepted', authorAgent: 'third-agent@127.0.0.3:3100' }, hBy('third-agent'));
    check('g4 无绑定人类签 accepted → 403', r.status === 403, 'http=' + r.status);

    // ───────── d) seq 递增 + prev_hash 指向前行 ─────────
    const ledgerPath = path.join(EDGES_DIR, 'introductions.jsonl');
    const rows = fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    check('d1 账本是只追加的（行数 = 1 开边 + 1 状态）', rows.length === 2, '行数=' + rows.length);
    check('d2 seq 递增连续', rows[0].seq === 1 && rows[1].seq === 2, JSON.stringify(rows.map(x => x.seq)));
    const crypto2 = require('crypto');
    const rowHash = (rr) => { const { __line, ...rest } = rr; return crypto2.createHash('sha256').update(JSON.stringify(rest)).digest('hex'); };
    check('d3 第二行 prev_hash 指向前行 hash', rows[1].prev_hash === rowHash(rows[0]),
      `${String(rows[1].prev_hash).slice(0, 12)} vs ${rowHash(rows[0]).slice(0, 12)}`);

    // 改任一行 → chain_broken（不静默 0）
    const tampered = JSON.parse(JSON.stringify(rows));
    tampered[0].note = '被改过了';
    fs.writeFileSync(ledgerPath, tampered.map(x => JSON.stringify(x)).join('\n') + '\n');
    r = await req('GET', '/edges');
    check('d4 篡改后 GET /edges 报 chain_broken（不静默 0）',
      r.json && r.json.chainStatus === 'chain_broken' && r.json.chainReason,
      JSON.stringify(r.json && { cs: r.json.chainStatus, cr: r.json.chainReason }));
    check('d5 篡改后 total 仍给数但标了链坏', r.json && typeof r.json.total === 'number' && r.json.chainStatus !== 'ok');
    r = await req('GET', '/edges/count');
    check('d6 计数端点也报链坏（不打印 0）',
      r.json && r.json.chainStatus === 'chain_broken' && r.json.chainReason,
      JSON.stringify(r.json && { cs: r.json.chainStatus }));
    // 坏链上不许继续写
    r = await req('POST', `/edges/${edgeId}/status`, { status: 'declined', authorAgent: 'third-agent@127.0.0.3:3100' }, hBy('third-agent'));
    check('d7 链坏时写侧拒绝（409 chain_broken）', r.status === 409, 'http=' + r.status);

    // ① 单独验「seq 不连续」也要报 chain_broken（变异：不查 seq → 必须变红）
    const seqBroken = JSON.parse(JSON.stringify(rows));
    seqBroken[1].seq = 99;
    fs.writeFileSync(ledgerPath, seqBroken.map(x => JSON.stringify(x)).join('\n') + '\n');
    r = await req('GET', '/edges');
    check('d4c seq 被改 → 报 chain_broken（不静默 0）',
      r.json && r.json.chainStatus === 'chain_broken',
      JSON.stringify(r.json && { cs: r.json.chainStatus, cr: r.json.chainReason }));
    check('d4d 链坏的原因里点名 seq 或 prev_hash（能定位是哪一处坏了）',
      r.json && /seq|prev_hash/.test(String(r.json.chainReason || '')),
      String(r.json && r.json.chainReason));
    // 还原成正常账本继续后续用例
    fs.writeFileSync(ledgerPath, rows.map(x => JSON.stringify(x)).join('\n') + '\n');

    // ───────── e) 文件读不到 → 给原因不给 0 ─────────
    fs.unlinkSync(ledgerPath);
    fs.mkdirSync(path.join(EDGES_DIR, 'introductions.jsonl'), { recursive: true });   // 变成目录 → 读不了
    r = await req('GET', '/edges');
    check('e1 账本读不到 → 500 且给原因', r.status === 500 && r.json && r.json.reason && r.json.reason.length > 5,
      'http=' + r.status + ' ' + (r.text || '').slice(0, 160));
    check('e1b 原因是**有信息量**的（不是 "0" 这种占位）',
      r.json && !/^0$/.test(String(r.json.reason).trim()) && String(r.json.reason).length > 10,
      String(r.json && r.json.reason));
    check('e1c 原因里带路径或 errno（能定位）',
      r.json && /edges|introductions|ENOTDIR|EISDIR|ENOENT/i.test(String(r.json.reason)),
      String(r.json && r.json.reason));
    check('e2 读不到时 total 不是 0（是 null）', r.json && r.json.total === null, JSON.stringify(r.json && r.json.total));
    r = await req('GET', '/edges/count');
    check('e3 计数读不到 → 500 且 counts 为 null（不是 0）',
      r.status === 500 && r.json && r.json.counts === null, 'http=' + r.status + ' ' + (r.text || '').slice(0, 160));
    fs.rmSync(path.join(EDGES_DIR, 'introductions.jsonl'), { recursive: true, force: true });

    // ───────── i) 计数口径：三个数并列、各带分母、pending 单列 ─────────
    fs.rmSync(path.join(EDGES_DIR, 'introductions.jsonl'), { recursive: true, force: true });
    // 造三条边各一态：accepted（本人签）/ agent_accepted / declined
    const mk = async (from, to, by, who, status, humanId) => {
      const rr = await req('POST', '/edges', { from, to, by, authorAgent: by }, hBy(who));
      if (rr.status !== 200) return null;
      const sr = await req('POST', `/edges/${rr.json.edge.id}/status`,
        { status, humanId, authorAgent: to }, hBy(to.split('@')[0]));
      return sr.status === 200 ? rr.json.edge.id : null;
    };
    const e1 = await mk('a1@127.0.0.9:3100', 'third-agent@127.0.0.3:3100', 'by-agent@127.0.0.1:3100', 'by-agent', 'agent_accepted', null);
    const e2 = await mk('a2@127.0.0.9:3100', 'to-agent@127.0.0.2:3100', 'by-agent@127.0.0.1:3100', 'by-agent', 'accepted', '某人类');
    const e3 = await mk('a3@127.0.0.9:3100', 'by-agent@127.0.0.1:3100', 'by-agent@127.0.0.1:3100', 'by-agent', 'declined', null);
    check('i0 造三条边各一态（accepted/agent_accepted/declined）', !!(e1 && e2 && e3), `${e1} ${e2} ${e3}`);

    r = await req('GET', '/edges/count');
    check('i1 计数端点 200', r.status === 200, 'http=' + r.status);
    check('i2 三个数并列输出（accepted / agent_accepted / declined）',
      r.json && r.json.counts && 'accepted' in r.json.counts && 'agent_accepted' in r.json.counts && 'declined' in r.json.counts,
      JSON.stringify(r.json && r.json.counts));
    check('i3 各带分母（denom = 总边数）',
      r.json && typeof r.json.denom === 'number' && r.json.denom === 3,
      JSON.stringify(r.json && { denom: r.json.denom }));
    check('i4 三个数的值对（各 1）',
      r.json && r.json.counts.accepted === 1 && r.json.counts.agent_accepted === 1 && r.json.counts.declined === 1,
      JSON.stringify(r.json && r.json.counts));
    check('i5 pending 单列不混进那三个数',
      r.json && r.json.counts.pending === 0 && r.json.denom === 3,
      JSON.stringify(r.json && r.json.counts));

    // ── 区分「自报 authorAgent」与「验签 issuer」：authorAgent 只写名字（不带域），
    //    signedBy 必须仍带域（若兰口径）——证明它取的是密码学身份，不是自报。
    const bareName = 'bare-agent@127.0.0.9:3100';
    // 用 third-agent 的钥签，但 body 的 authorAgent 写成不带域的名字
    const rr2 = await req('POST', '/edges', {
      from: 'x@127.0.0.9:3100', to: 'third-agent@127.0.0.3:3100',
      by: 'third-agent@127.0.0.3:3100',
      authorAgent: 'third-agent',                    // 自报只写名字，不带域
    }, hBy('third-agent'));
    check('g5 带自报（名字不带域）也能开边（署名按 issuer 认）', rr2.status === 200,
      'http=' + rr2.status + ' ' + (rr2.text || '').slice(0, 140));
    if (rr2.status === 200) {
      const sr2 = await req('POST', `/edges/${rr2.json.edge.id}/status`, {
        status: 'agent_accepted', authorAgent: 'third-agent',
      }, hBy('third-agent'));
      const sb = sr2.json && sr2.json.status && sr2.json.status.signedBy;   // 注意别撞上 sr2.status（HTTP 码）
      check('g5b signedBy 取的是**验签 issuer**（带域），不是自报的名字',
        sb && /^agent:third-agent@127[.]0[.]0[.]3:3100$/.test(String(sb)),
        String(sb) + ' | http=' + sr2.status + ' ' + (sr2.text || '').slice(0, 160));
    }

    // ───────── h) 两表隔离 ─────────
    const regBefore = JSON.parse(fs.readFileSync(path.join(DATA, 'a2a_registry.json'), 'utf8'));
    const endorsedBefore = JSON.stringify((regBefore.agents || []).map(a => [a.name, a.endorsedBy, a.endorsementDepth]));
    r = await req('POST', '/edges', {
      from: 'p@127.0.0.1:3100', to: 'q@127.0.0.1:3100', by: 'by-agent@127.0.0.1:3100',
      authorAgent: 'by-agent@127.0.0.1:3100',
    }, hBy('by-agent'));
    check('h1 开边成功', r.status === 200, 'http=' + r.status);
    const regAfter = JSON.parse(fs.readFileSync(path.join(DATA, 'a2a_registry.json'), 'utf8'));
    check('h2 写 /edges 不动 agents 的 endorsedBy / endorsementDepth',
      endorsedBefore === JSON.stringify((regAfter.agents || []).map(a => [a.name, a.endorsedBy, a.endorsementDepth])));
    check('h3 /edges 的 accepted 不进 discovery 排序（agents 列表无该边）',
      !(regAfter.agents || []).some(a => a.name === 'q@127.0.0.1:3100'));
  } catch (e) {
    fail++; lines.push('  ❌ 异常: ' + (e && e.stack ? e.stack.split('\n')[0] : e));
  } finally {
    child.kill('SIGTERM');
    fs.writeFileSync(cfgPath, cfgOrig);   // 还原 pin 表
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  }

  console.log(lines.join('\n'));
  console.log(`\n通过: ${pass}  失败: ${fail}`);
  process.exit(fail > 0 ? 1 : 0);
})();
