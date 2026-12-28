const express = require('express');
const failsafeService = require('../services/failsafeService');
const { authMiddleware } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { hasPermission } = require('../config/permissions');

// Authenticated management & operator routes: /api/failsafes
const router = express.Router();
router.use(authMiddleware);

router.get('/', requirePermission('failsafes', 'access_nav'), (req, res) => {
  try {
    const canManage = req.user.isAdmin || hasPermission(req.user.permissions, 'failsafes', 'manage', req.user.isAdmin);
    const failsafes = failsafeService.list(canManage);
    res.json({
      success: true,
      failsafes,
      activeCount: failsafes.filter(f => f.runtime?.status === 'COUNTING').length,
      canManage
    });
  } catch (err) {
    res.status(500).json({ error: 'FETCH_FAILSAFES_FAILED', message: err.message });
  }
});

router.get('/active-count', requirePermission('failsafes', 'access_nav'), (req, res) => {
  try {
    res.json({ success: true, activeCount: failsafeService.getActiveCount() });
  } catch (err) {
    res.status(500).json({ error: 'FETCH_COUNT_FAILED', message: err.message });
  }
});

router.post('/test-condition', requirePermission('failsafes', 'manage'), async (req, res) => {
  try {
    const result = await failsafeService.evaluateCondition({
      enabled: true,
      source: req.body.source,
      target: req.body.target,
      expr: req.body.expr
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ error: 'TEST_CONDITION_FAILED', message: err.message });
  }
});

router.post('/', requirePermission('failsafes', 'manage'), (req, res) => {
  try {
    const ipAddress = req.ip || req.connection.remoteAddress;
    const failsafe = failsafeService.create(req.body, req.user, ipAddress);
    res.status(201).json({ success: true, failsafe });
  } catch (err) {
    res.status(400).json({ error: 'CREATE_FAILSAFE_FAILED', message: err.message });
  }
});

router.put('/:id', requirePermission('failsafes', 'manage'), (req, res) => {
  try {
    const ipAddress = req.ip || req.connection.remoteAddress;
    const failsafe = failsafeService.update(req.params.id, req.body, req.user, ipAddress);
    res.json({ success: true, failsafe });
  } catch (err) {
    res.status(400).json({ error: 'UPDATE_FAILSAFE_FAILED', message: err.message });
  }
});

router.patch('/:id/toggle', requirePermission('failsafes', 'manage'), (req, res) => {
  try {
    const ipAddress = req.ip || req.connection.remoteAddress;
    const failsafe = failsafeService.toggleEnabled(req.params.id, req.body?.enabled, req.user, ipAddress);
    res.json({ success: true, failsafe });
  } catch (err) {
    res.status(400).json({ error: 'TOGGLE_FAILSAFE_FAILED', message: err.message });
  }
});

router.post('/:id/regenerate-token', requirePermission('failsafes', 'manage'), (req, res) => {
  try {
    const ipAddress = req.ip || req.connection.remoteAddress;
    const failsafe = failsafeService.regenerateToken(req.params.id, req.user, ipAddress);
    res.json({ success: true, failsafe });
  } catch (err) {
    res.status(400).json({ error: 'REGEN_TOKEN_FAILED', message: err.message });
  }
});

router.delete('/:id', requirePermission('failsafes', 'manage'), (req, res) => {
  try {
    const ipAddress = req.ip || req.connection.remoteAddress;
    failsafeService.delete(req.params.id, req.user, ipAddress);
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: 'DELETE_FAILSAFE_FAILED', message: err.message });
  }
});

router.post('/:id/trigger', requirePermission('failsafes', 'manage'), async (req, res) => {
  try {
    const ipAddress = req.ip || req.connection.remoteAddress;
    const result = await failsafeService.trigger(req.params.id, {
      source: 'MANUAL',
      actingUser: req.user,
      ipAddress,
      bypassCondition: Boolean(req.body?.bypassCondition)
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ error: 'TRIGGER_FAILSAFE_FAILED', message: err.message });
  }
});

router.post('/:id/cancel', requirePermission('failsafes', 'access_nav'), async (req, res) => {
  try {
    const ipAddress = req.ip || req.connection.remoteAddress;
    const result = await failsafeService.cancel(req.params.id, {
      actingUser: req.user,
      ipAddress
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ error: 'CANCEL_FAILSAFE_FAILED', message: err.message });
  }
});

// External token-authenticated webhook routes: /api/failsafe/:id/trigger & /cancel
const webhookRouter = express.Router();

function extractToken(req) {
  if (req.query?.token) return String(req.query.token);
  if (req.headers['x-failsafe-token']) return String(req.headers['x-failsafe-token']);
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return '';
}

async function handleExternalTrigger(req, res) {
  try {
    const check = failsafeService.verifyExternalToken(req.params.id, extractToken(req));
    if (!check.ok) return res.status(check.status).json({ error: check.error, message: check.message });
    if (!check.failsafe.httpTrigger?.enabled) {
      return res.status(403).json({ error: 'HTTP_TRIGGER_DISABLED', message: 'HTTP trigger is disabled for this failsafe.' });
    }
    const ipAddress = req.ip || req.connection.remoteAddress;
    const result = await failsafeService.trigger(req.params.id, {
      source: 'HTTP',
      label: 'HTTP Trigger',
      ipAddress
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ error: 'TRIGGER_FAILED', message: err.message });
  }
}

async function handleExternalCancel(req, res) {
  try {
    const check = failsafeService.verifyExternalToken(req.params.id, extractToken(req));
    if (!check.ok) return res.status(check.status).json({ error: check.error, message: check.message });
    if (!check.failsafe.httpTrigger?.enabled || !check.failsafe.httpTrigger?.allowCancel) {
      return res.status(403).json({ error: 'HTTP_CANCEL_DISABLED', message: 'HTTP cancel is disabled for this failsafe.' });
    }
    const ipAddress = req.ip || req.connection.remoteAddress;
    const result = await failsafeService.cancel(req.params.id, {
      sourceLabel: 'HTTP Cancel',
      ipAddress
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ error: 'CANCEL_FAILED', message: err.message });
  }
}

webhookRouter.post('/:id/trigger', handleExternalTrigger);
webhookRouter.get('/:id/trigger', handleExternalTrigger);
webhookRouter.post('/:id/cancel', handleExternalCancel);
webhookRouter.get('/:id/cancel', handleExternalCancel);

module.exports = {
  failsafeRoutes: router,
  failsafeWebhookRoutes: webhookRouter
};
