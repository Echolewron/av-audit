const express = require('express');
const computerService = require('../services/computerService');
const { authMiddleware } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { hasPermission } = require('../config/permissions');
const { PORT } = require('../config/config');

function getClientIp(req) {
  return req.ip || (req.connection && req.connection.remoteAddress) || '';
}

function getBaseUrl(req) {
  let protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  if (req.headers['cf-visitor']) {
    try {
      const cf = JSON.parse(req.headers['cf-visitor']);
      if (cf.scheme) protocol = cf.scheme;
    } catch (_) {}
  }
  const host = req.headers['x-forwarded-host'] || req.get('host') || `localhost:${PORT}`;
  return `${protocol}://${host}`;
}

function sendError(res, err, fallbackCode = 'COMPUTER_ERROR') {
  const status = err.status || 400;
  res.status(status).json({
    success: false,
    error: err.code || fallbackCode,
    message: err.message || 'Operation failed.'
  });
}

// =========================================================================
// Authenticated UI & Session API routes: /api/computers
// =========================================================================
const router = express.Router();

// --- Agent endpoints (authenticated via pair code or x-computer-id + x-agent-token) ---
function requireAgentAuth(req, res, next) {
  const computerId = req.headers['x-computer-id'] || (req.body && req.body.computerId);
  const agentToken = req.headers['x-agent-token'] || (req.body && req.body.agentToken);
  const pc = computerService.verifyAgent(computerId, agentToken);
  if (!pc) {
    return res.status(401).json({ success: false, error: 'INVALID_AGENT_CREDENTIALS', message: 'Invalid agent credentials.' });
  }
  req.agentComputer = pc;
  next();
}

router.post('/agent/pair', (req, res) => {
  try {
    const result = computerService.pairAgent({
      code: req.body?.code,
      hostname: req.body?.hostname
    }, getClientIp(req));
    res.json({ success: true, ...result });
  } catch (err) {
    sendError(res, err, 'PAIR_FAILED');
  }
});

router.post('/agent/heartbeat', (req, res) => {
  const computerId = req.headers['x-computer-id'] || (req.body && req.body.computerId);
  const agentToken = req.headers['x-agent-token'] || (req.body && req.body.agentToken);
  const pc = computerService.verifyAgent(computerId, agentToken);
  if (!pc) {
    const isSystem = req.body && req.body.sessionRole === 'system';
    if (computerService.checkPendingUninstall(computerId, agentToken, isSystem)) {
      return res.status(410).json({
        success: false,
        uninstall: true,
        error: 'COMPUTER_REMOVED',
        message: 'Computer was removed from AV Audit. Please uninstall agent.'
      });
    }
    return res.status(401).json({ success: false, error: 'INVALID_AGENT_CREDENTIALS', message: 'Invalid agent credentials.' });
  }
  try {
    const result = computerService.handleHeartbeat(pc, req.body || {});
    res.json({ success: true, ...result });
  } catch (err) {
    sendError(res, err, 'HEARTBEAT_FAILED');
  }
});

router.post('/agent/preview', requireAgentAuth, (req, res) => {
  try {
    const result = computerService.handlePreviewUpload(req.agentComputer, req.body?.dataUrl);
    res.json({ success: true, ...result });
  } catch (err) {
    sendError(res, err, 'PREVIEW_UPLOAD_FAILED');
  }
});

router.post('/agent/cancel-shutdown', requireAgentAuth, (req, res) => {
  try {
    const computer = computerService.handleAgentCancelShutdown(req.agentComputer, getClientIp(req));
    res.json({ success: true, computer });
  } catch (err) {
    sendError(res, err, 'CANCEL_FAILED');
  }
});

router.post('/agent/shutting-down', requireAgentAuth, (req, res) => {
  try {
    const result = computerService.handleAgentShuttingDown(req.agentComputer);
    res.json({ success: true, ...result });
  } catch (err) {
    sendError(res, err, 'SHUTTING_DOWN_FAILED');
  }
});

router.post('/agent/shutdown-error', requireAgentAuth, (req, res) => {
  try {
    const result = computerService.handleAgentShutdownError(
      req.agentComputer,
      req.body?.error || req.body?.message || '',
      getClientIp(req)
    );
    res.json({ success: true, ...result });
  } catch (err) {
    sendError(res, err, 'SHUTDOWN_ERROR_LOG_FAILED');
  }
});

router.post('/agent/uninstall', requireAgentAuth, (req, res) => {
  try {
    const result = computerService.handleAgentUninstall(req.agentComputer, getClientIp(req));
    res.json({ success: true, ...result });
  } catch (err) {
    sendError(res, err, 'UNINSTALL_NOTIFY_FAILED');
  }
});

// --- All remaining /api/computers routes require session login ---
router.use(authMiddleware);

