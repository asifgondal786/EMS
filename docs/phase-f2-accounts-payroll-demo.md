# Phase F2: Accounts and payroll demo

Run locally with the SQLite demo database. This guide does not apply the Supabase migration or deploy anything.

1. Start the server with `DB_BACKEND=sqlite`, then sign in as `acc.head` (`ecms123`) and select **Accounts & Billing → Accounts & Payroll**.
2. Open **Chart of accounts** and add accounts for salary expense (`expense`), salaries payable (`liability`), and any deductions you plan to use (`liability` or `asset`).
3. Sign in as `acct1` (`ecms123`), create a journal or voucher with equal non-zero debit and credit lines, and submit it for review. A draft can be saved before it balances, but it cannot be submitted until its lines balance.
4. Sign in as `acc.head` to approve and post the document. Open **Trial balance** and choose a date range covering the posted document. The ledger only includes posted records.
5. In **Payroll**, set monthly salaries for active employees. Payroll includes profiles across departments; attendance is informational and does not automatically change pay.
6. To demonstrate attendance totals, create shift roster entries for a completed month. A completed rostered date with an approved leave request is shown as approved leave; a completed rostered date without a clock-in or approved leave is shown as an absence. Future roster dates and dates without a roster entry are not treated as absences.
7. Create a monthly payrun with salary expense and payable accounts. Add any overtime or other allowance and deductions manually, submit it as the creator, then have `acc.head` or `owner` approve and post it.
8. Confirm the posted payroll has a balanced linked accounting document. A posted document can only be corrected by creating a reversal journal in an open period. A period cannot be closed while it has unresolved documents or payruns.
9. Sign in as `auditor` to confirm read-only access. Users outside Accounts and the `itadmin` role cannot access Accounts/payroll records.

All amounts are stored as integer paise and shown in PKR. The demo credentials and salaries are for local testing only. Do not use them in production.
