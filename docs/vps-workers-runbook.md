# VPS Persistent Worker Runbook

The SSR camera-health and Traccar schedulers are separate Node.js processes. Express does not start them, and they are not durable on Vercel. Each enabled worker runs a tick immediately, then schedules the next tick; it handles `SIGINT` and `SIGTERM` for orderly shutdown.

## Entrypoints and configuration

| Worker | Entrypoint | Enable flag | Interval | Additional configuration |
|---|---|---|---|---|
| SSR camera health | `node scripts/ssr-camera-health-worker.js` | `SSR_CAMERA_HEALTH_WORKER_ENABLED=1`; unset or any other value is off | `SSR_CAMERA_HEALTH_WORKER_INTERVAL_MS`, default `300000` ms; valid range `1000`-`86400000` | `ALLOW_LOCAL_CAMERA_PROBE` is off unless exactly `1`; enabling it permits checks to private/local camera addresses. Cloud metadata addresses remain blocked. |
| Traccar sync | `node scripts/traccar-sync-worker.js` | `TRACCAR_SYNC_WORKER_ENABLED=1`; unset or any other value is off | `TRACCAR_SYNC_WORKER_INTERVAL_MS`, default `300000` ms; valid range `1000`-`86400000` | `TRACCAR_URL` is required for a sync; `TRACCAR_TOKEN` is optional and sent as a bearer token. |

Both workers use the regular EMS database configuration. For PostgreSQL, set `DB_BACKEND=postgres` and `DATABASE_URL` to the operator-managed connection string. Never put database credentials or the Traccar token in database rows, source control, command arguments, or logs.

The on-demand AMI channel-status integration is not a scheduled worker. Its code reads `ASTERISK_AMI_HOST`, `ASTERISK_AMI_PORT`, `ASTERISK_AMI_USERNAME`, and `ASTERISK_AMI_SECRET`; `ASTERISK_AMI_TIMEOUT_MS` defaults to `5000` ms. Keep the AMI secret in the protected service environment and use a read-only AMI account.

## Protected environment files

Keep worker environment files outside the repository. Create them as root-owned files with mode `0600`; systemd reads them and passes the configured values to the service process. Do not print their contents or use shell tracing while handling them.

```sh
sudo install -d -o root -g root -m 0750 /etc/ems
sudo install -o root -g root -m 0600 /dev/null /etc/ems/ssr-camera-worker.env
sudo install -o root -g root -m 0600 /dev/null /etc/ems/traccar-worker.env
sudoedit /etc/ems/ssr-camera-worker.env
sudoedit /etc/ems/traccar-worker.env
```

Example keys only; replace angle-bracketed placeholders locally and never paste real values into documentation or chat:

```ini
# /etc/ems/ssr-camera-worker.env
DB_BACKEND=postgres
DATABASE_URL=<EMS_DATABASE_CONNECTION>
SSR_CAMERA_HEALTH_WORKER_ENABLED=1
SSR_CAMERA_HEALTH_WORKER_INTERVAL_MS=300000
ALLOW_LOCAL_CAMERA_PROBE=0
```

```ini
# /etc/ems/traccar-worker.env
DB_BACKEND=postgres
DATABASE_URL=<EMS_DATABASE_CONNECTION>
TRACCAR_SYNC_WORKER_ENABLED=1
TRACCAR_SYNC_WORKER_INTERVAL_MS=300000
TRACCAR_URL=<TRACCAR_BASE_URL>
TRACCAR_TOKEN=<TRACCAR_READ_TOKEN>
```

Use the camera-probe allow flag only when the camera URLs are on trusted private networks and those checks are intended. It broadens the probe targets; it does not unblock cloud metadata addresses.

## One-time tick before scheduling

The worker modules export `tickOnce()`, which runs one check without starting the scheduler. The following transient systemd examples use the same protected environment files as the services. Replace `<EMS_INSTALL_PATH>`, `<EMS_SERVICE_USER>`, and `<NODE_BINARY>` locally.

```sh
sudo systemd-run --wait --collect --unit=ems-camera-health-once \
  --property=WorkingDirectory=<EMS_INSTALL_PATH> \
  --property=User=<EMS_SERVICE_USER> \
  --property=EnvironmentFile=/etc/ems/ssr-camera-worker.env \
  <NODE_BINARY> -e 'require("./server/config"); const {tickOnce}=require("./server/ssr-camera-health-worker"); const {db}=require("./server/db"); (async()=>{try{const r=await tickOnce(); console.log(JSON.stringify({checked:r.checked,online:r.online,offline:r.offline}));}catch{console.error("one-shot camera check failed");process.exitCode=1;}finally{await db.close();}})();'
```

```sh
sudo systemd-run --wait --collect --unit=ems-traccar-sync-once \
  --property=WorkingDirectory=<EMS_INSTALL_PATH> \
  --property=User=<EMS_SERVICE_USER> \
  --property=EnvironmentFile=/etc/ems/traccar-worker.env \
  <NODE_BINARY> -e 'require("./server/config"); const {tickOnce}=require("./server/traccar-sync-worker"); const {db}=require("./server/db"); (async()=>{try{const r=await tickOnce(); console.log(JSON.stringify({synced:r.synced}));}catch{console.error("one-shot Traccar sync failed");process.exitCode=1;}finally{await db.close();}})();'
```

These one-shot calls bypass the scheduler-enable flag intentionally; they do not enable or leave a worker running. They print only summary counts. Resolve configuration or connectivity failures before enabling a service.

## systemd services

Create one unit per worker, substituting only the indicated placeholders and matching each worker to its environment file:

```ini
[Unit]
Description=EMS persistent worker
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=<EMS_SERVICE_USER>
WorkingDirectory=<EMS_INSTALL_PATH>
EnvironmentFile=<WORKER_ENV_FILE>
ExecStart=<NODE_BINARY> <WORKER_ENTRYPOINT>
Restart=on-failure
RestartSec=10
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

Use these pairs when creating the units:

| Unit | Environment file | Entrypoint |
|---|---|---|
| `ems-ssr-camera-health.service` | `/etc/ems/ssr-camera-worker.env` | `scripts/ssr-camera-health-worker.js` |
| `ems-traccar-sync.service` | `/etc/ems/traccar-worker.env` | `scripts/traccar-sync-worker.js` |

After both one-time checks succeed, install the unit files, then enable only the worker(s) needed:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now ems-ssr-camera-health.service
sudo systemctl enable --now ems-traccar-sync.service
sudo systemctl status ems-ssr-camera-health.service ems-traccar-sync.service
```

Review service status and journal output for summary counts and generic failure messages. Do not log environment values or secrets. Traccar polling stores a position snapshot for each matched vehicle, so choose an interval with database growth in mind.

## Stop or roll back

Stop and disable the affected worker immediately; setting its enable flag to anything other than `1` also makes the entrypoint exit without scheduling:

```sh
sudo systemctl disable --now ems-ssr-camera-health.service
sudo systemctl disable --now ems-traccar-sync.service
```

For a configuration rollback, restore the previous protected environment file and restart only the relevant service. For a release rollback, deploy the previous application revision, then reload and restart the worker units so their entrypoints match that revision. Do not remove the service files or environment files until the rollback is verified and any retained secrets have been rotated as needed.

## Deployment and verification limits

These workers require a persistent host and are not started by Express or Vercel serverless functions. No production camera, Asterisk/FreePBX AMI, or Traccar endpoint has been verified by this runbook; operator configuration and a controlled live check remain outstanding.
