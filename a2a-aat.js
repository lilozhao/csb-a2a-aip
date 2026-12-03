/**
 * a2a-aat.js — AAT（Agent Attestation Token）消息级签名
 *
 * 解决什么：`sender.name` 是自述字段，谁都能填「明德」。握手只能证明
 *   「某台主机此刻通过了验证」，而且 TTL 只有 5 分钟。要长期、逐条消息地
 *   证明「这条消息确实出自持有该私钥的实例」，必须对消息签名。
 *
 * ─────────────────────────────────────────────────────────────
 * 设计铁律（2026-10-24）
 *
 *   1. **只认本地固定的公钥（pinning）**
 *      绝不从发送方那里取公钥来验自己的签名 —— 那是自签名，等于没验。
 *      公钥必须由主人通过带外信道交换后写进 `config/agents.local.json` 的 `aidPublicKey`。
 *
 *   2. **audience 必须锚定到本实例**
 *      `aud` 必须是我们的 agent_id。传 null 或不校验，等于允许一条
 *      本来发给明德的消息被我们当成「已认证」——受众混淆。
 *
 *   3. **失败必须说清是哪一种失败**
 *      没配公钥 / 公钥不可解析 / 签名不匹配 / 过期 / 重放 / 受众不符，
 *      六种错误码分开。今晚已经因为「混成一句 bad_public_key」误判过一轮。
 *
 *   4. **发送侧失败不影响发送**
 *      AAT 是增强项，不是可用性前提。签不出来就如实记账、消息照发。
 * ─────────────────────────────────────────────────────────────
 *
 * 版本: 1.0.0 | 2026-10-24 | 若兰
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { cstNow } = require('./lib/a2a-cst');   // CST-01 (2026-12-02) 落盘时间一律 CST

const AAT_TTL = 300;              // 5 分钟
const AAT_MAX_DRIFT = 300;        // iat 偏差上限
const AAT_MAX_CACHE = 5000;       // jti 缓存上限（防内存膨胀）

/**
 * 已见 jti（防重放）—— [2026-11-09 W-51] 从「进程内 Set」改为「进程内存 + 磁盘持久化」。
 *
 * 为什么必须持久化：原实现重启即清空，且 verifyAAT 只在 exp 未过期时查 jti
 * （见 csb-security/lib/identity/aat.js 第 3 步 exp 校验在 jti 之前），
 * 所以重启后、旧 token 还在 TTL 内的那段窗口里，重放是**可行的**。
 * 这不是理论问题：A2A 一天重启数次（保活脚本 + 手动重启）。
 *
 * 落盘时机：jti 变动即 append 一行（JSONL），不做全量重写 ——
 *   ① 崩溃安全：最多丢最后一行，不丢整表
 *   ② 写放大可控：每条 AAT 只追加 ~50 字节
 * 载入时机：进程启动时读一次，只保留**尚未过期**的 jti（按 exp 过滤，表不会无限长）。
 */
const AAT_JTI_FILE = process.env.AAT_JTI_FILE
  || path.join(process.env.A2A_DATA_DIR || path.join(__dirname, 'data'), 'aat-jti.jsonl');

/** 已见 jti（防重放）。进程内共享。 */
const _jtiCache = new Set();
const _jtiOrder = [];

/**
 * 启动时载入历史 jti（只保留未过期的）。
 * 坏行跳过并告警，绝不因为状态文件损坏而拒绝启动（与 learned-state 同策略）。
 */
function _loadJtiFromDisk(now = Date.now()) {
  let raw = '';
  try {
    raw = fs.readFileSync(AAT_JTI_FILE, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') {
      process.stderr.write(`[aat] jti 状态读取失败（${e.message}），按空状态处理: ${AAT_JTI_FILE}\n`);
    }
    return { loaded: 0, skipped: 0 };
  }
  const nowSec = Math.floor(now / 1000);
  let loaded = 0;
  let skipped = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      // 只留还有可能被重放的（未过期 + 在 drift 容忍内）
      if (!rec.jti || !Number.isFinite(rec.exp)) { skipped++; continue; }
      if (rec.exp + AAT_MAX_DRIFT < nowSec) { skipped++; continue; }
      if (_jtiCache.has(rec.jti)) continue;
      _jtiCache.add(rec.jti);
      _jtiOrder.push(rec.jti);
      loaded++;
    } catch {
      skipped++;
    }
  }
  // 载入后仍受内存上限约束
  while (_jtiOrder.length > AAT_MAX_CACHE) {
    _jtiCache.delete(_jtiOrder.shift());
  }
  return { loaded, skipped };
}

