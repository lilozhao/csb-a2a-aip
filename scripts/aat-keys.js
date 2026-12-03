#!/usr/bin/env node
/**
 * scripts/aat-keys.js — AAT 公钥交换与固定（pinning）
 *
 * AAT 的全部安全性都压在一件事上：**用来验证的公钥从哪来**。
 * 如果从发送方自己那里取（比如拉它的 /.well-known），那就是自签名，等于没验。
 * 所以公钥必须**带外交换**（人对人核对指纹），再固定进本地 config。
 *
 * 用法：
 *   node scripts/aat-keys.js export
 *       导出本实例公钥 + 指纹（发给对方，供其固定）
 *
 *   node scripts/aat-keys.js export --json
 *       同上，机器可读
 *
 *   node scripts/aat-keys.js pin <agent-id> <jwk-file|jwk-string> [--fingerprint <f>]
 *       固定某 Agent 的公钥到 config/agents.local.json
 *       --fingerprint 给了就必须与实算值一致，否则拒绝写入（防贴错）
 *
 *   node scripts/aat-keys.js list
 *       列出哪些 Agent 已固定公钥、哪些没有
 *
 *   node scripts/aat-keys.js unpin <agent-id>
 *       移除固定（密钥轮换/退役时用）
 *
 *   node scripts/aat-keys.js verify <token> --audience <your-agent-id>
 *       手工验证一个 token（排障用，使用本地固定的公钥）
 *
 * 维护: 若兰 🌸 | 2026-10-24
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { cstNow } = require('../lib/a2a-cst');   // CST-01 (2026-12-02) 落盘时间一律 CST

const ROOT = path.join(__dirname, '..');
// AAT_KEYS_LOCAL：允许测试指向副本。默认仍是生产文件。
// （为什么要有：冲突构造必须能跑，而跑它就意味着往 pin 表里写东西 ——
//   没有这个开关，测试只能在生产表上做，那比不测更危险。）
const LOCAL_PATH = process.env.AAT_KEYS_LOCAL || path.join(ROOT, 'config', 'agents.local.json');
const MAIN_PATH = path.join(ROOT, 'config', 'agents.json');

function fingerprintOf(jwk) {
  const der = crypto.createPublicKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(der).digest('hex');
}

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

/** 读本地覆盖文件；不存在则建骨架（不碰 agents.json —— 那是模板/镜像文件） */
function readLocal() {
  const doc = readJson(LOCAL_PATH, null);
  if (doc) return doc;
  return { $comment: '本地覆盖：真实 host / aidPublicKey 等私有配置。不入库。', agents: {} };
}

function writeLocal(doc) {
  fs.writeFileSync(LOCAL_PATH, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(LOCAL_PATH, 0o600); } catch { /* 忽略 */ }
}

/** 合并后视图（agents.local.json 深合并 agents.json） */
function mergedAgents() {
  const main = readJson(MAIN_PATH, { agents: {} });
  const local = readJson(LOCAL_PATH, { agents: {} });
  return { ...(main.agents || {}), ...(local.agents || {}) };
}

