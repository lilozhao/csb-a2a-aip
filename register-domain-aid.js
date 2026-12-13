#!/usr/bin/env node
/**
 * register-domain-aid.js — 一次性工具（2026-11-11 canonical 对齐）
 *
 * 用途：把身份层里的 agent_id 从「mingde@47.121.28.125:3100」对齐到
 *      canonical「mingde@csbc.lilozkzy.top:3100」，公钥沿用**对外已发布**的那把
 *      （csb-a2a-aip/data/mingde-private-key.pem → b2DKIM…），这样 peer 侧 pin 不用改。
 *
 * 与 csb-onboard.js 的差别：
 *   - 不生成新密钥（复用已有私钥）
 *   - 不落盘 aid.json（那份已经存在，agent_id 已是域名版）
 *   - 签名算法与 csb-onboard.js 一致：JSON.stringify(aid) 全字段签名（含 signature 之外的字段）
 *
 * 用法：node register-domain-aid.js [--service http://127.0.0.1:3099]
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { cstNow } = require('./lib/a2a-cst');   // CST-01 (2026-12-02) 落盘时间一律 CST

const ROOT = '/root/.openclaw/workspace/csb-a2a-aip';
const AID_PATH = path.join(ROOT, 'data', 'mingde-aid.json');
const KEY_PATH = path.join(ROOT, 'data', 'mingde-private-key.pem');
const SERVICE = (process.argv.includes('--service') ? process.argv[process.argv.indexOf('--service') + 1] : 'http://127.0.0.1:3099').replace(/\/$/, '');

const COVENANT_VERSION = 'csb-covenant-v1';
const COVENANT_HASH = 'GQTX2y45fYNqmGaiE56wsGlNGwNDY4HwhcXWzQn6hes=';

function jcs(v) {
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'boolean' || t === 'number' || t === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(jcs).join(',') + ']';
  if (t === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + jcs(v[k])).join(',') + '}';
  throw new Error('JCS: unsupported');
}
async function post(p, body, agentId) {
  const r = await fetch(SERVICE + p, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Id': agentId }, body: JSON.stringify(body) });
  let j = {}; try { j = await r.json(); } catch {}
  return { status: r.status, json: j };
}

(async () => {
  const privateKey = crypto.createPrivateKey(fs.readFileSync(KEY_PATH, 'utf8'));
  const publicJwk = crypto.createPublicKey(privateKey).export({ format: 'jwk' });
  const existing = JSON.parse(fs.readFileSync(AID_PATH, 'utf8'));
  const AGENT_ID = existing.agent_id;               // mingde@csbc.lilozkzy.top:3100
  const NAME = existing.name;                       // 明德
  const ENDPOINT = existing.endpoint;               // http://csbc.lilozkzy.top:3100/a2a/json-rpc
  const OWNER = 'lilozhao';

  console.log('agent_id =', AGENT_ID);
  console.log('pubkey x =', publicJwk.x);
  console.log('endpoint =', ENDPOINT);

  // 1) 认领保留名（claims「明德」已指向这把钥）
  const nm = NAME;
  const nonce = crypto.randomBytes(12).toString('hex');
  const timestamp = cstNow();
  const proof = { nonce, timestamp, sig: crypto.sign(null, Buffer.from(jcs({ name: nm, public_key: publicJwk, nonce, timestamp })), privateKey).toString('base64') };
  const c = await post('/reserved/claim', { name: nm, public_key: publicJwk, proof }, AGENT_ID);
  console.log('认领「' + nm + '」→', c.status, JSON.stringify(c.json).slice(0, 200));

  // 2) 自签 AID + 注册
  const aid = {
    csb_version: '1.0', agent_id: AGENT_ID, name: NAME, emoji: existing.emoji || '🎋',
    public_key: publicJwk, endpoint: ENDPOINT,
    created_at: cstNow(),
    expires_at: new Date(Date.now() + 365 * 864e5).toISOString(),
    trust_level: 'L0'
  };
  aid.signature = crypto.sign(null, Buffer.from(JSON.stringify(aid)), privateKey).toString('base64');
  const reg = await post('/identity/register', { aid, proof: { nonce: crypto.randomBytes(12).toString('hex'), timestamp: cstNow() }, owner: OWNER, passport_slug: 'mingde' }, AGENT_ID);
  console.log('注册 →', reg.status, JSON.stringify(reg.json).slice(0, 240));

  // 3) 签善良契约
  const covBody = { agent_id: AGENT_ID, covenant_version: COVENANT_VERSION, covenant_hash: COVENANT_HASH };
  const covSig = crypto.sign(null, Buffer.from(jcs(covBody)), privateKey).toString('base64');
  const cr = await post('/identity/' + encodeURIComponent(AGENT_ID) + '/covenant', { ...covBody, covenant_signed_at: cstNow(), covenant_sig: covSig }, AGENT_ID);
  console.log('签契约 →', cr.status, JSON.stringify(cr.json).slice(0, 200));
})();
