# Clerical office-editor integration — design proposal

Status: design only. No editor service, WOPI/API integration, schema, or migration is included.

## 1. Goal and boundaries

Add collaborative browser-based editing of Clerical `.docx` documents while preserving the existing template, version, review, approval, issue, and audit workflow. A document must remain a department-scoped ECMS record; an office editor is an editing surface, not an authorization system or system of record.

The existing Phase F1 flow creates a template with `{{field_key}}` placeholders, snapshots the template and data into a version, renders a browser print preview, accepts a private PDF upload, and then supports review, approval, return, and issue. Each returned edit becomes a new version; issued versions are locked. The SQLite private-document adapter stores files locally, while the PostgreSQL/Vercel-capable adapter uses the private `ecms-clerical-documents` Supabase Storage bucket. See [Phase F1 demo](./phase-f1-clerical-demo.md) and `server/routes/clerical.js`.

Non-goals for the first editor increment:

- Replacing ECMS document status, permissions, event history, or immutable version records with editor-side workflow.
- Allowing an editor to access a file by guessing an object key or bypassing ECMS department/document permissions.
- Editing issued versions, accounting vouchers, or arbitrary uploads.
- Enabling unauthenticated public links, public buckets, or browser access to the Supabase service-role key.
- Treating a successful office-editor save as approval, issue, or a malware scan.

## 2. Current behavior and integration constraints

- Templates and document field data are validated and snapshotted by ECMS. Existing content integrity is checked with a SHA-256 hash.
- The current PDF upload route accepts only valid PDF data, caps it at 3 MiB, and permits the creator or a Clerical manager only while the document is draft or returned. PDFs are private and are downloaded through an authenticated route after `canReadDocument`.
- Auditors have read-only access. Department access, document creator/manager access, and status checks remain server-enforced regardless of editor UI state.
- The current storage abstraction supports private object upload/download/removal. Editor callbacks must use that server-side storage path; a browser must never receive a Supabase service key or an unrestricted storage key.
- Vercel can host the ECMS API, but an office Document Server is a separate, long-running service. A Vercel-only deployment does not itself provide the editor runtime, persistent collaboration workers, or a reliable callback target. A production integration needs a separately hosted, HTTPS-reachable editor service and durable private file storage.

## 3. Candidate architectures

### A. OnlyOffice Docs API (recommended to prototype)

ECMS issues a short-lived, signed editor configuration for one authorized document version. The browser loads the separately hosted OnlyOffice Document Server. The editor receives a time-limited, server-generated document URL and a signed callback configuration; its callback is authenticated and validated by ECMS before any private object is written.

This is the most direct fit for the master plan's `.docx` workflow. Before committing, verify the chosen OnlyOffice edition's license, supported integration protocol, callback behavior, and document-server security requirements against current vendor documentation. Do not assume that a WOPI implementation is interchangeable with the Docs API.

### B. Collabora Online / WOPI

ECMS implements a WOPI host with access-token authorization, file metadata/content endpoints, lock/refresh/put operations, and a discovery integration. Collabora handles editing, while ECMS remains the document/version authority.

This is viable if WOPI compatibility and the chosen Collabora deployment/license are confirmed. It requires a more complete lock and concurrency implementation than a one-shot PDF callback. The WOPI host endpoints must be private-by-token, scope-bound, expiry-bound, and separately reviewed.

### C. Defer embedded editing

Keep the current browser print-preview/PDF upload flow and provide downloadable/uploadable `.docx` versions only if that capability is separately designed. This avoids an editor service and callback attack surface but does not deliver collaborative in-browser editing.

Do not implement both protocols in the first increment. Select and threat-model one protocol before writing integration code.

## 4. Proposed ECMS data and lifecycle

Keep the existing ECMS document row, version snapshots, workflow status, events, and private storage as the source of truth. A versioned editor file should be a private object tied to exactly one `document_id` and `version`; do not overwrite an issued version or an object belonging to another version.

If existing tables cannot safely represent editor drafts, add a small metadata table only after a schema review. Candidate fields are:

- Opaque identifier, department/document/version foreign keys, editor protocol, private object key, MIME type, byte size, checksum, created/updated timestamps, and the initiating user.
- Editor-session state/expiry or a server-generated opaque session identifier; never persist a reusable editor access token in a client-readable table.
- A unique constraint that prevents multiple canonical editor objects for one document version. Use a separate temporary draft object/session when concurrent editing is allowed.
- Optional editor lock owner/expiry only if the selected protocol requires ECMS to own lock coordination.

Suggested lifecycle:

1. The creator or Clerical manager starts editing an authorized draft or returned version. ECMS verifies active department/module, department scope, document read/edit rights, and current status before it creates an editor session.
2. ECMS makes a controlled working copy of the current version's `.docx` object. The editor can write only to that session/version. It cannot change document status, reviewer identity, or approval fields.
3. On save/finalize, ECMS validates callback/token/signature, session expiry, document/version/status, MIME and size, then stores a new immutable version object and checksum. The operation must be idempotent and audit logged.
4. ECMS regenerates or accepts a PDF rendition only through the approved server-side flow, stores it privately, and links it to that same version. The exact rendition source and fidelity requirements need a product decision.
5. Submit/review/approve/issue continue using the existing workflow endpoints. Approval and issue are explicit ECMS actions; an editor save never advances state.
6. Returning a document starts a new editable version from the returned snapshot. Issued versions stay immutable and downloadable by existing authorized readers.

If full document contents need to be stored in a new table or object structure, keep SQLite and PostgreSQL migrations additive and idempotent, retain RLS enabled without public Data API policies, and test upgrades from an existing populated database.

## 5. Permissions, tokens, and callback security

