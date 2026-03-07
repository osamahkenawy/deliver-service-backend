import { Server } from 'socket.io';

let io = null;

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

  io.on('connection', (socket) => {
    console.log(`[Socket.io] Client connected: ${socket.id}`);

    // Admin dashboard joins a tenant room to receive driver locations
    socket.on('join-tenant', (tenantId) => {
      socket.join(`tenant:${tenantId}`);
      console.log(`[Socket.io] Socket ${socket.id} joined tenant:${tenantId}`);
    });

    // User joins their personal room for in-app notifications
    socket.on('join-user', (userId) => {
      socket.join(`user:${userId}`);
      console.log(`[Socket.io] Socket ${socket.id} joined user:${userId}`);
    });

    // Customer joins a tracking room to watch live driver location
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

export function getIO() {
  if (!io) throw new Error('Socket.io not initialized. Call initSocket first.');
  return io;
}
