const crypto = require('crypto');
const { db } = require('../db/database');
const { PORT, TIMEZONE } = require('../config/config');

function resolveFailsafeUrl(url) {
  if (!url || typeof url !== 'string') return url;
  const trimmed = url.trim();
  // Only expand relative app paths (e.g. /api/info/foo); keep explicit ports (Companion :8000, OBS :4455) intact
  if (trimmed.startsWith('/')) {
    return `http://127.0.0.1:${PORT}${trimmed}`;
  }
  return trimmed;
}

const VALID_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const VALID_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

function generateToken() {
  return crypto.randomBytes(16).toString('hex');
}

function safeTokenCompare(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getZonedNowParts(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  const parts = formatter.formatToParts(date);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hour = map.hour === '24' ? '00' : map.hour;
  const time = `${hour}:${map.minute}`;
  return {
    dayCode: map.weekday,
    slotKey: `${map.year}-${map.month}-${map.day}T${time}`,
    time
  };
}

function formatTime12(ts) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  }).format(new Date(ts));
}

function formatSchedTime(hhmm) {
  if (!hhmm || !/^\d{2}:\d{2}$/.test(hhmm)) return hhmm || '';
  const [h, m] = hhmm.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

function parseHeaders(headers) {
  if (!headers) return {};
  if (typeof headers === 'object') return headers;
  if (typeof headers === 'string' && headers.trim()) {
    try {
      const parsed = JSON.parse(headers);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (_) {
      const result = {};
      for (const line of headers.split('\n')) {
        const idx = line.indexOf(':');
        if (idx > 0) {
          const k = line.slice(0, idx).trim();
          const v = line.slice(idx + 1).trim();
          if (k) result[k] = v;
        }
      }
      return result;
    }
  }
  return {};
}

function renderTemplate(str, vars = {}) {
  if (typeof str !== 'string') return str;
  return str.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key) => {
    return vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : '';
  });
}

function normalizeRequests(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(r => r && typeof r === 'object' && typeof r.url === 'string' && r.url.trim())
    .map(r => {
      const method = String(r.method || 'POST').toUpperCase();
      return {
        id: r.id || `req_${crypto.randomBytes(4).toString('hex')}`,
        method: VALID_METHODS.includes(method) ? method : 'POST',
        url: r.url.trim(),
        headers: typeof r.headers === 'string' ? r.headers : (r.headers ? JSON.stringify(r.headers) : ''),
        body: typeof r.body === 'string' ? r.body : (r.body !== undefined && r.body !== null ? JSON.stringify(r.body) : '')
      };
    });
}