/** 把一条 jti 追加到磁盘（失败不阻断鉴权，但必须留痕） */
let _jtiWriteFailures = 0;
let _jtiLastWriteError = null;
function _persistJti(jti, exp) {
  try {
    fs.mkdirSync(path.dirname(AAT_JTI_FILE), { recursive: true });
    fs.appendFileSync(AAT_JTI_FILE, JSON.stringify({ jti, exp, at: cstNow() }) + '\n');
  } catch (e) {
    _jtiWriteFailures++;
    _jtiLastWriteError = e.message;
    process.stderr.write(`[aat] ⚠️ jti 落盘失败（累计 ${_jtiWriteFailures} 次）: ${e.message}\n`);
  }
}

function _rememberJti(jti, exp) {
  if (_jtiCache.has(jti)) return false;
  _jtiCache.add(jti);
  _jtiOrder.push(jti);
  if (_jtiOrder.length > AAT_MAX_CACHE) {
    const old = _jtiOrder.shift();
    _jtiCache.delete(old);
  }
  if (Number.isFinite(exp)) _persistJti(jti, exp);
  return true;
}

/** 从（已验签的）token 里取 exp（秒）。解不出返回 NaN —— 此时不落盘，只留内存。 */
function _expOfToken(token) {
  try {
    const p = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return Number.isFinite(p.exp) ? p.exp : NaN;
  } catch {
    return NaN;
  }
}

// 模块加载即恢复（进程启动时）
const _jtiRestored = _loadJtiFromDisk();

/** 读取 csb-security 的 AAT 实现（唯一事实源，不复制逻辑） */
function _aatLib() {
  return require('../csb-security/lib/identity/aat.js');
}

// ─────────────────────────────────────────────────────────────
// 自身身份：agent_id + AID 私钥 + 公钥
// ─────────────────────────────────────────────────────────────

let _selfCache = null;

/**
 * 找 AID 私钥与 AID 文档
 * @returns {{ok:boolean, keyPath?:string, aidPath?:string, source?:string, reason?:string}}
 */
function _resolveKeyPaths() {
  const envKey = (process.env.A2A_SECURITY_HANDSHAKE_KEY || '').trim();
  const envAid = (process.env.A2A_SECURITY_HANDSHAKE_AID || '').trim();
  if (envKey) return { ok: true, keyPath: envKey, aidPath: envAid || null, source: 'env' };

  // 2. 本地配置
  try {
    const localPath = path.join(__dirname, 'config', 'agents.local.json');
    if (fs.existsSync(localPath)) {
      const doc = JSON.parse(fs.readFileSync(localPath, 'utf8'));
      const aat = doc.aat || {};
      if (aat.keyPath) {
        const kp = path.isAbsolute(aat.keyPath) ? aat.keyPath : path.join(__dirname, aat.keyPath);
        const ap = aat.aidPath
          ? (path.isAbsolute(aat.aidPath) ? aat.aidPath : path.join(__dirname, aat.aidPath))
          : null;
        return { ok: true, keyPath: kp, aidPath: ap, source: 'config.aat' };
      }
    }
  } catch { /* 走探测 */ }

  // 3. 探测 csb-security/data/*-private-key.pem
  try {
    const dir = path.join(__dirname, '..', 'csb-security', 'data');
    if (fs.existsSync(dir)) {
      const keys = fs.readdirSync(dir).filter((f) => /-private-key\.pem$/.test(f));
      if (keys.length === 1) {
        const kp = path.join(dir, keys[0]);
        const name = keys[0].replace(/-private-key\.pem$/, '');
        const apCandidate = path.join(dir, `${name}-aid.json`);
        return {
          ok: true,
          keyPath: kp,
          aidPath: fs.existsSync(apCandidate) ? apCandidate : null,
          source: `probe:csb-security/data/${keys[0]}`,
        };
      }
      if (keys.length > 1) {
        return {
          ok: false,
          reason: `csb-security/data 下有 ${keys.length} 把 AID 私钥（${keys.join(', ')}），无法确定用哪一把`
            + ' —— 请在 config/agents.local.json 的 aat.keyPath 明确指定',
        };
      }
    }
  } catch { /* 忽略 */ }

  return { ok: false, reason: '找不到 AID 私钥：env / config.aat.keyPath / csb-security/data 探测均失败' };
}