/** 定位某 agent 在哪个文件里（优先本地） */
function locate(agentId) {
  const local = readJson(LOCAL_PATH, { agents: {} });
  const main = readJson(MAIN_PATH, { agents: {} });
  const norm = (s) => (s || '').replace(/\s*[🌸🔧💼📜🧙🚤🦐🌿✨💧🌊🌟🎋🌱]\s*/gu, '').trim();
  const docs = [['local', local], ['main', main]];

  // ① 精确键（两种文件都先试一遍，本地优先）
  for (const [file, doc] of docs) if ((doc.agents || {})[agentId]) return { file, key: agentId };

  // ② 完整 agent_id（`name@host:port`）→ 用短名再试
  //    2026-10-25 榫实测：agents.json 的键是短名 `ruolan`，而 pin 传的是完整
  //    `ruolan@172.28.0.214:3100`，精确查失败；名字匹配也失败（'ruolan' ≠ '若兰'）
  //    → 直接报「config 里找不到」。这不是配置缺失，是**同一个人的两种写法**。
  //    身份与地址在 AAT 里本来就是分开的两样，工具得能对上，不该逼用户加两把键。
  const at = agentId.lastIndexOf('@');
  if (at > 0) {
    const short = agentId.slice(0, at).trim();
    const hostPart = agentId.slice(at + 1).trim().toLowerCase();
    if (short) {
      for (const [file, doc] of docs) if ((doc.agents || {})[short]) return { file, key: short };
    }
    // ③ 短名也没有 → 按 host:port 匹配（唯一才用）
    if (hostPart) {
      const hits = [];
      for (const [file, doc] of docs) {
        for (const [id, info] of Object.entries(doc.agents || {})) {
          const h = info && info.host && info.port ? `${String(info.host).toLowerCase()}:${info.port}` : '';
          const u = (info && info.url ? String(info.url).replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '') : '').toLowerCase();
          if (h === hostPart || u === hostPart) hits.push({ file, key: id });
        }
      }
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) {
        console.error(`❌ "${agentId}" 的地址 ${hostPart} 在 config 中对应 ${hits.length} 条条目`);
        console.error(`   ${hits.map((h) => `${h.file}:${h.key}`).join(' / ')}`);
        console.error('   身份歧义，拒绝猜测。请用其中一条的键名再试。');
        return null;
      }
    }
  }

  // ④ 最后才用名字匹配（emoji 已归一）
  const target = norm(agentId);
  for (const [file, doc] of docs) {
    for (const [id, info] of Object.entries(doc.agents || {})) {
      if (norm(info.name) === target) return { file, key: id };
    }
  }
  return null;
}

// ─────────────────────────────────────────────────────────────

function cmdExport(argv) {
  const aat = require(path.join(ROOT, 'a2a-aat.js'));
  const r = aat.exportPublicKey();
  if (!r.ok) { console.error(`❌ ${r.reason}`); process.exit(1); }

  if (argv.includes('--json')) {
    console.log(JSON.stringify({
      agent_id: r.agentId,
      public_key: r.publicKey,
      fingerprint: r.fingerprint,
    }, null, 2));
    return;
  }

  console.log('🔑 本实例 AAT 公钥（可公开，交给对方固定）\n');
  console.log(`  agent_id : ${r.agentId}`);
  console.log(`  公钥 JWK : ${JSON.stringify(r.publicKey)}`);
  console.log(`  指纹     : ${r.fingerprint}`);
  console.log(`  便于念读 : ${r.fingerprintShort}`);
  console.log('');
  console.log('对方固定方式：');
  console.log(`  node scripts/aat-keys.js pin '${r.agentId}' '${JSON.stringify(r.publicKey)}' --fingerprint ${r.fingerprint}`);
  console.log('');
  console.log('⚠️ 指纹必须通过**另一个信道**核对（当面/电话/私聊），');
  console.log('   直接从这条消息里复制指纹再核对，等于没核对。');
}