- Reuse `canReadDocument`, creator/Clerical-manager edit rules, department module checks, and status guards. Auditors remain read-only. A head/supervisor may only act within their authorized department. Do not trust editor-side hiding.
- The editor session must be bound to the authenticated ECMS user, department, document, exact version, allowed operation, and short expiry. Tokens must be signed server-side, audience/purpose restricted, and rejected after expiry/revocation. Do not put long-lived bearer credentials in URLs or logs.
- Validate callback issuer/audience/signature using the chosen editor's documented protocol. Prevent SSRF: ECMS must not fetch arbitrary callback URLs supplied by a browser or document. If an editor callback URL is part of a signed configuration, require an allowlisted exact origin and HTTPS.
- Validate status transitions and payload shape; cap upload/download sizes; verify content signatures/checksums; reject path traversal; use generated object keys; and make retries idempotent.
- WOPI requires protocol-specific access-token validation, lock correctness, and proof of possession/host allowlisting. Docs API callbacks require the vendor's exact JWT/signature and status handling. Do not mix the validation rules.
- Use a separate service identity and network boundary for the editor service. Do not grant the editor direct unrestricted access to the EMS database, Supabase service credentials, or all private buckets.
- Record editor session start, save/version creation, callback rejection, cancellation/expiry, and subsequent ECMS workflow actions in audit/event history. Never log document contents, access tokens, signed editor configs, secrets, or private download URLs.
- Set CSP `frame-src` to the approved editor origin only. Use HTTPS, exact CORS/origin allowlists, clickjacking protections compatible with the editor, and a documented backup/restore plan for both metadata and private objects.

## 6. Failure, concurrency, and recovery

- Editor unavailable: retain the existing print-preview/PDF flow; show an explicit unavailable state. Never fabricate a successful save.
- Callback timeout or retry: accept a repeated callback idempotently; keep the version in draft/returned state until ECMS confirms durable storage and checksum.
- Concurrent edit: choose one canonical strategy before implementation: protocol locks with conflict rejection; separate per-user working copies with an explicit merge/review; or single editor session per document version. Never last-write-wins silently.
- Document status changes while editor is open: reject finalization if the version/status no longer matches the session; preserve the saved working copy for recovery without modifying an issued record.
- Storage succeeds but database transaction fails (or vice versa): use a staged object and compensating cleanup/reconciliation job. Expose orphan/stale objects to an operator report; do not make downloads public to simplify recovery.
- Editor export fails: keep the original version and surface a retryable error. A PDF must not be attached to a different version or presented as a verified final rendition.
- Retention and deletion: preserve issued versions and audit history. Define draft/temporary object retention and legal retention before implementing deletion.

## 7. Spreadsheet scope

The original roadmap also names spreadsheet editing/templates for Accounts. Keep this separate from Clerical `.docx` editing:

- OnlyOffice Spreadsheet may reuse the same Document Server but needs a separate file model, authorization, export, and financial integrity review.
- Univer can provide a spreadsheet UI, but it does not by itself provide the same document-server callback/storage lifecycle; ECMS would own persistence and collaboration.
- Do not allow direct edits to posted accounting data. Any spreadsheet template/import must go through the existing preview, validation, balanced-entry, maker-checker, and posting workflows.

No Accounts spreadsheet/editor integration is included in the initial Clerical document-editor increment.

## 8. Deployment and verification plan

No production deployment is authorized by this design. Before any implementation is enabled:

1. Provision the chosen editor service on a supported persistent host, configure HTTPS and its license, restrict its inbound origins/network access, and monitor CPU, memory, storage, and worker health.
2. Confirm ECMS has durable private storage for source files, working copies, and PDFs. Vercel ephemeral disk is not suitable.
3. Add deployment secrets only through the approved secret manager/runtime settings. Secret names and rotation procedure must be documented without publishing values.
4. Apply any additive, idempotent migration to a staging clone first. Back up metadata and private objects; validate restore before production.
5. Run authorization tests for owner, head, supervisor, staff/creator, other-department user, auditor, and IT admin; test callback tampering, token expiry/replay, oversized/invalid files, SSRF attempts, race/conflict, editor outage, and version immutability.
6. Verify 380px mobile behavior, English/Urdu labels, print/PDF fidelity, callback retries, audit events, backup/restore, and that issued documents remain readable but uneditable.
7. Release behind a default-off feature flag. Enable only for a test department after security review and operator sign-off.

## 9. NEEDS DECISION

Resolve each item before integration work. The recommendation is not an approval to deploy:

1. **Editor protocol and license:** OnlyOffice Docs API with an edition/license approved for the organization (**recommended to prototype**); Collabora Online through WOPI; or defer embedded editing and keep PDF upload.
2. **Document Server hosting:** organization-managed persistent VPS with restricted network and backups (**recommended**); a managed provider after privacy/data-residency review; or remain on the existing browser-print workflow. A Vercel-only runtime is not an editor host.
3. **Canonical editable format:** store `.docx` as the editable source and produce a locked PDF rendition per ECMS version (**recommended**); make PDF the canonical artifact and edit only templates; or store both without declaring either canonical (requires conflict and audit rules).
4. **Concurrency:** one active editor session per document version (**recommended for first release**); protocol locks with explicit conflict/recovery UX; or per-user drafts with an explicit merge/review action.
5. **Accounts spreadsheets:** reuse the selected OnlyOffice service for controlled spreadsheet templates; evaluate Univer as a separate front end/import flow; or defer spreadsheet editing and keep current validated Accounts forms/imports.
6. **Temporary editor artifacts and retention:** delete unsubmitted working copies after a short owner-approved retention window (**recommended after legal review**); preserve them until a manager resolves them; or retain every draft as an immutable version (more storage and review overhead).
