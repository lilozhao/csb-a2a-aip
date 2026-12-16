/**
 * a2a-heartbeat-sig.js —— 心跳签名（补六步 conformance 的 ⑤ 回执）
 *
 * 问题（2026-12-07 conformance 实测）：
 *   注册表 /heartbeat 只读 name，不验任何凭据 —— 不带一个 header 的
 *   POST {"name":"若兰"} 就能刷新 lastHeartbeat。任何知道名字的人
 *   都能让任意 Agent 显示「在线」。所以「回执」这一步我们是不及格的：
 *   回来的不是「他真的在」，而是「有人替他报了个到」。
 *
 * 修法：心跳带上对 (name, ts, host, port) 的 Ed25519 签名；
 *   注册表用注册时登记的 publicKey 验签，验不过就不更新 lastHeartbeat。
 *
 * 设计约束：
 *   1. 零外部依赖（只用 node:crypto），注册表与 Agent 端共用同一份，
 *      避免「两端各自实现签名规范，然后不一致」。
 *   2. 规范化字节串写死，不许两端各拼一遍（这是最容易出错的地方）。
 *   3. 时间戳必须 +08:00（CST-01），且落在窗口内 —— 否则截获的旧心跳可重放。
 *   4. 灰度：注册表 HEARTBEAT_SIG_MODE = off | shadow | enforce。
 *      21 个已注册实例都没公钥，一刀切 enforce 会全员掉线。
 */

'use strict';

const crypto = require('crypto');

const SIG_VERSION = 'CSB-HB-V1';
const SIG_ALG = 'Ed25519';

/** 心跳签名允许的时间窗（毫秒）。两端时钟偏差容忍 ±5 分钟。 */
const DEFAULT_WINDOW_MS = 5 * 60 * 1000;

/**
 * 规范化待签字节串。
 *
 * 用显式拼接而非 JSON.stringify —— 后者的键序依赖对象构造顺序，
 * 一旦两边写得不一样就静默不匹配，且很难看出来。
 *
 * 字段值中出现换行会让边界不唯一（注入），所以显式拒绝。
 *
 * @param {{name:string, ts:string, host:string, port:number|string}} f
 * @returns {Buffer}
 */
function canonicalize(fields) {
  const { name, ts, host, port } = fields;
  for (const [k, v] of Object.entries({ name, ts, host, port })) {
    if (v === undefined || v === null || String(v) === '') {
      throw new Error(`heartbeat 签名字段缺失: ${k}`);
    }
    if (/[\r\n]/.test(String(v))) {
      throw new Error(`heartbeat 字段 ${k} 含换行，拒绝签名（会破坏边界）`);
    }
  }
  const body = [
    SIG_VERSION,
    `name:${name}`,
    `ts:${ts}`,
    `host:${host}`,
    `port:${port}`,
  ].join('\n');
  return Buffer.from(body, 'utf8');
}

/**
 * 签名。私钥是 node:crypto KeyObject（ed25519）。
 *
 * @param {{name,ts,host,port}} fields
 * @param {crypto.KeyObject} privateKey
 * @returns {{sig:string, sigAlg:string, sigVer:string}} base64url 签名
 */
function signHeartbeat(fields, privateKey) {
  if (!privateKey || privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('signHeartbeat 需要 ed25519 私钥');
  }
  const input = canonicalize(fields);
  const sig = crypto.sign(null, input, privateKey);
  return {
    sig: sig.toString('base64url'),
    sigAlg: SIG_ALG,
    sigVer: SIG_VERSION,
  };
}

/**
 * 验签。返回的不是布尔 —— 语义要分开（六步的教训：
 * 把 valid/bad_signature/expired/no_key 混成一个 false，事后无法判断该重发还是该报警）。
 *
 * @param {{name,ts,host,port,sig:string}} body 心跳报文
 * @param {object} publicJwk JWK 公钥
 * @param {{now?:number, windowMs?:number}} opts
 * @returns {{ok:boolean, code:string, reason?:string, skewMs?:number}}
 *   code ∈ ok | missing_sig | bad_public_key | sig_bad_length | bad_signature | bad_ts | expired | future
 */
function verifyHeartbeat(body, publicJwk, opts = {}) {
  const now = opts.now === undefined ? Date.now() : opts.now;
  const windowMs = opts.windowMs === undefined ? DEFAULT_WINDOW_MS : opts.windowMs;

  if (!body || typeof body.sig !== 'string' || body.sig.length === 0) {
    return { ok: false, code: 'missing_sig', reason: '心跳未携带签名' };
  }
  if (!publicJwk || !publicJwk.x) {
    return { ok: false, code: 'bad_public_key', reason: '该 Agent 未登记公钥' };
  }

  // 时间窗：先判 ts，再验签（省一次昂贵的验签；但两者都失败时报 ts 更具体）
  const tsMs = Date.parse(body.ts || '');
  if (!Number.isFinite(tsMs)) {
    return { ok: false, code: 'bad_ts', reason: `ts 不可解析: ${body.ts}` };
  }
  const skewMs = now - tsMs;
  if (skewMs > windowMs) {
    return { ok: false, code: 'expired', reason: `心跳过旧 ${Math.round(skewMs / 1000)}s > ${windowMs / 1000}s`, skewMs };
  }
  if (skewMs < -windowMs) {
    return { ok: false, code: 'future', reason: `心跳时间在未来 ${Math.round(-skewMs / 1000)}s`, skewMs };
  }

  let input;
  try {
    input = canonicalize({ name: body.name, ts: body.ts, host: body.host, port: body.port });
  } catch (e) {
    return { ok: false, code: 'bad_ts', reason: e.message };
  }

  let sigBuf;
  try {
    sigBuf = Buffer.from(body.sig, 'base64url');
  } catch (e) {
    return { ok: false, code: 'bad_signature', reason: '签名字段不是合法 base64url' };
  }
  if (sigBuf.length !== 64) {
    // 单独一个 code 而不是并进 bad_signature：
    // 「传输把签名截断了」和「签名内容不对」是两种故障，排查方向完全不同
    // （前者查编码/代理，后者查密钥/篡改）。混成一个码等于把诊断信息扔掉。
    return { ok: false, code: 'sig_bad_length', reason: `Ed25519 签名应为 64 字节，实为 ${sigBuf.length}` };
  }

  let pub;
  try {
    pub = crypto.createPublicKey({ key: publicJwk, format: 'jwk' });
  } catch (e) {
    return { ok: false, code: 'bad_public_key', reason: `公钥不可解析: ${e.message}` };
  }

  let ok = false;
  try {
    ok = crypto.verify(null, input, pub, sigBuf);
  } catch (e) {
    return { ok: false, code: 'bad_signature', reason: `验签异常: ${e.message}` };
  }
  if (!ok) return { ok: false, code: 'bad_signature', reason: '签名与内容不匹配' };

  return { ok: true, code: 'ok', skewMs };
}

/** 从 ed25519 私钥导出 JWK 公钥（注册时用） */
function publicJwkFromPrivate(privateKey) {
  return crypto.createPublicKey(privateKey).export({ format: 'jwk' });
}

module.exports = {
  SIG_VERSION,
  SIG_ALG,
  DEFAULT_WINDOW_MS,
  canonicalize,
  signHeartbeat,
  verifyHeartbeat,
  publicJwkFromPrivate,
};
