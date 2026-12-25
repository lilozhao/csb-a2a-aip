'use strict';
/**
 * a2a-advertise-port.js —— 「对外广告端口」单一真相源
 *
 * 为什么需要：
 *   A2A_PORT 同时被当作「监听端口」，而 AgentCard / ai-catalog / 注册 / 心跳
 *   里的 URL 也复用它。经 frp / nginx 映射时两者不是同一个号：
 *     本地监听 3100 → 公网隧道 7101（csbc.lilozkzy.top:7101）
 *   若广告端口仍取监听端口，注册表（已写公网 7101）与 AgentCard（写 3100）
 *   会各说各话，邻居拿到的端点拨不通。
 *
 * 优先级：env A2A_PUBLIC_PORT > identity.publicPort > 监听端口。
 * 监听端口仍由 A2A_PORT 决定，本模块**只**决定对外怎么写。
 *
 * @param {object} [identity]  identity.json 对象
 * @param {number|string} listenPort 实际监听端口（A2A_PORT）
 * @returns {number} 对外广告端口
 */
module.exports = function resolveAdvertisePort(identity, listenPort) {
  const listen = parseInt(listenPort, 10);

  // env 显式给了就用它（空字符串视为未设）
  if (process.env.A2A_PUBLIC_PORT !== undefined && process.env.A2A_PUBLIC_PORT !== '') {
    const n = parseInt(process.env.A2A_PUBLIC_PORT, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }

  // 其次 identity.publicPort
  if (identity && identity.publicPort !== undefined && identity.publicPort !== null && identity.publicPort !== '') {
    const n = parseInt(identity.publicPort, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }

  // 最后回落到监听端口
  return Number.isFinite(listen) && listen > 0 ? listen : 3100;
};
