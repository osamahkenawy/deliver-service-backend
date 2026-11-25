import { Server } from 'socket.io';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { query } from './database.js';
import { DRIVER_DEACTIVATED, driverDeactivatedBody, driverBlockedSql, isBlocked } from './driver-access.js';

let io = null;

// The login token a socket brought: auth.token ("Bearer <jwt>" or the bare jwt) or an Authorization header
function handshakeToken(socket) {
  const raw = socket.handshake?.auth?.token || socket.handshake?.headers?.authorization || '';
  return String(raw).replace(/^Bearer\s+/i, '').trim();
}

/* A socket that brings a token (the driver app and the dashboard send auth.token) is refused when that
   login is switched off or is a deactivated driver. Sockets without a token (tracking pages) and tokens
   that don't verify still connect: they just can't join a company or user room (joinIfAllowed). A
   database error lets the socket through, because every join checks the login again and refuses on error. */
async function refuseSwitchedOffLogin(socket, next) {
  const token = handshakeToken(socket);
  if (!token) return next();
  let decoded = null;
  try { decoded = jwt.verify(token, config.jwt.secret); } catch { return next(); }
  if (!decoded?.id) return next();
  try {
    // A sign in session that has ended (logout, a new password, time without use; lib/auth-sessions.js) gets no socket
    if (decoded.sid) {
      const [s] = await query('SELECT revoked_at FROM auth_sessions WHERE id = ? AND user_id = ?', [String(decoded.sid), decoded.id]).catch(() => [{}]);
      if (!s || s.revoked_at) {
        const err = new Error('SESSION_EXPIRED');
        err.data = { success: false, code: 'SESSION_EXPIRED', message: 'Your session has ended. Please sign in again.' };
        return next(err);
      }
    }
    const [user] = await query(
      `SELECT u.is_active, ${driverBlockedSql('u')} AS driver_blocked FROM users u WHERE u.id = ?`,
      [decoded.id]
    );
    if (!user || !user.is_active || isBlocked(user.driver_blocked)) {
      const err = new Error(user && !isBlocked(user.driver_blocked) ? 'ACCOUNT_INACTIVE' : DRIVER_DEACTIVATED);
      err.data = user && !isBlocked(user.driver_blocked)
        ? { success: false, code: 'ACCOUNT_INACTIVE', message: 'Account is inactive' }
        : driverDeactivatedBody();
      return next(err);
    }
  } catch (err) {
    console.error('[Socket.io] login check failed:', err.message);
  }
  return next();
}

/* Who may join which room. The rooms carry:
     tenant:<id>    a company's live driver locations and order events (dashboard live map, driver app)
     user:<id>      one login's notifications
     track:<token>  one parcel's driver position, for its public tracking page (the token is the secret)
   tenant and user rooms need the socket's handshake token, checked against the database at each join. */

// The socket's login as the database has it now, or null: no token, a token that doesn't verify or has
// expired, a super admin token (its id is a super_admins id, not a users id), a login switched off, or
// a deactivated driver
async function socketLogin(socket) {
  const token = handshakeToken(socket);
  if (!token) return null;
  let decoded = null;
  try { decoded = jwt.verify(token, config.jwt.secret); } catch { return null; }
  if (!decoded?.id || decoded.type) return null;
  const [user] = await query(
    `SELECT u.id, u.tenant_id, u.role, u.is_active, ${driverBlockedSql('u')} AS driver_blocked FROM users u WHERE u.id = ?`,
    [decoded.id]
  );
  if (!user || !user.is_active || isBlocked(user.driver_blocked)) return null;
  return user;
}

// A company's room: its staff and its active drivers (app 1.6.4 listens there for order events).
// Merchant logins (role client) are kept out: the room carries every merchant's orders, and the
// merchant portal doesn't use sockets.
const mayJoinTenant = (login, tenantId) => Number(login.tenant_id) === tenantId && login.role !== 'client';
// A login's own notifications: that login only
const mayJoinUser = (login, userId) => Number(login.id) === userId;

// The id a client sent (the app and the dashboard send numbers or numeric strings), or null
const roomNumber = (value) => {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

// Joins `${kind}:<id>` when the socket's login may; otherwise the socket stays connected outside the
// room. Answers on the ack when the client sends one (released clients don't).
async function joinIfAllowed(socket, kind, value, allowed, ack) {
  const id = roomNumber(value);
  let ok = false;
  if (id) {
    try {
      const login = await socketLogin(socket);
      ok = !!login && allowed(login, id);
    } catch (err) {
      console.error(`[Socket.io] ${kind} room check failed:`, err.message);
    }
  }
  if (!socket.connected) return; // it left while the check ran
  if (ok) socket.join(`${kind}:${id}`);
  console.log(`[Socket.io] Socket ${socket.id} ${ok ? 'joined' : 'refused'} ${kind}:${id ?? String(value).slice(0, 40).replace(/[^\w.:-]/g, '?')}`);
  if (typeof ack === 'function') ack(ok ? { ok: true } : { ok: false, code: 'ROOM_FORBIDDEN' });
}

export function initSocket(httpServer) {
  io = new Server(httpServer, {
    cors: {
      origin: function (origin, callback) {
        const allowed = [
          /^http:\/\/localhost:\d+$/,
          /^http:\/\/127\.0\.0\.1:\d+$/,
          /^https?:\/\/.*\.traseallo\.com$/,
          /^https?:\/\/traseallo\.com$/,
        ];
        if (!origin || allowed.some(p => p.test(origin))) callback(null, true);
        else callback(null, true); // Allow all in dev
      },
      methods: ['GET', 'POST'],
      credentials: true,
    },
  });

  io.use(refuseSwitchedOffLogin);

  io.on('connection', (socket) => {
    console.log(`[Socket.io] Client connected: ${socket.id}`);

    // Dashboard live map and driver app: the company's room (driver locations, order events)
    socket.on('join-tenant', (tenantId, ack) => joinIfAllowed(socket, 'tenant', tenantId, mayJoinTenant, ack));

    // Dashboard bell and driver app: the login's own notifications
    socket.on('join-user', (userId, ack) => joinIfAllowed(socket, 'user', userId, mayJoinUser, ack));

    // Customer joins a tracking room to watch live driver location (public)
    socket.on('join-tracking', (trackingToken) => {
      socket.join(`track:${trackingToken}`);
      console.log(`[Socket.io] Socket ${socket.id} joined track:${trackingToken}`);
    });

    socket.on('disconnect', () => {
      console.log(`[Socket.io] Client disconnected: ${socket.id}`);
    });
  });

  return io;
}

/** Tell a login's open sockets it was switched off, then disconnect them (the app must not reconnect on its own) */
export function disconnectUserSockets(userId, payload = driverDeactivatedBody()) {
  if (!io || !userId) return;
  try {
    io.to(`user:${userId}`).emit('account:deactivated', payload);
    io.in(`user:${userId}`).disconnectSockets();
  } catch (err) {
    console.error('[Socket.io] disconnect failed:', err.message);
  }
}

export function getIO() {
  if (!io) throw new Error('Socket.io not initialized. Call initSocket first.');
  return io;
}
