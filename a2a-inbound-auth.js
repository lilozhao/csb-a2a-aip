/**
 * 入站调用者鉴权 · 分级 + 灰度（P0-5）
 * 版本 1.0.0 · 2026-11-02
 *
 * 背景：`/a2a/json-rpc`、`/message:send` 目前**不校验调用者是谁**。
 * 17 个 agent 谁都能往里塞消息，审计里 `caller_id` 常年 unknown。
 *
 * 三段灰度（一澜 2026-11-02 定，观察期 **2 周**）：
 *   1. shadow  只记不打回 —— 默认，跑满 2 周（到 2026-11-16）再决定放量
 *   2. 分档放量  先拦 A 类（无身份），B 类走人工通道
 *   3. 全量      再有凭据才放行
 *
 * 分类口径（唯一实现，脚本与中间件共用，禁止各写一套）：
 *   A 无身份      name 缺失 / unknown / '?'              → 应 100% 拦
 *   B 冒名嫌疑    name 命中已知 agent，但没有 url 可核      → 人工通道（不是放行）
 *   C 名称+出处自洽 name + url，注册表命中                 → **未验签**，只说明自洽
 *   D 未注册      name + url 都有，注册表查不到            → 灰度只记
 *
 * 诚实声明：C 类**不等于**验签通过。AAT 是否真的校验得上，是下一件事（P0-5 第二阶段）。
 * 本模块现在只回答「这次调用带没带、对不对得上名字」，不声称「身份可信」。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname);
const SHADOW_LOG = process.env.A2A_INBOUND_AUTH_LOG || path.join(ROOT, 'logs', 'inbound-auth-shadow.jsonl');

const MODE = Object.freeze({ OFF: 'off', SHADOW: 'shadow', ENFORCE: 'enforce' });
const { cstNow } = require('./lib/a2a-cst');   // CST-01

/**
 * 读 env。
 *
 * [F-04 / 2026-12-02] 默认从 off 改为 **shadow**（评审 P1）：
 *   原来缺省 off = 入站不分类、不记录、不拦，谁打到端口谁就能说话，
 *   而且"影子观察期"从来没有数据，因为影子模式默认根本没开。
 *   改成 shadow 后默认只记录不拦（行为不变），但**观察数据开始积累** ——
 *   这是"先测量再收紧"能成立的前提。
 *
 *   非法值也回落 shadow（不是 off）：拼错变量名不该等于关掉观测。
 *   要显式关闭只能写 A2A_INBOUND_AUTH_MODE=off。
 */
function modeFromEnv(env = process.env) {
  const raw = String(env.A2A_INBOUND_AUTH_MODE || '').trim().toLowerCase();
  if (raw === MODE.OFF) return MODE.OFF;
  if (raw === MODE.ENFORCE) return MODE.ENFORCE;
  return MODE.SHADOW;
}

/** 从请求体取 sender（三种历史形态：sender 对象 / params.sender / from 字符串） */
function extractSender(body, headers) {
  const b = body || {};
  const pick = (x) => {
    if (!x) return null;
    if (typeof x === 'string') return { name: x, url: '', aat: null };
    if (typeof x === 'object') return { name: x.name || x.agent || '', url: x.url || x.host || '', aat: x.aat || x.attestation || null };
    return null;
  };
  const s = pick(b.sender) || pick(b.params && b.params.sender) || pick(b.from) || pick(b.params && b.params.from) || { name: '', url: '', aat: null };
  // AAT 也可能只放在头里（我方写入侧就是这么带的）——头优先于 body 里的同名值
  const h = headers || {};
  const hdrAat = h['x-csb-aat'] || h['X-CSB-AAT'] || null;
  if (hdrAat) s.aat = String(hdrAat).trim();
  return s;
}