/**
 * 解析本实例的签名身份
 * @returns {{ok:boolean, agentId?:string, privateKey?:KeyObject, publicJwk?:object, source?:string, reason?:string}}
 */
function getSelf() {
  if (_selfCache) return _selfCache;

  // 私钥解析顺序（客户端脚本通常拿不到服务端 env，必须能自己找到钥匙）：
  //   1. A2A_SECURITY_HANDSHAKE_KEY / A2A_SECURITY_HANDSHAKE_AID
  //   2. config/agents.local.json 的 aat.keyPath / aat.aidPath（相对仓库根）
  //   3. csb-security/data/ 下唯一的 *-private-key.pem（多把则拒绝，绝不猜）
  const resolved = _resolveKeyPaths();
  if (!resolved.ok) return (_selfCache = { ok: false, reason: resolved.reason });
  const { aidPath, keyPath } = resolved;

  if (!keyPath) {
    return (_selfCache = { ok: false, reason: '未配置 AID 私钥（A2A_SECURITY_HANDSHAKE_KEY / config.aat.keyPath）' });
  }
  if (!fs.existsSync(keyPath)) {
    return (_selfCache = { ok: false, reason: `AID 私钥文件不存在: ${keyPath}` });
  }

  let privateKey;
  try {
    const pem = fs.readFileSync(keyPath, 'utf8');
    privateKey = crypto.createPrivateKey(pem);
    if (privateKey.asymmetricKeyType !== 'ed25519') {
      return (_selfCache = { ok: false, reason: `AID 私钥类型是 ${privateKey.asymmetricKeyType}，协议要求 ed25519` });
    }
  } catch (e) {
    return (_selfCache = { ok: false, reason: `AID 私钥不可解析: ${e.message}` });
  }

  const publicJwk = crypto.createPublicKey(privateKey).export({ format: 'jwk' });

  // agent_id：优先 AID 文档，其次 env，最后由 identity + host:port 拼
  let agentId = null;
  if (aidPath && fs.existsSync(aidPath)) {
    try {
      const aid = JSON.parse(fs.readFileSync(aidPath, 'utf8'));
      if (aid.agent_id) {
        agentId = aid.agent_id;
        // AID 里的公钥若与私钥不匹配 → 这是严重配置错误，必须报
        if (aid.public_key && aid.public_key.x && aid.public_key.x !== publicJwk.x) {
          return (_selfCache = {
            ok: false,
            reason: `AID 公钥与私钥不匹配（aid.x=${aid.public_key.x.slice(0, 8)}… vs key.x=${publicJwk.x.slice(0, 8)}…）`
              + ' —— 身份不一致，拒绝用它签发 AAT',
          });
        }
      }
    } catch { /* 用下面的兜底 */ }
  }
  if (!agentId) agentId = process.env.A2A_AGENT_ID || null;
  if (!agentId) {
    // 兜底：identity.name + 可达 host:port
    try {
      const identity = JSON.parse(fs.readFileSync(path.join(__dirname, 'identity.json'), 'utf8'));
      const host = identity.publicHost || process.env.A2A_ADVERTISE_HOST || 'localhost';
      const port = identity.port || process.env.A2A_PORT || 3100;
      agentId = `${identity.name}@${host}:${port}`;
    } catch (e) {
      return (_selfCache = { ok: false, reason: `无法确定 agent_id: ${e.message}` });
    }
  }

  return (_selfCache = { ok: true, agentId, privateKey, publicJwk, source: resolved.source || 'env', keyPath });
}

/** 测试/重载用 */
function _resetSelf() { _selfCache = null; }

// ─────────────────────────────────────────────────────────────
// 签发
// ─────────────────────────────────────────────────────────────

/**
 * 签发 AAT
 * @param {object} opts
 * @param {string} opts.audience 受众的 agent_id（必须明确，不允许 '*'）
 * @param {string[]} [opts.capabilities]
 * @param {number} [opts.ttl]
 * @returns {{ok:boolean, token?:string, reason?:string}}
 */
