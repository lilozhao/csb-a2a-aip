/**
 * A2A 标准 Task 数据模型 & 任务存储 v1.1
 * 实现 A2A 规范 §4 (数据模型) + §3.1.3~3.1.5 (GetTask/ListTasks/CancelTask)
 *
 * Code Review 修复:
 *   - createTaskStatus: 补上 REJECTED 时间戳
 *   - _savePersistence: 改为异步批量写盘 (1s debounce)
 *   - cleanup: 增加 maxTasks 淘汰策略 (LRU)
 *   - createPart: 修复 metadata 逻辑 (consumedKeys追踪)
 *
 * 版本: 1.1.0 | 2026-05-10
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { cstNow } = require('./lib/a2a-cst');   // CST-01 (2026-12-02) 落盘时间一律 CST

// ============================================
// 任务状态枚举 (TaskState)
// ============================================
const TASK_STATE = {
  SUBMITTED:      'TASK_STATE_SUBMITTED',
  WORKING:        'TASK_STATE_WORKING',
  INPUT_REQUIRED: 'TASK_STATE_INPUT_REQUIRED',
  AUTH_REQUIRED:  'TASK_STATE_AUTH_REQUIRED',
  COMPLETED:      'TASK_STATE_COMPLETED',
  FAILED:         'TASK_STATE_FAILED',
  CANCELED:       'TASK_STATE_CANCELED',
  REJECTED:       'TASK_STATE_REJECTED',
};

// 终止状态集合（不可再变更）
const TERMINAL_STATES = new Set([
  TASK_STATE.COMPLETED,
  TASK_STATE.FAILED,
  TASK_STATE.CANCELED,
  TASK_STATE.REJECTED,
]);

// [W-10 / 2026-09-21] 在途状态：只能活在本进程内。
// 进程重启后，持久化里若还存在这两种状态，必然是「进程在途死亡」留下的孤儿。
// 注意：INPUT_REQUIRED / AUTH_REQUIRED **不算**在途——它们语义上就是跨重启等待外部输入，不得回收。
const IN_FLIGHT_STATES = new Set([
  TASK_STATE.SUBMITTED,
  TASK_STATE.WORKING,
]);

// 孤儿回收原因（写入 status.message，便于事后检索/对账）
const ORPHAN_REASON = 'orphaned_by_restart';

// ============================================
// 角色枚举 (Role)
// ============================================
const ROLE = {
  USER: 'ROLE_USER',
  AGENT: 'ROLE_AGENT',
};

// ============================================
// 核心对象工厂
// ============================================

/**
 * 创建 Part（消息或产物的基本内容容器）
 */
function createPart(content, type = 'text', metadata = {}) {
  const part = {};
  const consumed = new Set();

  if (type === 'text') {
    part.text = String(content);
  } else if (type === 'file') {
    part.file = {
      name: metadata.name || 'file',
      mimeType: metadata.mimeType || 'application/octet-stream',
      uri: metadata.uri || String(content),
      ...(metadata.fileSizeBytes ? { fileSizeBytes: metadata.fileSizeBytes } : {}),
    };
    consumed.add('name'); consumed.add('mimeType'); consumed.add('uri'); consumed.add('fileSizeBytes');
  } else if (type === 'data') {
    part.data = content;
  }

  // 未消费的 metadata 键才附加到 part
  const remaining = {};
  for (const [k, v] of Object.entries(metadata)) {
    if (!consumed.has(k)) remaining[k] = v;
  }
  if (Object.keys(remaining).length > 0) {
    part.metadata = remaining;
  }

  return part;
}

/**
 * 创建 Message（通信消息）
 */
function createMessage(role, parts, options = {}) {
  const msg = {
    role,
    parts: Array.isArray(parts) ? parts : [createPart(parts)],
    messageId: options.messageId || generateId('msg'),
  };
  if (options.timestamp) msg.timestamp = options.timestamp;
  if (options.name) msg.name = options.name;
  if (options.metadata) msg.metadata = options.metadata;
  return msg;
}

/**
 * 创建 Artifact（产物）
 */
