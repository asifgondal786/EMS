// Vercel detects this root Express entrypoint. Vercel serves files under /public directly.
module.exports = require('./server/index').app;
