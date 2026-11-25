import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { query } from '../lib/database.js';
import { driverBlockedSql, driverDeactivatedBody, isBlocked } from '../lib/driver-access.js';
import { checkSession, sessionEndedBody } from '../lib/auth-sessions.js';

/**
 * Generate JWT token with tenant context
 */
export function generateToken(user) {
  return jwt.sign(
    { 
      id: user.id, 
      username: user.username, 
      role: user.role,
      tenant_id: user.tenant_id,
      permissions: user.permissions
    },
    config.jwt.secret,
    { expiresIn: config.jwt.expiresIn }
  );
}

/**
 * Verify JWT token
 */
export function verifyToken(token) {
  try {
    const decoded = jwt.verify(token, config.jwt.secret);
    // A super admin token (type super_admin, or its sign in challenge) is never a company login: its id is a
    // super_admins id, and the company routes would load the users row with that number (Nov 23 2026, limited
    // super admins). Company, merchant and driver tokens carry no type.
    if (decoded && decoded.type) return null;
    return decoded;
  } catch {
    return null;
  }
}

/**
 * Authentication middleware
 * Validates JWT and loads full user data
 */
export async function authMiddleware(req, res, next) {
  try {
    const token = req.cookies?.auth_token || req.headers.authorization?.split(' ')[1];
    
    if (!token) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    
    const decoded = verifyToken(token);
    if (!decoded) {
      return res.status(401).json({ success: false, message: 'Invalid token' });
    }
    // A sign in session (lib/auth-sessions.js, Nov 18 2026): ended by logout, a new password, or time without use
    if (decoded.sid) {
      const s = await checkSession(decoded, req);
      if (!s.ok) return res.status(401).json(sessionEndedBody(s.reason));
      req.sessionId = String(decoded.sid);
    }
    
    // Load fresh user data from database
    const [user] = await query(
      `SELECT u.id, u.tenant_id, u.username, u.email, u.full_name, u.role, u.role_id, u.is_active, u.is_owner,
              ${driverBlockedSql('u')} AS driver_blocked
         FROM users u WHERE u.id = ?`,
      [decoded.id]
    );

    // A driver the company deactivated: 401 so the driver app (1.6.4) signs out, with a code and
    // message saying why (lib/driver-access.js). Covers the app, the web driver pages and old tokens.
    if (user && isBlocked(user.driver_blocked)) {
      return res.status(401).json(driverDeactivatedBody());
    }
    if (user) delete user.driver_blocked;

    if (!user || !user.is_active) {
      return res.status(401).json({ success: false, message: 'User not found or inactive' });
    }
    
    // Parse permissions if it's a string
    if (typeof user.permissions === 'string') {
      try {
        user.permissions = JSON.parse(user.permissions);
      } catch {
        user.permissions = {};
      }
    }

    // Load role modules for dynamic permission checking
    if (user.role_id) {
      const [roleRow] = await query('SELECT slug, modules FROM roles WHERE id = ?', [user.role_id]);
      if (roleRow) {
        user.role_modules = Array.isArray(roleRow.modules) ? roleRow.modules
          : typeof roleRow.modules === 'string' ? (() => { try { return JSON.parse(roleRow.modules); } catch { return []; } })()
          : [];
      }
    }
    
    req.user = user;
    req.tenantId = user.tenant_id; // Set tenant ID from user
    
    next();
  } catch (error) {
    console.error('Auth middleware error:', error);
    return res.status(500).json({ success: false, message: 'Authentication error' });
  }
}

/**
 * Admin only middleware
 * Allows admin and super_admin roles
 */
export function adminOnly(req, res, next) {
  if (!req.user || !['admin', 'super_admin'].includes(req.user.role)) {
    return res.status(403).json({ success: false, message: 'Admin access required' });
  }
  next();
}

/**
 * Super admin only middleware
 * Only allows super_admin role
 */
export function superAdminOnly(req, res, next) {
  if (!req.user || req.user.role !== 'super_admin') {
    return res.status(403).json({ success: false, message: 'Super admin access required' });
  }
  next();
}

/**
 * Platform owner only middleware
 * Only allows platform owners (Traseallo staff)
 */
export function platformOwnerOnly(req, res, next) {
  if (!req.user?.permissions?.platform_owner) {
    return res.status(403).json({ success: false, message: 'Platform owner access required' });
  }
  next();
}

/**
 * Tenant owner only middleware
 * Only allows the owner of the current tenant
 */
export function tenantOwnerOnly(req, res, next) {
  if (!req.user?.is_owner && !req.user?.permissions?.platform_owner) {
    return res.status(403).json({ success: false, message: 'Tenant owner access required' });
  }
  next();
}

/**
 * Check specific permission
 */
export function hasPermission(permission) {
  return (req, res, next) => {
    const perms = req.user?.permissions || {};
    
    // Platform owners and super admins have all permissions
    if (perms.all || perms.super_admin || perms.platform_owner) {
      return next();
    }
    
    // Check specific permission
    if (!perms[permission]) {
      return res.status(403).json({ success: false, message: `Permission '${permission}' required` });
    }
    
    next();
  };
}

/**
 * Role-based access control
 * @param {string[]} allowedRoles - Array of allowed roles
 */
export function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }
    
    // Platform owners can access everything
    if (req.user.permissions?.platform_owner) {
      return next();
    }
    
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ 
        success: false, 
        message: `Access denied. Required roles: ${allowedRoles.join(', ')}` 
      });
    }
    
    next();
  };
}