function normalizeConfig(input, existing = null) {
  const name = String(input.name ?? existing?.name ?? '').trim();
  if (!name) throw new Error('Failsafe name is required.');

  const durationSecRaw = parseInt(input.durationSec ?? existing?.durationSec ?? 1800, 10);
  const durationSec = Number.isFinite(durationSecRaw) ? Math.max(5, Math.min(86400, durationSecRaw)) : 1800;

  const schedIn = input.schedule || existing?.schedule || {};
  const days = Array.isArray(schedIn.days)
    ? [...new Set(schedIn.days.filter(d => VALID_DAYS.includes(d)))]
    : (existing?.schedule?.days || []);
  const time = typeof schedIn.time === 'string' && /^\d{2}:\d{2}$/.test(schedIn.time)
    ? schedIn.time
    : (existing?.schedule?.time || '12:30');

  const httpIn = input.httpTrigger || existing?.httpTrigger || {};
  const condIn = input.condition || existing?.condition || {};
  const reqIn = input.requests || existing?.requests || {};

  return {
    name,
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing ? Boolean(existing.enabled) : true),
    durationSec,
    restartPolicy: (input.restartPolicy || existing?.restartPolicy) === 'skip' ? 'skip' : 'resume',
    schedule: {
      enabled: schedIn.enabled !== undefined ? Boolean(schedIn.enabled) : Boolean(existing?.schedule?.enabled),
      days,
      time
    },
    httpTrigger: {
      enabled: httpIn.enabled !== undefined ? Boolean(httpIn.enabled) : Boolean(existing?.httpTrigger?.enabled),
      token: existing?.httpTrigger?.token || generateToken(),
      allowCancel: httpIn.allowCancel !== undefined ? Boolean(httpIn.allowCancel) : Boolean(existing?.httpTrigger?.allowCancel ?? true)
    },
    condition: {
      enabled: condIn.enabled !== undefined ? Boolean(condIn.enabled) : Boolean(existing?.condition?.enabled),
      source: condIn.source === 'http' ? 'http' : 'info',
      target: String(condIn.target ?? existing?.condition?.target ?? '').trim(),
      expr: String(condIn.expr ?? existing?.condition?.expr ?? '').trim(),
      recheck: condIn.recheck !== undefined ? Boolean(condIn.recheck) : Boolean(existing?.condition?.recheck ?? true),
      errorPolicy: condIn.errorPolicy === 'skip' ? 'skip' : 'proceed'
    },
    requests: {
      notify: normalizeRequests(reqIn.notify !== undefined ? reqIn.notify : existing?.requests?.notify),
      execute: normalizeRequests(reqIn.execute !== undefined ? reqIn.execute : existing?.requests?.execute),
      clear: normalizeRequests(reqIn.clear !== undefined ? reqIn.clear : existing?.requests?.clear)
    },
    runtime: existing?.runtime || {
      status: 'ARMED',
      triggeredAt: null,
      expiresAt: null,
      triggerSource: null,
      triggerLabel: null,
      lastScheduledSlotKey: null,
      lastCancelledAt: null,
      lastCancelledBy: null
    }
  };
}

class FailsafeService {
  constructor() {
    this.io = null;
    this.ticker = null;
    this.inFlight = new Set(); // prevent overlapping async ticks per switch ID
  }

  init(io) {
    this.io = io;
    this.recoverAfterRestart().catch(err => {
      console.error('[Failsafe Engine] Restart recovery error:', err);
    });
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = setInterval(() => {
      this.tick().catch(err => console.error('[Failsafe Engine] Tick error:', err));
    }, 1000);
    console.log(`[Failsafe Engine] Initialized (${TIMEZONE}).`);
  }

