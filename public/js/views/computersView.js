// AV Audit - Computers View (Simple, Large, Flat Minimal)
const computersView = {
  computers: [],
  canManage: false,
  idleHttpControl: null,
  livePreview: true,
  _tickTimer: null,
  _watchTimer: null,
  _modalEl: null,
  _mobileMq: null,

  init() {
    window.addEventListener('socket_computers_updated', () => {
      this.refreshBadge();
      if (window.app && app.currentView === 'computers') {
        this.loadComputers(false);
      }
    });

    window.addEventListener('socket_computer_preview', (e) => {
      const { id, dataUrl, updatedAt } = e.detail || {};
      const pc = this.computers.find(c => c.id === id);
      if (pc && dataUrl) {
        pc.preview = { dataUrl, updatedAt };
        this._patchPreviewImage(id, dataUrl, updatedAt);
      }
    });

    if (window.matchMedia) {
      this._mobileMq = window.matchMedia('(max-width: 1020px)');
      const onBreakChange = () => {
        if (window.app && app.currentView === 'computers') {
          this.render();
        }
      };
      if (this._mobileMq.addEventListener) {
        this._mobileMq.addEventListener('change', onBreakChange);
      } else if (this._mobileMq.addListener) {
        this._mobileMq.addListener(onBreakChange);
      }
    }
  },

  startTimers() {
    this.stopTimers();
    this._sendWatch(this.livePreview);
    this._watchTimer = setInterval(() => {
      if (window.app && app.currentView === 'computers') {
        this._sendWatch(this.livePreview);
        if (!document.hidden) {
          this.loadComputers(false);
        }
      }
    }, 8000);

    this._tickTimer = setInterval(() => {
      if (window.app && app.currentView === 'computers') {
        this._tickCountdowns();
      }
    }, 1000);
  },

  stopTimers() {
    if (this._tickTimer) { clearInterval(this._tickTimer); this._tickTimer = null; }
    if (this._watchTimer) { clearInterval(this._watchTimer); this._watchTimer = null; }
    this._sendWatch(false);
  },

  _sendWatch(active) {
    if (window.socket && window.socket.connected) {
      window.socket.emit('computers:watch_preview', { active: Boolean(active) });
    }
  },

  async refreshBadge() {
    if (!window.app || !app.hasPermission('computers', 'access_nav')) return;
    try {
      const res = await api.computers.getPendingCount();
      this.updateBadge(res.pendingCount || 0);
    } catch (_) {}
  },

  updateBadge(count) {
    const badge = document.getElementById('badge-pending-computers');
    if (!badge) return;
    if (count > 0) {
      badge.style.display = 'inline-flex';
      badge.textContent = count;
    } else {
      badge.style.display = 'none';
    }
  },

  async loadComputers(showLoading = true) {
    const container = document.getElementById('view-computers');
    if (!container) return;

    if (showLoading && this.computers.length === 0) {
      container.innerHTML = `<div class="pc-page-inner"><div class="pc-empty"><p>Loading computers…</p></div></div>`;
    }

    try {
      const res = await api.computers.getAll(this.livePreview);
      this.computers = Array.isArray(res.computers) ? res.computers : [];
      this.canManage = Boolean(res.canManage);
      this.idleHttpControl = res.idleHttpControl || null;
      this.updateBadge(res.pendingCount || 0);
      this.render();
      this.startTimers();
    } catch (err) {
      helpers.showToast(err.message || 'Failed to load computers.', 'error');
    }
  },

  _fmtTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  },

  _fmtIdle(sec) {
    if (typeof sec !== 'number' || sec < 0) return '';
    if (sec < 60) return 'Active now';
    const mins = Math.floor(sec / 60);
    if (mins < 60) return `Idle ${mins} min`;
    const hrs = Math.floor(mins / 60);
    return `Idle ${hrs}h ${mins % 60}m`;
  },

  _fmtAge(iso) {
    if (!iso) return '';
    const diff = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
    if (diff < 60) return `${diff}s ago`;
    return `${Math.floor(diff / 60)}m ago`;
  },

  _escape(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  },

  _getBadgeInfo(pc) {
    switch (pc.displayState) {
      case 'active': return ['pc-b-active', 'Active'];
      case 'idle': return ['pc-b-idle', 'Idle'];
      case 'locked': return ['pc-b-locked', 'Locked'];
      case 'login': return ['pc-b-login', 'Not Logged In'];
      case 'shutting_down': return ['pc-b-warn', 'Shutting Down'];
      case 'powering_off': return ['pc-b-warn', 'Powering Off'];
      case 'starting': return ['pc-b-idle', 'Starting'];
      default: return ['pc-b-off', 'Offline'];
    }
  },

  _getSubtitle(pc) {
    if (pc.displayState === 'powering_off') {
      return 'Windows is shutting down…';
    }
    if (pc.displayState === 'shutting_down' && pc.shutdown) {
      if (pc.shutdown.attempt && pc.shutdown.attempt > 1) {
        return `Retrying shutdown (attempt ${pc.shutdown.attempt} of ${pc.shutdown.maxAttempts || 5})`;
      }
      return `Shutdown requested by ${pc.shutdown.requestedBy || 'Operator'}`;
    }
    if (pc.displayState === 'powering_off') {
      if (pc.poweringOff && pc.poweringOff.attempt && pc.poweringOff.attempt > 1) {
        return `Windows is shutting down… (attempt ${pc.poweringOff.attempt} of ${pc.poweringOff.maxAttempts || 5})`;
      }
      return 'Windows is shutting down…';
    }
    if (pc.lastShutdownError && pc.status === 'online') {
      return pc.lastShutdownError;
    }
    if (pc.displayState === 'starting') {
      return 'Waiting for Windows to come online';
    }
    if (pc.displayState === 'offline') {
      return pc.paired ? 'Offline' : 'Not paired yet';
    }
    if (pc.displayState === 'login') {
      return 'At Windows sign-in screen';
    }
    if (pc.displayState === 'locked') {
      const idle = this._fmtIdle(pc.idleSeconds);
      return idle ? `Screen locked • ${idle}` : 'Screen locked';
    }
    if (pc.displayState === 'idle') {
      const idle = this._fmtIdle(pc.idleSeconds) || 'Idle';
      return pc.activeWindow ? `${idle} • ${pc.activeWindow}` : idle;
    }
    return pc.activeWindow ? `Active • ${pc.activeWindow}` : 'Online';
  },

  _renderScreenHtml(pc) {
    if (pc.displayState === 'locked') {
      return `
        <div class="pc-screen-state">
          <div class="pc-state-icon locked">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>
          </div>
          <div class="pc-state-title">Screen Locked</div>
          <div class="pc-state-sub">Preview unavailable while Windows is locked</div>
        </div>`;
    }
    if (pc.displayState === 'login') {
      return `
        <div class="pc-screen-state">
          <div class="pc-state-icon login">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="8" r="4"/><path d="M5 20a7 7 0 0 1 14 0"/></svg>
          </div>
          <div class="pc-state-title">Not Logged In</div>
          <div class="pc-state-sub">Waiting at Windows sign-in screen</div>
        </div>`;
    }
    if (pc.displayState === 'powering_off') {
      return `
        <div class="pc-screen-state">
          <div class="pc-state-icon">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v10M18.4 6.6a9 9 0 1 1-12.8 0"/></svg>
          </div>
          <div class="pc-state-title">Powering Off…</div>
          <div class="pc-state-sub">Waiting for Windows to finish shutting down</div>
        </div>`;
    }
    if (pc.displayState === 'starting') {
      return `
        <div class="pc-screen-state">
          <div class="pc-state-icon starting">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3v3m0 12v3M4.93 4.93l2.12 2.12m9.9 9.9 2.12 2.12M3 12h3m12 0h3M4.93 19.07l2.12-2.12m9.9-9.9 2.12-2.12"/></svg>
          </div>
          <div class="pc-state-title">Starting Up…</div>
          <div class="pc-state-sub">Power cycle sent via Tasmota plug</div>
        </div>`;
    }
    if (pc.displayState === 'offline') {
      return `
        <div class="pc-screen-state">
          <div class="pc-state-icon">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v10M18.4 6.6a9 9 0 1 1-12.8 0"/></svg>
          </div>
          <div class="pc-state-title">${pc.paired ? 'Offline' : 'Waiting for Agent'}</div>
          <div class="pc-state-sub">${pc.paired ? 'Turn on to send an 8s power cycle' : 'Download the agent and pair with a 4-digit code'}</div>
        </div>`;
    }
    if (pc.preview && pc.preview.dataUrl) {
      return `<img class="pc-preview-img" data-preview-for="${this._escape(pc.id)}" src="${pc.preview.dataUrl}" alt="${this._escape(pc.name)} preview" />`;
    }
    return `
      <div class="pc-screen-state">
        <div class="pc-state-icon starting">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2.5" y="3.5" width="19" height="13" rx="2"/><path d="M8 20.5h8M12 16.5v4"/></svg>
        </div>
        <div class="pc-state-title">Online</div>
        <div class="pc-state-sub">${this.livePreview ? 'Waiting for next 5s preview…' : 'Preview paused'}</div>
      </div>`;
  },

  _patchPreviewImage(id, dataUrl, updatedAt) {
    const pc = this.computers.find(c => c.id === id);
    if (!pc || ['locked', 'login', 'offline', 'powering_off', 'starting'].includes(pc.displayState)) return;

    const screen = document.querySelector(`.pc-screen[data-screen-id="${id}"]`);
    if (screen) {
      let img = screen.querySelector('img.pc-preview-img');
      if (!img) {
        const placeholder = screen.querySelector('.pc-screen-state');
        if (placeholder) placeholder.remove();
        img = document.createElement('img');
        img.className = 'pc-preview-img';
        img.dataset.previewFor = id;
        img.alt = `${pc.name} preview`;
        screen.prepend(img);
      }
      img.src = dataUrl;
      const chip = screen.querySelector('.pc-updated-chip');
      if (chip) chip.textContent = this.livePreview ? this._fmtAge(updatedAt) : 'Paused';
    }

    const modalImg = document.querySelector(`img[data-modal-preview-for="${id}"]`);
    if (modalImg) modalImg.src = dataUrl;
  },

  _tickCountdowns() {
    let needsReload = false;
    this.computers.forEach(pc => {
      if (pc.status === 'shutting_down' && pc.shutdown && pc.shutdown.expiresAt) {
        const rem = Math.max(0, Math.ceil((pc.shutdown.expiresAt - Date.now()) / 1000));
        pc.shutdown.remainingSeconds = rem;
        const numEl = document.querySelector(`[data-sd-timer="${pc.id}"]`);
        const fillEl = document.querySelector(`[data-sd-fill="${pc.id}"]`);
        const total = pc.shutdown.countdownSeconds || (pc.shutdown.attempt > 1 ? 10 : 60);
        if (numEl) numEl.textContent = this._fmtTime(rem);
        if (fillEl) fillEl.style.width = `${Math.min(100, (rem / total) * 100)}%`;
        if (rem <= 0) needsReload = true;
      } else if (pc.status === 'starting' && pc.starting && pc.starting.startedAt) {
        const elapsed = Math.max(0, Math.floor((Date.now() - pc.starting.startedAt) / 1000));
        const numEl = document.querySelector(`[data-st-timer="${pc.id}"]`);
        const fillEl = document.querySelector(`[data-st-fill="${pc.id}"]`);
        if (numEl) numEl.textContent = `${elapsed}s`;
        if (fillEl) fillEl.style.width = `${Math.min(100, (elapsed / 60) * 100)}%`;
      }
      if (pc.preview && pc.preview.updatedAt && this.livePreview) {
        const chip = document.querySelector(`.pc-screen[data-screen-id="${pc.id}"] .pc-updated-chip`);
        if (chip) chip.textContent = this._fmtAge(pc.preview.updatedAt);
      }
    });
    if (needsReload) this.loadComputers(false);
  },

  _getIdleComputers() {
    return this.computers.filter(pc =>
      pc.status === 'online'
      && !pc.protected
      && (pc.displayState === 'idle' || pc.displayState === 'login')
    );
  },

  _estimateCardHeight(pc) {
    let h = 400;
    if ((pc.status === 'shutting_down' && pc.shutdown) || (pc.status === 'starting' && pc.starting)) {
      h += 86;
    }
    const nameLen = String(pc.name || '').length;
    if (nameLen > 24) h += 24;
    const subLen = String(this._getSubtitle(pc) || '').length;
    if (subLen > 42) h += 22;
    if (subLen > 84) h += 22;
    return h;
  },

  _renderCardHtml(pc) {
    const [badgeClass, badgeLabel] = this._getBadgeInfo(pc);
    const showUpdated = ['active', 'idle', 'shutting_down'].includes(pc.displayState) && pc.preview;

    let barHtml = '';
    if (pc.status === 'shutting_down' && pc.shutdown) {
      const rem = Math.max(0, Math.ceil((pc.shutdown.expiresAt - Date.now()) / 1000));
      const total = pc.shutdown.countdownSeconds || (pc.shutdown.attempt > 1 ? 10 : 60);
      const label = pc.shutdown.attempt > 1
        ? `Retry ${pc.shutdown.attempt} of ${pc.shutdown.maxAttempts || 5}`
        : '1-min warning on screen';
      barHtml = `
        <div class="pc-countdown">
          <div class="pc-countdown-row">
            <span>${label}</span>
            <span class="pc-countdown-num" data-sd-timer="${this._escape(pc.id)}">${this._fmtTime(rem)}</span>
          </div>
          <div class="pc-track"><div class="pc-fill" data-sd-fill="${this._escape(pc.id)}" style="width:${Math.min(100, (rem / total) * 100)}%"></div></div>
        </div>`;
    } else if (pc.status === 'starting' && pc.starting) {
      const elapsed = Math.max(0, Math.floor((Date.now() - pc.starting.startedAt) / 1000));
      barHtml = `
        <div class="pc-countdown starting">
          <div class="pc-countdown-row">
            <span>Power cycle sent — booting</span>
            <span class="pc-countdown-num" data-st-timer="${this._escape(pc.id)}">${elapsed}s</span>
          </div>
          <div class="pc-track"><div class="pc-fill" data-st-fill="${this._escape(pc.id)}" style="width:${Math.min(100, (elapsed / 60) * 100)}%"></div></div>
        </div>`;
    }

    let actionBtn = '';
    if (pc.status === 'offline') {
      actionBtn = `<button class="pc-btn pc-btn-primary pc-grow" onclick="computersView.powerOn('${this._escape(pc.id)}')">Turn On</button>`;
    } else if (pc.status === 'powering_off') {
      actionBtn = `<button class="pc-btn pc-btn-secondary pc-grow" disabled>Powering Off…</button>`;
    } else if (pc.status === 'shutting_down') {
      actionBtn = `<button class="pc-btn pc-btn-warning pc-grow" onclick="computersView.cancelShutdown('${this._escape(pc.id)}')">Cancel Shutdown</button>`;
    } else if (pc.status === 'starting') {
      actionBtn = `<button class="pc-btn pc-btn-secondary pc-grow" disabled>Starting Up…</button>`;
    } else if (pc.protected) {
      actionBtn = `<button class="pc-btn pc-btn-secondary pc-grow" disabled title="Protected from remote shutdown">Protected</button>`;
    } else {
      actionBtn = `<button class="pc-btn pc-btn-shutdown pc-grow" onclick="computersView.confirmShutdown('${this._escape(pc.id)}')">Shut Down</button>`;
    }

    const gearBtn = this.canManage
      ? `<button class="pc-btn pc-btn-icon" title="Settings" onclick="computersView.openManageModal('${this._escape(pc.id)}')">
           <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>
         </button>`
      : '';

    return `
      <article class="pc-card state-${this._escape(pc.status)}">
        <div class="pc-screen" data-screen-id="${this._escape(pc.id)}" onclick="computersView.openPreviewModal('${this._escape(pc.id)}')">
          ${this._renderScreenHtml(pc)}
          <span class="pc-corner-badge ${badgeClass}"><span class="pc-badge-dot"></span>${badgeLabel}</span>
          ${pc.protected ? `<span class="pc-protect-badge">Protected</span>` : ''}
          ${showUpdated ? `<span class="pc-updated-chip">${this.livePreview ? this._fmtAge(pc.preview.updatedAt) : 'Paused'}</span>` : ''}
        </div>
        ${barHtml}
        <div class="pc-card-info">
          <div class="pc-card-head">
            <div>
              <div class="pc-name">${this._escape(pc.name)}</div>
              <div class="pc-status-line">${this._escape(this._getSubtitle(pc))}</div>
            </div>
            ${gearBtn}
          </div>
          <div class="pc-card-actions">${actionBtn}</div>
        </div>
      </article>`;
  },

  render() {
    const container = document.getElementById('view-computers');
    if (!container) return;

    const idleComputers = this._getIdleComputers();
    const idleCount = idleComputers.length;
    const isEmpty = this.computers.length === 0;
    const isMobile = this._mobileMq ? this._mobileMq.matches : window.innerWidth <= 1020;

    let gridInnerHtml = '';
    if (isEmpty) {
      gridInnerHtml = `
        <div class="pc-empty">
          <h3>No computers added yet</h3>
          <p>Add a computer, pair the Windows 11 agent, and enter its Tasmota plug IP to enable remote power control and live previews.</p>
          <div style="display:flex;gap:0.75rem;flex-wrap:wrap;justify-content:center;margin-top:0.5rem;">
            <a class="pc-btn pc-btn-secondary" href="/api/computers/agent/download">Download Agent</a>
            ${this.canManage ? `<button class="pc-btn pc-btn-primary" onclick="computersView.openManageModal(null)">+ Add Computer</button>` : ''}
          </div>
        </div>`;
    } else if (isMobile) {
      gridInnerHtml = `<div class="pc-col">${this.computers.map(pc => this._renderCardHtml(pc)).join('')}</div>`;
    } else {
      const cols = [[], []];
      const heights = [0, 0];
      for (const pc of this.computers) {
        const target = heights[0] <= heights[1] ? 0 : 1;
        cols[target].push(this._renderCardHtml(pc));
        heights[target] += this._estimateCardHeight(pc);
      }
      gridInnerHtml = `
        <div class="pc-col">${cols[0].join('')}</div>
        <div class="pc-col">${cols[1].join('')}</div>`;
    }

    container.innerHTML = `
      <div class="pc-page-inner">
        <header class="pc-header">
          <h1 class="pc-title">Computers</h1>
          <div class="pc-header-actions">
            <a class="pc-btn pc-btn-secondary" href="/api/computers/agent/download" id="btn-download-pc-agent">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>
              Download Agent
            </a>
            <button class="pc-btn pc-btn-secondary" id="btn-toggle-pc-preview" onclick="computersView.toggleLivePreview()">
              <span class="pc-live-dot ${this.livePreview ? '' : 'paused'}"></span>
              <span>${this.livePreview ? 'Preview: ON (5s)' : 'Preview: Paused'}</span>
            </button>
            <button class="pc-btn pc-btn-idle-off" id="btn-shutdown-idle-computers" onclick="computersView.openShutdownIdleModal()" ${!this.canManage && idleCount === 0 ? 'disabled' : ''} title="Shut down all idle or not logged in computers">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v10M18.4 6.6a9 9 0 1 1-12.8 0"/></svg>
              <span>Shut Down Idle</span>
              ${idleCount > 0 ? `<span class="pc-count-pill">${idleCount}</span>` : ''}
            </button>
            ${this.canManage ? `
              <button class="pc-btn pc-btn-primary" id="btn-add-computer" onclick="computersView.openManageModal(null)">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 5v14M5 12h14"/></svg>
                Add Computer
              </button>` : ''}
          </div>
        </header>
        <section class="pc-grid ${isEmpty ? 'is-empty' : ''}">${gridInnerHtml}</section>
      </div>`;
  },

  toggleLivePreview() {
    this.livePreview = !this.livePreview;
    this._sendWatch(this.livePreview);
    this.render();
  },

  async powerOn(id) {
    try {
      await api.computers.powerOn(id);
      helpers.showToast('Power cycle command sent to Tasmota plug.', 'success');
      await this.loadComputers(false);
    } catch (err) {
      helpers.showToast(err.message || 'Failed to turn on computer.', 'error');
    }
  },

  async openShutdownIdleModal() {
    if (this.canManage && !this.idleHttpControl) {
      try {
        const res = await api.computers.getIdleHttpControl();
        this.idleHttpControl = res.idleHttpControl || null;
      } catch (_) {}
    }

    const targets = this._getIdleComputers();
    const skippedOnline = this.computers.filter(pc =>
      pc.status === 'online'
      && (pc.protected || (pc.displayState !== 'idle' && pc.displayState !== 'login'))
    );
    const origin = window.location.origin;
    const token = this.idleHttpControl?.token || '';
    const httpEnabled = Boolean(this.idleHttpControl?.enabled);
    const triggerUrl = token ? `${origin}/api/computer/idle/off?token=${token}` : '';

    const listHtml = targets.length === 0
      ? `<div class="pc-idle-empty">No idle or signed-out computers to shut down right now.</div>`
      : `
        <p>A <strong>1-minute cancelable warning</strong> will pop up on each screen below so anyone using it can cancel:</p>
        <div class="pc-idle-list">
          ${targets.map(pc => {
            const stateLabel = pc.displayState === 'login'
              ? 'Not Logged In'
              : (this._fmtIdle(pc.idleSeconds) || 'Idle');
            return `
              <div class="pc-idle-item">
                <span class="pc-idle-item-name">${this._escape(pc.name)}</span>
                <span class="pc-idle-item-state">${this._escape(stateLabel)}</span>
              </div>`;
          }).join('')}
        </div>`;

    const skippedHtml = skippedOnline.length > 0
      ? `<p style="color:var(--text-muted);font-size:0.84rem;margin:0;">Skipping ${skippedOnline.length} online computer${skippedOnline.length === 1 ? '' : 's'} (Active, Locked, or Protected).</p>`
      : '';

    const apiBlock = this.canManage && token ? `
      <details class="pc-details" id="pc-idle-http-details">
        <summary>Remote HTTP API Trigger</summary>
        <label class="pc-check-row" style="margin-bottom:0.65rem;">
          <input type="checkbox" id="pc-idle-api-enabled" ${httpEnabled ? 'checked' : ''} />
          <span>
            <strong style="display:block;font-size:0.9rem;">Enable Token-Authenticated HTTP Trigger</strong>
            <span style="font-size:0.82rem;color:var(--text-muted);">Sends a 1-min warning to all unlocked Idle or Not Logged In computers. Supports GET or POST.</span>
          </span>
        </label>
        <div class="pc-api-row">
          <span class="pc-api-label">idle off</span>
          <input class="pc-api-url" id="pc-idle-api-url" readonly value="${this._escape(triggerUrl)}" />
          <button class="pc-btn pc-btn-secondary" type="button" id="pc-idle-api-copy" style="height:34px;padding:0 10px;font-size:0.8rem;">Copy</button>
        </div>
        <div style="margin-top:0.75rem;display:flex;justify-content:flex-end;">
          <button class="pc-btn pc-btn-secondary" type="button" style="height:36px;font-size:0.84rem;" id="pc-idle-regen-token">Regenerate Token</button>
        </div>
      </details>` : '';

    this._showModal(`
      <div class="pc-modal">
        <div class="pc-modal-head">
          <div class="pc-modal-title">Shut down idle computers?</div>
          <button class="pc-btn pc-btn-icon" onclick="computersView.closeModal()" aria-label="Close">✕</button>
        </div>
        <div class="pc-modal-body">
          ${listHtml}
          ${skippedHtml}
          ${apiBlock}
        </div>
        <div class="pc-modal-foot">
          <div class="pc-modal-foot-right">
            <button class="pc-btn pc-btn-secondary" onclick="computersView.closeModal()">Cancel</button>
            <button class="pc-btn pc-btn-warning" id="pc-idle-confirm-btn" ${targets.length === 0 ? 'disabled' : ''}>
              ${targets.length > 0 ? `Send 1-Min Warning (${targets.length})` : 'Send 1-Min Warning'}
            </button>
          </div>
        </div>
      </div>`);

    const confirmBtn = document.getElementById('pc-idle-confirm-btn');
    if (confirmBtn && targets.length > 0) {
      confirmBtn.onclick = async () => {
        confirmBtn.disabled = true;
        try {
          const res = await api.computers.shutdownIdle();
          this.closeModal();
          const n = res.triggeredCount || 0;
          if (n > 0) {
            helpers.showToast(`1-minute shutdown warning sent to ${n} idle computer${n === 1 ? '' : 's'}.`, 'warning');
          } else {
            helpers.showToast('No idle or signed-out computers matched.', 'info');
          }
          await this.loadComputers(false);
        } catch (err) {
          confirmBtn.disabled = false;
          helpers.showToast(err.message || 'Failed to shut down idle computers.', 'error');
        }
      };
    }

    const enabledToggle = document.getElementById('pc-idle-api-enabled');
    if (enabledToggle) {
      enabledToggle.onchange = async () => {
        const nextEnabled = enabledToggle.checked;
        enabledToggle.disabled = true;
        try {
          const res = await api.computers.updateIdleHttpControl({ enabled: nextEnabled });
          this.idleHttpControl = res.idleHttpControl;
          helpers.showToast(`Idle HTTP trigger ${nextEnabled ? 'enabled' : 'disabled'}.`, 'success');
        } catch (err) {
          enabledToggle.checked = !nextEnabled;
          helpers.showToast(err.message || 'Failed to update HTTP trigger setting.', 'error');
        } finally {
          enabledToggle.disabled = false;
        }
      };
    }

    const copyBtn = document.getElementById('pc-idle-api-copy');
    if (copyBtn) {
      copyBtn.onclick = () => {
        const urlInput = document.getElementById('pc-idle-api-url');
        if (urlInput && urlInput.value) this.copyText(urlInput.value);
      };
    }

    const regenBtn = document.getElementById('pc-idle-regen-token');
    if (regenBtn) {
      regenBtn.onclick = async () => {
        regenBtn.disabled = true;
        try {
          const res = await api.computers.regenerateIdleHttpToken();
          this.idleHttpControl = res.idleHttpControl;
          const urlInput = document.getElementById('pc-idle-api-url');
          if (urlInput && this.idleHttpControl?.token) {
            urlInput.value = `${origin}/api/computer/idle/off?token=${this.idleHttpControl.token}`;
          }
          helpers.showToast('Idle shutdown API token regenerated.', 'success');
        } catch (err) {
          helpers.showToast(err.message || 'Failed to regenerate token.', 'error');
        } finally {
          regenBtn.disabled = false;
        }
      };
    }
  },

  confirmShutdown(id) {
    const pc = this.computers.find(c => c.id === id);
    if (!pc) return;

    this._showModal(`
      <div class="pc-modal">
        <div class="pc-modal-head">
          <div class="pc-modal-title">Shut down ${this._escape(pc.name)}?</div>
          <button class="pc-btn pc-btn-icon" onclick="computersView.closeModal()" aria-label="Close">✕</button>
        </div>
        <div class="pc-modal-body">
          <p>A <strong>1-minute cancelable warning</strong> will pop up on the screen so anyone using it can cancel.</p>
          <p style="color:var(--text-muted);font-size:0.88rem;">Status: ${this._escape(this._getSubtitle(pc))}</p>
        </div>
        <div class="pc-modal-foot">
          <div class="pc-modal-foot-right">
            <button class="pc-btn pc-btn-secondary" onclick="computersView.closeModal()">Cancel</button>
            <button class="pc-btn pc-btn-warning" id="pc-sd-confirm-btn">Send 1-Min Warning</button>
          </div>
        </div>
      </div>`);

    const btn = document.getElementById('pc-sd-confirm-btn');
    if (btn) {
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          await api.computers.shutdown(id);
          this.closeModal();
          helpers.showToast(`1-minute shutdown warning sent to ${pc.name}.`, 'warning');
          await this.loadComputers(false);
        } catch (err) {
          btn.disabled = false;
          helpers.showToast(err.message || 'Failed to request shutdown.', 'error');
        }
      };
    }
  },

  async cancelShutdown(id) {
    try {
      await api.computers.cancel(id);
      helpers.showToast('Shutdown canceled.', 'success');
      await this.loadComputers(false);
    } catch (err) {
      helpers.showToast(err.message || 'Failed to cancel shutdown.', 'error');
    }
  },

  openPreviewModal(id) {
    const pc = this.computers.find(c => c.id === id);
    if (!pc) return;
    const [badgeClass, badgeLabel] = this._getBadgeInfo(pc);
    const screenBody = pc.preview && pc.preview.dataUrl && !['locked', 'login', 'offline', 'powering_off', 'starting'].includes(pc.displayState)
      ? `<img class="pc-preview-img" data-modal-preview-for="${this._escape(pc.id)}" src="${pc.preview.dataUrl}" alt="${this._escape(pc.name)}" />`
      : this._renderScreenHtml(pc);

    this._showModal(`
      <div class="pc-modal wide">
        <div class="pc-modal-head">
          <div class="pc-modal-title">${this._escape(pc.name)}</div>
          <button class="pc-btn pc-btn-icon" onclick="computersView.closeModal()" aria-label="Close">✕</button>
        </div>
        <div class="pc-modal-body">
          <div class="pc-screen" style="border-radius:10px;border:1px solid var(--border-muted);cursor:default;">
            ${screenBody}
            <span class="pc-corner-badge ${badgeClass}"><span class="pc-badge-dot"></span>${badgeLabel}</span>
          </div>
          <div style="color:var(--text-muted);font-size:0.95rem;">${this._escape(this._getSubtitle(pc))}</div>
        </div>
        <div class="pc-modal-foot">
          <div class="pc-modal-foot-right">
            <button class="pc-btn pc-btn-secondary" onclick="computersView.closeModal()">Close</button>
            ${pc.status === 'online' && !pc.protected
              ? `<button class="pc-btn pc-btn-shutdown" onclick="computersView.closeModal();computersView.confirmShutdown('${this._escape(pc.id)}')">Shut Down</button>`
              : ''}
            ${pc.status === 'offline'
              ? `<button class="pc-btn pc-btn-primary" onclick="computersView.closeModal();computersView.powerOn('${this._escape(pc.id)}')">Turn On</button>`
              : ''}
          </div>
        </div>
      </div>`);
  },

  async openManageModal(id) {
    const pc = id ? this.computers.find(c => c.id === id) : null;
    const isEdit = Boolean(pc);
    const origin = window.location.origin;
    const token = pc?.httpControl?.token || '';

    const apiBlock = isEdit ? `
      <details class="pc-details">
        <summary>Remote HTTP API Controls</summary>
        <label class="pc-check-row" style="margin-bottom:0.65rem;">
          <input type="checkbox" id="pc-mg-api-enabled" ${pc.httpControl?.enabled ? 'checked' : ''} />
          <span>
            <strong style="display:block;font-size:0.9rem;">Enable Token-Authenticated HTTP API</strong>
            <span style="font-size:0.82rem;color:var(--text-muted);">Obeys Protected mode and online/offline checks identically to the UI.</span>
          </span>
        </label>
        ${['status', 'on', 'off', 'cancel'].map(action => {
          const url = `${origin}/api/computer/${pc.id}/${action}?token=${token}`;
          return `
            <div class="pc-api-row">
              <span class="pc-api-label">${action}</span>
              <input class="pc-api-url" readonly value="${this._escape(url)}" />
              <button class="pc-btn pc-btn-secondary" type="button" style="height:34px;padding:0 10px;font-size:0.8rem;" onclick="computersView.copyText('${this._escape(url)}')">Copy</button>
            </div>`;
        }).join('')}
        <div style="margin-top:0.75rem;display:flex;justify-content:flex-end;">
          <button class="pc-btn pc-btn-secondary" type="button" style="height:36px;font-size:0.84rem;" id="pc-mg-regen-token">Regenerate Token</button>
        </div>
      </details>` : '';

    this._showModal(`
      <div class="pc-modal">
        <div class="pc-modal-head">
          <div class="pc-modal-title">${isEdit ? `Edit ${this._escape(pc.name)}` : 'Add Computer'}</div>
          <button class="pc-btn pc-btn-icon" onclick="computersView.closeModal()" aria-label="Close">✕</button>
        </div>
        <div class="pc-modal-body">
          <div class="pc-field">
            <label for="pc-mg-name">Name</label>
            <input type="text" id="pc-mg-name" value="${this._escape(pc ? pc.name : '')}" placeholder="e.g. Stream PC" />
          </div>
          <div class="pc-field">
            <label for="pc-mg-ip">Tasmota Plug IP</label>
            <input type="text" class="mono" id="pc-mg-ip" value="${this._escape(pc ? pc.tasmotaIp : '')}" placeholder="192.168.10.42" />
          </div>
          <label class="pc-check-row">
            <input type="checkbox" id="pc-mg-protected" ${pc && pc.protected ? 'checked' : ''} />
            <span>
              <strong style="display:block;font-size:0.92rem;">Protect from remote shutdown</strong>
              <span style="font-size:0.82rem;color:var(--text-muted);">Blocks Shut Down from both UI and HTTP API until disabled.</span>
            </span>
          </label>
          <div class="pc-field">
            <label>Agent Pairing Code ${isEdit && pc.paired ? '(paired — generate to re-pair)' : '(expires in 5 min)'}</label>
            <div class="pc-pair-box">
              <span class="pc-pair-code" id="pc-mg-pair-code">----</span>
              <button class="pc-btn pc-btn-secondary" type="button" style="height:40px;" id="pc-mg-pair-btn">New Code</button>
            </div>
          </div>
          ${apiBlock}
        </div>
        <div class="pc-modal-foot">
          ${isEdit ? `<button class="pc-btn pc-btn-danger" type="button" id="pc-mg-delete-btn">Delete</button>` : `<span></span>`}
          <div class="pc-modal-foot-right">
            <button class="pc-btn pc-btn-secondary" type="button" onclick="computersView.closeModal()">Cancel</button>
            <button class="pc-btn pc-btn-primary" type="button" id="pc-mg-save-btn">Save</button>
          </div>
        </div>
      </div>`);

    let activePairTargetId = id || null;

    const genCode = async () => {
      try {
        if (!activePairTargetId) {
          // Create computer first if user asks for a code before saving
          const name = document.getElementById('pc-mg-name').value.trim();
          if (!name) {
            helpers.showToast('Enter a computer name first.', 'warning');
            return;
          }
          const created = await api.computers.create({
            name,
            tasmotaIp: document.getElementById('pc-mg-ip').value.trim(),
            protected: document.getElementById('pc-mg-protected').checked
          });
          activePairTargetId = created.computer.id;
          await this.loadComputers(false);
        }
        const res = await api.computers.generatePairCode(activePairTargetId);
        const codeEl = document.getElementById('pc-mg-pair-code');
        if (codeEl) codeEl.textContent = res.code;
      } catch (err) {
        helpers.showToast(err.message || 'Failed to generate pairing code.', 'error');
      }
    };

    const pairBtn = document.getElementById('pc-mg-pair-btn');
    if (pairBtn) pairBtn.onclick = genCode;

    if (isEdit && !pc.paired) {
      genCode();
    }

    const regenBtn = document.getElementById('pc-mg-regen-token');
    if (regenBtn && isEdit) {
      regenBtn.onclick = async () => {
        try {
          await api.computers.regenerateToken(pc.id);
          await this.loadComputers(false);
          helpers.showToast('API token regenerated.', 'success');
          this.openManageModal(pc.id);
        } catch (err) {
          helpers.showToast(err.message || 'Failed to regenerate token.', 'error');
        }
      };
    }

    const delBtn = document.getElementById('pc-mg-delete-btn');
    if (delBtn && isEdit) {
      delBtn.onclick = async () => {
        if (!confirm(`Remove "${pc.name}"?`)) return;
        try {
          await api.computers.delete(pc.id);
          this.closeModal();
          helpers.showToast('Computer removed.', 'success');
          await this.loadComputers(false);
        } catch (err) {
          helpers.showToast(err.message || 'Failed to remove computer.', 'error');
        }
      };
    }

    const saveBtn = document.getElementById('pc-mg-save-btn');
    if (saveBtn) {
      saveBtn.onclick = async () => {
        const payload = {
          name: document.getElementById('pc-mg-name').value.trim(),
          tasmotaIp: document.getElementById('pc-mg-ip').value.trim(),
          protected: document.getElementById('pc-mg-protected').checked
        };
        const apiToggle = document.getElementById('pc-mg-api-enabled');
        if (apiToggle) {
          payload.httpControl = { enabled: apiToggle.checked };
        }
        if (!payload.name) {
          helpers.showToast('Computer name is required.', 'warning');
          return;
        }
        saveBtn.disabled = true;
        try {
          if (activePairTargetId) {
            await api.computers.update(activePairTargetId, payload);
          } else {
            await api.computers.create(payload);
          }
          this.closeModal();
          helpers.showToast('Computer saved.', 'success');
          await this.loadComputers(false);
        } catch (err) {
          saveBtn.disabled = false;
          helpers.showToast(err.message || 'Failed to save computer.', 'error');
        }
      };
    }
  },

  copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => {
        helpers.showToast('Copied URL to clipboard.', 'success');
      }).catch(() => {});
    }
  },

  _showModal(innerHtml) {
    this.closeModal();
    const el = document.createElement('div');
    el.className = 'pc-modal-backdrop';
    el.innerHTML = innerHtml;
    el.addEventListener('click', (e) => {
      if (e.target === el) this.closeModal();
    });
    document.body.appendChild(el);
    this._modalEl = el;
  },

  closeModal() {
    if (this._modalEl) {
      this._modalEl.remove();
      this._modalEl = null;
    }
  }
};

window.computersView = computersView;
