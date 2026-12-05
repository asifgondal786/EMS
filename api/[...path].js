// Route every EMS API request through the shared Express application on Vercel.
module.exports = require('../server/index').app;
