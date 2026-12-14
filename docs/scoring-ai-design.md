# Employee scoring and AI daily summaries — design proposal

**Status:** design only. This document proposes a safe decision path; it adds no scoring, AI, schema, provider, or deployment code.

## 1. Goals and boundaries

The roadmap describes a performance view derived from task data (including timeliness and rework) that is visible to the employee, plus an Urdu/English AI-generated daily summary. The goal is to make work status understandable and useful for planning—not to create covert surveillance or an automated employment decision system.

This design does not authorize collection of new tracking data, use of chat content, external model calls, employee ranking, compensation or discipline decisions, or a production rollout. Existing task-based and transparent tracking remains the only acceptable source of work activity. Screenshots, keystrokes, continuous location, and hidden productivity monitoring are out of scope.

## 2. Existing data and limitations

- Tasks contain department, assigner, assignee, priority, status, progress, due date, estimated minutes, accumulated work seconds, creation/update timestamps, and completion timestamp. See [`server/db.js`](../server/db.js).
- `task_events` records task, actor, event type, old/new status, progress, optional note, and timestamp. It is the audit history for task status/progress changes.
- The EOD report already derives status counts, completion rate, overdue work, and approximate worked time from tasks and events. Its day boundaries use `TZ_OFFSET_MIN` and `server/time.js`.
- The existing model does **not** define a canonical rework event, a verified quality outcome, a standard task-complexity measure, or a reliable measure of time spent per employee. A status moving back from `done` or `review` is not sufficient proof that the assignee caused rework.
- Assignments, due dates, priority, and definitions can be changed by authorized people. Any score based on them must account for reassignment, deadline changes, blocked work, shared tasks, and work outside the system.

Consequently, a numeric score cannot be trusted until attribution, exclusions, sample sizes, and the meaning of rework are decided. Existing EOD counts are descriptive and must not be presented as a validated employee rating.

## 3. Candidate performance measures

If approved, start with a transparent report, not a leaderboard. Each displayed measure should show its period, numerator/denominator, source tasks, exclusions, and last refresh time.

| Candidate measure | Possible definition | Required safeguards |
|---|---|---|
| On-time completion | Eligible tasks completed by the effective due time divided by eligible tasks due in the period. | Freeze or version due-date changes; exclude tasks with no due date, cancelled work, and time spent blocked by an external dependency. Credit the assignee at completion only if ownership history is clear. |
| Completion | Tasks completed in the period compared with tasks assigned and due in the same period. | Show counts alongside the percentage; do not treat an unfinished task as failure before its due date. Handle reassignment and shared ownership explicitly. |
| Rework / returned work | Count or rate of explicit, attributable return/rework events. | Add an explicit event with reason and reviewer attribution only after approval. Do not infer fault from `review`, `blocked`, reopened status, or a free-text note. Permit an employee to see and challenge the underlying event. |
| Blocked work | Time or count while a task is explicitly blocked. | Present as a planning signal, not a penalty. Do not infer employee effort or intent from a blocked status. |

Do not include `spent_seconds`, estimated-versus-actual time, attendance, chat, or presence in an initial score. Those fields are incomplete or context-sensitive and can penalize legitimate differences in task mix, accessibility, or work conditions. Do not compare unlike trades, roles, departments, or periods without a validated normalization policy.

### Calculation and presentation

- Use the organization's local reporting day (`server/time.js`), but retain UTC event timestamps as the source of truth.
- Recalculate from immutable task/event history or a versioned snapshot. Record the calculation version, input window, and source task/event IDs so a result can be reproduced and corrected.
- Do not publish a score below a product-approved minimum sample size. Show “insufficient data” rather than a zero or a success-shaped fallback.
- Display component measures and their denominators before any combined score. A 0–100 number and any weights are examples only; weights must not be inferred from task priority or set by a department administrator.
- Employees should be able to see the same evidence used for their own result, the applicable rubric, exclusions, and a correction/appeal path. A correction must preserve the prior result and its audit history.
- No score should automatically change a task, role, schedule, pay, access, warning, or employment status.

## 4. AI daily summary proposal

An AI summary is a draft planning aid, not a source of truth. It must not create or close tasks, assign work, change a score, make a staffing decision, or speak on behalf of an employee.

### Input and output contract

The first prototype should summarize only the selected department's structured task snapshot for one local day: status counts, due/overdue tasks, blockers, completions, and explicitly approved task titles. Exclude chat messages, attachments, attendance, phone numbers, sensitive employee fields, and free-text task/event notes unless a separate data-scope decision approves them.

The output should be a bounded, structured summary in English or Urdu: completed work, work still open, blockers needing a decision, and suggested next steps. Suggestions must reference source task IDs and be clearly marked as suggestions. Do not ask the model to invent missing values, employee intent, quality judgments, or reasons for delay. Label the result “AI-generated”, include its date/window and generation time, and link each claim to the underlying task list.