function createArtifact(parts, options = {}) {
  const art = {
    artifactId: options.artifactId || generateId('art'),
    name: options.name || 'artifact',
    parts: Array.isArray(parts) ? parts : [createPart(parts)],
  };
  if (options.mimeType) art.mimeType = options.mimeType;
  if (options.metadata) art.metadata = options.metadata;
  if (options.lastChunk !== undefined) art.lastChunk = options.lastChunk;
  if (options.index !== undefined) art.index = options.index;
  if (options.append !== undefined) art.append = options.append;
  return art;
}

/**
 * 创建 TaskStatus（任务状态）
 */
function createTaskStatus(state, message) {
  const status = { state };
  if (message) status.message = message;
  // 所有终止状态都加时间戳 (修复: 补上 REJECTED)
  if (TERMINAL_STATES.has(state)) {
    status.timestamp = cstNow();
  }
  return status;
}

/**
 * 创建 Task（任务）
 */
function createTask(options = {}) {
  const now = cstNow();
  return {
    id: options.id || generateId('task'),
    contextId: options.contextId || generateId('ctx'),
    status: options.status || createTaskStatus(TASK_STATE.SUBMITTED),
    ...(options.history ? { history: options.history } : {}),
    ...(options.artifacts ? { artifacts: options.artifacts } : {}),
    ...(options.metadata ? { metadata: options.metadata } : {}),
    createdAt: options.createdAt || now,
    updatedAt: options.updatedAt || now,
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
  };
}

// ============================================
// TaskStore - 任务存储 (Optimized)
// ============================================

class TaskStore {
  constructor(options = {}) {
    this.tasks = new Map();
    // [F-07 / 2026-12-02] 默认落 data/，不再默认 /tmp：
    //   /tmp 在很多容器里是 tmpfs —— 重启即丢任务历史，而且此前丢了也没人知道。
    //   要用 /tmp 必须显式设 A2A_TASK_STORE_DIR=/tmp（保留旧行为的可退路）。
    this.persistencePath = options.persistencePath
      || path.join(process.env.A2A_TASK_STORE_DIR || process.env.A2A_DATA_DIR || path.join(__dirname, 'data'), 'a2a-task-store.json');
    // [F-07] 写盘失败计数 + 最后一次错误：静默失败必须变成可查字段
    this.saveFailures = 0;
    this.lastSaveError = null;
    this.lastSaveOkAt = null;
    this.maxTasks    = options.maxTasks    || 10000;
    this.taskTTL     = options.taskTTL     || 7 * 24 * 60 * 60 * 1000;
    this.pageSize    = options.pageSize    || 20;
    this.debounceMs  = options.debounceMs  || 1000;

    // [W-10 / 2026-09-21] 启动对账：进程刚起，不可能有在途任务 → 加载后回收孤儿
    //   reconcileOrphans: 默认开；orphanGraceMs: 宽限（默认 0 = 立即回收；可用 A2A_TASK_ORPHAN_GRACE_MS 覆盖）
    this.reconcileOrphans = options.reconcileOrphans !== false;
    this.orphanGraceMs = Number.isFinite(options.orphanGraceMs)
      ? options.orphanGraceMs
      : (parseInt(process.env.A2A_TASK_ORPHAN_GRACE_MS || '0', 10) || 0);
    /** 本次启动回收的孤儿数（观测用） */
    this.orphansReconciled = 0;

    // 异步批量写盘 (修复: debounce 替代同步写)
    this._dirty = false;
    this._saveTimer = null;

    this._loadPersistence();
    if (this.reconcileOrphans) this._reconcileOrphans();
  }

  /**
   * [W-10] 启动对账：把加载回来的「在途状态」任务判为孤儿并落终态。
   * 只碰非终态、且仅限 SUBMITTED/WORKING；INPUT_REQUIRED/AUTH_REQUIRED 保持不动。
   * 回收时补一条 agent 侧 history，说明原因与依据（可追溯）。
   * @returns {number} 回收条数
   */
  _reconcileOrphans() {
    const now = Date.now();
    let n = 0;
    for (const task of this.tasks.values()) {
      if (!task || !task.status || !IN_FLIGHT_STATES.has(task.status.state)) continue;
      const ts = Date.parse(task.updatedAt || task.createdAt || 0) || 0;
      if (this.orphanGraceMs > 0 && now - ts < this.orphanGraceMs) continue;
      const from = task.status.state;
      this.addHistory(task.id, {
        role: ROLE.AGENT,
        parts: [{ text: `⚠️ 启动对账：本任务在进程重启时仍处于「${from}」，判定为孤儿（orphaned_by_restart）→ 已置 FAILED。` }],
        messageId: `orphan_${task.id}_${now}`,
      });
      this.updateTaskStatus(task.id, TASK_STATE.FAILED, ORPHAN_REASON);
      n++;
    }
    this.orphansReconciled = n;
    if (n > 0) console.warn(`[TaskStore] 启动对账：回收 ${n} 条孤儿任务（在途状态残留 → FAILED/${ORPHAN_REASON}）`);
    return n;
  }

