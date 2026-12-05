const express = require('express');

// Express 4 does not forward rejected async handlers to its error middleware.
function asyncRouter() {
  const router = express.Router();
  for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
    const register = router[method].bind(router);
    router[method] = (path, ...handlers) => register(path, ...handlers.map((handler) => {
      if (typeof handler !== 'function' || handler.constructor.name !== 'AsyncFunction') return handler;
      return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
    }));
  }
  return router;
}

module.exports = asyncRouter;