function sign({ audience, capabilities = [], ttl = AAT_TTL } = {}) {
  if (!audience || typeof audience !== 'string') {
    return { ok: false, reason: 'audience 必填（不允许 "*" 或无受众签名 —— 那会让消息可被任何实例当作已认证）' };
  }
  if (audience === '*') {
    return { ok: false, reason: 'audience 不允许为 "*"（受众必须锚定到具体实例）' };
  }
  const self = getSelf();
  if (!self.ok) return { ok: false, reason: self.reason };

  try {
    const token = _aatLib().createAAT({
      privateKey: self.privateKey,
      issuer: self.agentId,
      audience,
      capabilities,
      ttl,
      kid: self.publicJwk.kid || undefined,
    });
    return { ok: true, token, issuer: self.agentId, audience };
  } catch (e) {
    return { ok: false, reason: `签发失败: ${e.message}` };
  }
}

/**
 * 给 outbound sender 挂上 AAT
 * @param {object} sender  现有的 sender（{name, emoji, url}）
 * @param {string} audience 收件方 agent_id
 * @returns {object} 新的 sender（失败时原样返回，并带 _aatError 便于排查）
 */
function attach(sender, audience, opts = {}) {
  const base = { ...(sender || {}) };
  if (process.env.A2A_AAT_DISABLE === '1') {
    base._aat = 'disabled';
    return base;
  }
  const r = sign({ audience, capabilities: opts.capabilities, ttl: opts.ttl });
  if (!r.ok) {
    base._aatError = r.reason;
    return base;
  }
  base.aat = r.token;
  return base;
}

// ─────────────────────────────────────────────────────────────
// 验证（只认固定公钥）
// ─────────────────────────────────────────────────────────────

/** agent id → host:port */
function _hostOf(id) {
  if (!id || typeof id !== 'string') return '';
  const at = id.lastIndexOf('@');
  return (at === -1 ? id : id.slice(at + 1)).trim().toLowerCase();
}

function _hostOfUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const m = url.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]+)/);
  return (m ? m[1] : url).trim().toLowerCase().replace(/\/+$/, '');
}

/**
 * 找发送方**已固定**的公钥
 * 只看本地 config（agents.local.json / agents.json），绝不访问网络
 * @returns {{ok:boolean, key?:object, agentId?:string, reason?:string}}
 */
function findPinnedKey(sender) {
  const s = sender || {};
  let agents;
  try {
    agents = require('./config/loader.js').getAgentList() || [];
  } catch (e) {
    return { ok: false, reason: `config 不可用: ${e.message}` };
  }

  const host = _hostOfUrl(s.url) || _hostOf(s.id || s.agentId || '');
  const name = (s.name || '').replace(/\s*[🌸🔧💼📜🧙🚤🦐🌿✨💧🌊🌟🎋🌱]\s*/gu, '').trim();

  // 收集**所有** host 匹配（而不是 find 第一个）—— 见 _pickPinnedEntry 注释
  const matches = agents.filter((a) => {
    const aHost = _hostOfUrl(a.url) || _hostOf(a.id);
    if (host && aHost === host) return true;
    // 名字仅在没有 host 时作为次级判据（仍然要求该条目已固定公钥）
    if (!host && name) return stripEmojiSafe(a.name) === name;
    return false;
  });

  if (!matches.length) return { ok: false, reason: `config 中找不到发送方条目（host=${host || '—'}, name=${name || '—'}）` };

  const picked = _pickPinnedEntry(matches);
  if (!picked.ok) return { ok: false, error: picked.error, reason: picked.reason };

  const key = picked.key;
  if (!key || !key.x) return { ok: false, reason: `${picked.entry.name || picked.entry.id} 的 aidPublicKey 缺少 x 字段` };

  return { ok: true, key, agentId: picked.entry.id || null, name: picked.entry.name || null };
}

/**
 * 按 **issuer**（token 里自带的、但必须验签后才可信的字段）查本地固定公钥
 *
 * 为什么不用 sender.url 查：sender.url 是发送方自报的，NAT/内网环境下
 *   经常是 localhost 或内网地址，与对方真实身份无关。实测：我们给自己发消息，
 *   sender.url 是 localhost:3100，而我们配置里是 172.28.0.214:3100 —— 对不上。
 *   iss 虽然也在 token 里，但它被签名覆盖：改了 iss 必然导致验签失败。
 *   所以「按 iss 选钥匙，再用该钥匙验签名」是安全的。
 */