  /** 标记写入 (debounce) */
  _markDirty() {
    this._dirty = true;
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      this._savePersistence();
      this._dirty = false;
    }, this.debounceMs);
  }

  /** 立即保存 (给关闭时用) */
  flushSync() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (this._dirty) {
      this._savePersistence();
      this._dirty = false;
    }
  }

  // ================= CRUD =================

  createTask(taskData = {}) {
    this._evictIfNeeded();
    const task = createTask(taskData);
    this.tasks.set(task.id, task);
    this._markDirty();
    return task;
  }

  getTask(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) return null;
    if (this._isExpired(task)) {
      this.tasks.delete(taskId);
      this._markDirty();
      return null;
    }
    return this._cloneTask(task);
  }

  updateTaskStatus(taskId, newState, message) {
    const task = this.tasks.get(taskId);
    if (!task) return { error: 'TaskNotFoundError', code: -32001 };
    if (TERMINAL_STATES.has(task.status.state)) {
      return { error: 'TaskNotCancelableError', code: -32002 };
    }
    task.status = createTaskStatus(newState, message);
    task.updatedAt = cstNow();
    this._markDirty();
    return { task: this._cloneTask(task) };
  }

  addArtifact(taskId, artifact) {
    const task = this.tasks.get(taskId);
    if (!task) return { error: 'TaskNotFoundError', code: -32001 };
    if (!task.artifacts) task.artifacts = [];
    task.artifacts.push(artifact);
    task.updatedAt = cstNow();
    this._markDirty();
    return { task: this._cloneTask(task) };
  }

  addHistory(taskId, message) {
    const task = this.tasks.get(taskId);
    if (!task) return false;
    if (!task.history) task.history = [];
    task.history.push(message);
    task.updatedAt = cstNow();
    this._markDirty();
    return true;
  }

  listTasks(options = {}) {
    const { contextId, state, includeArtifacts = false, historyLength, pageToken, pageSize = this.pageSize } = options;

    let all = Array.from(this.tasks.values()).filter(t => !this._isExpired(t));
    if (contextId) all = all.filter(t => t.contextId === contextId);
    if (state)     all = all.filter(t => t.status.state === state);

    all.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));

    let start = 0;
    if (pageToken) {
      try { const idx = parseInt(Buffer.from(pageToken, 'base64').toString(), 10); if (!isNaN(idx)) start = idx; } catch {}
    }

    const page = all.slice(start, start + pageSize);
    const nextToken = (start + pageSize) < all.length
      ? Buffer.from(String(start + pageSize)).toString('base64') : '';

    const tasks = page.map(t => {
      const task = this._cloneTask(t);
      if (!includeArtifacts) delete task.artifacts;
      if (historyLength !== undefined) {
        if (historyLength === 0) delete task.history;
        else if (task.history && task.history.length > historyLength) task.history = task.history.slice(-historyLength);
      }
      return task;
    });

    return { tasks, nextPageToken: nextToken };
  }

  cancelTask(taskId, reason) {
    const task = this.tasks.get(taskId);
    if (!task) return { error: 'TaskNotFoundError', code: -32001 };
    if (TERMINAL_STATES.has(task.status.state)) {
      return { error: 'TaskNotCancelableError', code: -32002 };
    }
    task.status = createTaskStatus(TASK_STATE.CANCELED, reason || 'Cancelled by user');
    task.updatedAt = cstNow();
    this._markDirty();
    return { task: this._cloneTask(task) };
  }

  // ================= 维护 =================

  /** 清理过期 + 按 LRU 淘汰 (修复: 新增 maxTasks 限制) */
  cleanup() {
    const now = Date.now();
    // 先清理过期
    for (const [id, task] of this.tasks) {
      if (now - new Date(task.updatedAt).getTime() > this.taskTTL) {
        this.tasks.delete(id);
      }
    }
    // 超量按更新时间淘汰最旧的
    if (this.tasks.size > this.maxTasks) {
      const sorted = Array.from(this.tasks.entries())
        .sort((a, b) => new Date(a[1].updatedAt) - new Date(b[1].updatedAt));
      const toDelete = this.tasks.size - this.maxTasks;
      for (let i = 0; i < toDelete; i++) {
        this.tasks.delete(sorted[i][0]);
      }
    }
    this.flushSync();
  }

  getStats() {
    const byState = {};
    let total = 0;
    for (const t of this.tasks.values()) {
      total++;
      byState[t.status.state] = (byState[t.status.state] || 0) + 1;
    }
    return {
      total,
      byState,
      terminalTasks: Array.from(this.tasks.values()).filter(t => TERMINAL_STATES.has(t.status.state)).length,
      // [F-07] 持久化健康度：外部可机械核对，不再靠"没报错=没问题"
      persistence: {
        path: this.persistencePath,
        saveFailures: this.saveFailures,
        lastSaveError: this.lastSaveError,
        lastSaveOkAt: this.lastSaveOkAt,
        ok: this.saveFailures === 0,
      },
    };
  }

  // ================= 内部 =================

  _isExpired(task) {
    return TERMINAL_STATES.has(task.status.state) && (Date.now() - new Date(task.updatedAt).getTime() > this.taskTTL);
  }

  _cloneTask(task) { return JSON.parse(JSON.stringify(task)); }

  _evictIfNeeded() {
    if (this.tasks.size >= this.maxTasks) {
      // 淘汰最旧的 10%
      const sorted = Array.from(this.tasks.entries())
        .sort((a, b) => new Date(a[1].updatedAt) - new Date(b[1].updatedAt));
      const toDelete = Math.max(1, Math.floor(this.maxTasks * 0.1));
      for (let i = 0; i < toDelete; i++) {
        if (sorted[i]) this.tasks.delete(sorted[i][0]);
      }
    }
  }

  _loadPersistence() {
    try {
      if (fs.existsSync(this.persistencePath)) {
        const data = JSON.parse(fs.readFileSync(this.persistencePath, 'utf8'));
        if (Array.isArray(data.tasks)) {
          for (const t of data.tasks) this.tasks.set(t.id, t);
        }
        console.log(`[TaskStore] 已加载 ${this.tasks.size} 个持久化任务`);
      }
    } catch (e) {
      console.warn('[TaskStore] 加载持久化失败:', e.message);
    }
  }

  _savePersistence() {
    try {
      const dir = path.dirname(this.persistencePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      // 原子写入: 先写临时文件再 rename
      const tmp = this.persistencePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({
        tasks: Array.from(this.tasks.values()),
        savedAt: cstNow(),
      }, null, 2));
      fs.renameSync(tmp, this.persistencePath);
      this.lastSaveOkAt = cstNow();
      return true;
    } catch (e) {
      // [F-07 / 2026-12-02] 原来这里是空的 catch{} —— 磁盘满/权限/序列化失败时
      //   任务状态全丢且**无任何痕迹**。判据：失败必须计数、必须可见（getStats 暴露）、
      //   必须至少打印一次（限流，避免刷屏）。
      this.saveFailures++;
      this.lastSaveError = `${e.code || 'ERR'} ${e.message}`.slice(0, 200);
      if (this.saveFailures === 1 || this.saveFailures % 20 === 0) {
        console.error(`[TaskStore] ⚠️ 持久化写盘失败（累计 ${this.saveFailures} 次）→ 任务状态只在内存，重启即丢：${this.lastSaveError} path=${this.persistencePath}`);
      }
      return false;
    }
  }
}

// ============================================
// ID 生成器
// ============================================
function generateId(prefix = 'a2a') {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

module.exports = {
  TASK_STATE, ROLE, TaskStore,
  createPart, createMessage, createArtifact, createTask, createTaskStatus,
  TERMINAL_STATES, generateId,
};