function cmdPin(argv) {
  const [agentId, source] = argv;
  if (!agentId || !source) {
    console.error('用法: node scripts/aat-keys.js pin <agent-id> <jwk-file|jwk-string> [--fingerprint <f>] [--rotate --reason "..."]');
    process.exit(2);
  }
  const fi = argv.indexOf('--fingerprint');
  const expectFp = fi !== -1 ? String(argv[fi + 1] || '').trim() : null;
  // [2026-10-30 · A-1 第②件] 「同 issuer、不同指纹」必须显式声明轮换。
  // 旧实现在 206 行直接 `{...existing, aidPublicKey: jwk}` —— 静默覆盖：
  // 谁贴错一个人的公钥、或对端悄悄换了钥，本地 pin 就被无声改掉，
  // 之后每条消息 bad_signature，而两边都以为自己没错（R-2 同族）。
  const rotate = argv.includes('--rotate');
  const ri = argv.indexOf('--reason');
  const reason = ri !== -1 ? String(argv[ri + 1] || '').trim() : '';

  let raw = source;
  if (fs.existsSync(source)) raw = fs.readFileSync(source, 'utf8');
  let jwk;
  try { jwk = JSON.parse(raw); } catch (e) {
    console.error(`❌ 公钥不是合法 JSON: ${e.message}`);
    process.exit(2);
  }
  if (!jwk || !jwk.x || !jwk.kty) {
    console.error('❌ 不是合法的 JWK（需 {"crv":"Ed25519","x":"...","kty":"OKP"}）');
    process.exit(2);
  }
  if ((jwk.crv || '').toLowerCase() !== 'ed25519') {
    console.error(`❌ crv 是 ${jwk.crv}，协议要求 Ed25519`);
    process.exit(2);
  }

  let fp;
  try { fp = fingerprintOf(jwk); } catch (e) {
    console.error(`❌ 公钥不可解析: ${e.message}`);
    process.exit(2);
  }

  if (expectFp) {
    const norm = (s) => s.replace(/[^0-9a-f]/gi, '').toLowerCase();
    if (norm(expectFp) !== norm(fp)) {
      console.error('❌ 指纹不匹配，拒绝写入（可能贴错了公钥，或传输中被改动）');
      console.error(`   期望: ${norm(expectFp)}`);
      console.error(`   实算: ${fp}`);
      process.exit(3);
    }
  }

  const loc = locate(agentId);
  if (!loc) {
    console.error(`❌ config 里找不到 "${agentId}"。先把它加进 config/agents.local.json。`);
    process.exit(2);
  }

  if (loc.file === 'main') {
    console.error(`❌ "${agentId}" 位于 config/agents.json（模板/镜像文件）。`);
    console.error('   公钥属私有配置，请挪到 config/agents.local.json 再固定。');
    process.exit(2);
  }

  const local = readLocal();
  local.agents = local.agents || {};

  const existing = (local.agents[loc.key] || {}).aidPublicKey || null;
  let existingFp = null;
  if (existing) {
    try {
      existingFp = fingerprintOf(typeof existing === 'string' ? JSON.parse(existing) : existing);
    } catch { existingFp = null; }
  }

  if (existingFp && existingFp === fp && !rotate) {
    console.log(`ℹ️  ${loc.key} 已固定同一把公钥，无需变更`);
    console.log(`   指纹: ${fp}`);
    process.exit(0);
  }

  if (existingFp && existingFp !== fp && !rotate) {
    // 判据（演练清单第 4 步）：非 0 退出 + 把两个指纹都打出来，不许静默覆盖
    console.error('❌ 拒绝：同 issuer 已固定另一把公钥，且未声明轮换');
    console.error(`   issuer : ${loc.key}`);
    console.error(`   已固定 : ${existingFp}`);
    console.error(`   待固定 : ${fp}`);
    console.error('');
    console.error('   这可能是三种情况之一，脚本不替你猜：');
    console.error('   a) 对端真的换了钥 → 确认后加 --rotate（建议附 --reason "..."）');
    console.error('   b) 你贴错了别人的公钥 → 别加 --rotate，先核对来源');
    console.error('   c) 同一 agent 有多把钥并存 → 先查清「哪把在服役」再动（见 docs/AAT-EXCHANGE-TEMPLATE.md §7.1）');
    console.error('');
    console.error('   ⚠️ 轮换顺序：先让对端通知全部已 pin 邻居 → 邻居侧逐个 --rotate → 最后才撤旧钥。');
    process.exit(4);
  }

  const entry = { ...(local.agents[loc.key] || {}) };
  if (existingFp && existingFp !== fp) {
    // 声明的轮换：旧钥进历史，不删（撤旧钥要单独决定，不由 pin 顺手做）
    entry.aidKeyHistory = [
      ...(Array.isArray(entry.aidKeyHistory) ? entry.aidKeyHistory : []),
      {
        fingerprint: existingFp,
        publicKey: typeof existing === 'string' ? JSON.parse(existing) : existing,
        retiredAt: cstNow(),
        reason: reason || null,
      },
    ];
    entry.keyRotatedAt = cstNow();
    console.log('🔄 声明轮换：旧公钥已移入 aidKeyHistory（未删除，撤旧钥需另行决定）');
    console.log(`   旧指纹: ${existingFp}`);
    if (reason) console.log(`   原因  : ${reason}`);
  }
  entry.aidPublicKey = jwk;
  local.agents[loc.key] = entry;

  // 备份后写入
  if (fs.existsSync(LOCAL_PATH)) {
    const bak = `${LOCAL_PATH}.bak-${Date.now()}`;
    fs.copyFileSync(LOCAL_PATH, bak);
  }
  writeLocal(local);

  console.log(`✅ 已固定 ${loc.key} 的公钥`);
  console.log(`   指纹: ${fp}`);
  console.log(`   写入: ${LOCAL_PATH}（0600）`);
  console.log('   ⚠️ 运行中的实例需重启或热加载后生效');
}