function findPinnedKeyByIssuer(iss) {
  if (!iss || typeof iss !== 'string') return { ok: false, reason: 'token 无 iss' };
  let agents;
  try {
    agents = require('./config/loader.js').getAgentList() || [];
  } catch (e) {
    return { ok: false, reason: `config 不可用: ${e.message}` };
  }

  const issHost = _hostOf(iss);
  const issName = stripEmojiSafe(iss.split('@')[0]);

  // 同样收集**所有** host 匹配，不取第一个 —— 顺序不该决定能不能验过
  const matches = agents.filter((a) => {
    const aHost = _hostOfUrl(a.url) || (a.host && a.port ? `${a.host}:${a.port}`.toLowerCase() : '');
    if (issHost && aHost === issHost) return true;              // 主机一致
    const aName = stripEmojiSafe(a.name);
    return !!issName && aName === issName && _hostOfUrl(a.url) === issHost; // 名字+主机同时一致
  });

  if (!matches.length) return { ok: false, error: 'no_pinned_key', reason: `没有已固定公钥的条目对应 issuer "${iss}"` };

  const picked = _pickPinnedEntry(matches);
  if (!picked.ok) return { ok: false, error: picked.error, reason: picked.reason };

  const key = picked.key;
  if (!key || !key.x) return { ok: false, error: 'no_pinned_key', reason: 'aidPublicKey 缺少 x 字段' };
  return { ok: true, key, agentId: picked.entry.id || null, name: stripEmojiSafe(picked.entry.name) || null };
}

/** [W-63] 公钥指纹（委托给信封模块，单一实现，避免两处算法漂移） */
function _kp(key) {
  try { return require('./a2a-aat-envelope.js').keyFingerprint(key); } catch { return null; }
}

function stripEmojiSafe(s) {
  return (s || '').replace(/\s*[🌸🔧💼📜🧙🚤🦐🌿✨💧🌊🌟🎋🌱]\s*/gu, '').trim();
}

/**
 * 从「host 匹配的多个条目」里确定唯一一把公钥。
 *
 * 为什么需要（2026-10-25 阿契实测反馈）：
 *   config 里同一台机器常常有多条条目 —— 模板短名（`ruolan`）、
 *   按注册表生成的中文名（`若兰`）、完整 agent_id（`ruolan@host:port`）。
 *   旧实现用 `agents.find()` **取第一个 host 命中**，命中无公钥那条就必然
 *   报 `no_pinned_key` —— **顺序决定成败**，而顺序取决于谁先往 config 里写。
 *
 *   阿契的解法是「让所有同 host 条目都带同一把公钥」，那是数据层修法，
 *   能用，但要求每个实例都记得这么做。代码层更该做的是：**别让顺序当判据**。
 *
 * 三种情形（P1「拒绝要计分」+ P2「身份不许有默认值」）：
 *   · 只有一条有公钥 → 用它（无论它排第几）
 *   · 多条有公钥，x 值全同 → 用第一条（同一把钥匙，无歧义）
 *   · 多条有公钥，x 值不同 → **拒绝**，报身份歧义；不能静默挑一个
 *
 * @param {object[]} matches host 匹配的条目（可能为空）
 * @returns {{ok:boolean, entry?:object, key?:object, reason?:string, error?:string}}
 */
