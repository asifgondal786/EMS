# Phase C, next slice: leave approval chain

Employees can request annual, sick, personal, unpaid or other leave for a date range. They can cancel a request while it is pending. A supervisor, department head or owner can approve or reject requests in departments they manage. Rejecting requires a reason; reviewers cannot decide their own request. Auditors can view requests but cannot submit or decide them.

Pending and approved date ranges cannot overlap for the same employee. PostgreSQL submissions are serialized per employee during overlap checks. Requests, decisions and cancellations are department-scoped, emit `leave:update`, and are written to the audit log. The Supabase `leave_requests` table has RLS enabled and is accessed through EMS's server-side database connection.

## Demo

1. Sign in as an employee and open **Leave requests**. Submit a date range and reason.
2. Submit another request that overlaps the first; EMS should reject it.
3. Sign in as the department supervisor. Approve one request and reject another with a reason.
4. Cancel a pending request as its owner. Confirm approved requests cannot be cancelled.
5. Verify another department cannot read or decide the request, and auditors cannot change it.
