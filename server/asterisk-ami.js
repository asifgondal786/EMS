'use strict';

const crypto = require('node:crypto');
const net = require('node:net');

const MAX_CHANNELS = 200;

class AmiError extends Error {
  constructor(code) {
    super(code === 'invalid_config' ? 'Asterisk AMI configuration is invalid' : 'Asterisk AMI is unavailable');
    this.name = 'AmiError';
    this.code = code;
  }
}

function readConfig(env = process.env) {
  const host = String(env.ASTERISK_AMI_HOST || '').trim();
  const portValue = String(env.ASTERISK_AMI_PORT || '').trim();
  const username = String(env.ASTERISK_AMI_USERNAME || '');
  const secret = String(env.ASTERISK_AMI_SECRET || '');
  const timeoutValue = String(env.ASTERISK_AMI_TIMEOUT_MS || '5000').trim();
  if (!host && !portValue && !username && !secret) return null;

  const port = Number(portValue);
  const timeoutMs = Number(timeoutValue);
  const validHost = net.isIP(host) !== 0 || (host.length <= 253 && host.split('.').every((label) =>
    label.length > 0 && label.length <= 63 && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label)));
  if (!validHost || /[\x00-\x1f\x7f]/.test(username) || !username || /[\x00-\x1f\x7f]/.test(secret) || !secret
    || !Number.isInteger(port) || port < 1 || port > 65535
    || !Number.isInteger(timeoutMs) || timeoutMs < 250 || timeoutMs > 30000) {
    throw new AmiError('invalid_config');
  }
  return { host, port, username, secret, timeoutMs };
}

function parseFrame(frame) {
  const fields = {};
  for (const line of frame.split('\r\n')) {
    const separator = line.indexOf(':');
    if (separator <= 0) continue;
    fields[line.slice(0, separator).trim().toLowerCase()] = line.slice(separator + 1).trim();
  }
  return fields;
}

function readLiveChannels(config) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: config.host, port: config.port });
    const loginId = crypto.randomUUID();
    const channelsId = crypto.randomUUID();
    let buffer = '';
    let channels = [];
    let loggedIn = false;
    let settled = false;
    const timeout = setTimeout(fail, config.timeoutMs);

    function fail() {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      reject(new AmiError('unavailable'));
    }

    function finish() {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.end('Action: Logoff\r\n\r\n');
      resolve(channels);
    }

    socket.once('connect', () => {
      socket.write(`Action: Login\r\nUsername: ${config.username}\r\nSecret: ${config.secret}\r\nActionID: ${loginId}\r\n\r\n`);
    });
    socket.on('error', fail);
    socket.on('close', () => { if (!settled) fail(); });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 1024 * 1024) return fail();
      let boundary = buffer.indexOf('\r\n\r\n');
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 4);
        boundary = buffer.indexOf('\r\n\r\n');
        const message = parseFrame(frame);
        const actionId = message.actionid;
        if (actionId === loginId && message.response) {
          if (message.response.toLowerCase() !== 'success') return fail();
          loggedIn = true;
          socket.write(`Action: CoreShowChannels\r\nActionID: ${channelsId}\r\n\r\n`);
        } else if (loggedIn && String(message.event || '').toLowerCase() === 'coreshowchannel' && (!actionId || actionId === channelsId)) {
          if (channels.length < MAX_CHANNELS) {
            channels.push({
              channel: String(message.channel || '').slice(0, 200),
              caller: String(message.calleridnum || '').slice(0, 80),
              connectedLine: String(message.connectedlinenum || '').slice(0, 80),
              duration: String(message.duration || '').slice(0, 40),
              state: String(message.channelstatedesc || '').slice(0, 80),
            });
          }
        } else if (loggedIn && String(message.event || '').toLowerCase() === 'coreshowchannelscomplete' && (!actionId || actionId === channelsId)) {
          return finish();
        } else if (actionId === channelsId && message.response && message.response.toLowerCase() !== 'success') {
          return fail();
        }
      }
    });
  });
}

async function getAsteriskLiveStatus(env = process.env) {
  const config = readConfig(env);
  if (!config) return { status: 'not_configured', available: false, channels: [] };
  const channels = await readLiveChannels(config);
  return { status: 'available', available: true, channels };
}

module.exports = { AmiError, getAsteriskLiveStatus };
