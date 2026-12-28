const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { db } = require('../db/database');

const HEARTBEAT_TIMEOUT_MS = 15000;
const SHUTDOWN_COUNTDOWN_SECONDS = 60;
const RETRY_COUNTDOWN_SECONDS = 10;
const MAX_SHUTDOWN_ATTEMPTS = 5;
const STARTING_TIMEOUT_MS = 90000;
const PAIR_CODE_TTL_MS = 5 * 60 * 1000;
const PREVIEW_WATCH_TTL_MS = 15000;

// Pure-Node minimal ZIP builder (STORE method, CRC32) — zero external dependencies
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6);  // flags
    local.writeUInt16LE(0, 8);  // store
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function makeError(code, message, status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function generateToken() {
  return crypto.randomBytes(24).toString('hex');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function normalizeTasmotaBaseUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withProto);
  } catch (_) {
    throw makeError('INVALID_TASMOTA_IP', 'Please enter a valid Tasmota IP address or hostname.', 400);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw makeError('INVALID_TASMOTA_IP', 'Tasmota URL must use http:// or https://.', 400);
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

class ComputerService {
  constructor() {
    this.io = null;
    this.runtime = new Map();         // computerId -> runtime object
    this.previews = new Map();        // computerId -> { dataUrl, updatedAt }
    this.pairCodes = new Map();       // code -> { code, computerId, expiresAt, createdBy }
    this.previewWatchers = new Map(); // watcherKey -> expiresAt
    this._tickInterval = null;
  }

  init(io) {
    this.io = io;
    if (this._tickInterval) clearInterval(this._tickInterval);
    this._tickInterval = setInterval(() => this._tick(), 1000);
  }

  _getRuntime(id) {
    if (!this.runtime.has(id)) {
      this.runtime.set(id, {
        lastSeenMs: 0,
        lastSessionRole: null, // 'user' | 'system'
        desktopState: 'unknown', // 'active' | 'idle' | 'locked' | 'login' | 'unknown'
        idleSeconds: null,
        activeWindow: '',
        username: '',
        shutdown: null,    // { requestedAt, expiresAt, requestedBy, source }
        poweringOff: null, // { startedAt, ignoreHeartbeatsUntil, timeoutAt, requestedBy, source }
        starting: null,    // { startedAt, timeoutAt, requestedBy, source }
        pendingCommands: []
      });
    }
    return this.runtime.get(id);
  }

  _computeStatus(pc, rt, now = Date.now()) {
    const isAgentOnline = rt.lastSeenMs > 0 && (now - rt.lastSeenMs) < HEARTBEAT_TIMEOUT_MS;
    if (rt.poweringOff && now < rt.poweringOff.timeoutAt) {
      return { status: 'powering_off', isAgentOnline: false };
    }
    if (rt.shutdown && now < rt.shutdown.expiresAt) {
      return { status: 'shutting_down', isAgentOnline };
    }
    if (isAgentOnline) {
      return { status: 'online', isAgentOnline };
    }
    if (rt.starting && now < rt.starting.timeoutAt) {
      return { status: 'starting', isAgentOnline };
    }
    return { status: 'offline', isAgentOnline };
  }

  _isAnyPreviewWatched(now = Date.now()) {
    for (const [k, exp] of this.previewWatchers.entries()) {
      if (exp < now) this.previewWatchers.delete(k);
    }
    return this.previewWatchers.size > 0;
  }

  markPreviewWatcher(watcherKey, active = true) {
    if (!watcherKey) return;
    if (!active) {
      this.previewWatchers.delete(watcherKey);
      return;
    }
    this.previewWatchers.set(watcherKey, Date.now() + PREVIEW_WATCH_TTL_MS);
  }

  _tick() {
    const now = Date.now();
    let changed = false;

    // Clean expired pair codes
    for (const [code, entry] of this.pairCodes.entries()) {
      if (entry.expiresAt < now) this.pairCodes.delete(code);
    }

    const list = db.computers.findAll();
    for (const pc of list) {
      const rt = this._getRuntime(pc.id);

      // Clear finished starting timer
      if (rt.starting && now >= rt.starting.timeoutAt) {
        rt.starting = null;
        changed = true;
      }

      // Shutdown countdown expired -> enter poweringOff phase (never flash back to LOCKED!)
      if (rt.shutdown && now >= rt.shutdown.expiresAt) {
        const info = rt.shutdown;
        rt.shutdown = null;
        rt.starting = null;
        rt.poweringOff = {
          startedAt: now,
          ignoreHeartbeatsUntil: now + 20000,
          timeoutAt: now + 45000,
          requestedBy: info.requestedBy,
          source: info.source,
          attempt: info.attempt || 1,
          maxAttempts: info.maxAttempts || MAX_SHUTDOWN_ATTEMPTS
        };
        rt.lastSeenMs = 0;
        rt._wasOnline = false;
        this.previews.delete(pc.id);
        db.audit.log({
          userId: null,
          username: info.requestedBy || 'System',
          actionType: 'SETTINGS',
          actionName: 'COMPUTER_SHUTDOWN_COMPLETED',
          details: {
            computerId: pc.id,
            name: pc.name,
            source: info.source,
            attempt: info.attempt || 1,
            maxAttempts: info.maxAttempts || MAX_SHUTDOWN_ATTEMPTS
          },
          ipAddress: ''
        });
        changed = true;
      }

      // Transition poweringOff -> offline cleanly once dying heartbeats stop or timeout hits
      if (rt.poweringOff) {
        const pastIgnore = now >= rt.poweringOff.ignoreHeartbeatsUntil;
        const timedOut = now >= rt.poweringOff.timeoutAt;
        const silent = rt.lastSeenMs === 0 || (now - rt.lastSeenMs) >= 8000;
        if (timedOut || (pastIgnore && silent)) {
          const info = rt.poweringOff;
          rt.poweringOff = null;
          rt.lastSeenMs = 0;
          rt._wasOnline = false;
          this.previews.delete(pc.id);
          db.audit.log({
            userId: null,
            username: info.requestedBy || 'System',
            actionType: 'SETTINGS',
            actionName: 'COMPUTER_SHUTDOWN_CONFIRMED',
            details: { computerId: pc.id, name: pc.name, source: info.source },
            ipAddress: ''
          });
          changed = true;
        }
      }

      // Expire stale offline transition detection
      const wasOnline = Boolean(rt._wasOnline);
      const isOnline = rt.lastSeenMs > 0 && (now - rt.lastSeenMs) < HEARTBEAT_TIMEOUT_MS;
      if (wasOnline !== isOnline) {
        rt._wasOnline = isOnline;
        if (!isOnline) {
          this.previews.delete(pc.id);
        }
        changed = true;
      }
    }

    if (changed) {
      this.broadcastUpdate();
    }
  }

  serialize(pc, includeSecrets = false) {
    const now = Date.now();
    const rt = this._getRuntime(pc.id);
    const { status, isAgentOnline } = this._computeStatus(pc, rt, now);
    const preview = this.previews.get(pc.id) || null;

    let displayState = 'offline';
    if (status === 'powering_off') {
      displayState = 'powering_off';
    } else if (status === 'shutting_down') {
      displayState = 'shutting_down';
    } else if (status === 'starting') {
      displayState = 'starting';
    } else if (status === 'online') {
      if (rt.desktopState === 'login') displayState = 'login';
      else if (rt.desktopState === 'locked') displayState = 'locked';
      else if (rt.desktopState === 'idle' || (typeof rt.idleSeconds === 'number' && rt.idleSeconds >= 300)) displayState = 'idle';
      else displayState = 'active';
    }

    const dto = {
      id: pc.id,
      name: pc.name,
      tasmotaIp: includeSecrets ? (pc.tasmotaIp || '') : undefined,
      cycleDelaySeconds: pc.cycleDelaySeconds || 8,
      protected: Boolean(pc.protected),
      paired: Boolean(pc.agentToken),
      hostname: pc.hostname || '',
      last_seen_at: pc.last_seen_at || null,
      status,
      displayState,
      isAgentOnline,
      desktopState: isAgentOnline ? rt.desktopState : 'offline',
      idleSeconds: isAgentOnline ? rt.idleSeconds : null,
      activeWindow: isAgentOnline ? rt.activeWindow : '',
      username: isAgentOnline ? rt.username : '',
      shutdown: rt.shutdown && now < rt.shutdown.expiresAt ? {
        requestedAt: rt.shutdown.requestedAt,
        expiresAt: rt.shutdown.expiresAt,
        remainingSeconds: Math.max(0, Math.ceil((rt.shutdown.expiresAt - now) / 1000)),
        requestedBy: rt.shutdown.requestedBy,
        source: rt.shutdown.source,
        attempt: rt.shutdown.attempt || 1,
        maxAttempts: rt.shutdown.maxAttempts || MAX_SHUTDOWN_ATTEMPTS,
        countdownSeconds: rt.shutdown.countdownSeconds || SHUTDOWN_COUNTDOWN_SECONDS
      } : null,
      poweringOff: rt.poweringOff && now < rt.poweringOff.timeoutAt ? {
        attempt: rt.poweringOff.attempt || 1,
        maxAttempts: rt.poweringOff.maxAttempts || MAX_SHUTDOWN_ATTEMPTS
      } : null,
      lastShutdownError: rt.lastShutdownError || null,
      starting: rt.starting && now < rt.starting.timeoutAt ? {
        startedAt: rt.starting.startedAt,
        timeoutAt: rt.starting.timeoutAt,
        elapsedSeconds: Math.max(0, Math.floor((now - rt.starting.startedAt) / 1000)),
        requestedBy: rt.starting.requestedBy,
        source: rt.starting.source
      } : null,
      preview: preview && isAgentOnline ? {
        dataUrl: preview.dataUrl,
        updatedAt: preview.updatedAt
      } : null,
      httpControl: includeSecrets ? {
        enabled: Boolean(pc.httpControl?.enabled),
        token: pc.httpControl?.token || ''
      } : {
        enabled: Boolean(pc.httpControl?.enabled)
      },
      created_at: pc.created_at,
      updated_at: pc.updated_at
    };

    if (!includeSecrets) delete dto.tasmotaIp;
    return dto;
  }

  list(includeSecrets = false) {
    return db.computers.findAll().map(pc => this.serialize(pc, includeSecrets));
  }

  getById(id, includeSecrets = false) {
    const pc = db.computers.findById(id);
    if (!pc) return null;
    return this.serialize(pc, includeSecrets);
  }

  getPendingShutdownCount() {
    const now = Date.now();
    return db.computers.findAll().filter(pc => {
      const rt = this._getRuntime(pc.id);
      return rt.shutdown && now < rt.shutdown.expiresAt;
    }).length;
  }

  broadcastUpdate() {
    if (!this.io) return;
    this.io.emit('computers_updated', {
      pendingShutdownCount: this.getPendingShutdownCount()
    });
  }

  // ---- CRUD (computers.manage) ----
  create(data = {}, actingUser = null, ipAddress = '') {
    const name = String(data.name || '').trim();
    if (!name) throw makeError('NAME_REQUIRED', 'Computer name is required.', 400);

    const tasmotaIp = data.tasmotaIp ? String(data.tasmotaIp).trim() : '';
    if (tasmotaIp) normalizeTasmotaBaseUrl(tasmotaIp);

    const cycleDelaySeconds = Math.max(2, Math.min(60, parseInt(data.cycleDelaySeconds, 10) || 8));

    const pc = db.computers.create({
      name,
      tasmotaIp,
      cycleDelaySeconds,
      protected: Boolean(data.protected),
      httpControl: {
        enabled: Boolean(data.httpControl?.enabled),
        token: generateToken()
      },
      agentToken: '',
      hostname: '',
      paired_at: null,
      last_seen_at: null
    });

    if (actingUser) {
      db.audit.log({
        userId: actingUser.id,
        username: actingUser.username,
        actionType: 'SETTINGS',
        actionName: 'COMPUTER_CREATED',
        details: { computerId: pc.id, name: pc.name },
        ipAddress
      });
    }

    this.broadcastUpdate();
    return this.serialize(pc, true);
  }

  update(id, data = {}, actingUser = null, ipAddress = '') {
    const existing = db.computers.findById(id);
    if (!existing) throw makeError('COMPUTER_NOT_FOUND', 'Computer not found.', 404);

    const updates = {};
    if (data.name !== undefined) {
      const clean = String(data.name).trim();
      if (!clean) throw makeError('NAME_REQUIRED', 'Computer name is required.', 400);
      updates.name = clean;
    }
    if (data.tasmotaIp !== undefined) {
      const cleanIp = String(data.tasmotaIp).trim();
      if (cleanIp) normalizeTasmotaBaseUrl(cleanIp);
      updates.tasmotaIp = cleanIp;
    }
    if (data.cycleDelaySeconds !== undefined) {
      updates.cycleDelaySeconds = Math.max(2, Math.min(60, parseInt(data.cycleDelaySeconds, 10) || 8));
    }
    if (data.protected !== undefined) {
      updates.protected = Boolean(data.protected);
    }
    if (data.httpControl !== undefined) {
      updates.httpControl = {
        enabled: Boolean(data.httpControl.enabled),
        token: existing.httpControl?.token || generateToken()
      };
    }

    const updated = db.computers.update(id, updates);

    if (actingUser) {
      db.audit.log({
        userId: actingUser.id,
        username: actingUser.username,
        actionType: 'SETTINGS',
        actionName: 'COMPUTER_UPDATED',
        details: { computerId: id, name: updated.name, protected: updated.protected },
        ipAddress
      });
    }

    this.broadcastUpdate();
    return this.serialize(updated, true);
  }

  regenerateToken(id, actingUser = null, ipAddress = '') {
    const existing = db.computers.findById(id);
    if (!existing) throw makeError('COMPUTER_NOT_FOUND', 'Computer not found.', 404);

    const updated = db.computers.update(id, {
      httpControl: {
        enabled: Boolean(existing.httpControl?.enabled),
        token: generateToken()
      }
    });

    if (actingUser) {
      db.audit.log({
        userId: actingUser.id,
        username: actingUser.username,
        actionType: 'SETTINGS',
        actionName: 'COMPUTER_TOKEN_REGENERATED',
        details: { computerId: id, name: updated.name },
        ipAddress
      });
    }

    return this.serialize(updated, true);
  }

  delete(id, actingUser = null, ipAddress = '', { notifyAgent = true } = {}) {
    const existing = db.computers.findById(id);
    if (!existing) throw makeError('COMPUTER_NOT_FOUND', 'Computer not found.', 404);

    // Queue silent remote uninstall for paired agent (survives offline PCs & server restarts)
    if (notifyAgent && existing.agentToken) {
      db.computerUninstalls.add(existing.id, hashToken(existing.agentToken));
    }

    db.computers.delete(id);
    this.runtime.delete(id);
    this.previews.delete(id);

    for (const [code, entry] of this.pairCodes.entries()) {
      if (entry.computerId === id) this.pairCodes.delete(code);
    }

    if (actingUser) {
      db.audit.log({
        userId: actingUser.id,
        username: actingUser.username,
        actionType: 'SETTINGS',
        actionName: 'COMPUTER_DELETED',
        details: { computerId: id, name: existing.name },
        ipAddress
      });
    }

    this.broadcastUpdate();
    return true;
  }

  checkPendingUninstall(computerId, agentToken, consume = true) {
    const id = String(computerId || '').trim();
    const token = String(agentToken || '').trim();
    if (!id || !token) return false;
    const hashed = hashToken(token);
    return consume
      ? db.computerUninstalls.consume(id, hashed)
      : db.computerUninstalls.has(id, hashed);
  }

  handleAgentUninstall(pc, ipAddress = '') {
    const name = pc.name || 'Computer';
    this.delete(pc.id, null, ipAddress, { notifyAgent: false });
    db.audit.log({
      userId: null,
      username: 'PC Agent',
      actionType: 'SETTINGS',
      actionName: 'COMPUTER_DELETED',
      details: { computerId: pc.id, name, reason: 'Agent uninstalled from computer' },
      ipAddress
    });
    return { ok: true };
  }

  // ---- External API Token Verification ----
  verifyExternalToken(id, rawToken) {
    const pc = db.computers.findById(id);
    if (!pc) return { ok: false, status: 404, error: 'COMPUTER_NOT_FOUND', message: 'Computer not found.' };

    const token = String(rawToken || '').trim();
    const expected = String(pc.httpControl?.token || '');
    if (!token || !expected || token.length !== expected.length) {
      return { ok: false, status: 401, error: 'INVALID_TOKEN', message: 'Invalid or missing API token.' };
    }
    const valid = crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
    if (!valid) {
      return { ok: false, status: 401, error: 'INVALID_TOKEN', message: 'Invalid or missing API token.' };
    }
    if (!pc.httpControl?.enabled) {
      return { ok: false, status: 403, error: 'HTTP_CONTROL_DISABLED', message: 'HTTP API control is disabled for this computer.' };
    }
    return { ok: true, computer: pc };
  }

  // ---- Shared Power Actions (UI & HTTP API obey identical guards!) ----
  async powerOn(id, { actingUser = null, source = 'UI', ipAddress = '' } = {}) {
    const pc = db.computers.findById(id);
    if (!pc) throw makeError('COMPUTER_NOT_FOUND', 'Computer not found.', 404);

    if (!pc.tasmotaIp) {
      throw makeError('TASMOTA_NOT_CONFIGURED', 'Tasmota plug IP is not configured for this computer.', 400);
    }

    const rt = this._getRuntime(id);
    const { status } = this._computeStatus(pc, rt);

    // Crucial safety guard: never AC-cycle a computer that is already online, shutting down, or starting!
    if (status === 'online' || status === 'shutting_down') {
      throw makeError('ALREADY_ONLINE', 'Computer is currently online. Shut it down gracefully instead of cycling plug power.', 409);
    }
    if (status === 'starting') {
      throw makeError('ALREADY_STARTING', 'Computer is already starting up.', 409);
    }

    const baseUrl = normalizeTasmotaBaseUrl(pc.tasmotaIp);
    const delayTenths = Math.max(20, Math.min(600, (parseInt(pc.cycleDelaySeconds, 10) || 8) * 10));
    const cmnd = `Backlog Power Off; Delay ${delayTenths}; Power On`;
    const url = `${baseUrl}/cm?cmnd=${encodeURIComponent(cmnd)}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const resp = await fetch(url, { method: 'GET', signal: controller.signal });
      if (!resp.ok) {
        throw makeError('TASMOTA_ERROR', `Tasmota plug returned HTTP ${resp.status}.`, 502);
      }
    } catch (err) {
      if (err.code === 'TASMOTA_ERROR') throw err;
      const msg = err.name === 'AbortError'
        ? 'Timed out reaching Tasmota plug.'
        : `Could not reach Tasmota plug (${err.message}).`;
      throw makeError('TASMOTA_UNREACHABLE', msg, 502);
    } finally {
      clearTimeout(timer);
    }

    const now = Date.now();
    const actorLabel = actingUser ? actingUser.username : 'HTTP API';
    rt.starting = {
      startedAt: now,
      timeoutAt: now + STARTING_TIMEOUT_MS,
      requestedBy: actorLabel,
      source
    };

    db.audit.log({
      userId: actingUser ? actingUser.id : null,
      username: actorLabel,
      actionType: 'SETTINGS',
      actionName: 'COMPUTER_POWER_ON',
      details: { computerId: pc.id, name: pc.name, source },
      ipAddress
    });

    this.broadcastUpdate();
    return this.serialize(pc, false);
  }

  isSafeIdleForShutdown(pcOrDto) {
    const dto = pcOrDto && pcOrDto.displayState !== undefined
      ? pcOrDto
      : this.serialize(pcOrDto, false);
    return dto.status === 'online'
      && !dto.protected
      && (dto.displayState === 'idle' || dto.displayState === 'login');
  }

  getIdleHttpControl(includeSecrets = false) {
    const settings = db.settings.get() || {};
    let cfg = settings.computers_idle_http;
    if (!cfg || typeof cfg !== 'object' || !cfg.token) {
      cfg = {
        enabled: Boolean(cfg && cfg.enabled),
        token: generateToken()
      };
      db.settings.set('computers_idle_http', cfg);
    }
    return includeSecrets
      ? { enabled: Boolean(cfg.enabled), token: cfg.token }
      : { enabled: Boolean(cfg.enabled) };
  }

  updateIdleHttpControl(data = {}, actingUser = null, ipAddress = '') {
    const current = this.getIdleHttpControl(true);
    const updated = {
      enabled: data.enabled !== undefined ? Boolean(data.enabled) : current.enabled,
      token: current.token
    };
    db.settings.set('computers_idle_http', updated);

    if (actingUser) {
      db.audit.log({
        userId: actingUser.id,
        username: actingUser.username,
        actionType: 'SETTINGS',
        actionName: 'COMPUTER_IDLE_HTTP_UPDATED',
        details: { enabled: updated.enabled },
        ipAddress
      });
    }

    return updated;
  }

  regenerateIdleHttpToken(actingUser = null, ipAddress = '') {
    const current = this.getIdleHttpControl(true);
    const updated = {
      enabled: current.enabled,
      token: generateToken()
    };
    db.settings.set('computers_idle_http', updated);

    if (actingUser) {
      db.audit.log({
        userId: actingUser.id,
        username: actingUser.username,
        actionType: 'SETTINGS',
        actionName: 'COMPUTER_IDLE_TOKEN_REGENERATED',
        details: {},
        ipAddress
      });
    }

    return updated;
  }

  verifyIdleExternalToken(rawToken) {
    const cfg = this.getIdleHttpControl(true);
    const token = String(rawToken || '').trim();
    const expected = String(cfg.token || '');
    if (!token || !expected || token.length !== expected.length) {
      return { ok: false, status: 401, error: 'INVALID_TOKEN', message: 'Invalid or missing API token.' };
    }
    const valid = crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
    if (!valid) {
      return { ok: false, status: 401, error: 'INVALID_TOKEN', message: 'Invalid or missing API token.' };
    }
    if (!cfg.enabled) {
      return { ok: false, status: 403, error: 'HTTP_CONTROL_DISABLED', message: 'HTTP trigger for shutting down idle computers is disabled.' };
    }
    return { ok: true };
  }

  requestShutdown(id, { actingUser = null, source = 'UI', ipAddress = '', _skipBroadcast = false } = {}) {
    const pc = db.computers.findById(id);
    if (!pc) throw makeError('COMPUTER_NOT_FOUND', 'Computer not found.', 404);

    // Protection guard obeyed identically by UI and HTTP API
    if (pc.protected) {
      throw makeError('COMPUTER_PROTECTED', `"${pc.name}" is protected from remote shutdown. Disable protection in settings first.`, 403);
    }

    const rt = this._getRuntime(id);
    const { status } = this._computeStatus(pc, rt);

    if (status === 'offline') {
      throw makeError('ALREADY_OFFLINE', 'Computer agent is offline.', 409);
    }
    if (status === 'starting') {
      throw makeError('CURRENTLY_STARTING', 'Computer is still starting up.', 409);
    }
    if (status === 'shutting_down') {
      throw makeError('SHUTDOWN_IN_PROGRESS', 'A shutdown countdown is already active for this computer.', 409);
    }

    const now = Date.now();
    const actorLabel = actingUser ? actingUser.username : 'HTTP API';
    this._scheduleShutdownAttempt(pc, rt, {
      attempt: 1,
      countdownSeconds: SHUTDOWN_COUNTDOWN_SECONDS,
      requestedBy: actorLabel,
      source,
      now
    });

    db.audit.log({
      userId: actingUser ? actingUser.id : null,
      username: actorLabel,
      actionType: 'SETTINGS',
      actionName: 'COMPUTER_SHUTDOWN_REQUESTED',
      details: {
        computerId: pc.id,
        name: pc.name,
        source,
        countdownSeconds: SHUTDOWN_COUNTDOWN_SECONDS,
        attempt: 1,
        maxAttempts: MAX_SHUTDOWN_ATTEMPTS
      },
      ipAddress
    });

    if (!_skipBroadcast) this.broadcastUpdate();
    return this.serialize(pc, false);
  }

  _scheduleShutdownAttempt(pc, rt, { attempt, countdownSeconds, requestedBy, source, now = Date.now() }) {
    const expiresAt = now + (countdownSeconds * 1000);
    const shutdownId = `sd_${now}_${crypto.randomBytes(3).toString('hex')}`;

    rt.shutdown = {
      id: shutdownId,
      requestedAt: new Date(now).toISOString(),
      expiresAt,
      requestedBy,
      source,
      attempt,
      maxAttempts: MAX_SHUTDOWN_ATTEMPTS,
      countdownSeconds,
      ackedByService: false,
      lastDeliveredAt: 0,
      deliveryCount: 0
    };
    rt.poweringOff = null;
    if (attempt === 1) {
      rt.lastShutdownError = null;
    }

    rt.pendingCommands = rt.pendingCommands.filter(c => c.type !== 'shutdown' && c.type !== 'cancel_shutdown');
    rt.pendingCommands.push({
      id: shutdownId,
      type: 'shutdown',
      countdownSeconds,
      expiresAt,
      requestedBy
    });
  }

  _maybeRetryShutdown(pc, rt, info, reason, ipAddress = '') {
    const prevAttempt = info?.attempt || 1;
    const maxAttempts = info?.maxAttempts || MAX_SHUTDOWN_ATTEMPTS;

    // Never retry a manual OS shutdown or a PC that was since marked protected
    if (!info || info.source === 'OS_SHUTDOWN' || pc.protected) {
      rt.poweringOff = null;
      return false;
    }

    if (prevAttempt < maxAttempts) {
      const nextAttempt = prevAttempt + 1;
      this._scheduleShutdownAttempt(pc, rt, {
        attempt: nextAttempt,
        countdownSeconds: RETRY_COUNTDOWN_SECONDS,
        requestedBy: info.requestedBy || 'System',
        source: info.source || 'UI'
      });
      db.audit.log({
        userId: null,
        username: info.requestedBy || 'System',
        actionType: 'SETTINGS',
        actionName: 'COMPUTER_SHUTDOWN_RETRY',
        details: {
          computerId: pc.id,
          name: pc.name,
          source: info.source,
          attempt: nextAttempt,
          maxAttempts,
          reason
        },
        ipAddress
      });
      this.broadcastUpdate();
      return true;
    }

    rt.poweringOff = null;
    rt.shutdown = null;
    rt.lastShutdownError = `Failed after ${maxAttempts} attempts — computer stayed online.`;
    db.audit.log({
      userId: null,
      username: info.requestedBy || 'System',
      actionType: 'SETTINGS',
      actionName: 'COMPUTER_SHUTDOWN_ABORTED',
      details: {
        computerId: pc.id,
        name: pc.name,
        source: info.source,
        attempts: maxAttempts,
        reason
      },
      ipAddress
    });
    this.broadcastUpdate();
    return false;
  }

  requestShutdownIdle({ actingUser = null, source = 'UI', ipAddress = '' } = {}) {
    const all = db.computers.findAll();
    const triggered = [];
    const skipped = [];

    for (const pc of all) {
      const dto = this.serialize(pc, false);
      if (dto.status !== 'online') {
        skipped.push({ id: dto.id, name: dto.name, reason: dto.status });
        continue;
      }
      if (dto.protected) {
        skipped.push({ id: dto.id, name: dto.name, reason: 'protected' });
        continue;
      }
      if (!this.isSafeIdleForShutdown(dto)) {
        skipped.push({ id: dto.id, name: dto.name, reason: dto.displayState });
        continue;
      }
      const updated = this.requestShutdown(pc.id, {
        actingUser,
        source,
        ipAddress,
        _skipBroadcast: true
      });
      triggered.push({ id: updated.id, name: updated.name, displayState: dto.displayState });
    }

    const actorLabel = actingUser ? actingUser.username : 'HTTP API';
    db.audit.log({
      userId: actingUser ? actingUser.id : null,
      username: actorLabel,
      actionType: 'SETTINGS',
      actionName: 'COMPUTER_IDLE_SHUTDOWN_TRIGGERED',
      details: {
        source,
        count: triggered.length,
        names: triggered.map(t => t.name).join(', ')
      },
      ipAddress
    });

    if (triggered.length > 0) {
      this.broadcastUpdate();
    }

    return {
      triggeredCount: triggered.length,
      triggered,
      skippedCount: skipped.length,
      skipped
    };
  }

  cancelShutdown(id, { actingUser = null, source = 'UI', label = null, ipAddress = '' } = {}) {
    const pc = db.computers.findById(id);
    if (!pc) throw makeError('COMPUTER_NOT_FOUND', 'Computer not found.', 404);

    const rt = this._getRuntime(id);
    if (!rt.shutdown) {
      throw makeError('NO_PENDING_SHUTDOWN', 'No shutdown countdown is currently active.', 409);
    }

    rt.shutdown = null;
    rt.pendingCommands = rt.pendingCommands.filter(c => c.type !== 'shutdown' && c.type !== 'cancel_shutdown');
    rt.pendingCommands.push({
      id: `cmd_${Date.now()}`,
      type: 'cancel_shutdown'
    });

    const actorLabel = label || (actingUser ? actingUser.username : 'HTTP API');
    db.audit.log({
      userId: actingUser ? actingUser.id : null,
      username: actorLabel,
      actionType: 'SETTINGS',
      actionName: 'COMPUTER_SHUTDOWN_CANCELED',
      details: { computerId: pc.id, name: pc.name, source },
      ipAddress
    });

    this.broadcastUpdate();
    return this.serialize(pc, false);
  }

  // ---- Agent Pairing & Communication ----
  generatePairCode(computerId = null, userId = null) {
    if (computerId) {
      const pc = db.computers.findById(computerId);
      if (!pc) throw makeError('COMPUTER_NOT_FOUND', 'Computer not found.', 404);
      for (const [code, entry] of this.pairCodes.entries()) {
        if (entry.computerId === computerId) this.pairCodes.delete(code);
      }
    }

    let code = '';
    for (let i = 0; i < 30; i++) {
      code = String(Math.floor(1000 + Math.random() * 9000));
      if (!this.pairCodes.has(code)) break;
    }

    const expiresAt = Date.now() + PAIR_CODE_TTL_MS;
    this.pairCodes.set(code, { code, computerId, expiresAt, createdBy: userId });

    return { code, computerId, expiresAt, expiresInSeconds: Math.floor(PAIR_CODE_TTL_MS / 1000) };
  }

  pairAgent({ code, hostname }, ipAddress = '') {
    const clean = String(code || '').trim();
    const entry = this.pairCodes.get(clean);
    if (!entry || entry.expiresAt < Date.now()) {
      this.pairCodes.delete(clean);
      throw makeError('INVALID_PAIR_CODE', 'Pairing code is invalid or expired.', 401);
    }

    this.pairCodes.delete(clean);

    const agentToken = generateToken();
    const cleanHost = String(hostname || '').trim().slice(0, 120);
    let pc = entry.computerId ? db.computers.findById(entry.computerId) : null;

    if (!pc) {
      pc = db.computers.create({
        name: cleanHost || 'Windows PC',
        tasmotaIp: '',
        cycleDelaySeconds: 8,
        protected: false,
        httpControl: { enabled: false, token: generateToken() },
        agentToken,
        hostname: cleanHost,
        paired_at: new Date().toISOString(),
        last_seen_at: new Date().toISOString()
      });
    } else {
      pc = db.computers.update(pc.id, {
        agentToken,
        hostname: cleanHost || pc.hostname,
        paired_at: new Date().toISOString(),
        last_seen_at: new Date().toISOString()
      });
    }

    db.audit.log({
      userId: entry.createdBy || null,
      username: 'PC Agent',
      actionType: 'SETTINGS',
      actionName: 'COMPUTER_PAIRED',
      details: { computerId: pc.id, name: pc.name, hostname: cleanHost },
      ipAddress
    });

    this.broadcastUpdate();
    return {
      computerId: pc.id,
      name: pc.name,
      agentToken
    };
  }

  verifyAgent(computerId, agentToken) {
    const pc = db.computers.findById(computerId);
    if (!pc || !pc.agentToken) return null;
    const token = String(agentToken || '').trim();
    if (!token || token.length !== pc.agentToken.length) return null;
    const ok = crypto.timingSafeEqual(Buffer.from(token), Buffer.from(pc.agentToken));
    return ok ? pc : null;
  }

  handleHeartbeat(pc, payload = {}) {
    const now = Date.now();
    const rt = this._getRuntime(pc.id);
    const incomingRole = payload.sessionRole === 'system' ? 'system' : 'user';

    // Ignore dying heartbeats right after shutdown starts so desktop teardown never flashes LOCKED
    if (rt.poweringOff && now < rt.poweringOff.ignoreHeartbeatsUntil) {
      return {
        ok: true,
        wantPreview: false,
        previewIntervalSeconds: 5,
        commands: [],
        shutdownActive: true,
        shutdownRemainingSeconds: 0,
        shutdownRequestedBy: rt.poweringOff.requestedBy || ''
      };
    }
    if (rt.poweringOff && now >= rt.poweringOff.ignoreHeartbeatsUntil) {
      // Agent is still alive well past shutdown — auto-retry up to MAX_SHUTDOWN_ATTEMPTS (5)
      const info = rt.poweringOff;
      rt.poweringOff = null;
      rt.lastSeenMs = now;
      rt._wasOnline = true;
      this._maybeRetryShutdown(pc, rt, info, 'Computer stayed online after countdown');
    }

    // Prefer user-session heartbeats over Session-0 system heartbeats when both are running
    const userSessionFresh = rt.lastSessionRole === 'user' && (now - rt.lastSeenMs) < 8000;
    const shouldUpdateDesktop = !(incomingRole === 'system' && userSessionFresh);

    const prevState = rt.desktopState;
    const prevWasOnline = rt._wasOnline;

    rt.lastSeenMs = now;
    rt._wasOnline = true;
    rt.starting = null;

    if (shouldUpdateDesktop) {
      rt.lastSessionRole = incomingRole;
      const validStates = ['active', 'idle', 'locked', 'login', 'unknown'];
      rt.desktopState = validStates.includes(payload.desktopState)
        ? payload.desktopState
        : (incomingRole === 'system' ? 'login' : 'active');
      rt.idleSeconds = typeof payload.idleSeconds === 'number' ? Math.max(0, Math.floor(payload.idleSeconds)) : null;
      rt.activeWindow = String(payload.activeWindow || '').slice(0, 120);
      rt.username = String(payload.username || '').slice(0, 80);

      if (rt.desktopState === 'locked' || rt.desktopState === 'login') {
        this.previews.delete(pc.id);
      }
    }

    // Only persist last_seen_at occasionally to avoid heavy JSON writes
    const lastDbSeen = pc.last_seen_at ? Date.parse(pc.last_seen_at) : 0;
    if (now - lastDbSeen > 60000) {
      db.computers.update(pc.id, {
        last_seen_at: new Date(now).toISOString(),
        hostname: payload.hostname ? String(payload.hostname).slice(0, 120) : pc.hostname
      });
    }

    // Track agent version & shutdown acknowledgment from SYSTEM service
    if (incomingRole === 'system') {
      if (payload.agentVersion) {
        rt.agentVersion = String(payload.agentVersion).slice(0, 32);
      }
      if (rt.shutdown && payload.shutdownAckId && payload.shutdownAckId === rt.shutdown.id) {
        rt.shutdown.ackedByService = true;
      }
    }

    // IMPORTANT: Only drain pendingCommands for the privileged SYSTEM service!
    // The user-session --ui helper syncs its popup from shutdownActive/shutdownRemainingSeconds
    // and cannot execute OS shutdown itself — letting --ui drain the queue stole shutdown
    // commands from --service roughly half the time!
    let commands = incomingRole === 'system' && rt.pendingCommands.length > 0
      ? rt.pendingCommands.splice(0, rt.pendingCommands.length)
      : [];

    // At-least-once shutdown delivery over lossy Wi-Fi / tunnels:
    // Re-send active shutdown until the service acks shutdownId (new agents)
    // or up to 3 times spaced 5s apart (legacy 0.3.0 agents without ack).
    if (incomingRole === 'system' && rt.shutdown && now < rt.shutdown.expiresAt) {
      const hasShutdown = commands.some(c => c.type === 'shutdown');
      const remaining = Math.max(1, Math.ceil((rt.shutdown.expiresAt - now) / 1000));
      if (hasShutdown) {
        rt.shutdown.lastDeliveredAt = now;
        rt.shutdown.deliveryCount = (rt.shutdown.deliveryCount || 0) + 1;
      } else if (
        !rt.shutdown.ackedByService
        && (rt.shutdown.deliveryCount || 0) < 3
        && (now - (rt.shutdown.lastDeliveredAt || 0)) >= 5000
      ) {
        commands = [{
          id: rt.shutdown.id,
          type: 'shutdown',
          countdownSeconds: remaining,
          expiresAt: rt.shutdown.expiresAt,
          requestedBy: rt.shutdown.requestedBy
        }];
        rt.shutdown.lastDeliveredAt = now;
        rt.shutdown.deliveryCount = (rt.shutdown.deliveryCount || 0) + 1;
      }
    }

    if (!prevWasOnline || prevState !== rt.desktopState) {
      this.broadcastUpdate();
    }

    const wantPreview = shouldUpdateDesktop
      && incomingRole === 'user'
      && this._isAnyPreviewWatched(now)
      && !rt.shutdown
      && !rt.poweringOff
      && rt.desktopState !== 'locked'
      && rt.desktopState !== 'login';

    return {
      ok: true,
      wantPreview,
      previewIntervalSeconds: 5,
      commands,
      shutdownActive: Boolean(rt.shutdown && now < rt.shutdown.expiresAt),
      shutdownId: rt.shutdown && now < rt.shutdown.expiresAt ? rt.shutdown.id : '',
      shutdownRemainingSeconds: rt.shutdown && now < rt.shutdown.expiresAt
        ? Math.max(0, Math.ceil((rt.shutdown.expiresAt - now) / 1000))
        : 0,
      shutdownRequestedBy: rt.shutdown ? rt.shutdown.requestedBy : ''
    };
  }

  handlePreviewUpload(pc, dataUrl) {
    const str = String(dataUrl || '');
    if (!str.startsWith('data:image/jpeg;base64,') && !str.startsWith('data:image/png;base64,')) {
      throw makeError('INVALID_IMAGE', 'Preview must be a base64 JPEG or PNG data URL.', 400);
    }
    if (str.length > 400000) {
      throw makeError('IMAGE_TOO_LARGE', 'Preview image exceeds size limit.', 413);
    }
    const rt = this._getRuntime(pc.id);
    if (rt.desktopState === 'locked' || rt.desktopState === 'login') {
      return { ok: true, ignored: true };
    }
    const updatedAt = new Date().toISOString();
    this.previews.set(pc.id, { dataUrl: str, updatedAt });
    if (this.io) {
      this.io.emit('computer_preview', { id: pc.id, dataUrl: str, updatedAt });
    }
    return { ok: true, updatedAt };
  }

  handleAgentShutdownError(pc, message = '', ipAddress = '') {
    const rt = this._getRuntime(pc.id);
    const cleanMsg = String(message || 'Windows rejected shutdown command.').slice(0, 300);
    const activeInfo = rt.poweringOff || rt.shutdown;
    rt.lastShutdownError = cleanMsg;
    rt.shutdown = null;
    rt.poweringOff = null;
    db.audit.log({
      userId: null,
      username: 'PC Agent',
      actionType: 'SETTINGS',
      actionName: 'COMPUTER_SHUTDOWN_FAILED',
      details: {
        computerId: pc.id,
        name: pc.name,
        error: cleanMsg,
        attempt: activeInfo?.attempt || 1,
        maxAttempts: activeInfo?.maxAttempts || MAX_SHUTDOWN_ATTEMPTS
      },
      ipAddress
    });
    if (!this._maybeRetryShutdown(pc, rt, activeInfo, cleanMsg, ipAddress)) {
      this.broadcastUpdate();
    }
    return { ok: true };
  }

  handleAgentShuttingDown(pc) {
    const now = Date.now();
    const rt = this._getRuntime(pc.id);
    const prior = rt.shutdown || rt.poweringOff;
    rt.shutdown = null;
    rt.starting = null;
    rt.poweringOff = {
      startedAt: now,
      ignoreHeartbeatsUntil: now + 20000,
      timeoutAt: now + 45000,
      requestedBy: prior?.requestedBy || 'Windows',
      source: prior?.source || 'OS_SHUTDOWN',
      attempt: prior?.attempt || 1,
      maxAttempts: prior?.maxAttempts || MAX_SHUTDOWN_ATTEMPTS
    };
    rt.lastSeenMs = 0;
    rt._wasOnline = false;
    this.previews.delete(pc.id);
    this.broadcastUpdate();
    return { ok: true };
  }

  handleAgentCancelShutdown(pc, ipAddress = '') {
    return this.cancelShutdown(pc.id, {
      actingUser: null,
      source: 'AGENT_POPUP',
      label: `Local user (${pc.name})`,
      ipAddress
    });
  }

  buildAgentZip(serverUrl) {
    const distExe = path.resolve(__dirname, '..', '..', 'agent', 'dist', 'AVAuditAgent.exe');
    const targetExe = path.resolve(__dirname, '..', '..', 'agent', 'rust', 'target', 'release', 'AVAuditAgent.exe');
    const exePath = fs.existsSync(distExe) ? distExe : targetExe;
    const readmePath = path.resolve(__dirname, '..', '..', 'agent', 'README.txt');
    const entries = [];

    if (!fs.existsSync(exePath)) {
      throw makeError('AGENT_BINARY_MISSING', 'AVAuditAgent.exe has not been built yet.', 500);
    }

    entries.push({ name: 'AVAuditAgent.exe', data: fs.readFileSync(exePath) });
    if (fs.existsSync(readmePath)) {
      entries.push({ name: 'README.txt', data: fs.readFileSync(readmePath) });
    }
    entries.push({
      name: 'server.txt',
      data: String(serverUrl || '').trim().replace(/\/+$/, '')
    });

    return buildZipBuffer(entries);
  }
}

module.exports = new ComputerService();
