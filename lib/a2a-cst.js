'use strict';
/**
 * a2a-cst.js — CSB 时间口径（CST-01 · 2026-12-02 一澜定）
 *
 * 规则：CSB 一切落盘时间与日切用 CST（UTC+8），**禁止 UTC**。
 *
 * 为什么单独一个模块：
 *   本仓此前有三类写法，每一种都像是对的：
 *     ① `new Date().toISOString()`            → UTC，落盘比本地差 8 小时
 *     ② new Date(now - now.getTimezoneOffset()*60000).toISOString().replace('Z','+08:00')
 *        → 正确性取决于进程 TZ。TZ=Asia/Shanghai 时对；TZ=UTC 时输出比真实时刻
 *          早 8 小时的字符串，标签仍写 +08:00。**同一行两个答案。**
 *     ③ d.toISOString().slice(0,10)          → UTC 日切，北京时间 00:00–08:00 归到昨天
 *
 *   偏移在这里写死为 +08:00，不读进程时区。要部署到别的时区请显式设
 *   A2A_BUSINESS_TZ_OFFSET=+09:00 之类，而不是靠进程 TZ 猜。
 *
 * 校验：node scripts/check-cst-timezone.js（CI/测试里跑，命中即 exit 1）
 */

const DEFAULT_OFFSET_MINUTES = 8 * 60;

function offsetMs() {
  const env = process.env.A2A_BUSINESS_TZ_OFFSET || process.env.CSB_BUSINESS_TZ_OFFSET;
  if (!env) return DEFAULT_OFFSET_MINUTES * 60000;
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(String(env).trim());
  if (!m) return DEFAULT_OFFSET_MINUTES * 60000;
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3])) * 60000;
}

function offsetLabel() {
  const ms = offsetMs();
  const sign = ms < 0 ? '-' : '+';
  const abs = Math.abs(ms);
  const hh = String(Math.floor(abs / 3600000)).padStart(2, '0');
  const mm = String(Math.floor((abs % 3600000) / 60000)).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

function toMs(when) {
  if (when instanceof Date) return when.getTime();
  if (typeof when === 'number') return when;
  const ms = Date.parse(when);
  if (Number.isNaN(ms)) throw new Error(`a2a-cst: 无法解析时间 ${when}`);
  return ms;
}

/** 给定时刻的 CST ISO 字符串（带 +08:00 偏移，不是 Z） */
function cstIso(when = Date.now()) {
  const ms = toMs(when);
  return new Date(ms + offsetMs()).toISOString().slice(0, -1) + offsetLabel();
}

/** 此刻的 CST ISO 字符串 */
function cstNow() {
  return cstIso(Date.now());
}

/** 业务日 YYYY-MM-DD（按 CST 切，不按 UTC） */
function businessDayOf(when = Date.now()) {
  // cst-ok: 偏移已加上，此处的 ISO 只是为了取日期部分（纯日历运算，不是"此刻属于哪一天"的原始判断）
  return new Date(toMs(when) + offsetMs()).toISOString().slice(0, 10);
}

/** 此刻的业务日 */
function businessDay() {
  return businessDayOf(Date.now());
}

/** 文件名用紧凑时间戳：YYYYMMDD-HHmmss（CST） */
function cstStamp(when = Date.now()) {
  const iso = cstIso(when);
  return iso.slice(0, 10).replace(/-/g, '') + '-' + iso.slice(11, 19).replace(/:/g, '');
}

module.exports = { cstIso, cstNow, cstStamp, businessDay, businessDayOf, offsetLabel };