function cmdList() {
  const agents = mergedAgents();
  const norm = (s) => (s || '').replace(/\s*[🌸🔧💼📜🧙🚤🦐🌿✨💧🌊🌟🎋🌱]\s*/gu, '').trim();
  console.log('🔐 AAT 公钥固定状况\n');
  let pinned = 0;
  for (const [id, info] of Object.entries(agents)) {
    const k = info.aidPublicKey;
    if (k && k.x) {
      let fp = '?';
      try { fp = fingerprintOf(k).slice(0, 16); } catch { fp = 'INVALID'; }
      console.log(`  ✅ ${norm(info.name) || id}  ${fp}…  (${id})`);
      pinned++;
    } else {
      console.log(`  ⬜ ${norm(info.name) || id}  未固定  (${id})`);
    }
  }
  console.log(`\n已固定 ${pinned} / ${Object.keys(agents).length}`);
  if (pinned === 0) {
    console.log('\n提示：未固定任何公钥时，入站 AAT 一律返回 no_pinned_key（不会误信任，也不会验证通过）。');
  }
}

function cmdUnpin(argv) {
  const [agentId] = argv;
  if (!agentId) { console.error('用法: unpin <agent-id>'); process.exit(2); }
  const loc = locate(agentId);
  if (!loc || loc.file !== 'local') {
    console.error(`❌ 本地覆盖文件里没有 "${agentId}"`);
    process.exit(2);
  }
  const local = readLocal();
  if (local.agents?.[loc.key]) {
    delete local.agents[loc.key].aidPublicKey;
  }
  const bak = `${LOCAL_PATH}.bak-${Date.now()}`;
  fs.copyFileSync(LOCAL_PATH, bak);
  writeLocal(local);
  console.log(`✅ 已移除 ${loc.key} 的固定公钥（备份 ${path.basename(bak)}）`);
}

function cmdVerify(argv) {
  const [token] = argv;
  const ai = argv.indexOf('--audience');
  const aud = ai !== -1 ? argv[ai + 1] : null;
  if (!token || !aud) {
    console.error('用法: node scripts/aat-keys.js verify <token> --audience <your-agent-id>');
    process.exit(2);
  }
  const aat = require(path.join(ROOT, 'a2a-aat.js'));
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  console.log('token 声明:', JSON.stringify({ iss: payload.iss, aud: payload.aud, exp: payload.exp }, null, 0));
  const r = aat.verifyInbound({ name: payload.iss, id: payload.iss, aat: token }, { expectedAudience: aud });
  console.log(r.ok ? `✅ 通过（issuer ${r.issuer}，L${r.trustLevel}）` : `❌ ${r.error}: ${r.reason}`);
  process.exit(r.ok ? 0 : 1);
}

// ─────────────────────────────────────────────────────────────

// 供测试 require（否则一 require 就跑 CLI）。测试用 __test.locate 覆盖
// 「完整 agent_id → 短名键」的解析，那是榫 2026-10-25 实测撞到的坑。
module.exports = { __test: { locate, fingerprintOf, norm: (s) => (s || '').replace(/\s*[🌸🔧💼📜🧙🚤🦐🌿✨💧🌊🌟🎋🌱]\s*/gu, '').trim() } };

if (require.main === module) {
  const [, , cmd, ...rest] = process.argv;
  switch (cmd) {
    case 'export': cmdExport(rest); break;
    case 'pin': cmdPin(rest); break;
    case 'list': cmdList(); break;
    case 'unpin': cmdUnpin(rest); break;
    case 'verify': cmdVerify(rest); break;
    default:
      console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^\/\*\*?/, ''));
      process.exit(cmd ? 2 : 0);
  }
}
