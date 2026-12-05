// Export an explicit root Express app so Vercel routes every path, including nested
// EMS API paths, through the shared server application.
const express = require('express');
const app = express();
app.use(require('./server/index').app);

module.exports = app;