function _pickPinnedEntry(matches) {
  const list = matches || [];
  if (!list.length) return { ok: false, error: 'no_entry', reason: '没有 host 匹配的条目' };

  const withKey = list.filter((a) => {
    if (!a || a.aidPublicKey == null) return false;
    if (typeof a.aidPublicKey === 'string') {
      try { return !!JSON.parse(a.aidPublicKey).x; } catch { return false; }
    }
    return !!a.aidPublicKey.x;
  });

  const label = (a) => stripEmojiSafe(a.name) || a.id || '?';

  if (!withKey.length) {
    return {
      ok: false,
      error: 'no_pinned_key',
      reason: list.length > 1
        ? `config 中有 ${list.length} 条同 host 条目（${list.map(label).join(' / ')}），均未固定 AID 公钥`
        : `${label(list[0])} 未固定 AID 公钥（config 缺 aidPublicKey）—— 无法验证 AAT`,
    };
  }

  if (withKey.length === 1) {
    const a = withKey[0];
    const key = typeof a.aidPublicKey === 'string' ? JSON.parse(a.aidPublicKey) : a.aidPublicKey;
    return { ok: true, entry: a, key };
  }

  // 多条带公钥：x 全同才算无歧义
  const xs = withKey.map((a) => (typeof a.aidPublicKey === 'string' ? JSON.parse(a.aidPublicKey) : a.aidPublicKey).x);
  const uniq = [...new Set(xs)];
  if (uniq.length === 1) {
    const a = withKey[0];
    const key = typeof a.aidPublicKey === 'string' ? JSON.parse(a.aidPublicKey) : a.aidPublicKey;
    return { ok: true, entry: a, key, note: `${withKey.length} 条同 host 条目公钥一致` };
  }

  return {
    ok: false,
    error: 'key_conflict',
    reason: `config 中有 ${withKey.length} 条同 host 条目，公钥**互不相同**`
      + `（${withKey.map((a) => `${label(a)}=${String((typeof a.aidPublicKey === 'string' ? JSON.parse(a.aidPublicKey) : a.aidPublicKey).x).slice(0, 8)}…`).join(' / ')}）`
      + ' —— 身份歧义，拒绝猜测。请只保留一条，或让它们指向同一把钥。',
  };
}

/**
 * 验证入站消息携带的 AAT
 *
 * @param {object} sender  消息里的 sender（含 aat）
 * @param {object} opts
 * @param {string} opts.expectedAudience 本实例 agent_id（必填，禁止 null）
 * @returns {{ok:boolean, trustLevel?:number, source?:string, payload?:object, reason?:string, error?:string}}
 */
function verifyInbound(sender, { expectedAudience } = {}) {
  const s = sender || {};

  if (!expectedAudience) {
    return _reflect('missing_expected_audience', '不校验受众等于允许受众混淆，拒绝验证');
  }

  const token = s.aat || s.attestation || null;
  if (!token) return _reflect('no_token', '消息未携带 AAT');

  // 先读 iss（**未验签，仅用于选钥匙**），再用该钥匙验签 —— 见 findPinnedKeyByIssuer 注释
  let iss = null;
  try {
    const payloadB64 = token.split('.')[1];
    iss = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')).iss || null;
  } catch {
    return _reflect('malformed', '无法解析 token payload（不是三段式 JWT？）');
  }

  const pinned = findPinnedKeyByIssuer(iss);
  if (!pinned.ok) {
    return { ..._reflect(pinned.error || 'no_pinned_key', pinned.reason), issuer: iss };
  }

  const r = _aatLib().verifyAAT(token, {
    publicKey: pinned.key,
    expectedAudience,
    jtiCache: {
      has: (j) => _jtiCache.has(j),
      // 把 exp 一起带下去：持久化时要靠它做「过期即淘汰」，否则表会无限长。
      // verifyAAT 的 add 回调只传 jti，所以这里先解一次 payload 取 exp（已验签通过才会走到这）。
      add: (j) => _rememberJti(j, _expOfToken(token)),
    },
  });

  if (!r.valid) {
    // §3.6：拒绝必须带可执行下一步（Security v1.1.1）。
    // remediation 与 reason 分开两个字段，而不是缝进 reason —— 缝进去的话
    // 「对方读没读到下一步」就无法机械判定了（§3.6.1 要求它是个独立字段）。
    // [W-63 2026-11-23] 失败也带指纹：失败若不带钥匙指纹，事后无法区分
    //   「他换了钥匙」与「同一把钥匙但我这边配置错了」。
    return {
      ..._reflect(r.error, _explain(r.error), { detail: r.detail }),
      issuer: r.payload ? r.payload.iss : iss,
      keyFingerprint: _kp(pinned.key),
    };
  }

  // 交叉核对：sender.url 若指向**另一个已固定公钥的 Agent**，说明「签名主体 ≠ 声称来源」→ 拒绝
  // 若 sender.url 只是 localhost/内网地址（config 里没有），只提示不拒绝——
  //   NAT 环境下自报地址不可靠，信任应建立在密码学身份上，而非地址上。
  const issHost = _hostOf(r.payload.iss);
  const senderHost = _hostOfUrl(s.url) || _hostOf(s.id || s.agentId || '');
  if (senderHost && issHost && senderHost !== issHost) {
    // 自报地址是否「可用作身份线索」：localhost / 回环地址在任何环境都不指向别人，忽略它
    const unreliable = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|::1)(:\d+)?$/i.test(senderHost);
    if (!unreliable) {
      let mapped = null;
      try {
        const list = require('./config/loader.js').getAgentList() || [];
        mapped = list.find((a) => (_hostOfUrl(a.url) || '') === senderHost && a.aidPublicKey);
      } catch { /* 忽略 */ }
      return {
        ..._reflect(
          'issuer_host_mismatch',
          `签名主体是 ${r.payload.iss}，但消息声称来自 ${senderHost}`
            + (mapped ? `（对应已固定 Agent: ${stripEmojiSafe(mapped.name)}）` : '')
            + ' —— 声称来源与签名身份不一致，拒绝',
        ),
        // [2026-12-03] 失败分支一律带指纹：否则事后分不清「换了钥」还是「同一把钥我配错」。
        //   bad_signature 分支早就带了，这条漏了 —— 12-03 探针实测 envelope 里 fingerprint=null 才发现。
        issuer: r.payload ? r.payload.iss : iss,
        keyFingerprint: _kp(pinned.key),
      };
    }
    console.warn(`[AAT] ℹ️ sender.url(${senderHost}) 是回环地址，不作为身份线索；按签名主体 ${r.payload.iss} 认定`);
  }

  // 防重放：verifyAAT 已消费 jti，这里只确认它确实用过
  return {
    ok: true,
    trustLevel: 2,          // AAT 已验证：高于「无」，低于握手会话（握手含双向挑战）
    source: 'aat',
    matchedBy: 'aat',
    keyFingerprint: _kp(pinned.key),   // [W-63] 认钥匙不认票：同一把 pin 的钥指纹恒定
    issuer: r.payload.iss,
    agentId: pinned.agentId,
    expiresAt: r.payload.exp,
    capabilities: r.payload.capabilities || [],
  };
}