  stop() {
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  getActiveCount() {
    return db.failsafes.findAll().filter(f => f.runtime?.status === 'COUNTING').length;
  }

  broadcastUpdate(event = 'updated', failsafeId = null) {
    if (!this.io) return;
    this.io.emit('failsafes_updated', {
      event,
      id: failsafeId,
      activeCount: this.getActiveCount(),
      timestamp: Date.now()
    });
  }

  sanitizeForClient(sw, canManage) {
    const clone = {
      ...sw,
      httpTrigger: {
        enabled: Boolean(sw.httpTrigger?.enabled),
        allowCancel: Boolean(sw.httpTrigger?.allowCancel)
      }
    };
    if (canManage) {
      clone.httpTrigger.token = sw.httpTrigger?.token || '';
    }
    return clone;
  }

  list(canManage = false) {
    return db.failsafes.findAll().map(sw => this.sanitizeForClient(sw, canManage));
  }

  logAudit(actionName, actingUser, details = {}, ipAddress = 'system') {
    try {
      db.audit.log({
        userId: actingUser?.id || 'system',
        username: actingUser?.username || 'System',
        actionType: 'FAILSAFE',
        actionName,
        details,
        ipAddress
      });
    } catch (err) {
      console.error('[Failsafe Engine] Audit log error:', err);
    }
  }

  create(body, actingUser, ipAddress) {
    const normalized = normalizeConfig(body, null);
    const created = db.failsafes.create(normalized);
    this.logAudit('FAILSAFE_CREATED', actingUser, {
      failsafeId: created.id,
      name: created.name,
      durationSec: created.durationSec,
      scheduleEnabled: created.schedule.enabled,
      httpEnabled: created.httpTrigger.enabled,
      conditionEnabled: created.condition.enabled
    }, ipAddress);
    this.broadcastUpdate('created', created.id);
    return this.sanitizeForClient(created, true);
  }

  update(id, body, actingUser, ipAddress) {
    const existing = db.failsafes.findById(id);
    if (!existing) throw new Error('Failsafe not found.');
    const normalized = normalizeConfig(body, existing);
    const updated = db.failsafes.update(id, normalized);
    this.logAudit('FAILSAFE_UPDATED', actingUser, {
      failsafeId: id,
      name: updated.name,
      durationSec: updated.durationSec,
      enabled: updated.enabled
    }, ipAddress);
    this.broadcastUpdate('updated', id);
    return this.sanitizeForClient(updated, true);
  }

  toggleEnabled(id, enabled, actingUser, ipAddress) {
    const existing = db.failsafes.findById(id);
    if (!existing) throw new Error('Failsafe not found.');
    const nextEnabled = enabled !== undefined ? Boolean(enabled) : !existing.enabled;
    const updated = db.failsafes.update(id, { enabled: nextEnabled });
    this.logAudit('FAILSAFE_TOGGLED', actingUser, {
      failsafeId: id,
      name: updated.name,
      enabled: nextEnabled
    }, ipAddress);
    this.broadcastUpdate('toggled', id);
    return this.sanitizeForClient(updated, true);
  }

  regenerateToken(id, actingUser, ipAddress) {
    const existing = db.failsafes.findById(id);
    if (!existing) throw new Error('Failsafe not found.');
    const newToken = generateToken();
    const updated = db.failsafes.update(id, {
      httpTrigger: { ...existing.httpTrigger, token: newToken }
    });
    this.logAudit('FAILSAFE_UPDATED', actingUser, {
      failsafeId: id,
      name: updated.name,
      message: `Regenerated HTTP trigger token for "${updated.name}".`
    }, ipAddress);
    this.broadcastUpdate('token_regenerated', id);
    return this.sanitizeForClient(updated, true);
  }

  delete(id, actingUser, ipAddress) {
    const removed = db.failsafes.delete(id);
    if (!removed) throw new Error('Failsafe not found.');
    this.logAudit('FAILSAFE_DELETED', actingUser, {
      failsafeId: id,
      name: removed.name
    }, ipAddress);
    this.broadcastUpdate('deleted', id);
    return removed;
  }

  verifyExternalToken(id, providedToken) {
    const sw = db.failsafes.findById(id);
    if (!sw) return { ok: false, status: 404, error: 'NOT_FOUND', message: 'Failsafe not found.' };
    if (!sw.httpTrigger?.token || !safeTokenCompare(sw.httpTrigger.token, providedToken)) {
      return { ok: false, status: 403, error: 'INVALID_TOKEN', message: 'Invalid failsafe token.' };
    }
    return { ok: true, failsafe: sw };
  }

  async evaluateCondition(condition) {
    const start = Date.now();
    if (!condition || !condition.enabled) {
      return { passed: true, skipped: false, reason: 'No condition configured', durationMs: 0 };
    }

    const source = condition.source === 'http' ? 'http' : 'info';
    const target = String(condition.target || '').trim();
    const expr = String(condition.expr || '').trim();

    if (!target) {
      return { passed: false, error: 'Condition target is empty.', durationMs: 0 };
    }

    let data = null;
    let status = 200;

    try {
      if (source === 'info') {
        data = db.infoState.get(target);
      } else {
        const res = await fetch(resolveFailsafeUrl(target), {
          method: 'GET',
          signal: AbortSignal.timeout(10000)
        });
        status = res.status;
        const text = await res.text();
        try {
          data = JSON.parse(text);
        } catch (_) {
          data = { text: text.slice(0, 2000), status };
        }
      }

      let passed;
      if (expr) {
        const fn = new Function('data', 'status', `"use strict"; return Boolean(${expr});`);
        passed = Boolean(fn(data, status));
      } else {
        passed = source === 'http' ? (status >= 200 && status < 300) : Boolean(data);
      }

      return {
        passed,
        status,
        data,
        durationMs: Date.now() - start,
        error: null
      };
    } catch (err) {
      return {
        passed: false,
        status: 0,
        data,
        durationMs: Date.now() - start,
        error: err.message || 'Condition check failed'
      };
    }
  }

  async sendHttpRequests(requests, vars) {
    if (!Array.isArray(requests) || requests.length === 0) return [];
    const results = [];

    for (const req of requests) {
      const start = Date.now();
      const method = (req.method || 'POST').toUpperCase();
      const rawUrl = renderTemplate(req.url || '', vars);
      const url = resolveFailsafeUrl(rawUrl);
      const headers = parseHeaders(renderTemplate(req.headers || '', vars));
      const bodyStr = renderTemplate(req.body || '', vars);

      try {
        const opts = {
          method,
          headers,
          signal: AbortSignal.timeout(15000)
        };
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && bodyStr) {
          opts.body = bodyStr;
          const hasContentType = Object.keys(headers).some(k => k.toLowerCase() === 'content-type');
          if (!hasContentType && (bodyStr.trim().startsWith('{') || bodyStr.trim().startsWith('['))) {
            opts.headers = { ...headers, 'Content-Type': 'application/json' };
          }
        }
        const res = await fetch(url, opts);
        results.push({
          method,
          url: rawUrl,
          status: res.status,
          ok: res.ok,
          durationMs: Date.now() - start,
          error: null
        });
      } catch (err) {
        results.push({
          method,
          url: rawUrl,
          status: 0,
          ok: false,
          durationMs: Date.now() - start,
          error: err.message || 'Request failed'
        });
      }
    }
    return results;
  }

