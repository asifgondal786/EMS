# Phase C, first slice: attendance

EMS now supports one daily attendance record per active employee in their department. Employees can clock themselves in and out. A supervisor, department head or owner can record attendance on an employee's behalf and must enter a note. The actor and note are written to the audit log, and clock-in/out actor names appear in the department view.

The work date uses the organization's configured local-day offset (Pakistan UTC+5 by default). The API rejects duplicate clock-ins, clock-outs without a clock-in, duplicate clock-outs, invalid dates and out-of-department access. Auditors can view attendance but cannot change it. The `attendance` table has RLS enabled and is accessed through EMS's server-side database connection.

## Demo

1. Sign in as `tech.elec` and open **Attendance**. Clock in; try again to confirm duplicate clock-in is rejected.
2. Sign in as `tech.sup`, open **Attendance**, and choose **Clock out** for `tech.elec`. Enter a note; verify the row identifies the supervisor and note.
3. Sign in as `ssr.op1` and try to open the Technical department attendance API or view. Confirm department access is denied.
4. Sign in as `auditor`; verify attendance is visible but there are no clock controls.

Daily attendance, shift definitions and rosters by post are now implemented. Leave approvals are covered in [phase-c-leave.md](phase-c-leave.md). Attendance devices / GPS capture and the Security workflows remain future Phase C work.