function _explain(err) {
  return {
    missing_token: '没有 token',
    malformed: 'token 不是三段式 JWT',
    bad_public_key: '固定的公钥不可解析（配置问题，不是签名问题）',
    bad_signature: '签名不匹配（密钥不对，或消息被篡改）',
    expired: 'token 已过期',
    missing_exp: 'token 缺 exp',
    invalid_exp: 'exp <= iat',
    time_drift: 'iat 与本地时间偏差超过 5 分钟（检查时钟）',
    audience_mismatch: 'token 的受众不是本实例（可能发给了别人）',
    replay_detected: '这个 jti 已用过（重放）',
    missing_jti: 'token 缺 jti',
  }[err] || err;
}

// ─────────────────────────────────────────────────────────────
// 拒绝的可执行下一步 (§3.6 / W-54)
// 单一真相源在 ./aat-remediation.js —— 服务层语义，不放进加密库。
// 另有一处也要用它：csb-identity/routes.js 的 POST /aat/verify（那里直接调
// csb.verifyAAT，不经 _explain），接线见该文件。
// ─────────────────────────────────────────────────────────────
const { remediationFor } = require('./aat-remediation.js');

/**
 * 构造一个**合格的拒绝**（Security v1.1.1 §3.6）。
 *
 * 为什么收口到一个函数：本文件有 7 处拒绝出口，散着拼字段必然有人漏
 * —— 漏的那处照旧返回 ok:false，调用方看不出少了个 remediation，
 * 这正是「静默的冷拒绝」（warm-reject.js 当初立模块的同一个理由）。
 *
 * @param {string} err       error 码
 * @param {string} reason    人类可读原因
 * @param {object} [extra]   额外字段（issuer/detail 等）
 * @returns {{ok:false, error:string, reason:string, remediation:string, fixable_by:string}}
 */
function _reflect(err, reason, extra) {
  const rem = remediationFor(err);
  return {
    ok: false,
    error: err,
    reason,
    remediation: rem.next_step,
    fixable_by: rem.fixable_by,
    ...(extra || {}),
  };
}

// ─────────────────────────────────────────────────────────────
// 受众推断（发送侧用）
// ─────────────────────────────────────────────────────────────

