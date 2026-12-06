# Phase F1: Clerical documents and dispatch demo

Run locally with SQLite demo data:

1. Start the app with `DB_BACKEND=sqlite` and sign in as `cler.head` (`ecms123`).
2. Select **Clerical & Office → Documents & Dispatch → Templates**. Create a template with a unique code, fields, and a body that uses `{{field_key}}` placeholders.
3. Sign in as `clerk1` (`ecms123`), create a document from that template, open **View**, and choose **Print preview**. Use the browser print dialog to save a PDF, then upload it from the document detail.
4. Submit the PDF for review. Sign in as `cler.head` to return it with a reason or approve and issue it. A returned document can be edited as a new version and needs a new PDF; issued versions cannot be edited.
5. In **Diary / Dispatch**, register an incoming or outgoing item as `clerk1`; update its status or assignment as `cler.head`.
6. Confirm `auditor` can read but cannot create or change records, and a user from another department cannot access Clerical records.

The SQLite adapter stores private PDFs under `uploads/private-documents/` by default. Supabase deployments use the private `ecms-clerical-documents` bucket and require server-only `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Configure these before deploying this phase; do not put the service key in browser code.

This F1 slice deliberately uses browser-generated PDFs rather than OnlyOffice/Collabora editing. Accounts and payroll workflows are covered in [the Phase F2 demo](./phase-f2-accounts-payroll-demo.md).