  buildTemplateVars(sw, extra = {}) {
    const expiresAt = sw.runtime?.expiresAt ? formatTime12(sw.runtime.expiresAt) : '';
    return {
      name: sw.name,
      triggerSource: sw.runtime?.triggerSource || '',
      triggerLabel: sw.runtime?.triggerLabel || '',
      countdownMinutes: Math.max(1, Math.round(sw.durationSec / 60)),
      countdownSeconds: sw.durationSec,
      expiresAt,
      cancelledBy: '',
      ...extra
    };
  }

  async trigger(id, { source = 'MANUAL', label = null, actingUser = null, ipAddress = 'system', slotKey = null, bypassCondition = false } = {}) {
    if (this.inFlight.has(id)) {
      return { started: false, reason: 'BUSY' };
    }
    this.inFlight.add(id);

    try {
      const sw = db.failsafes.findById(id);
      if (!sw) throw new Error('Failsafe not found.');

      if (slotKey) {
        db.failsafes.update(id, {
          runtime: { ...sw.runtime, lastScheduledSlotKey: slotKey }
        });
      }

      if (sw.runtime?.status === 'COUNTING') {
        return { started: false, reason: 'ALREADY_COUNTING', failsafe: sw };
      }

      // Evaluate optional condition before starting countdown
      let condResult = null;
      if (!bypassCondition && sw.condition?.enabled) {
        condResult = await this.evaluateCondition(sw.condition);
        if (condResult.error) {
          if (sw.condition.errorPolicy === 'skip') {
            this.logAudit('FAILSAFE_SKIPPED', actingUser, {
              failsafeId: id,
              name: sw.name,
              source,
              reason: `Condition check error (fail-closed): ${condResult.error}`
            }, ipAddress);
            return { started: false, reason: 'CONDITION_ERROR', condition: condResult };
          }
        } else if (!condResult.passed) {
          this.logAudit('FAILSAFE_SKIPPED', actingUser, {
            failsafeId: id,
            name: sw.name,
            source,
            reason: `Condition evaluated to false (${sw.condition.source}: ${sw.condition.target})`
          }, ipAddress);
          return { started: false, reason: 'CONDITION_FALSE', condition: condResult };
        }
      }

      const now = Date.now();
      const expiresAt = now + sw.durationSec * 1000;
      const triggerLabel = label || (
        source === 'SCHEDULE'
          ? `Scheduled · ${formatSchedTime(sw.schedule?.time)}`
          : (source === 'HTTP' ? 'HTTP Trigger' : `Triggered by @${actingUser?.username || 'operator'}`)
      );

      const updated = db.failsafes.update(id, {
        runtime: {
          ...sw.runtime,
          status: 'COUNTING',
          triggeredAt: now,
          expiresAt,
          triggerSource: source,
          triggerLabel,
          lastScheduledSlotKey: slotKey || sw.runtime?.lastScheduledSlotKey || null
        }
      });

      this.broadcastUpdate('triggered', id);

      // Fire Notify HTTP requests
      const vars = this.buildTemplateVars(updated);
      const notifyResults = await this.sendHttpRequests(updated.requests?.notify || [], vars);
      const okCount = notifyResults.filter(r => r.ok).length;

      this.logAudit('FAILSAFE_TRIGGERED', actingUser, {
        failsafeId: id,
        name: updated.name,
        source,
        durationSec: updated.durationSec,
        notified: `${okCount}/${notifyResults.length}`,
        conditionError: condResult?.error || undefined,
        requests: notifyResults
      }, ipAddress);

      return { started: true, failsafe: updated, notifyResults };
    } finally {
      this.inFlight.delete(id);
    }
  }

