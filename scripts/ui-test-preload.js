'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const envFile = path.resolve(__dirname, '..', '.env');
const readFileSync = fs.readFileSync;
fs.readFileSync = function (file, ...args) {
  if (typeof file === 'string' && path.resolve(file) === envFile) {
    const error = new Error('The UI test server does not read .env.');
    error.code = 'ENOENT';
    throw error;
  }
  return readFileSync.call(this, file, ...args);
};

const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) {
  if (typeof args[0] === 'number' && (args.length === 1 || typeof args[1] === 'function')) {
    args.splice(1, 0, '127.0.0.1');
  }
  return listen.apply(this, args);
};