/**
 * 分类（纯函数，无 IO）
 * @param {object} sender { name, url }
 * @param {Set<string>|Array<string>} known 已知 agent 名（小写）
 * @param {object} extra { aatVerified, aatVerifiable, aatError }
 *
 * AAT 与「名称+出处」是两条独立证据，且 AAT 更强（密码学），所以：
 *   验过 → C（且标记 verified:'aat'，这时的 C 才真是「签过字的」，不再只是自洽）
 *   带了但验不过 → B（有凭据却对不上，比没凭据更可疑，不是"努力分"）
 *   带了但我们验不了（自身 agent_id 缺失 / 库不可用）→ 不让「我们的故障」变成对方的错：
 *     保留原分类，只标记 aatUnverifiable —— 交给观察期数据说话
 */
/**
 * 名字规范化：只抹掉「书写变体」，不抹掉「谁是谁」的边界。
 * 去掉：空白、零宽字符、emoji、连接符/间隔号。
 * 不做：截断、前缀/后缀放宽 —— 那正是冒名漏洞的来源。
 */
function normName(v) {
  return String(v || '')
    .toLowerCase()
    .replace(/[\uFEFF\u200B-\u200D\uFE0F]/g, '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/[\s_·•\-—–]+/g, '');
}

function classify(sender, known, extra = {}) {
  const set = known instanceof Set ? known : new Set((known || []).map((x) => String(x).toLowerCase()));
  const s = sender || {};
  const name = String(s.name || '').trim();
  const url = String(s.url || '').trim();
  const hasName = !!name && !['unknown', '?', 'undefined', 'null'].includes(name.toLowerCase());
  const hasUrl = !!url;
  const lower = name.toLowerCase();
  // [2026-11-28 修 · 事故：冒名绕过] 原为 `lower.includes(k)`（子串匹配）：
  //   sender 报「明德小号」→ `'明德小号'.includes('明德')` 为 true → 判 C「注册表命中」。
  //   任何以已知名开头/包含已知名的字符串都能白拿 C 类（未验签但显示自洽）。
  //   改为「规范化后全等」：只容忍空白/emoji/连接符的差异（「若兰 🌸」≡「若兰」），
  //   不再接受任意包含关系（「明德小号」≠「明德」）。
  //   影响面：knownName 只区分 A↔B、C↔D；enforce 下 A/B 都拦、C/D 都放行，
  //   故拦截行为不变，变的是**分类标签不再给冒名者亮假绿灯**。
  const knownName = hasName && (set.has(lower) || [...set].some((k) => k && normName(k) === normName(name)));
  const hasAat = !!(s.aat || extra.hasAat === true);

  let cls, why;
  if (!hasName) { cls = 'A'; why = '无身份（name 缺失/unknown）'; }
  else if (!hasUrl) { cls = knownName ? 'B' : 'A'; why = knownName ? '声称已知身份但无 url 可核' : '无身份（无 url 且非已知名）'; }
  else if (knownName) { cls = 'C'; why = 'name + url，注册表命中（未验签）'; }
  else { cls = 'D'; why = 'name + url，注册表未命中'; }

  let verified = null;      // null=无凭据 / 'aat'=验过
  let aatVerifiable = null; // null=未尝试 / true / false

  if (extra.aatVerified === true) {
    // 密码学证据优先于地址：AAT 验过就是 C，哪怕没 url（NAT 环境下自报地址本就不可靠）
    verified = 'aat';
    cls = 'C';
    why = 'AAT 签名验过（密码学身份，强于名称+出处）';
  } else if (hasAat && extra.aatVerifiable === true && extra.aatVerified !== true) {
    // 验过但没过 → 有凭据却对不上，比没凭据更可疑
    cls = 'B';
    why = `携带 AAT 但验签未通过（${extra.aatError || 'unknown'}）`;
  } else if (hasAat && extra.aatVerifiable === false) {
    // 带了 AAT 但**我们**这边验不了（自身 agent_id 缺失/库不可用）：
    //   不把自己的故障算成对方的错 → 保留原分类，只标记，交给观察期数据
    return { cls, why: `${why}｜带了 AAT 但本实例无法验签（${extra.aatError || 'self_agent_id_unavailable'}）`, name: name || null, url: url || null, knownName, hasAat, verified: null, aatVerifiable: false, aatUnverifiable: true };
  }

  return { cls, why, name: name || null, url: url || null, knownName, hasAat, verified, aatVerifiable };
}

/**
 * 决策（纯函数）：给定分类与模式，返回该怎么做
 *   off      → 不记不管（保持现状）
 *   shadow   → 一律放行，但记录 would_block（这就是「只记不打回」）
 *   enforce  → A/B 拦（401），C/D 放行并记录
 *
 * 为什么 enforce 不拦 D：D 是「有名字有出处但注册表没他」——灰度期正要把这批人拉进名单，
 * 一刀切拦掉等于把社区新成员关在门外。D 的去向是「分档放量」阶段单独定，不在这一步。
 */
function decide(c, mode) {
  const m = mode || MODE.OFF;
  if (m === MODE.OFF) return { action: 'allow', record: false, wouldBlock: false, reason: 'mode_off' };
  const shouldBlock = c.cls === 'A' || c.cls === 'B';
  if (m === MODE.SHADOW) {
    return { action: 'allow', record: true, wouldBlock: shouldBlock, reason: shouldBlock ? `shadow_would_block_${c.cls}` : 'shadow_allow' };
  }
  // enforce
  if (shouldBlock) return { action: 'block', record: true, wouldBlock: true, reason: `blocked_${c.cls}`, httpStatus: 401 };
  // [A-26] 同 classify 侧：没有凭证就写没有凭证，不能一律叫 allow_with_credential
  const allowReason = c.verified === 'aat' ? 'allow_aat_verified'
    : c.verified === 'identity' ? 'allow_identity_known'
    : 'allow_unknown_no_credential';
  return { action: 'allow', record: true, wouldBlock: false, reason: allowReason };
}

/** 追加一条影子记录（失败绝不阻断主流程） */
function recordShadow(entry, logFile = SHADOW_LOG) {
  try {
    const dir = path.dirname(logFile);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(logFile, JSON.stringify({ ts: cstNow(), ...entry }) + '\n');
    return true;
  } catch (e) {
    try { console.warn('[inbound-auth] 影子记录失败（不影响请求）:', e.message); } catch { /* noop */ }
    return false;
  }
}

/** 从本地文件 + 实时注册表读已知 agent（失败就退回本地；来源要能说清） */
async function loadKnown(opts = {}) {
  const out = new Set();
  const cands = [
    path.join(ROOT, 'data', 'a2a_registry.json'),
    path.join(ROOT, 'config', 'agents.local.json'),
    path.join(ROOT, 'config', 'agents.json'),
  ];
  for (const f of cands) {
    try {
      const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
      const list = Array.isArray(raw) ? raw : (raw.agents || raw.registry || []);
      for (const a of list) {
        if (a && a.name) out.add(String(a.name).toLowerCase());
        if (a && a.id) out.add(String(a.id).toLowerCase());
      }
    } catch { /* 缺文件不算错 */ }
  }
  if (opts.offline) return out;
  const urls = [process.env.A2A_REGISTRY_URL, 'http://172.28.0.4:3099', 'http://127.0.0.1:3099'].filter(Boolean);
  for (const base of urls) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      const res = await fetch(`${base}/agents`, { signal: ctrl.signal });
      clearTimeout(timer);
      const data = await res.json();
      const list = Array.isArray(data) ? data : (data.agents || []);
      for (const a of list) if (a && a.name) out.add(String(a.name).toLowerCase());
      return out;
    } catch { /* 试下一个 */ }
  }
  return out;
}

module.exports = {
  MODE, SHADOW_LOG,
  modeFromEnv, extractSender, classify, decide, recordShadow, loadKnown,
};
