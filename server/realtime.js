// Socket.IO wrapper: rooms per department so live updates reach only the right people.
const { Server } = require('socket.io');
const { userFromToken, seesAllDepts } = require('./auth');
const { db } = require('./db');

let io = null;
const online = new Map(); // userId -> number of open sockets

function init(httpServer) {
  io = new Server(httpServer, { cors: { origin: true } });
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

const emitDept = (deptId, event, payload) => { if (io && deptId) io.to('dept:' + deptId).emit(event, payload); };
const emitOrg = (event, payload) => { if (io) io.to('org').emit(event, payload); };
const isOnline = (userId) => online.has(userId);
const disconnectUser = (userId) => { if (io) io.in('user:' + userId).disconnectSockets(true); };

module.exports = { init, emitDept, emitOrg, isOnline, disconnectUser };