  async cancel(id, { actingUser = null, ipAddress = 'system', sourceLabel = null } = {}) {
    const sw = db.failsafes.findById(id);
    if (!sw) throw new Error('Failsafe not found.');
    if (sw.runtime?.status !== 'COUNTING') {
      throw new Error('This failsafe is not currently counting down.');
    }

    const remainSec = Math.max(0, Math.round((sw.runtime.expiresAt - Date.now()) / 1000));
    const cancelledBy = sourceLabel || (actingUser ? `@${actingUser.username}` : 'HTTP Cancel');

    const updated = db.failsafes.update(id, {
      runtime: {
        ...sw.runtime,
        status: 'ARMED',
        triggeredAt: null,
        expiresAt: null,
        triggerSource: null,
        triggerLabel: null,
        lastCancelledAt: new Date().toISOString(),
        lastCancelledBy: cancelledBy
      }
    });

    this.broadcastUpdate('cancelled', id);

    // Optional All Clear HTTP requests
    const vars = this.buildTemplateVars(sw, { cancelledBy });
    const clearResults = await this.sendHttpRequests(sw.requests?.clear || [], vars);

    this.logAudit('FAILSAFE_CANCELLED', actingUser, {
      failsafeId: id,
      name: updated.name,
      cancelledBy,
      remainingSec: remainSec,
      allClearSent: clearResults.length > 0 ? `${clearResults.filter(r => r.ok).length}/${clearResults.length}` : undefined,
      requests: clearResults.length > 0 ? clearResults : undefined
    }, ipAddress);

    return { failsafe: updated, clearResults };
  }