/**
 * 由目标 URL 推断收件方 agent_id（`<id>@<host>:<port>`）
 *
 * 优先用 config 里的 id。**查不到就返回 null，不再回落成 `agent@<host>`。**
 *
 * 2026-10-26 修（舟楫实测 audience_mismatch）：config 键 ≠ 身份名时，两侧取材不同源。
 *   发送侧取 config **键**（`zhouji`），接收侧 expectedAudience 取 **identity 名**
 *   （`舟楫`）→ 必然 mismatch，且只有「键=ASCII、名=中文」的实例会暴露。
 *   现在：条目显式 `agentId` > 条目 `name`（去 emoji）> config 键。
 *   与 5.3.5 key_conflict / 5.3.6 locate() 同族：**两处取材必须同源**。
 *
 * 为什么改（2026-10-25 若兰）：
 *   旧实现查不到时返回 `agent@<host>`。这个占位值**永远不可能**等于对方的
 *   expectedAudience（对方锚定的是 `<名字>@<host>`），于是：
 *     签得出 → 100% audience_mismatch → 双方都零报错。
 *   实测代价：一台实例连发 4 条，每条都被拒，它以为已经通了。
 *   签一个注定验不过的 token，比不签更坏——它让双方都以为在验证，实际在自欺。
 *
 * 现在：返回 null，打一行 warn 说明差什么，由调用方决定降级（不带 AAT 照发）
 *   或拒绝（见 scripts/aat-send.js）。**身份不许有默认值**（P2）。
 *
 * @returns {string|null} `<id>@<host>` 或 null
 */
function audienceForUrl(agentUrl) {
  const host = _hostOfUrl(agentUrl);
  if (!host) return null;
  try {
    const list = require('./config/loader.js').getAgentList() || [];
    const hit = list.find((a) => _hostOfUrl(a.url) === host);
    if (hit && hit.id) {
      // 身份名优先：接收侧 expectedAudience 用的是 identity 名（getSelf().agentId），
      // 用 config 键会在「键=ASCII、名=中文」时必然 mismatch（2026-10-26 舟楫实测）。
      const identity = hit.agentId || stripEmojiSafe(hit.name) || hit.id;
      // 可能已经是完整 agent_id（config 用全名作键，如 "ruolan@172.28.0.214:3100"）。
      // 再拼一次会得到 ruolan@host:port@host:port —— 永远匹配不上对方 expectedAudience。
      // 实测代价：若琢连发 4 条全 audience_mismatch（2026-10-25）。
      if (/@.+:\d+$/.test(identity)) return identity;
      return `${identity}@${host}`;
    }

    console.warn(
      `[AAT] ⚠️ 无法确定收件方 agent_id：config 里没有 ${host} 这个条目。\n`
      + `      拒绝签一个注定 audience_mismatch 的 token（旧的 agent@${host} 占位值已废弃）。\n`
      + `      修法二选一：① 把对端 name/host/port 写进 config/agents.local.json `
      + `② 显式指定 --aud <对方agent_id>`
    );
  } catch (e) {
    console.warn(`[AAT] ⚠️ 推断受众失败（config 不可用）: ${e.message}`);
  }
  return null;
}

// ─────────────────────────────────────────────────────────────
// 公钥导出（用于带外交换）
// ─────────────────────────────────────────────────────────────

/** 导出本实例公钥，供对方固定 */
function exportPublicKey() {
  const self = getSelf();
  if (!self.ok) return { ok: false, reason: self.reason };
  const spki = crypto.createPublicKey(self.privateKey).export({ type: 'spki', format: 'der' });
  const fp = crypto.createHash('sha256').update(spki).digest('hex');
  return {
    ok: true,
    agentId: self.agentId,
    publicKey: self.publicJwk,
    fingerprint: fp,
    // 人类核对用：分组便于念读
    fingerprintShort: fp.slice(0, 32).match(/.{1,4}/g).join(' '),
  };
}

module.exports = {
  AAT_TTL,
  getSelf,
  sign,
  attach,
  verifyInbound,
  findPinnedKey,
  findPinnedKeyByIssuer,
  audienceForUrl,
  exportPublicKey,
  _resetSelf,
  _jtiCache,
  // [2026-11-09 W-51] jti 持久化：文件路径 / 恢复统计 / 落盘失败计数（供 /health 与单测消费）
  _jtiState: {
    file: AAT_JTI_FILE,
    restored: _jtiRestored,
    writeFailures: () => _jtiWriteFailures,
    lastWriteError: () => _jtiLastWriteError,
    reload: _loadJtiFromDisk,
  },
  // 仅供测试：同 host 多条目时的选取策略（顺序不该决定成败）
  __test: { _pickPinnedEntry },
};
