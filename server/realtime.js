// Socket.IO wrapper: rooms per department so live updates reach only the right people.
const { Server } = require('socket.io');
const { userFromToken, seesAllDepts } = require('./auth');
const { db } = require('./db');
const { loadDefs, fieldCanView } = require('./custom');

let io = null;
const online = new Map(); // userId -> number of open sockets

function init(httpServer) {
  const configuredOrigins = process.env.ALLOWED_ORIGINS;
  const origins = configuredOrigins && configuredOrigins.trim()
    ? configuredOrigins.split(',').map((origin) => origin.trim()).filter(Boolean)
    : null;
  if (origins && !origins.length) throw new Error('ALLOWED_ORIGINS must contain at least one origin.');
  io = new Server(httpServer, { cors: { origin: origins || true } });
  io.use(async (socket, next) => {
    try {
      const user = await userFromToken(socket.handshake.auth && socket.handshake.auth.token);
      if (!user || user.must_change_password) return next(new Error('unauthorized'));
      socket.data.user = user;
      next();
    } catch (error) { next(error); }
  });
  io.on('connection', async (socket) => {
    const u = socket.data.user;
    if (seesAllDepts(u)) (await db.prepare('SELECT id FROM departments').all()).forEach((d) => socket.join('dept:' + d.id));
    else if (u.department_id) socket.join('dept:' + u.department_id);
    socket.join('user:' + u.id);
    socket.join('org');
    online.set(u.id, (online.get(u.id) || 0) + 1);
    emitDept(u.department_id, 'presence', { user_id: u.id, online: true });
    socket.on('disconnect', () => {
      const n = (online.get(u.id) || 1) - 1;
      if (n <= 0) { online.delete(u.id); emitDept(u.department_id, 'presence', { user_id: u.id, online: false }); }
      else online.set(u.id, n);
    });
  });
  return io;
}

function close(httpServer) {
  const current = io;
  if (!current) return Promise.resolve();
  io = null;
  online.clear();

  const acceptingServer = httpServer || current.httpServer;
  const stopAccepting = acceptingServer && acceptingServer.listening
    ? new Promise((resolve, reject) => {
      acceptingServer.close((error) => {
        if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
        else resolve();
      });
    })
    : Promise.resolve();
  const closeSockets = new Promise((resolve, reject) => {
    current.close((error) => {
      if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
      else resolve();
    });
  });
  return Promise.all([stopAccepting, closeSockets]).then(() => undefined);
}

const emitDept = (deptId, event, payload) => { if (io && deptId) io.to('dept:' + deptId).emit(event, payload); };
const emitUser = (userId, event, payload) => { if (io && userId) io.to('user:' + userId).emit(event, payload); };
async function emitTaskUpdate(deptId, task) {
  if (!io || !deptId || !task) return;
  const sockets = await io.in('dept:' + deptId).fetchSockets();
  if (!sockets.length) return;
  const definitions = await loadDefs({ deptId, scope: 'task' });
  const custom = task.custom && typeof task.custom === 'object' ? task.custom : {};
  for (const socket of sockets) {
    const visible = Object.fromEntries(Object.entries(custom).filter(([key]) => {
      const field = definitions.find((definition) => definition.key === key);
      return !field || fieldCanView(socket.data.user, field);
    }));
    socket.emit('task:update', { ...task, custom: visible });
  }
}
const emitOrg = (event, payload) => { if (io) io.to('org').emit(event, payload); };
const isOnline = (userId) => online.has(userId);
const disconnectUser = (userId) => { if (io) io.in('user:' + userId).disconnectSockets(true); };

module.exports = { init, close, emitDept, emitUser, emitTaskUpdate, emitOrg, isOnline, disconnectUser };