  async executeExpired(id, reason = 'Timer expired') {
    if (this.inFlight.has(id)) return;
    this.inFlight.add(id);

    try {
      const sw = db.failsafes.findById(id);
      if (!sw || sw.runtime?.status !== 'COUNTING') return;

      // Optional condition re-check right before executing at 00:00
      if (sw.condition?.enabled && sw.condition?.recheck) {
        const check = await this.evaluateCondition(sw.condition);
        if (!check.error && !check.passed) {
          db.failsafes.update(id, {
            runtime: {
              ...sw.runtime,
              status: 'ARMED',
              triggeredAt: null,
              expiresAt: null,
              triggerSource: null,
              triggerLabel: null
            }
          });
          this.broadcastUpdate('auto_skipped', id);

          const vars = this.buildTemplateVars(sw, { cancelledBy: 'Condition cleared' });
          const clearResults = await this.sendHttpRequests(sw.requests?.clear || [], vars);

          this.logAudit('FAILSAFE_AUTO_SKIPPED', null, {
            failsafeId: id,
            name: sw.name,
            reason: `Condition cleared before execution (${sw.condition.source}: ${sw.condition.target})`,
            requests: clearResults.length > 0 ? clearResults : undefined
          }, 'system');
          return;
        }
      }

      // Reset runtime to ARMED first so it cannot double-fire
      const updated = db.failsafes.update(id, {
        runtime: {
          ...sw.runtime,
          status: 'ARMED',
          triggeredAt: null,
          expiresAt: null,
          triggerSource: null,
          triggerLabel: null
        }
      });

      this.broadcastUpdate('executing', id);

      const vars = this.buildTemplateVars(sw);
      const execResults = await this.sendHttpRequests(sw.requests?.execute || [], vars);
      const okCount = execResults.filter(r => r.ok).length;

      this.logAudit('FAILSAFE_EXECUTED', null, {
        failsafeId: id,
        name: updated.name,
        reason,
        executed: `${okCount}/${execResults.length}`,
        requests: execResults
      }, 'system');

      this.broadcastUpdate('executed', id);
    } finally {
      this.inFlight.delete(id);
    }
  }

  async recoverAfterRestart() {
    const now = Date.now();
    const list = db.failsafes.findAll();
    for (const sw of list) {
      if (sw.runtime?.status !== 'COUNTING') continue;
      if (!sw.runtime.expiresAt || sw.runtime.expiresAt <= now) {
        if (sw.restartPolicy === 'skip') {
          db.failsafes.update(sw.id, {
            runtime: {
              ...sw.runtime,
              status: 'ARMED',
              triggeredAt: null,
              expiresAt: null,
              triggerSource: null,
              triggerLabel: null
            }
          });
          this.logAudit('FAILSAFE_SKIPPED', null, {
            failsafeId: sw.id,
            name: sw.name,
            reason: 'Server restarted after countdown expired (policy: skip)'
          }, 'system');
        } else {
          await this.executeExpired(sw.id, 'Executed after server restart recovery');
        }
      }
    }
  }

  async tick() {
    const now = Date.now();
    const parts = getZonedNowParts(new Date(now));
    const list = db.failsafes.findAll();

    for (const sw of list) {
      // 1. Check expired countdowns
      if (sw.runtime?.status === 'COUNTING') {
        if (sw.runtime.expiresAt && now >= sw.runtime.expiresAt) {
          this.executeExpired(sw.id, 'Countdown expired').catch(err => {
            console.error(`[Failsafe Engine] Execute error for ${sw.id}:`, err);
          });
        }
        continue;
      }

      // 2. Check scheduled triggers (only when enabled & not already handled this minute)
      if (!sw.enabled || !sw.schedule?.enabled) continue;
      if (!Array.isArray(sw.schedule.days) || !sw.schedule.days.includes(parts.dayCode)) continue;
      if (sw.schedule.time !== parts.time) continue;
      if (sw.runtime?.lastScheduledSlotKey === parts.slotKey) continue;

      this.trigger(sw.id, {
        source: 'SCHEDULE',
        label: `Scheduled · ${parts.dayCode} ${formatSchedTime(parts.time)}`,
        slotKey: parts.slotKey,
        ipAddress: 'scheduler'
      }).catch(err => {
        console.error(`[Failsafe Engine] Scheduled trigger error for ${sw.id}:`, err);
      });
    }
  }
}

module.exports = new FailsafeService();
