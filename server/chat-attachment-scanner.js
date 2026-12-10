'use strict';

const fs = require('node:fs');
const net = require('node:net');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

let scannerOverride;

function scannerConfig() {
  const host = String(process.env.CHAT_ATTACHMENT_SCANNER_HOST || '').trim();
  const port = Number(process.env.CHAT_ATTACHMENT_SCANNER_PORT || 3310);
  const timeoutMs = Number(process.env.CHAT_ATTACHMENT_SCANNER_TIMEOUT_MS || 15000);
  if (!host) throw new Error('Malware scanner is not configured');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Malware scanner port is invalid');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000) throw new Error('Malware scanner timeout is invalid');
  return { host, port, timeoutMs };
}

async function scanWithClamAv(filePath) {
  const { host, port, timeoutMs } = scannerConfig();
  const socket = net.createConnection({ host, port });
  let response = '';
  let settled = false;
  let timer;

  return new Promise((resolve, reject) => {
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(result);
    };

    timer = setTimeout(() => finish(new Error('Malware scanner timed out')), timeoutMs);
    socket.setTimeout(timeoutMs, () => finish(new Error('Malware scanner timed out')));
    socket.on('error', (error) => finish(new Error(`Malware scanner is unavailable: ${error.message}`)));
    socket.on('data', (chunk) => {
      response += chunk.toString('utf8');
      if (response.length > 4096) return finish(new Error('Malware scanner returned an invalid response'));
      if (!response.includes('\0')) return;
      if (/\bFOUND\b/.test(response)) return finish(null, { status: 'infected' });
      if (/\bOK\b/.test(response)) return finish(null, { status: 'clean' });
      finish(new Error('Malware scanner returned an error'));
    });
    socket.once('connect', async () => {
      try {
        socket.write('zINSTREAM\0');
        async function* framedChunks() {
          for await (const chunk of fs.createReadStream(filePath)) {
            const length = Buffer.alloc(4);
            length.writeUInt32BE(chunk.length);
            yield Buffer.concat([length, chunk]);
          }
          yield Buffer.alloc(4);
        }
        await pipeline(Readable.from(framedChunks()), socket);
      } catch (error) {
        finish(new Error(`Malware scanner is unavailable: ${error.message}`));
      }
    });
  });
}

async function scanFile(filePath) {
  if (scannerOverride) return scannerOverride(filePath);
  return scanWithClamAv(filePath);
}

async function isAvailable() {
  let config;
  try {
    config = scannerConfig();
  } catch {
    return false;
  }

  const socket = net.createConnection({ host: config.host, port: config.port });
  return new Promise((resolve) => {
    let response = '';
    let settled = false;
    const finish = (available) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(available);
    };
    const timer = setTimeout(() => finish(false), Math.min(config.timeoutMs, 1200));
    socket.once('connect', () => socket.write('zPING\0'));
    socket.on('data', (chunk) => {
      response += chunk.toString('utf8');
      if (response.length > 64) return finish(false);
      if (response.includes('\0')) finish(response.split('\0', 1)[0].trim() === 'PONG');
    });
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

function setScannerForTests(scanner) {
  scannerOverride = scanner;
}

module.exports = { isAvailable, scanFile, setScannerForTests };
