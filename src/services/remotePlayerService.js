const crypto = require('crypto');
const { db } = require('../db/database');
const { v4: uuidv4 } = require('uuid');
const { hasPermission } = require('../config/permissions');

class RemotePlayerService {
  constructor() {
    this.activePairCodes = new Map(); // code -> { code, expiresAt, createdBy, createdAt }
    this.connectedSockets = new Map(); // playerId -> socket
    this.latestTelemetry = new Map(); // playerId -> telemetry payload
    this.io = null;

    // Auto-clean expired pair codes every 30 seconds
    const cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [code, entry] of this.activePairCodes.entries()) {
        if (entry.expiresAt < now) {
          this.activePairCodes.delete(code);
        }
      }
    }, 30000);
    if (typeof cleanupTimer.unref === 'function') {
      cleanupTimer.unref();
    }
  }

  setIo(io) {
    this.io = io;
  }

  emitToViewers(event, payload) {
    if (!this.io || !this.io.sockets || !this.io.sockets.sockets) return;
    for (const sock of this.io.sockets.sockets.values()) {
      if (!sock.user) continue;
      if (hasPermission(sock.user.permissions, 'remote_player', 'access_nav', sock.user.isAdmin)) {
        sock.emit(event, payload);
      }
    }
  }

  sanitizePlayer(player) {
    if (!player) return null;
    const isOnline = this.connectedSockets.has(player.id);
    const telemetry = this.latestTelemetry.get(player.id) || null;
    return {
      id: player.id,
      name: player.name,
      device_name: player.device_name,
      created_at: player.created_at,
      updated_at: player.updated_at,
      last_seen_at: player.last_seen_at,
      is_online: isOnline,
      telemetry
    };
  }

  generatePairCode(userId = null) {
    // Generate cryptographically random 4-digit numeric code
    let code = '';
    for (let attempts = 0; attempts < 20; attempts++) {
      code = crypto.randomInt(1000, 10000).toString();
      if (!this.activePairCodes.has(code)) break;
    }

    const expiresAt = Date.now() + (5 * 60 * 1000); // 5 minutes
    const entry = {
      code,
      expiresAt,
      createdBy: userId,
      createdAt: new Date().toISOString()
    };
    this.activePairCodes.set(code, entry);

    return {
      code,
      expiresAt,
      expiresInSeconds: 300
    };
  }

  verifyAndConsumePairCode(code) {
    if (!code) return false;
    const clean = String(code).trim();
    const entry = this.activePairCodes.get(clean);
    if (!entry) return false;

    if (entry.expiresAt < Date.now()) {
      this.activePairCodes.delete(clean);
      return false;
    }

    this.activePairCodes.delete(clean);
    return true;
  }

  getPlayers() {
    const list = db.remotePlayers.findAll();
    return list.map(player => this.sanitizePlayer(player));
  }

  getPlayerById(id) {
    const player = db.remotePlayers.findById(id);
    if (!player) return null;
    return this.sanitizePlayer(player);
  }

  updatePlayer(id, updates = {}, actingUser = null, ipAddress = '') {
    const existing = db.remotePlayers.findById(id);
    if (!existing) {
      const err = new Error('Remote player not found');
      err.code = 'PLAYER_NOT_FOUND';
      throw err;
    }

    const nextName = typeof updates.name === 'string' && updates.name.trim()
      ? updates.name.trim()
      : existing.name;

    const updated = db.remotePlayers.update(id, { name: nextName });

    if (actingUser) {
      db.audit.log({
        userId: actingUser.id,
        username: actingUser.username,
        actionType: 'SETTINGS',
        actionName: 'REMOTE_PLAYER_UPDATED',
        details: { playerId: id, changes: { name: nextName } },
        ipAddress
      });
    }

    this.emitToViewers('remote_player:list_updated', { players: this.getPlayers() });

    return this.sanitizePlayer(updated);
  }

  deletePlayer(id, actingUser = null, ipAddress = '') {
    const existing = db.remotePlayers.findById(id);
    if (!existing) {
      const err = new Error('Remote player not found');
      err.code = 'PLAYER_NOT_FOUND';
      throw err;
    }

    const socket = this.connectedSockets.get(id);
    if (socket) {
      socket.playerId = null;
      this.connectedSockets.delete(id);
      this.latestTelemetry.delete(id);
      try {
        socket.emit('player:unpaired', { message: 'Player was unlinked by administrator.' });
        socket.disconnect(true);
      } catch (_) {}
    } else {
      this.latestTelemetry.delete(id);
    }

    db.remotePlayers.delete(id);

    if (actingUser) {
      db.audit.log({
        userId: actingUser.id,
        username: actingUser.username,
        actionType: 'SETTINGS',
        actionName: 'REMOTE_PLAYER_DELETED',
        details: { playerId: id, name: existing.name },
        ipAddress
      });
    }

    this.emitToViewers('remote_player:list_updated', { players: this.getPlayers() });

    return { success: true };
  }

  attachPlayerSocket(playerId, socket) {
    const existingSocket = this.connectedSockets.get(playerId);
    if (existingSocket && existingSocket !== socket) {
      existingSocket.playerId = null;
      try {
        existingSocket.disconnect(true);
      } catch (_) {}
    }
    socket.playerId = playerId;
    this.connectedSockets.set(playerId, socket);
  }

  handlePlayerRegister(socket, payload = {}) {
    if (!payload || typeof payload !== 'object') {
      return { success: false, error: 'INVALID_PAYLOAD' };
    }

    const { playerId, deviceName, name, pairingCode, token } = payload;
    if (!playerId || typeof playerId !== 'string') {
      return { success: false, error: 'PLAYER_ID_REQUIRED' };
    }

    const now = new Date().toISOString();
    let player = db.remotePlayers.findById(playerId);

    if (pairingCode) {
      // Pairing flow with 4-digit code
      const valid = this.verifyAndConsumePairCode(pairingCode);
      if (!valid) {
        return { success: false, error: 'INVALID_OR_EXPIRED_CODE' };
      }

      const newToken = uuidv4();
      const safeName = typeof name === 'string' && name.trim() ? name.trim() : null;
      const safeDevice = typeof deviceName === 'string' && deviceName.trim() ? deviceName.trim() : 'Windows PC';

      player = db.remotePlayers.create({
        id: playerId,
        name: safeName || safeDevice || 'NS Player',
        device_name: safeDevice,
        token: newToken
      });

      this.latestTelemetry.delete(playerId);
      this.attachPlayerSocket(playerId, socket);
      db.remotePlayers.update(playerId, { last_seen_at: now });

      const sanitized = this.getPlayerById(playerId);
      this.emitToViewers('remote_player:paired', { player: sanitized });
      this.emitToViewers('remote_player:status_changed', { playerId, isOnline: true, player: sanitized });
      this.emitToViewers('remote_player:list_updated', { players: this.getPlayers() });

      return {
        success: true,
        paired: true,
        token: newToken,
        playerId,
        name: player.name
      };
    }

    // Existing player connection with token
    if (token) {
      if (!player || player.token !== token) {
        return { success: false, error: 'INVALID_CREDENTIALS' };
      }

      this.attachPlayerSocket(playerId, socket);
      db.remotePlayers.update(playerId, { last_seen_at: now });

      const sanitized = this.getPlayerById(playerId);
      this.emitToViewers('remote_player:status_changed', { playerId, isOnline: true, player: sanitized });
      this.emitToViewers('remote_player:list_updated', { players: this.getPlayers() });

      return {
        success: true,
        paired: false,
        playerId,
        name: player.name
      };
    }

    return { success: false, error: 'AUTH_REQUIRED' };
  }

  handlePlayerTelemetry(playerId, telemetry, socket = null) {
    if (!playerId || !telemetry || typeof telemetry !== 'object' || Array.isArray(telemetry)) {
      return;
    }

    if (socket && this.connectedSockets.get(playerId) !== socket) {
      return;
    }

    const existing = this.latestTelemetry.get(playerId) || {};
    const merged = { ...existing, ...telemetry };
    this.latestTelemetry.set(playerId, merged);

    this.emitToViewers('remote_player:telemetry', {
      playerId,
      telemetry,
      timestamp: Date.now()
    });
  }

  handlePlayerDisconnect(socket) {
    const playerId = socket && socket.playerId;
    if (playerId && this.connectedSockets.get(playerId) === socket) {
      this.connectedSockets.delete(playerId);
      const lastSeenAt = new Date().toISOString();
      db.remotePlayers.update(playerId, { last_seen_at: lastSeenAt });

      this.emitToViewers('remote_player:status_changed', {
        playerId,
        isOnline: false,
        last_seen_at: lastSeenAt
      });
      this.emitToViewers('remote_player:list_updated', { players: this.getPlayers() });
    }
  }

  sendCommand(playerId, command, params = {}) {
    if (!playerId || typeof playerId !== 'string') {
      const err = new Error('Player ID is required');
      err.code = 'PLAYER_ID_REQUIRED';
      throw err;
    }
    if (!command || typeof command !== 'string') {
      const err = new Error('Playback command is required');
      err.code = 'COMMAND_REQUIRED';
      throw err;
    }

    const existing = db.remotePlayers.findById(playerId);
    if (!existing) {
      const err = new Error('Remote player not found');
      err.code = 'PLAYER_NOT_FOUND';
      throw err;
    }

    const socket = this.connectedSockets.get(playerId);
    if (!socket) {
      const err = new Error('Player is offline or not connected');
      err.code = 'PLAYER_OFFLINE';
      throw err;
    }

    const safeParams = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
    socket.emit('player:execute', { command, params: safeParams });
    return { success: true, command, params: safeParams };
  }
}

module.exports = new RemotePlayerService();
