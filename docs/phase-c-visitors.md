# Phase C, Security slice: visitor approval and gate log

The Security department can create a visitor request and assign an active Security employee as host. The host can approve or reject the request; rejection requires a reason. Approval generates an eight-character gate pass. Security supervisors, heads and owners can check approved visitors in and check checked-in visitors out. Every state change is audited and emits `visitor:update`.

Visitor identity and contact details are visible only through the Security department route or to the assigned host for pending approvals. Other departments cannot read the gate log. The Supabase `visitors` table has RLS enabled and is accessed through the server-side EMS database connection.

## Demo

1. In **Security → Visitors**, request a visit and select a host.
2. Sign in as that host and approve the pending visit. Confirm a gate pass appears.
3. Check the visitor in and out as a Security supervisor or head.
4. Reject a second request with a reason, and verify another department cannot access the Security log.
