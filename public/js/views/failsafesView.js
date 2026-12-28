// AV Audit — Failsafes (Scheduled Dead Man's Switch) View
const failsafesView = {
  switches: [],
  canManage: false,
  editingId: null,
  activeToken: '',
  editorRequests: { notify: [], execute: [], clear: [] },
  ticker: null,
  initialized: false,

  DAYS: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
  TIMEZONE: 'America/Los_Angeles',

  esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  },

  fmtClock(totalSec) {
    const s = Math.max(0, Math.floor(totalSec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
    return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  },

  fmtTime12(ts) {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: this.TIMEZONE,
      hour: 'numeric',
      minute: '2-digit',
      hour12: true
    }).format(new Date(ts));
  },

  fmtSchedTime(hhmm) {
    if (!hhmm || !/^\d{2}:\d{2}$/.test(hhmm)) return '';
    const [H, M] = hhmm.split(':').map(Number);
    return `${H % 12 || 12}:${String(M).padStart(2, '0')} ${H >= 12 ? 'PM' : 'AM'}`;
  },

  fmtDuration(sec) {
    if (sec < 60) return `${sec}s`;
    if (sec % 60 === 0) return `${sec / 60}m`;
    return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  },

  nextRunLabel(sw) {
    if (!sw.schedule?.enabled || !Array.isArray(sw.schedule.days) || !sw.schedule.days.length) {
      return sw.httpTrigger?.enabled ? 'HTTP only' : 'No trigger';
    }
    const now = new Date();
    const [th, tm] = (sw.schedule.time || '12:00').split(':').map(Number);
    let best = null;
    for (let add = 0; add <= 7; add++) {
      const d = new Date(now.getTime() + add * 86400000);
      const dayCode = new Intl.DateTimeFormat('en-US', { timeZone: this.TIMEZONE, weekday: 'short' }).format(d);
      if (!sw.schedule.days.includes(dayCode)) continue;
      // Approximate using local delta if same TZ, otherwise show day name
      const candidate = new Date(d);
      candidate.setHours(th, tm, 0, 0);
      if (candidate.getTime() > now.getTime() + 1000) {
        best = { candidate, dayCode };
        break;
      }
    }
    if (!best) return '';
    const diffMin = Math.round((best.candidate.getTime() - now.getTime()) / 60000);
    if (diffMin < 60) return `in ${Math.max(1, diffMin)}m`;
    const h = Math.floor(diffMin / 60);
    if (h < 24) return `in ${h}h`;
    return `in ${Math.floor(h / 24)}d`;
  },

  init() {
    if (this.initialized) return;
    this.initialized = true;
    this.ensureShell();
    this.bindEvents();

    window.addEventListener('socket_failsafes_updated', (e) => {
      const count = e.detail?.activeCount;
      if (typeof count === 'number') {
        this.updateNavBadge(count);
      }
      if (window.app?.user && app.hasPermission('failsafes', 'access_nav')) {
        if (app.currentView === 'failsafes') {
          this.loadFailsafes();
        } else {
          this.refreshBadge();
        }
      }
    });

    if (this.ticker) clearInterval(this.ticker);
    this.ticker = setInterval(() => this.tickClocks(), 250);
  },

  ensureShell() {
    const sec = document.getElementById('view-failsafes');
    if (sec && !document.getElementById('failsafes-list')) {
      sec.innerHTML = `
        <div class="fs-page-inner">
          <div class="fs-header">
            <h1 class="fs-title">Failsafes</h1>
            <button type="button" class="btn btn-primary" id="btn-new-failsafe" style="display:none;">+ New Failsafe</button>
          </div>
          <div class="fs-list" id="failsafes-list"></div>
        </div>
      `;
    }

    if (!document.getElementById('modal-failsafe-editor')) {
      const modal = document.createElement('div');
      modal.className = 'modal-backdrop';
      modal.id = 'modal-failsafe-editor';
      modal.innerHTML = `
        <div class="modal-dialog fs-modal-dialog" role="dialog" aria-labelledby="fs-editor-title">
          <div class="modal-header">
            <div class="modal-title" id="fs-editor-title">New Failsafe</div>
            <button type="button" class="modal-close" data-close-fs-modal aria-label="Close">✕</button>
          </div>
          <div class="fs-modal-tabs" role="tablist">
            <button type="button" class="fs-modal-tab active" data-fs-mtab="general">General</button>
            <button type="button" class="fs-modal-tab" data-fs-mtab="trigger">Trigger</button>
            <button type="button" class="fs-modal-tab" data-fs-mtab="condition">Condition</button>
            <button type="button" class="fs-modal-tab" data-fs-mtab="requests">HTTP Requests</button>
          </div>
          <form id="fs-editor-form" style="display:flex; flex-direction:column; min-height:0; flex:1;">
            <div class="modal-body" style="overflow-y:auto;">
              <!-- GENERAL -->
              <div class="fs-tab-panel active" data-fs-mpanel="general">
                <div class="form-group">
                  <label class="form-label" for="fs-name">Name</label>
                  <input class="form-control" id="fs-name" type="text" placeholder="e.g. Sunday Rack Shutdown" required>
                </div>
                <div class="form-group">
                  <label class="form-label">Cancel Window</label>
                  <div class="fs-form-row" style="grid-template-columns: 140px 1fr;">
                    <input class="form-control" id="fs-duration-val" type="number" min="1" max="1440" value="30" required style="font-family:var(--font-mono);">
                    <select class="form-select" id="fs-duration-unit">
                      <option value="minutes">Minutes</option>
                      <option value="seconds">Seconds</option>
                    </select>
                  </div>
                  <div class="fs-chip-row" style="margin-top:0.45rem;">
                    <button type="button" class="fs-chip-btn" data-fs-preset="15:seconds">15s</button>
                    <button type="button" class="fs-chip-btn" data-fs-preset="5:minutes">5m</button>
                    <button type="button" class="fs-chip-btn" data-fs-preset="15:minutes">15m</button>
                    <button type="button" class="fs-chip-btn" data-fs-preset="30:minutes">30m</button>
                    <button type="button" class="fs-chip-btn" data-fs-preset="60:minutes">60m</button>
                  </div>
                </div>
                <div class="form-group">
                  <label class="form-label" for="fs-restart-policy">If Server Restarts Mid-Countdown</label>
                  <select class="form-select" id="fs-restart-policy">
                    <option value="resume">Resume remaining timer (run if expired)</option>
                    <option value="skip">Skip &amp; return to armed</option>
                  </select>
                </div>
                <label class="fs-check-row">
                  <input type="checkbox" id="fs-enabled" checked>
                  <span>Enabled (armed)</span>
                </label>
              </div>

              <!-- TRIGGER -->
              <div class="fs-tab-panel" data-fs-mpanel="trigger">
                <div class="fs-section-toggle">
                  <div>
                    <div class="fs-section-title">Schedule</div>
                    <div class="fs-section-sub">America/Los_Angeles · Cancelling skips until next scheduled run</div>
                  </div>
                  <label class="fs-toggle">
                    <input type="checkbox" id="fs-sched-enabled" checked>
                    <span class="fs-toggle-track"><span class="fs-toggle-thumb"></span></span>
                  </label>
                </div>
                <div id="fs-sched-fields" style="display:flex; flex-direction:column; gap:0.85rem;">
                  <div class="fs-chip-row" id="fs-day-chips">
                    ${this.DAYS.map(d => `<button type="button" class="fs-chip-btn" data-fs-day="${d}">${d}</button>`).join('')}
                  </div>
                  <div class="form-group" style="max-width:200px;">
                    <label class="form-label" for="fs-sched-time">Time</label>
                    <input class="form-control" id="fs-sched-time" type="time" value="12:30" style="font-family:var(--font-mono);">
                  </div>
                </div>

                <div class="fs-divider"></div>

                <div class="fs-section-toggle">
                  <div>
                    <div class="fs-section-title">HTTP Trigger</div>
                    <div class="fs-section-sub">External webhook protected by a per-switch secret token</div>
                  </div>
                  <label class="fs-toggle">
                    <input type="checkbox" id="fs-http-enabled">
                    <span class="fs-toggle-track"><span class="fs-toggle-thumb"></span></span>
                  </label>
                </div>
                <div id="fs-http-fields" style="display:flex; flex-direction:column; gap:0.75rem;">
                  <div id="fs-http-url-wrap" style="display:flex; flex-direction:column; gap:0.55rem;">
                    <div class="fs-copy-row">
                      <input class="form-control" id="fs-http-url" type="text" readonly>
                      <button type="button" class="btn btn-secondary btn-sm" id="btn-fs-copy-trigger">Copy</button>
                      <button type="button" class="btn btn-secondary btn-sm" id="btn-fs-regen-token">Regen</button>
                    </div>
                    <div class="fs-copy-row" id="fs-cancel-url-row">
                      <input class="form-control" id="fs-http-cancel-url" type="text" readonly>
                      <button type="button" class="btn btn-secondary btn-sm" id="btn-fs-copy-cancel">Copy</button>
                    </div>
                  </div>
                  <div class="form-hint" id="fs-http-new-hint" style="display:none;">Save this failsafe first to generate its trigger URL and secret token.</div>
                  <label class="fs-check-row">
                    <input type="checkbox" id="fs-http-cancel-enabled" checked>
                    <span>Allow HTTP cancel endpoint</span>
                  </label>
                </div>
              </div>

              <!-- CONDITION -->
              <div class="fs-tab-panel" data-fs-mpanel="condition">
                <div class="fs-section-toggle">
                  <div>
                    <div class="fs-section-title">Condition Check (Optional)</div>
                    <div class="fs-section-sub">Only start countdown when this evaluates to true</div>
                  </div>
                  <label class="fs-toggle">
                    <input type="checkbox" id="fs-cond-enabled">
                    <span class="fs-toggle-track"><span class="fs-toggle-thumb"></span></span>
                  </label>
                </div>
                <div id="fs-cond-fields" style="display:flex; flex-direction:column; gap:1rem;">
                  <div class="fs-form-row">
                    <div class="form-group">
                      <label class="form-label" for="fs-cond-source">Source</label>
                      <select class="form-select" id="fs-cond-source">
                        <option value="info">/info/:key State</option>
                        <option value="http">HTTP GET Check</option>
                      </select>
                    </div>
                    <div class="form-group">
                      <label class="form-label" for="fs-cond-target" id="fs-cond-target-label">Info Key</label>
                      <input class="form-control" id="fs-cond-target" type="text" placeholder="sanctuary/rack_power" style="font-family:var(--font-mono);">
                    </div>
                  </div>
                  <div class="form-group">
                    <label class="form-label" for="fs-cond-expr">Expression (optional)</label>
                    <input class="form-control" id="fs-cond-expr" type="text" placeholder="data.state === 'ON'" style="font-family:var(--font-mono);">
                    <div class="form-hint">Variables: <code>data</code> (payload/JSON), <code>status</code> (HTTP code).</div>
                  </div>
                  <div class="fs-form-row">
                    <div class="form-group">
                      <label class="form-label" for="fs-cond-error-policy">If Check Errors / Times Out</label>
                      <select class="form-select" id="fs-cond-error-policy">
                        <option value="proceed">Proceed to countdown (fail-safe)</option>
                        <option value="skip">Skip trigger (fail-closed)</option>
                      </select>
                    </div>
                    <div class="form-group" style="justify-content:flex-end;">
                      <label class="fs-check-row" style="height:38px;">
                        <input type="checkbox" id="fs-cond-recheck" checked>
                        <span>Re-check before executing</span>
                      </label>
                    </div>
                  </div>
                  <div>
                    <button type="button" class="btn btn-secondary btn-sm" id="btn-fs-test-condition">Test Condition</button>
                  </div>
                  <div class="fs-test-result" id="fs-cond-test-result"></div>
                </div>
              </div>

              <!-- HTTP REQUESTS -->
              <div class="fs-tab-panel" data-fs-mpanel="requests">
                <div class="form-hint">
                  Variables: <code>{{name}}</code> <code>{{triggerLabel}}</code> <code>{{countdownMinutes}}</code> <code>{{expiresAt}}</code> <code>{{cancelledBy}}</code>
                </div>
                <div class="fs-req-stage">
                  <div class="fs-req-stage-head">
                    <span class="fs-req-stage-title">Notify (when triggered)</span>
                    <button type="button" class="btn btn-secondary btn-sm" data-fs-add-req="notify">+ Add</button>
                  </div>
                  <div id="fs-req-list-notify" style="display:flex; flex-direction:column; gap:0.55rem;"></div>
                </div>
                <div class="fs-divider"></div>
                <div class="fs-req-stage">
                  <div class="fs-req-stage-head">
                    <span class="fs-req-stage-title">Execute (when timer runs out)</span>
                    <button type="button" class="btn btn-secondary btn-sm" data-fs-add-req="execute">+ Add</button>
                  </div>
                  <div id="fs-req-list-execute" style="display:flex; flex-direction:column; gap:0.55rem;"></div>
                </div>
                <div class="fs-divider"></div>
                <div class="fs-req-stage">
                  <div class="fs-req-stage-head">
                    <span class="fs-req-stage-title">All Clear (optional, on cancel / auto-skip)</span>
                    <button type="button" class="btn btn-secondary btn-sm" data-fs-add-req="clear">+ Add</button>
                  </div>
                  <div id="fs-req-list-clear" style="display:flex; flex-direction:column; gap:0.55rem;"></div>
                </div>
              </div>
            </div>

            <div class="modal-footer">
              <button type="button" class="btn btn-outline-danger btn-sm" id="btn-fs-delete" style="display:none;">Delete</button>
              <div style="display:flex; gap:0.5rem; margin-left:auto;">
                <button type="button" class="btn btn-secondary" data-close-fs-modal>Close</button>
                <button type="submit" class="btn btn-primary" id="btn-fs-save">Save</button>
              </div>
            </div>
          </form>
        </div>
      `;
      document.body.appendChild(modal);
    }
  },

  bindEvents() {
    const newBtn = document.getElementById('btn-new-failsafe');
    if (newBtn) newBtn.addEventListener('click', () => this.openEditor(null));

    const listEl = document.getElementById('failsafes-list');
    if (listEl) {
      listEl.addEventListener('click', (e) => {
        const el = e.target.closest('[data-fs-action]');
        if (!el || el.tagName === 'INPUT') return;
        const { fsAction, fsId } = el.dataset;
        if (fsAction === 'cancel') this.handleCancel(fsId);
        else if (fsAction === 'trigger') this.handleTrigger(fsId);
        else if (fsAction === 'edit' && this.canManage) this.openEditor(fsId);
        else if (fsAction === 'new' && this.canManage) this.openEditor(null);
      });

      listEl.addEventListener('change', (e) => {
        const input = e.target.closest('input[data-fs-action="toggle"]');
        if (!input || !this.canManage) return;
        this.handleToggle(input.dataset.fsId, input.checked);
      });
    }

    const modal = document.getElementById('modal-failsafe-editor');
    if (!modal) return;

    modal.addEventListener('click', (e) => {
      if (e.target === modal || e.target.closest('[data-close-fs-modal]')) {
        this.closeEditor();
      }
    });

    modal.querySelectorAll('.fs-modal-tab').forEach(btn => {
      btn.addEventListener('click', () => this.setModalTab(btn.dataset.fsMtab));
    });

    modal.querySelectorAll('[data-fs-preset]').forEach(btn => {
      btn.addEventListener('click', () => {
        const [val, unit] = btn.dataset.fsPreset.split(':');
        document.getElementById('fs-duration-val').value = val;
        document.getElementById('fs-duration-unit').value = unit;
      });
    });

    document.getElementById('fs-sched-enabled').addEventListener('change', (e) => {
      document.getElementById('fs-sched-fields').style.display = e.target.checked ? 'flex' : 'none';
    });

    document.getElementById('fs-http-enabled').addEventListener('change', (e) => {
      document.getElementById('fs-http-fields').style.display = e.target.checked ? 'flex' : 'none';
    });

    document.getElementById('fs-http-cancel-enabled').addEventListener('change', (e) => {
      const row = document.getElementById('fs-cancel-url-row');
      if (row) row.style.display = (e.target.checked && this.editingId) ? 'flex' : 'none';
    });

    document.getElementById('fs-day-chips').addEventListener('click', (e) => {
      const btn = e.target.closest('.fs-chip-btn');
      if (btn) btn.classList.toggle('active');
    });

    document.getElementById('btn-fs-copy-trigger').addEventListener('click', () => {
      navigator.clipboard?.writeText(document.getElementById('fs-http-url').value).catch(() => {});
      helpers.showToast('Trigger URL copied.', 'success');
    });

    document.getElementById('btn-fs-copy-cancel').addEventListener('click', () => {
      navigator.clipboard?.writeText(document.getElementById('fs-http-cancel-url').value).catch(() => {});
      helpers.showToast('Cancel URL copied.', 'success');
    });

    document.getElementById('btn-fs-regen-token').addEventListener('click', async () => {
      if (!this.editingId) return;
      if (!window.confirm('Regenerate trigger token? Existing external URLs will stop working.')) return;
      try {
        const res = await api.failsafes.regenerateToken(this.editingId);
        this.activeToken = res.failsafe.httpTrigger?.token || '';
        this.syncHttpUrls(this.editingId, this.activeToken);
        helpers.showToast('Secret token regenerated.', 'success');
      } catch (err) {
        helpers.showToast(err.message || 'Failed to regenerate token.', 'error');
      }
    });

    document.getElementById('fs-cond-enabled').addEventListener('change', () => this.syncCondUI());
    document.getElementById('fs-cond-source').addEventListener('change', () => this.syncCondUI());

    document.getElementById('btn-fs-test-condition').addEventListener('click', () => this.handleTestCondition());

    modal.querySelectorAll('[data-fs-add-req]').forEach(btn => {
      btn.addEventListener('click', () => {
        this.collectEditorRequests();
        const stage = btn.dataset.fsAddReq;
        this.editorRequests[stage].push({ method: 'POST', url: '', headers: '', body: '' });
        this.renderReqList(stage);
      });
    });

    modal.querySelector('[data-fs-mpanel="requests"]').addEventListener('click', (e) => {
      const row = e.target.closest('.fs-req-row');
      if (!row) return;
      if (e.target.closest('.fs-req-toggle-extra')) {
        row.classList.toggle('expanded');
      } else if (e.target.closest('.fs-req-del')) {
        this.collectEditorRequests();
        this.editorRequests[row.dataset.stage].splice(Number(row.dataset.idx), 1);
        this.renderReqList(row.dataset.stage);
      }
    });

    document.getElementById('btn-fs-delete').addEventListener('click', () => this.handleDelete());
    document.getElementById('fs-editor-form').addEventListener('submit', (e) => this.handleSave(e));
  },

  async refreshBadge() {
    if (!window.app?.user || !app.hasPermission('failsafes', 'access_nav')) {
      this.updateNavBadge(0);
      return;
    }
    try {
      const res = await api.failsafes.getActiveCount();
      this.updateNavBadge(res.activeCount || 0);
    } catch (_) {}
  },

  updateNavBadge(count) {
    const badge = document.getElementById('badge-active-failsafes');
    if (!badge) return;
    if (count > 0) {
      badge.textContent = String(count);
      badge.style.display = 'inline-flex';
    } else {
      badge.style.display = 'none';
    }
  },

  async loadFailsafes() {
    this.ensureShell();
    try {
      const res = await api.failsafes.getAll();
      this.switches = Array.isArray(res.failsafes) ? res.failsafes : [];
      this.canManage = Boolean(res.canManage || app.user?.isAdmin || app.hasPermission('failsafes', 'manage'));
      this.updateNavBadge(res.activeCount || 0);
      this.render();
    } catch (err) {
      helpers.showToast(err.message || 'Failed to load failsafes.', 'error');
    }
  },

  render() {
    this.ensureShell();
    const newBtn = document.getElementById('btn-new-failsafe');
    if (newBtn) newBtn.style.display = this.canManage ? 'inline-flex' : 'none';

    const listEl = document.getElementById('failsafes-list');
    if (!listEl) return;

    if (!this.switches.length) {
      listEl.innerHTML = `
        <div class="fs-empty">
          <h3>No failsafes yet</h3>
          <p>Create a scheduled or HTTP-triggered switch to alert your team and run fallback HTTP requests.</p>
          ${this.canManage ? `<button type="button" class="btn btn-primary" data-fs-action="new">+ New Failsafe</button>` : ''}
        </div>
      `;
      return;
    }

    const sorted = [...this.switches].sort((a, b) => {
      const ac = a.runtime?.status === 'COUNTING' ? 0 : (a.enabled ? 1 : 2);
      const bc = b.runtime?.status === 'COUNTING' ? 0 : (b.enabled ? 1 : 2);
      return ac - bc;
    });

    const now = Date.now();
    listEl.innerHTML = sorted.map(sw => {
      if (sw.runtime?.status === 'COUNTING' && sw.runtime.expiresAt) {
        const remainSec = Math.max(0, (sw.runtime.expiresAt - now) / 1000);
        const pct = Math.max(0, Math.min(100, (remainSec / sw.durationSec) * 100));
        const isUrgent = remainSec <= 300 || pct <= 20;
        return `
          <section class="fs-active ${isUrgent ? 'urgent' : ''}" data-fs-countdown-id="${this.esc(sw.id)}">
            <div class="fs-active-inner">
              <div>
                <div class="fs-active-kicker">
                  <span class="fs-pulse">●</span>
                  Active Countdown
                </div>
                <div class="fs-active-name">${this.esc(sw.name)}</div>
                <div class="fs-active-sub">${this.esc(sw.runtime.triggerLabel || 'Triggered')}</div>
              </div>
              <div class="fs-active-clock-wrap">
                <div class="fs-active-clock" data-fs-clock="${this.esc(sw.id)}">${this.fmtClock(remainSec)}</div>
                <div class="fs-active-at">Runs at ${this.fmtTime12(sw.runtime.expiresAt)}</div>
              </div>
              <div class="fs-active-actions">
                <button type="button" class="fs-btn-cancel-huge" data-fs-action="cancel" data-fs-id="${this.esc(sw.id)}">
                  Cancel
                </button>
                ${this.canManage ? `
                  <div class="fs-active-secondary">
                    <button type="button" class="fs-link-btn" data-fs-action="edit" data-fs-id="${this.esc(sw.id)}">Edit</button>
                  </div>
                ` : ''}
              </div>
            </div>
            <div class="fs-progress-track">
              <div class="fs-progress-fill" data-fs-bar="${this.esc(sw.id)}" style="width:${pct.toFixed(2)}%;"></div>
            </div>
          </section>
        `;
      }

      const schedStr = sw.schedule?.enabled && Array.isArray(sw.schedule.days) && sw.schedule.days.length
        ? `${sw.schedule.days.join(', ')} at ${this.fmtSchedTime(sw.schedule.time)} · ${this.fmtDuration(sw.durationSec)} window`
        : `${sw.httpTrigger?.enabled ? 'HTTP trigger only' : 'Manual only'} · ${this.fmtDuration(sw.durationSec)} window`;
      const statusLabel = !sw.enabled ? 'Paused' : this.nextRunLabel(sw);

      return `
        <article class="fs-row ${!sw.enabled ? 'paused' : ''}" data-fs-card-id="${this.esc(sw.id)}">
          <div class="fs-row-main ${this.canManage ? 'editable' : ''}" ${this.canManage ? `data-fs-action="edit" data-fs-id="${this.esc(sw.id)}"` : ''}>
            <span class="fs-dot ${!sw.enabled ? 'paused' : ''}"></span>
            <div class="fs-row-text">
              <div class="fs-row-name">${this.esc(sw.name)}</div>
              <div class="fs-row-meta">${this.esc(schedStr)}</div>
            </div>
          </div>
          <div class="fs-row-controls">
            <span class="fs-row-status">${this.esc(statusLabel)}</span>
            ${this.canManage ? `
              <button type="button" class="btn btn-secondary btn-sm" data-fs-action="trigger" data-fs-id="${this.esc(sw.id)}">Trigger</button>
              <label class="fs-toggle" title="${sw.enabled ? 'Pause' : 'Enable'}">
                <input type="checkbox" data-fs-action="toggle" data-fs-id="${this.esc(sw.id)}" ${sw.enabled ? 'checked' : ''}>
                <span class="fs-toggle-track"><span class="fs-toggle-thumb"></span></span>
              </label>
            ` : ''}
          </div>
        </article>
      `;
    }).join('');
  },

  tickClocks() {
    if (window.app?.currentView !== 'failsafes') return;
    const now = Date.now();
    for (const sw of this.switches) {
      if (sw.runtime?.status !== 'COUNTING' || !sw.runtime.expiresAt) continue;
      const remain = Math.max(0, (sw.runtime.expiresAt - now) / 1000);
      const pct = Math.max(0, Math.min(100, (remain / sw.durationSec) * 100));
      const clk = document.querySelector(`[data-fs-clock="${sw.id}"]`);
      const bar = document.querySelector(`[data-fs-bar="${sw.id}"]`);
      const panel = document.querySelector(`[data-fs-countdown-id="${sw.id}"]`);
      if (clk) clk.textContent = this.fmtClock(remain);
      if (bar) bar.style.width = `${pct.toFixed(2)}%`;
      if (panel) panel.classList.toggle('urgent', remain <= 300 || pct <= 20);
    }
  },

  async handleCancel(id) {
    const sw = this.switches.find(s => s.id === id);
    if (!sw) return;
    const remain = sw.runtime?.expiresAt ? Math.max(0, (sw.runtime.expiresAt - Date.now()) / 1000) : 0;
    const note = sw.schedule?.enabled
      ? 'It will skip until the next scheduled time.'
      : 'It will return to armed until triggered again.';
    if (!window.confirm(`Cancel "${sw.name}"?\n\n${this.fmtClock(remain)} remaining. ${note}`)) return;

    try {
      await api.failsafes.cancel(id);
      helpers.showToast(`Cancelled "${sw.name}".`, 'success');
      await this.loadFailsafes();
    } catch (err) {
      helpers.showToast(err.message || 'Failed to cancel failsafe.', 'error');
    }
  },

  async handleTrigger(id) {
    const sw = this.switches.find(s => s.id === id);
    if (!sw) return;
    try {
      const res = await api.failsafes.trigger(id);
      if (res.started) {
        helpers.showToast(`"${sw.name}" countdown started.`, 'warning');
      } else if (res.reason === 'CONDITION_FALSE') {
        helpers.showToast(`"${sw.name}" skipped — condition was false.`, 'info');
      } else if (res.reason === 'CONDITION_ERROR') {
        helpers.showToast(`"${sw.name}" skipped — condition check failed.`, 'warning');
      } else if (res.reason === 'ALREADY_COUNTING') {
        helpers.showToast(`"${sw.name}" is already counting down.`, 'info');
      }
      await this.loadFailsafes();
    } catch (err) {
      helpers.showToast(err.message || 'Failed to trigger failsafe.', 'error');
    }
  },

  async handleToggle(id, enabled) {
    try {
      await api.failsafes.toggle(id, enabled);
      await this.loadFailsafes();
    } catch (err) {
      helpers.showToast(err.message || 'Failed to toggle failsafe.', 'error');
      await this.loadFailsafes();
    }
  },

  setModalTab(key) {
    const modal = document.getElementById('modal-failsafe-editor');
    if (!modal) return;
    modal.querySelectorAll('.fs-modal-tab').forEach(b => b.classList.toggle('active', b.dataset.fsMtab === key));
    modal.querySelectorAll('.fs-tab-panel').forEach(p => p.classList.toggle('active', p.dataset.fsMpanel === key));
  },

  syncCondUI() {
    const enabled = document.getElementById('fs-cond-enabled').checked;
    document.getElementById('fs-cond-fields').style.display = enabled ? 'flex' : 'none';
    const isInfo = document.getElementById('fs-cond-source').value === 'info';
    document.getElementById('fs-cond-target-label').textContent = isInfo ? 'Info Key' : 'HTTP Check URL';
    document.getElementById('fs-cond-target').placeholder = isInfo ? 'sanctuary/rack_power' : 'http://10.0.1.25:4455/api/status';
  },

  syncHttpUrls(id, token) {
    const origin = window.location.origin;
    const urlWrap = document.getElementById('fs-http-url-wrap');
    const newHint = document.getElementById('fs-http-new-hint');
    const cancelRow = document.getElementById('fs-cancel-url-row');

    if (!id) {
      urlWrap.style.display = 'none';
      newHint.style.display = 'block';
      return;
    }

    urlWrap.style.display = 'flex';
    newHint.style.display = 'none';
    document.getElementById('fs-http-url').value = `${origin}/api/failsafe/${id}/trigger?token=${token}`;
    document.getElementById('fs-http-cancel-url').value = `${origin}/api/failsafe/${id}/cancel?token=${token}`;
    cancelRow.style.display = document.getElementById('fs-http-cancel-enabled').checked ? 'flex' : 'none';
  },

  renderReqList(stage) {
    const box = document.getElementById(`fs-req-list-${stage}`);
    const list = this.editorRequests[stage] || [];
    if (!list.length) {
      box.innerHTML = `<div class="form-hint">None configured.</div>`;
      return;
    }
    box.innerHTML = list.map((r, i) => `
      <div class="fs-req-row" data-stage="${stage}" data-idx="${i}">
        <div class="fs-req-row-top">
          <select class="form-select fs-req-method" style="font-family:var(--font-mono); font-size:0.8rem;">
            ${['POST', 'GET', 'PUT', 'PATCH', 'DELETE'].map(m => `<option value="${m}" ${r.method === m ? 'selected' : ''}>${m}</option>`).join('')}
          </select>
          <input class="form-control fs-req-url" type="text" placeholder="https://... or /api/..." value="${this.esc(r.url)}" style="font-family:var(--font-mono); font-size:0.82rem;">
          <button type="button" class="btn btn-secondary btn-sm fs-req-toggle-extra">Body</button>
          <button type="button" class="btn btn-secondary btn-sm fs-req-del" title="Remove">✕</button>
        </div>
        <div class="fs-req-extra">
          <input class="form-control fs-req-headers" type="text" placeholder="Headers (optional JSON or Key: Value)" value="${this.esc(r.headers)}" style="font-family:var(--font-mono); font-size:0.8rem;">
          <textarea class="form-textarea fs-req-body" placeholder='Body (optional JSON or text)'>${this.esc(r.body)}</textarea>
        </div>
      </div>
    `).join('');
  },

  collectEditorRequests() {
    for (const stage of ['notify', 'execute', 'clear']) {
      document.querySelectorAll(`#fs-req-list-${stage} .fs-req-row`).forEach((row, i) => {
        if (!this.editorRequests[stage][i]) return;
        this.editorRequests[stage][i].method = row.querySelector('.fs-req-method').value;
        this.editorRequests[stage][i].url = row.querySelector('.fs-req-url').value.trim();
        this.editorRequests[stage][i].headers = row.querySelector('.fs-req-headers').value.trim();
        this.editorRequests[stage][i].body = row.querySelector('.fs-req-body').value;
      });
    }
  },

  openEditor(id = null) {
    this.ensureShell();
    this.editingId = id;
    const sw = id ? this.switches.find(s => s.id === id) : null;

    document.getElementById('fs-editor-title').textContent = sw ? sw.name : 'New Failsafe';
    document.getElementById('btn-fs-delete').style.display = sw ? 'inline-flex' : 'none';
    document.getElementById('fs-cond-test-result').className = 'fs-test-result';
    this.setModalTab('general');

    document.getElementById('fs-name').value = sw ? sw.name : '';
    const dur = sw ? sw.durationSec : 1800;
    const isMin = dur % 60 === 0;
    document.getElementById('fs-duration-val').value = isMin ? dur / 60 : dur;
    document.getElementById('fs-duration-unit').value = isMin ? 'minutes' : 'seconds';
    document.getElementById('fs-restart-policy').value = sw ? (sw.restartPolicy || 'resume') : 'resume';
    document.getElementById('fs-enabled').checked = sw ? Boolean(sw.enabled) : true;

    const schedEn = sw ? Boolean(sw.schedule?.enabled) : true;
    document.getElementById('fs-sched-enabled').checked = schedEn;
    document.getElementById('fs-sched-time').value = sw?.schedule?.time || '12:30';
    const days = sw ? (sw.schedule?.days || []) : ['Sun'];
    document.querySelectorAll('#fs-day-chips .fs-chip-btn').forEach(b => {
      b.classList.toggle('active', days.includes(b.dataset.fsDay));
    });
    document.getElementById('fs-sched-fields').style.display = schedEn ? 'flex' : 'none';

    const httpEn = sw ? Boolean(sw.httpTrigger?.enabled) : false;
    document.getElementById('fs-http-enabled').checked = httpEn;
    document.getElementById('fs-http-cancel-enabled').checked = sw ? Boolean(sw.httpTrigger?.allowCancel ?? true) : true;
    this.activeToken = sw?.httpTrigger?.token || '';
    this.syncHttpUrls(sw ? sw.id : null, this.activeToken);
    document.getElementById('fs-http-fields').style.display = httpEn ? 'flex' : 'none';

    document.getElementById('fs-cond-enabled').checked = Boolean(sw?.condition?.enabled);
    document.getElementById('fs-cond-source').value = sw?.condition?.source || 'info';
    document.getElementById('fs-cond-target').value = sw?.condition?.target || '';
    document.getElementById('fs-cond-expr').value = sw?.condition?.expr || '';
    document.getElementById('fs-cond-error-policy').value = sw?.condition?.errorPolicy || 'proceed';
    document.getElementById('fs-cond-recheck').checked = sw?.condition?.recheck !== undefined ? Boolean(sw.condition.recheck) : true;
    this.syncCondUI();

    this.editorRequests = {
      notify: sw ? (sw.requests?.notify || []).map(r => ({ ...r })) : [{ method: 'POST', url: '', headers: '', body: '' }],
      execute: sw ? (sw.requests?.execute || []).map(r => ({ ...r })) : [{ method: 'POST', url: '', headers: '', body: '' }],
      clear: sw ? (sw.requests?.clear || []).map(r => ({ ...r })) : []
    };
    this.renderReqList('notify');
    this.renderReqList('execute');
    this.renderReqList('clear');

    document.getElementById('modal-failsafe-editor').classList.add('active');
  },

  closeEditor() {
    const modal = document.getElementById('modal-failsafe-editor');
    if (modal) modal.classList.remove('active');
  },

  async handleTestCondition() {
    const box = document.getElementById('fs-cond-test-result');
    box.className = 'fs-test-result show';
    box.textContent = 'Testing...';
    try {
      const res = await api.failsafes.testCondition({
        source: document.getElementById('fs-cond-source').value,
        target: document.getElementById('fs-cond-target').value.trim(),
        expr: document.getElementById('fs-cond-expr').value.trim()
      });
      if (res.error) {
        box.className = 'fs-test-result show fail';
        box.textContent = `ERROR: ${res.error} (${res.durationMs}ms)`;
      } else {
        box.className = `fs-test-result show ${res.passed ? 'pass' : 'fail'}`;
        box.textContent = `${res.passed ? 'PASS (true)' : 'FALSE'} · status ${res.status} · ${res.durationMs}ms · ${JSON.stringify(res.data)}`;
      }
    } catch (err) {
      box.className = 'fs-test-result show fail';
      box.textContent = `ERROR: ${err.message}`;
    }
  },

  async handleSave(e) {
    e.preventDefault();
    this.collectEditorRequests();
    const name = document.getElementById('fs-name').value.trim();
    if (!name) {
      this.setModalTab('general');
      return;
    }

    const val = Math.max(1, parseInt(document.getElementById('fs-duration-val').value, 10) || 30);
    const unit = document.getElementById('fs-duration-unit').value;
    const durationSec = Math.max(5, unit === 'seconds' ? val : val * 60);

    const payload = {
      name,
      enabled: document.getElementById('fs-enabled').checked,
      durationSec,
      restartPolicy: document.getElementById('fs-restart-policy').value,
      schedule: {
        enabled: document.getElementById('fs-sched-enabled').checked,
        days: Array.from(document.querySelectorAll('#fs-day-chips .fs-chip-btn.active')).map(b => b.dataset.fsDay),
        time: document.getElementById('fs-sched-time').value || '12:30'
      },
      httpTrigger: {
        enabled: document.getElementById('fs-http-enabled').checked,
        allowCancel: document.getElementById('fs-http-cancel-enabled').checked
      },
      condition: {
        enabled: document.getElementById('fs-cond-enabled').checked,
        source: document.getElementById('fs-cond-source').value,
        target: document.getElementById('fs-cond-target').value.trim(),
        expr: document.getElementById('fs-cond-expr').value.trim(),
        errorPolicy: document.getElementById('fs-cond-error-policy').value,
        recheck: document.getElementById('fs-cond-recheck').checked
      },
      requests: {
        notify: this.editorRequests.notify.filter(r => r.url),
        execute: this.editorRequests.execute.filter(r => r.url),
        clear: this.editorRequests.clear.filter(r => r.url)
      }
    };

    try {
      if (this.editingId) {
        await api.failsafes.update(this.editingId, payload);
        helpers.showToast(`Saved "${name}".`, 'success');
      } else {
        await api.failsafes.create(payload);
        helpers.showToast(`Created "${name}".`, 'success');
      }
      this.closeEditor();
      await this.loadFailsafes();
    } catch (err) {
      helpers.showToast(err.message || 'Failed to save failsafe.', 'error');
    }
  },

  async handleDelete() {
    if (!this.editingId) return;
    const sw = this.switches.find(s => s.id === this.editingId);
    if (!window.confirm(`Delete "${sw?.name || 'this failsafe'}"? This cannot be undone.`)) return;
    try {
      await api.failsafes.delete(this.editingId);
      helpers.showToast(`Deleted "${sw?.name || 'failsafe'}".`, 'success');
      this.closeEditor();
      await this.loadFailsafes();
    } catch (err) {
      helpers.showToast(err.message || 'Failed to delete failsafe.', 'error');
    }
  }
};

window.failsafesView = failsafesView;