router.get('/agent/download', requirePermission('computers', 'access_nav'), (req, res) => {
  try {
    const serverUrl = getBaseUrl(req);
    const zipBuffer = computerService.buildAgentZip(serverUrl);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="AVAudit-Windows-Agent.zip"');
    res.setHeader('Content-Length', zipBuffer.length);
    res.send(zipBuffer);
  } catch (err) {
    sendError(res, err, 'DOWNLOAD_FAILED');
  }
});

router.get('/pending-count', requirePermission('computers', 'access_nav'), (req, res) => {
  res.json({ success: true, pendingCount: computerService.getPendingShutdownCount() });
});

router.get('/', requirePermission('computers', 'access_nav'), (req, res) => {
  try {
    if (req.query.preview === '1') {
      computerService.markPreviewWatcher(`http:${req.user.id}`, true);
    }
    const canManage = req.user.isAdmin || hasPermission(req.user.permissions, 'computers', 'manage', req.user.isAdmin);
    const computers = computerService.list(canManage);
    res.json({
      success: true,
      computers,
      pendingCount: computers.filter(c => c.status === 'shutting_down').length,
      canManage,
      ...(canManage ? { idleHttpControl: computerService.getIdleHttpControl(true) } : {})
    });
  } catch (err) {
    sendError(res, err, 'FETCH_COMPUTERS_FAILED');
  }
});

router.get('/idle-http', requirePermission('computers', 'manage'), (req, res) => {
  try {
    res.json({ success: true, idleHttpControl: computerService.getIdleHttpControl(true) });
  } catch (err) {
    sendError(res, err, 'FETCH_IDLE_HTTP_FAILED');
  }
});

router.put('/idle-http', requirePermission('computers', 'manage'), (req, res) => {
  try {
    const idleHttpControl = computerService.updateIdleHttpControl(req.body || {}, req.user, getClientIp(req));
    res.json({ success: true, idleHttpControl });
  } catch (err) {
    sendError(res, err, 'UPDATE_IDLE_HTTP_FAILED');
  }
});

router.post('/idle-http/regenerate-token', requirePermission('computers', 'manage'), (req, res) => {
  try {
    const idleHttpControl = computerService.regenerateIdleHttpToken(req.user, getClientIp(req));
    res.json({ success: true, idleHttpControl });
  } catch (err) {
    sendError(res, err, 'REGEN_IDLE_TOKEN_FAILED');
  }
});

router.post('/off-idle', requirePermission('computers', 'access_nav'), (req, res) => {
  try {
    const result = computerService.requestShutdownIdle({
      actingUser: req.user,
      source: 'UI',
      ipAddress: getClientIp(req)
    });
    res.json({ success: true, ...result });
  } catch (err) {
    sendError(res, err, 'SHUTDOWN_IDLE_FAILED');
  }
});

router.post('/pair-code', requirePermission('computers', 'manage'), (req, res) => {
  try {
    const data = computerService.generatePairCode(req.body?.computerId || null, req.user.id);
    res.json({ success: true, ...data });
  } catch (err) {
    sendError(res, err, 'PAIR_CODE_FAILED');
  }
});

router.get('/:id', requirePermission('computers', 'access_nav'), (req, res) => {
  const canManage = req.user.isAdmin || hasPermission(req.user.permissions, 'computers', 'manage', req.user.isAdmin);
  const computer = computerService.getById(req.params.id, canManage);
  if (!computer) {
    return res.status(404).json({ success: false, error: 'COMPUTER_NOT_FOUND', message: 'Computer not found.' });
  }
  res.json({ success: true, computer });
});

router.post('/', requirePermission('computers', 'manage'), (req, res) => {
  try {
    const computer = computerService.create(req.body, req.user, getClientIp(req));
    res.status(201).json({ success: true, computer });
  } catch (err) {
    sendError(res, err, 'CREATE_COMPUTER_FAILED');
  }
});

router.put('/:id', requirePermission('computers', 'manage'), (req, res) => {
  try {
    const computer = computerService.update(req.params.id, req.body, req.user, getClientIp(req));
    res.json({ success: true, computer });
  } catch (err) {
    sendError(res, err, 'UPDATE_COMPUTER_FAILED');
  }
});

router.delete('/:id', requirePermission('computers', 'manage'), (req, res) => {
  try {
    computerService.delete(req.params.id, req.user, getClientIp(req));
    res.json({ success: true });
  } catch (err) {
    sendError(res, err, 'DELETE_COMPUTER_FAILED');
  }
});

router.post('/:id/pair-code', requirePermission('computers', 'manage'), (req, res) => {
  try {
    const data = computerService.generatePairCode(req.params.id, req.user.id);
    res.json({ success: true, ...data });
  } catch (err) {
    sendError(res, err, 'PAIR_CODE_FAILED');
  }
});

