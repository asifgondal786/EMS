# ECMS - Enterprise Command & Management System (General Workforce Edition) - MVP

A working foundation of ECMS v3.1: live task tracking, department chat boards, end-of-day review,
department registers with **custom fields / custom trades / custom registers**, and the **SSR (Camera + Telephone Exchange)** department.

## Quick start

```bash
npm install
npm start            # http://localhost:3000  (first run seeds demo data automatically)
npm test             # 35-step end-to-end smoke test (in-memory database)
```

Requires Node.js 18+ (tested on Node 22). Windows, Linux and macOS work (`better-sqlite3` ships prebuilt binaries).

Development demo logins (password `ecms123`, owner `owner123`): `owner`, `auditor`, `itadmin`, `<dept>.head`
(`cler.head acc.head veh.head sup.head sec.head adm.head tech.head ssr.head`), `tech.sup`, `tech.elec`,
`adm.sup`, `adm.garden`, `ssr.op1`, `ssr.op2`, ...

Demo data is created automatically only outside production. Production startup refuses to seed known demo accounts into an empty database; provision production users explicitly.

Copy `.env.example` to `.env`; the server loads it on startup. `.env` is ignored by Git. Environment variables: `PORT` (3000), `JWT_SECRET` (**required in production**), `DB_FILE` (data/ecms.db),
`TZ_OFFSET_MIN` (300 = Pakistan time; defines what a "day" is for reports), `IDLE_MINUTES` (30). The server refuses to start in production when `JWT_SECRET` is missing, shorter than 32 characters, or still set to an example placeholder.

## What is implemented

| Area | Status |
|---|---|
| Login, 7 roles, department-scoped access, audit log | Done |
| Tasks: assign, timer, start / pause / block (reason required) / progress / review / done, event timeline | Done |
| Live dashboard (per employee: current task, progress, running timer, idle alert), employee day timeline | Done |
| Department chat boards: typed messages (task, query, notice, status, suggestion, discussion), notice acknowledgement + "who has seen", message to task, realtime | Done |
| End-of-Day: planned vs done, per-employee, blockers, overdue, time worked, tomorrow's ranked plan, reassign suggestions, close day and carry forward | Done |
| Custom task fields per department (text, number, date, select, checkbox, ...) | Done |
| Custom trades per department (Electrician, Welder, ... added by the head) | Done |
| Custom registers per department (create your own record type + fields, use immediately) | Done |
| 8 departments with starter registers: Clerical, Accounts, Vehicular, Supply, Security, Admin, Technical, **SSR** | Starter (generic registers) |
| SSR: camera wall (snapshot / MJPEG / HLS), camera register, extension directory, call log, faults | Done (viewer) |
| Urdu / English toggle, RTL layout, installable web app manifest | Basic |

## What is NOT implemented yet (see the roadmap PDF and PROMPT.md)

Offline queue and service worker, kiosk / QR login, voice notes and photo upload, GPS live map for buses, stock ledger
and GRN, double-entry accounting, Word-like / Excel-like editors (OnlyOffice / Univer integration), payroll, attendance
devices, WhatsApp / SMS notifications, PostgreSQL, multi-tenant SaaS, automated UI tests.

## Structure

```
server/
  index.js        Express app + static hosting + auto seed
  db.js           SQLite schema (portable SQL)
  auth.js         JWT, roles, department permission helpers
  realtime.js     Socket.IO rooms per department
  custom.js       custom-field validation
  time.js         local-day helpers (reports)
  seed.js         demo data (departments, SSR, registers, tasks)
  routes/         org, custom, tasks, chat, reports
public/           index.html, app.js (all views), style.css, manifest.json
scripts/smoke-test.js
docs/PROMPT.md    master prompt for an AI coding agent
```

## Design rules to keep

1. Every task status or progress change is an **event row**; dashboard, timeline, EOD and audit are views over events.
2. Department behaviour is **configuration first** (fields, trades, registers) and code second.
3. Tracking is **task-based and transparent**. No screenshots, no keystroke logging.
4. Always check department scope on the server (`canAccessDept`, `canManageDept`), never only in the UI.