Treat task titles and any later-approved notes as untrusted input. Defend against prompt injection by delimiting source data, using a fixed system prompt, rejecting unexpected output fields, escaping all rendered text, and never allowing the model to invoke tools or access arbitrary URLs. A deterministic summary should remain available if the model is unavailable; it must be visibly distinct from an AI result.

### Data protection and operation

- Default the feature off. A user action or owner-approved schedule may request a summary only for a department the requester may read.
- Keep authorization in EMS before collecting inputs and before returning the result. The model provider never decides who can see a department.
- Prefer a self-hosted model or a provider with a reviewed data-processing agreement, approved data residency, no training on submitted content, bounded retention, and documented deletion. Do not send employee/task data to a public consumer chatbot.
- Send the minimum structured input required. Avoid names and direct identifiers; use role/department aggregates unless names are explicitly approved and necessary.
- Record requester, department, local date, model/provider and prompt version, generation status, and source-snapshot identifier for audit. Avoid logging prompt payloads, employee text, credentials, or full model responses in operational logs.
- Set a short, owner-approved retention for generated summaries and their input snapshot. Revoke/delete access when the source task permissions change. Never cache authenticated AI results in the service worker or a public object store.
- Enforce provider timeout, request/response size caps, rate and cost limits, and a safe unavailable state. Do not silently substitute another provider or send data outside the configured boundary.

## 5. Permissions and audit

Server-side department authorization must be applied to score inputs, score details, summary requests, stored results, and exports. The existing authorization helpers (`canAccessDept`, `canManageDept`, `seesAllDepts`) are the baseline, not a replacement for deciding which roles should see individual metrics. Auditors remain read-only. Field users must never see another employee's task evidence.

Potential policy shapes are listed as decisions below. Until decided, do not expose an individual score to supervisors, owners, auditors, or another employee by implication. A person should see their own result and its evidence if the feature is approved; access to team/department aggregates needs a separate role policy. All rubric changes, rework adjudications, corrections, summary requests, and access to sensitive score details should be auditable without copying task notes or model payloads into the audit log.

## 6. Implementation and rollout gates

After decisions, an implementation proposal should:

1. Define a versioned, deterministic score specification and an explicit, attributable rework event; retain SQLite/PostgreSQL parity and additive, idempotent migrations if schema is required.
2. Keep the score/report feature flag default-off and expose a non-punitive self-view before any manager view.
3. Add a separately gated AI adapter with no provider loaded or called while disabled; use a fake adapter in tests and block all real network calls in CI.
4. Test calculations at boundaries (due-date changes, reassignment, blocked/cancelled/shared tasks, insufficient samples, local-day rollover, rework attribution and corrections), plus role/department access and auditor read-only behavior.
5. Test AI prompt-injection content, malformed/oversized output, timeout, provider refusal, unavailable state, data minimization, redaction, retention, cost limits, and Urdu/English rendering.
6. Conduct a privacy, labor-law, accessibility, and bias review with employee notice and an appeal process before any pilot. Keep the feature off until an owner explicitly approves the pilot and data-processing terms.

No schema, provider credential, production SQL, external model call, or deployment is included in this design phase.

## 7. NEEDS DECISION

Resolve each item before implementation:

1. **Purpose and consequences:** (a) developmental/self-review only, with no employment consequences (**safest starting point**); (b) planning/manager coaching after employee notice; or (c) formal performance management, requiring legal, labor, and appeal-policy review before design.
2. **Score form:** (a) separate descriptive measures with counts and no composite (**recommended first release**); (b) a 0–100 composite with a published formula; or (c) no employee scoring, keep only the current EOD operational report.
3. **Eligible data and exclusions:** (a) task status/timeliness only, exclude work time; (b) add explicit, reviewed rework events after the workflow is approved; or (c) include additional sources only after a separate purpose, consent, and bias assessment. Decide how blocked, reassigned, shared, cancelled, and overdue tasks are attributed.
4. **Visibility:** (a) employee sees own measures; supervisors see team aggregates only; (b) employee and authorized manager see per-person evidence in the same department; or (c) owner-only department aggregates, with no per-person manager view. Auditor access remains read-only and redacted unless separately justified.
5. **Thresholds and review:** choose the minimum sample size, reporting period, correction/appeal owner, review SLA, retention, and whether a worker can add context to an attributed rework event.
6. **AI input scope:** (a) structured aggregates and task IDs/titles only (**recommended**); (b) include sanitized task/event notes after a privacy review; or (c) do not use AI with employee data, keep deterministic summaries only.
7. **Model/provider and residency:** (a) organization-managed self-hosted model; (b) named enterprise provider after DPA, residency, retention, and no-training review; or (c) defer AI. Decide who owns credentials, billing, incident response, and model/version change approval.
8. **Generation and retention:** (a) employee/manager on-demand request with short-lived result; (b) scheduled department summary with an approved retention window; or (c) no persisted summaries. Define whether summaries are visible to employees, managers, or both and how changed permissions invalidate them.

## References

- [Master roadmap](./PROMPT.md)
- [EOD and task reporting](../server/routes/reports.js)
- [Task schema and event log](../server/db.js)
- [Department permission helpers](../server/auth.js)
