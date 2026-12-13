'use strict';
/**
 * CST-01 —— 兼容层（dogfood 期，2026-12-08 起）
 *
 * 实现已收敛到 csb-core/cst（唯一实现）。本文件只做转发，保留原文件名与原导出名，
 * 让 70 个调用点零改动地走内核。
 *
 * 何时该动这个文件：core 切换稳定、且确认无第三方仍按 `lib/a2a-cst` 路径 require 之后，
 * 再决定是否把这层转发提到调用点。在那之前 —— **别在这里加逻辑**，加就破坏了「唯一实现」。
 *
 * 与旧版的已知差异（都经实测，非口味取舍）：
 *   1) 偏移变量的优先级：core 为 CSB_BUSINESS_TZ_OFFSET 优先，A2A_ 作兼容别名；
 *      旧版是 A2A_ 优先。仅当两个变量同时设置且值不同时行为才不同 —— 实测生产进程
 *      (pid 62200) 环境里两者均未设置，故本机暂无差异。
 *   2) core 多导出 businessDay/businessMonth 系列的 Month 变体（超集，不删旧名）。
 */
module.exports = require('../vendor/csb-core/cst');