router.post('/:id/regenerate-token', requirePermission('computers', 'manage'), (req, res) => {
  try {
    const computer = computerService.regenerateToken(req.params.id, req.user, getClientIp(req));
    res.json({ success: true, computer });
  } catch (err) {
    sendError(res, err, 'REGEN_TOKEN_FAILED');
  }
});

router.post('/:id/on', requirePermission('computers', 'access_nav'), async (req, res) => {
  try {
    const computer = await computerService.powerOn(req.params.id, {
      actingUser: req.user,
      source: 'UI',
      ipAddress: getClientIp(req)
    });
    res.json({ success: true, computer });
  } catch (err) {
    sendError(res, err, 'POWER_ON_FAILED');
  }
});

router.post('/:id/off', requirePermission('computers', 'access_nav'), (req, res) => {
  try {
    const computer = computerService.requestShutdown(req.params.id, {
      actingUser: req.user,
      source: 'UI',
      ipAddress: getClientIp(req)
    });
    res.json({ success: true, computer });
  } catch (err) {
    sendError(res, err, 'SHUTDOWN_FAILED');
  }
});

router.post('/:id/cancel', requirePermission('computers', 'access_nav'), (req, res) => {
  try {
    const computer = computerService.cancelShutdown(req.params.id, {
      actingUser: req.user,
      source: 'UI',
      ipAddress: getClientIp(req)
    });
    res.json({ success: true, computer });
  } catch (err) {
    sendError(res, err, 'CANCEL_FAILED');
  }
});

// =========================================================================
// External Token-Authenticated HTTP API: /api/computer/:id/(status|on|off|cancel)
// Enforces the exact same protection & state guards as the UI!
// =========================================================================
const externalRouter = express.Router();

function extractExternalToken(req) {
  if (req.query?.token) return String(req.query.token);
  if (req.headers['x-computer-token']) return String(req.headers['x-computer-token']);
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return '';
}

function verifyExternal(req, res) {
  const check = computerService.verifyExternalToken(req.params.id, extractExternalToken(req));
  if (!check.ok) {
    res.status(check.status).json({ success: false, error: check.error, message: check.message });
    return null;
  }
  return check.computer;
}

function handleExternalIdleOff(req, res) {
  const check = computerService.verifyIdleExternalToken(extractExternalToken(req));
  if (!check.ok) {
    return res.status(check.status).json({ success: false, error: check.error, message: check.message });
  }
  try {
    const result = computerService.requestShutdownIdle({
      actingUser: null,
      source: 'HTTP_API',
      ipAddress: getClientIp(req)
    });
    res.json({ success: true, ...result });
  } catch (err) {
    sendError(res, err, 'SHUTDOWN_IDLE_FAILED');
  }
}

externalRouter.post('/idle/off', handleExternalIdleOff);
externalRouter.get('/idle/off', handleExternalIdleOff);

externalRouter.get('/:id/status', (req, res) => {
  const pc = verifyExternal(req, res);
  if (!pc) return;
  res.json({ success: true, computer: computerService.serialize(pc, false) });
});

async function handleExternalOn(req, res) {
  const pc = verifyExternal(req, res);
  if (!pc) return;
  try {
    const computer = await computerService.powerOn(pc.id, {
      actingUser: null,
      source: 'HTTP_API',
      ipAddress: getClientIp(req)
    });
    res.json({ success: true, computer });
  } catch (err) {
    sendError(res, err, 'POWER_ON_FAILED');
  }
}

function handleExternalOff(req, res) {
  const pc = verifyExternal(req, res);
  if (!pc) return;
  try {
    const computer = computerService.requestShutdown(pc.id, {
      actingUser: null,
      source: 'HTTP_API',
      ipAddress: getClientIp(req)
    });
    res.json({ success: true, computer });
  } catch (err) {
    sendError(res, err, 'SHUTDOWN_FAILED');
  }
}

function handleExternalCancel(req, res) {
  const pc = verifyExternal(req, res);
  if (!pc) return;
  try {
    const computer = computerService.cancelShutdown(pc.id, {
      actingUser: null,
      source: 'HTTP_API',
      ipAddress: getClientIp(req)
    });
    res.json({ success: true, computer });
  } catch (err) {
    sendError(res, err, 'CANCEL_FAILED');
  }
}

externalRouter.post('/:id/on', handleExternalOn);
externalRouter.get('/:id/on', handleExternalOn);
externalRouter.post('/:id/off', handleExternalOff);
externalRouter.get('/:id/off', handleExternalOff);
externalRouter.post('/:id/cancel', handleExternalCancel);
externalRouter.get('/:id/cancel', handleExternalCancel);

module.exports = {
  computerRoutes: router,
  computerExternalRoutes: externalRouter
};
