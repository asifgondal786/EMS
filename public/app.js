/* ECMS web client - plain JavaScript, no build step. Views are in the "views" object below. */
'use strict';

// ---------------------------------------------------------------- helpers
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const state = { token: sessionStorage.getItem('ecmsToken'), user: null, depts: [], inactiveDepts: [], deptId: null, config: null, socket: null, pollTimer: null, lang: localStorage.getItem('ecmsLang') || 'en', cleanup: null, onEvent: null, offlineMode: false, pendingLogout: false, snapshotFallback: false };
const routeGeneration = window.createRouteGeneration();
let refreshInFlight = null;
let sessionResumeInFlight = null;
let pendingLogoutInFlight = null;
let deferredInstallPrompt = null;
let appInstalled = false;
const PENDING_LOGOUT_TIMEOUT_MS = 15000;
const VOICE_NOTES_UNAVAILABLE_CODE = 'voice_notes_unavailable';
const sessionSnapshot = window.EMSSessionSnapshot.createSessionSnapshotManager({
  vaultStore: window.EMSVaultStore.createVaultStore({
    adapter: window.EMSVaultStore.createIndexedDbAdapter(),
    cryptoApi: window.EMSVaultCrypto,
  }),
});

const I18N = {
  en: { live: 'Live Dashboard', my: 'My Day', tasks: 'Tasks', tickets: 'Fault Tickets', supply: 'Supply & Indents', fleet: 'Fleet & GPS', chat: 'Chat Boards', eod: 'End-of-Day', attendance: 'Attendance', roster: 'Shift roster', leave: 'Leave requests', visitors: 'Visitors', patrol: 'Patrol', secops: 'Security Ops', handover: 'Shift handover', incidents: 'Incidents', panic: 'Panic alert', gateLog: 'Vehicle & material', equipment: 'Keys & equipment', clockIn: 'Clock in', clockOut: 'Clock out', clockQr: 'QR', clockGps: 'GPS', present: 'On shift', finished: 'Shift finished', notClocked: 'Not clocked in', recordedBy: 'Recorded by', teamAttendance: 'Department attendance', wall: 'Camera Wall', admin: 'Setup', registers: 'Registers', logout: 'Log out', newTask: 'New task', login: 'Log in', username: 'Username', password: 'Password', changePassword: 'Change password', kiosk: 'Kiosk / ID card', passwordLogin: 'Password login', employeeId: 'Employee ID', pin: '6–8 digit PIN', scanId: 'Scan ID QR', setKioskPin: 'Set kiosk PIN' },
  ur: { live: 'لائیو ڈیش بورڈ', my: 'میرا دن', tasks: 'ٹاسکس', tickets: 'خرابی ٹکٹس', supply: 'اسٹور و انڈینٹ', fleet: 'گاڑیاں و جی پی ایس', chat: 'چیٹ بورڈ', eod: 'دن کا اختتام', attendance: 'حاضری', roster: 'شفٹ روسٹر', leave: 'چھٹی کی درخواستیں', visitors: 'ملاقاتی', patrol: 'گشت', secops: 'سیکیورٹی آپریشنز', handover: 'شفٹ ہینڈ اوور', incidents: 'واقعات', panic: 'ہنگامی الرٹ', gateLog: 'گاڑی و سامان لاگ', equipment: 'چابیاں و سامان', clockIn: 'حاضری لگائیں', clockOut: 'چھٹی لگائیں', clockQr: 'کیو آر', clockGps: 'جی پی ایس', present: 'ڈیوٹی پر', finished: 'شفٹ مکمل', notClocked: 'حاضری نہیں لگی', recordedBy: 'درج کرنے والا', teamAttendance: 'شعبے کی حاضری', wall: 'کیمرہ وال', admin: 'سیٹ اپ', registers: 'رجسٹر', logout: 'لاگ آؤٹ', newTask: 'نیا ٹاسک', login: 'لاگ اِن', username: 'صارف نام', password: 'پاس ورڈ', changePassword: 'پاس ورڈ تبدیل کریں', kiosk: 'کیوسک / شناختی کارڈ', passwordLogin: 'پاس ورڈ لاگ اِن', employeeId: 'ملازم آئی ڈی', pin: '۶ تا ۸ ہندسوں کا پن', scanId: 'کیو آر اسکین کریں', setKioskPin: 'کیوسک پن مقرر کریں' },
};
Object.assign(I18N.en, {
  templatePickerTitle: 'What kind of work do you manage?',
  templatePreview: 'Preview template', templateApply: 'Apply template',
  setupChecklist: 'Setup checklist', search: 'Search', searchPlaceholder: 'Search departments, modules, registers...',
  departmentsReady: 'Departments ready', cameraRegisterReady: 'Camera register ready',
  firstCameraReady: 'First camera added', firstEmployeeReady: 'First employee added',
  fieldEditor: 'Field editor', simpleMode: 'Simple', advancedMode: 'Advanced',
  fieldSaved: 'Saved ✓', undo: 'Undo', fieldPreview: 'Live preview', moveUp: 'Move up', moveDown: 'Move down',
  urduLabel: 'Urdu label', urduLabelPlaceholder: 'e.g. کیمرے کا نام',
  duplicateField: 'Duplicate', hideField: 'Hide / archive', basic: 'Basic', guidance: 'Guidance',
  typeSpecific: 'Type-specific', actions: 'Actions',
  departments: 'Departments', addDepartment: 'Add department', customDepartment: 'Custom department…',
  departmentName: 'Department name', departmentCode: 'Department code', customDepartmentConfirm: 'This cannot be undone from the setup screen.',
  inactiveDepartments: 'Inactive departments', deactivateDepartment: 'Deactivate', reviveDepartment: 'Revive',
  deactivateDepartmentPrompt: 'Type {code} or {name} to deactivate this department.',
  reviveDepartmentConfirm: 'This department is inactive. Revive {name} ({code})?',
  inactiveDepartmentOffer: 'This department already exists but is inactive. Revive {name} ({code})?',
  departmentRevived: 'Department revived', departmentDeactivated: 'Department deactivated',
  departmentInactiveStatus: 'Inactive', noInactiveDepartments: 'No inactive departments.',
  departmentBlockers: 'Cannot deactivate: {users} active employee(s), {tasks} open task(s), {tickets} open fault ticket(s).',
  departmentAdminProtected: 'The Admin department cannot be deactivated.',
  departmentConfirmationMismatch: 'Type the department code or name exactly to confirm.',
  departmentExistingInactive: 'Inactive · revive to apply', departmentExistingSkip: 'Existing · skip',
  departmentCreate: 'Create', departmentCurrentList: 'Current departments', noActiveDepartments: 'No active departments.',
  modules: 'Modules', moduleCameraWall: 'Camera Wall', moduleTelephone: 'Telephone exchange',
  moduleFleet: 'Fleet & GPS', moduleSecurity: 'Security', moduleSupply: 'Supply & Indents',
  moduleTechnical: 'Technical', moduleClerical: 'Documents & Dispatch', moduleAccounts: 'Accounts & Payroll',
  moduleToggleHint: 'Module availability does not change role permissions.',
  moduleChangeConfirm: '{action} {module} for this department?', enable: 'Enable', disable: 'Disable',
  moduleEnabled: 'enabled', moduleDisabled: 'disabled',
  moduleUnavailable: 'This module is turned off for the selected department.',
  moduleAssignments: 'Department modules',
  moduleAssignmentsDescription: 'Enable only the modules this department should use. Existing role permissions still apply.',
  moduleFleetWorkerHint: 'Fleet is available, but live positions need Traccar configuration and a running sync worker.',
  moduleCameraWorkerHint: 'Camera Wall is available; live feeds require configured camera streams, and RTSP needs a gateway.',
  moduleReadOnly: 'Module settings are read-only.',
  moduleTelephoneCustomHint: 'Telephone exchange remains available only in the built-in SSR department.',
  setupCameraWall: 'Set up Camera Wall', cameraWallReady: 'Camera register is ready', noCameras: 'No cameras registered yet.',
  showAllSections: 'Show all sections', showFewerSections: 'Show fewer sections',
  cameraSetup: 'Camera setup', cameraRegisterStatus: 'Camera register',
  requiredCameraFields: 'Required camera fields', setupComplete: 'Ready', setupIncomplete: 'Needs setup',
  cameraFieldName: 'Camera Name', cameraFieldStreamType: 'Stream type', cameraFieldStreamUrl: 'Stream URL',
  openCameraWall: 'Open Camera Wall', fleetSetup: 'Fleet setup', traccarStatus: 'Traccar configuration',
  workerStatus: 'Scheduled worker', vehicleCount: 'Vehicles',
  cameraWallLoading: 'Loading cameras…', cameraWallUpdateAvailable: 'New version available · Refresh',
  cameraHealthPending: 'Health checks loading…', cameraHealthReady: 'Health checks updated',
  cameraHealthUnavailable: 'Health checks unavailable',
  offlinePinPolicy: 'Offline device PIN policy',
  offlinePinPolicyDescription: 'This stores future policy only. Offline unlock is not active until device enrollment and vault support are complete.',
  offlinePinPolicyEnabled: 'Allow eligible staff to enroll for offline PIN unlock',
  offlinePinRetention: 'Maximum cache and outbox age (days)',
  offlinePinRetentionHint: 'Choose 1–7 days. The default is 7.',
  offlinePinAllowedRoles: 'Eligible roles: head, supervisor, staff, and field. Owner, IT admin, auditor, and broad-access roles are excluded.',
  offlinePinSave: 'Save offline PIN policy',
  offlinePinSaved: 'Offline PIN policy saved',
  offlinePinConfirmEnable: 'Enable the offline PIN policy for future device enrollment?',
  offlinePinConfirmDisable: 'Disable the offline PIN policy?',
  offlinePinDevices: 'Offline PIN devices',
  offlinePinDevicesDescription: 'Manage registered device records. Revoking a device immediately ends its bound server sessions; an offline device cannot be remotely wiped.',
  offlinePinDevicesRedacted: 'Auditor view is redacted and read-only.',
  offlinePinDeviceUser: 'User',
  offlinePinDeviceName: 'Device name',
  offlinePinDeviceCreated: 'Enrolled',
  offlinePinDeviceLastSeen: 'Last seen',
  offlinePinDeviceStatus: 'Status',
  offlinePinDeviceActive: 'Active',
  offlinePinDeviceRevoked: 'Revoked',
  offlinePinDeviceRevoke: 'Revoke',
  offlinePinDeviceNoRecords: 'No device records.',
  offlinePinDeviceConfirmRevoke: 'Revoke {name} and immediately end its bound sessions?',
  offlinePinDevicePasswordPrompt: 'Enter your current password to confirm device revocation:',
  offlineSnapshotUnavailable: 'The saved offline session is unavailable or locked. Sign in online to continue.',
  offlineLoginNetworkError: 'You appear to be offline. Signing in needs an internet connection.',
  addFirstCamera: 'Add your first camera', noRegisters: 'No registers yet.', createFirstRegister: 'Create your first register',
  noEmployees: 'No employees in this department yet.', addFirstEmployee: 'Add your first employee',
  clerical: 'Documents & Dispatch', documents: 'Documents', templates: 'Templates', dispatch: 'Diary / Dispatch',
  accounts: 'Accounts & Payroll', chart: 'Chart of accounts', trialBalance: 'Trial balance',
  accountingDocuments: 'Accounting documents', newAccountingDocument: 'New voucher / journal',
  invoice: 'Invoice', receipt: 'Receipt', voucher: 'Voucher', journal: 'Journal',
  accountCode: 'Account code', accountName: 'Account name', accountType: 'Account type',
  asset: 'Asset', liability: 'Liability', equity: 'Equity', income: 'Income', expense: 'Expense',
  debit: 'Debit (PKR)', credit: 'Credit (PKR)', counterparty: 'Party', memo: 'Narration', documentDate: 'Document date',
  addLine: 'Add line', approved: 'Approved', returned: 'Returned', posted: 'Posted', draft: 'Draft', review: 'In review',
  post: 'Post to ledger', reverse: 'Create reversal', closePeriod: 'Close period',
  totalDebits: 'Total debits', totalCredits: 'Total credits', balanced: 'Balanced', notBalanced: 'Not balanced',
  payroll: 'Payroll', payrollProfiles: 'Salary profiles', monthlySalary: 'Monthly salary (PKR)', payMonth: 'Pay month',
  expenseAccount: 'Salary expense account', payableAccount: 'Salary payable account', deductionsAccount: 'Deductions account',
  absenceSummary: 'Attendance & absences', scheduledDays: 'Scheduled', presentDays: 'Present', absenceDays: 'Absent',
  approvedLeaveDays: 'Approved leave', allowance: 'Allowance (PKR)', deduction: 'Deduction (PKR)', netPay: 'Net pay (PKR)',
  createPayrun: 'Create payrun', noChartAccounts: 'Create chart accounts before entering documents.',
  noAccountingDocuments: 'No accounting documents yet.', noPayrollRuns: 'No payroll runs yet.',
  closePeriodConfirm: 'Close this accounting period? It cannot be reopened.',
  employee: 'Employee', department: 'Department', from: 'From', to: 'To', type: 'Type',
  active: 'Active', archived: 'Archived', noData: 'No records yet.',
  newDocument: 'New document', newTemplate: 'Create template', referenceNo: 'Reference no.', subject: 'Subject',
  sender: 'From', recipient: 'To', direction: 'Direction', incoming: 'Incoming', outgoing: 'Outgoing',
  status: 'Status', assignedTo: 'Assigned to', dueDate: 'Due date', save: 'Save', cancel: 'Cancel',
  create: 'Create', edit: 'Edit', view: 'View', submitReview: 'Submit for review', approve: 'Approve',
  returnForChanges: 'Return for changes', issue: 'Issue', uploadPdf: 'Upload PDF', printPreview: 'Print preview',
  downloadPdf: 'Download PDF', docDraft: 'Draft', docReview: 'In review', docApproved: 'Approved',
  docReturned: 'Returned', docIssued: 'Issued', printHelp: 'Print this preview to PDF, then upload the PDF for review.',
  fieldSchema: 'Fields JSON', templateBody: 'Template body', templateExample: 'Example: Dear {{recipient}}, {{subject}}',
  directionIncoming: 'Incoming', directionOutgoing: 'Outgoing', registered: 'Registered', inProgress: 'In progress',
  replied: 'Replied', closed: 'Closed', filed: 'Filed', noDocuments: 'No documents yet.',
  noDispatch: 'No dispatch entries yet.', noTemplates: 'No templates yet. A manager can create one.',
  description: 'Description', archive: 'Archive',
  installApp: 'Install app',
  reasonForReturn: 'Reason for return:',
  logoutQueuedTitle: 'Pending chat updates',
  logoutQueuedMessage: 'You have {messages} unsent message(s) and {other} other queued update(s). Logging out will discard them and this account’s cached chat on this device.',
  logoutQueuedConfirm: 'Log out and discard',
  logoutPendingNotice: 'Secure sign-out jari hai...',
  logoutPendingOffline: 'Secure sign-out jari hai... Internet se connect karein; logout khud dobara try hoga.',
  logoutPendingFailed: 'Secure sign-out jari hai... Server logout confirm nahin hua; login attempt ya agle online event par dobara try hoga.',
  playVoiceNote: 'Play voice note',
  voiceOfflineReason: 'Audio is not cached, so voice notes cannot play offline.',
  attachImage: 'Attach image',
  attachmentOfflineReason: 'Attachments can only be uploaded while online.',
  attachmentUnavailableReason: 'Chat attachments are not available yet.',
  attachmentStorageNotDurableReason: 'Chat attachments are not available yet.',
  attachmentStorageUnavailableReason: 'Chat attachments are not available yet.',
  chatLoading: 'Loading chat…',
  chatLoadFailed: 'Could not load this chat. Select the board to try again.',
  attachmentNotReadyReason: 'Attachments are not ready yet. Try again after the update is applied.',
  voiceStorageNotDurableReason: 'Voice notes need server storage that this deployment does not have yet.',
  voiceStorageUnavailableReason: 'Voice notes need writable server storage, which is currently unavailable.',
  voiceStorageNotConfiguredReason: 'Voice notes need the private storage bucket and server configuration.',
  voiceStorageHealthFailedReason: 'Private voice note storage is currently unreachable.',
  attachmentSizeError: 'Images must be 5 MB or smaller.',
  attachmentTypeError: 'Choose a JPEG, PNG or WebP image.',
  uploadingAttachment: 'Uploading and scanning…',
  attachmentReady: 'Scanned and ready to send',
  removeAttachment: 'Remove attachment',
  attachmentView: 'View image',
  attachmentScanFailed: 'Upload was rejected or quarantined. Remove it before continuing.',
  fieldFileChoose: 'Choose file',
  fieldFileView: 'View file',
  fieldFileRemove: 'Remove file',
  fieldFileStored: 'Stored file',
  fieldFileUploadFailed: 'Could not upload this file.',
  fieldFileDownloadFailed: 'Could not open this file.',
  fieldFileUploading: 'Uploading file…',
  fieldFileSizeError: 'Files must be smaller than 3 MB.',
  fieldFileNotScanned: 'Files are not scanned for malware. Upload only files you trust.',
  fieldFileStorageNotDurable: 'Private file storage is not available on this deployment.',
  fieldFileStorageUnavailable: 'Private file storage is currently unavailable.',
  orphanFieldFiles: 'Orphaned custom-field files',
  orphanFieldFilesDescription: 'Dry-run report only. No files are deleted.',
  orphanFieldFilesAuditor: 'Auditor report is redacted and read-only.',
  orphanFieldFile: 'File',
  orphanFieldFileField: 'Field',
  orphanFieldFileSize: 'Size',
  orphanFieldFileCreated: 'Created',
  orphanFieldFileUploader: 'Uploader',
  orphanFieldFilesNone: 'No orphaned custom-field files found.',
  orphanFieldFilesNeedDecision: 'Future cleanup policy needs approval; no automatic deletion is enabled.',
  chooseDepartment: 'Choose a department',
  optional: 'optional',
  departmentCreated: 'Department created',
  liveEmployees: 'Employees',
  workingNow: 'Working now',
  onBreak: 'On break',
  blocked: 'Blocked',
  notStartedIdle: 'Not started / idle',
  overdueTasks: 'Overdue tasks',
  liveViewHint: 'Live view. A working employee with no update for {minutes} min is flagged.',
  openTasks: 'open',
  overdue: 'overdue',
  progressDone: 'done',
  estimated: 'est.',
  noOpenTask: 'No open task',
  lastUpdate: 'Last update',
  never: 'never',
  minutesAgo: '{minutes} min ago',
  noEmployeesDepartment: 'No employees in this department yet.',
  noActivityToday: 'No activity recorded for this day.',
  statusNotStarted: 'Not started',
  statusInProgress: 'In progress',
  statusPaused: 'Paused',
  statusBlocked: 'Blocked',
  statusReview: 'Waiting review',
  statusDone: 'Done',
  stateWorking: 'Working',
  stateBreak: 'On break',
  stateBlocked: 'Blocked',
  stateReview: 'In review',
  stateAssigned: 'Assigned',
  stateIdle: 'Idle',
  priorityUrgent: 'Urgent',
  priorityHigh: 'High',
  priorityNormal: 'Normal',
  priorityLow: 'Low',
  due: 'Due',
  start: 'Start',
  pause: 'Pause',
  finishedAction: 'Finished',
  whyBlocked: 'Why is this blocked? (required)',
  allEmployees: 'All employees',
  anyPriority: 'Any priority',
  noOpenTasks: '🎉 No open tasks. Enjoy!',
  copyQr: 'Copy QR',
  noActiveEmployees: 'No active employees.',
  attendanceQrCopied: 'Attendance QR payload copied',
  attendanceQrTitle: 'Attendance QR',
  attendanceQrPayload: 'QR payload: {payload}',
  enterAttendanceQr: 'Enter attendance QR ({payload}):',
  useCode: 'Use code',
  saved: 'saved',
  reasonAttendanceFor: 'Reason for recording attendance on behalf of this employee:',
  gpsUnavailable: 'GPS location is unavailable in this browser',
  gpsReadFailed: 'Could not read GPS location',
  channel: 'Channel',
  attempts: 'Attempts',
  error: 'Error',
  updated: 'Updated',
  templateTitle: 'Template title',
  english: 'English',
  off: 'off',
  createShift: 'Create shift',
  shiftName: 'Shift name',
  addShift: 'Add shift',
  assignPost: 'Assign a post',
  shift: 'Shift',
  rosterPost: 'Post',
  note: 'Note',
  assign: 'Assign',
  createShiftBeforePosts: 'Create a shift before assigning posts.',
  unassigned: 'Unassigned',
  noPostAssigned: 'No post assigned',
  noEmployeesFound: 'No employees found.',
  remove: 'Remove',
  shiftCreated: 'Shift created',
  rosterAssigned: 'Roster assigned',
  rosterRemoved: 'Roster assignment removed',
  requestLeave: 'Request leave',
  annual: 'Annual',
  sick: 'Sick',
  personal: 'Personal',
  unpaid: 'Unpaid',
  other: 'Other',
  through: 'Through',
  reason: 'Reason',
  leaveReasonPlaceholder: 'Add a short reason for your request',
  submitRequest: 'Submit request',
  reviewerNote: 'Reviewer note',
  decisionReason: 'Decision reason',
  reviewedBy: 'Reviewed by',
  reject: 'Reject',
  cancelRequest: 'Cancel request',
  noLeaveRequests: 'No leave requests yet.',
  leaveSubmitted: 'Leave request submitted',
  rejectLeavePrompt: 'Reason for rejecting this leave request:',
  optionalReviewerNote: 'Optional reviewer note:',
  leaveApproved: 'Leave approved',
  leaveRejected: 'Leave rejected',
  leaveCancelled: 'Leave request cancelled',
  setupIntro: 'Everything here is defined by the department itself: no programmer needed. Changes apply immediately for the whole department.',
  fieldName: 'Field name',
  fieldNamePlaceholder: 'e.g. Camera Name',
  fieldLabelHelp: 'Enter the label users will see.',
  fieldType: 'Field type',
  chooseDataType: 'Choose the data type.',
  fieldOptions: 'Field options',
  optionsPlaceholder: 'Options (a, b, c)',
  selectOptionsHelp: 'For select fields, enter comma-separated choices.',
  lookupRegister: 'Lookup register',
  fieldFormula: 'Field formula',
  formulaPlaceholder: 'e.g. hours*rate',
  formulaHelp: 'Use field keys and basic arithmetic.',
  expiryAlertDays: 'Expiry alert days (date fields)',
  required: 'required',
  addField: 'Add field',
  noFieldsYet: 'No fields yet. Add the first field below.',
  employeeExpiryDates: 'Employee expiry dates',
  field: 'Field',
  expiryDate: 'Expiry date',
  alertThresholds: 'Alert thresholds',
  noEmployeeDateFields: 'No employee date fields.',
  expiredDaysAgo: 'Expired {days}d ago',
  dueToday: 'Due today',
  daysLeft: '{days}d left',
  invalidDate: 'Invalid date',
  notSet: 'Not set',
  name: 'Name',
  username: 'Username',
  role: 'Role',
  trades: 'Trades',
  expiry: 'Expiry',
  directSupervisor: 'Direct supervisor',
  employeeData: 'Employee data',
  account: 'Account',
  unavailableAssignment: 'Unavailable assignment',
  none: 'None',
  editTrades: 'Edit trades',
  editFields: 'Edit fields',
  resetPassword: 'Reset password',
  employeeFullName: 'Employee full name',
  employeeUsername: 'Employee username',
  employeePassword: 'Employee password',
  atLeast12Characters: 'At least 12 characters',
  fieldWorker: 'Field worker',
  staff: 'Staff',
  supervisor: 'Supervisor',
  head: 'Head',
  noTrade: 'No trade',
  addEmployee: 'Add employee',
  tradesTypes: 'Trades / tradesman types',
  noItems: 'none',
  newTradeName: 'New trade name',
  newTradePlaceholder: 'New trade (e.g. Welder, Painter, Mason)',
  addTrade: 'Add trade',
  fieldMode: 'Field mode',
  extraTaskFields: 'Extra fields on every task',
  employeeCustomFields: 'Employee custom fields',
  registersOwnFunctions: 'Registers (your own functionalities)',
  clone: 'Clone',
  newRegisterIcon: 'New register icon',
  newRegisterName: 'New register name',
  newRegisterPlaceholder: 'New register name (e.g. Tradesman Job Card, Garden Log)',
  createRegister: 'Create register',
  registerPreset: 'Register preset',
  applyPreset: 'Apply preset',
  registerHelp: 'After creating a register, add its fields above, then use it from the Registers menu.',
  registerRules: 'Register rules',
  ruleName: 'Rule name',
  register: 'Register',
  trigger: 'Trigger',
  statusStaysUnchanged: 'Status stays unchanged',
  dateWithinWindow: 'Date is within a window',
  statusTrigger: 'Status trigger',
  statusField: 'Status field',
  statusValue: 'Status value',
  daysUnchanged: 'Days unchanged',
  dateWindow: 'Date window',
  dateField: 'Date field',
  daysBefore: 'Days before',
  additionalCondition: 'Additional condition (optional)',
  operator: 'Operator',
  equals: 'equals',
  doesNotEqual: 'does not equal',
  contains: 'contains',
  isNotEmpty: 'is not empty',
  isEmpty: 'is empty',
  value: 'Value',
  action: 'Action',
  createFollowUpTask: 'Create follow-up task',
  sendInAppAlert: 'Send in-app alert',
  taskTitleAlertMessage: 'Task title / alert message',
  recordValuePlaceholder: 'Use {{field_key}} to include a record value',
  saveRule: 'Save rule',
  useInAppNotification: 'A short in-app notification',
  ruleSaved: 'Rule saved',
  exportConfiguration: 'Export configuration',
  importConfiguration: 'Import configuration',
  historyRestore: 'History / restore',
  nameHeader: 'Name',
  usernameHeader: 'Username',
  roleHeader: 'Role',
  tradesHeader: 'Trades',
  setupTitle: 'Setup',
  createDepartmentConfirm: 'Create {name} ({code})?',
  departmentNameInvalid: 'Department name must be 2–60 characters',
  departmentCodeInvalid: 'Department code must be 2–8 letters/numbers',
  departmentChoiceRequired: 'Choose a department',
  sampleCustomDepartment: 'e.g. Quality Control',
  statusLabel: 'Status',
  visitorOpen: 'Open',
  notificationLanguage: 'Language',
  fieldType_text: 'Text',
  fieldType_textarea: 'Long text',
  fieldType_number: 'Number',
  fieldType_date: 'Date',
  fieldType_datetime: 'Date and time',
  fieldType_time: 'Time',
  fieldType_select: 'Select',
  fieldType_multiselect: 'Multiple select',
  fieldType_checkbox: 'Checkbox',
  fieldType_phone: 'Phone',
  fieldType_url: 'URL',
  fieldType_email: 'Email',
  fieldType_currency: 'Currency',
  fieldType_percent: 'Percent',
  fieldType_rating: 'Rating',
  fieldType_lookup_user: 'Find user',
  fieldType_lookup_trade: 'Find trade',
  fieldType_lookup_record: 'Find register record',
  fieldType_calculated: 'Calculated',
  fieldType_section: 'Section',
  fieldType_signature_text: 'Signature text',
  fieldType_geo: 'Location',
  fieldType_qr_code: 'QR code',
  ownerRole: 'Owner',
  itadminRole: 'IT admin',
  auditorRole: 'Auditor',
  merge: 'Merge',
  fields: 'fields',
  days: 'days',
  expired: 'Expired',
  expiringSoon: 'Expiring soon',
  template: 'Template',
  urduLanguage: 'Urdu',
  statusPending: 'Pending',
  statusSent: 'Sent',
  statusFailed: 'Failed',
  statusDead: 'Dead',
  statusRetry: 'Retry',
  statusOptedIn: 'Opted in',
  statusOptedOut: 'Opted out',
  task: 'Task',
  move: 'Move',
  fieldLabel: 'Field label',
  hintPlaceholder: 'Hint / placeholder',
  helpLine: 'Help line',
  defaultValue: 'Default value',
  optionsComma: 'Options (comma-separated)',
  formula: 'Formula',
  changingTypeWarning: 'Changing type could alter existing records.',
  savedValuesTypeLocked: 'saved value(s); type change locked',
  noSavedValuesTypeAvailable: 'No saved values; type change available',
  chooseOption: 'Choose an option',
  preview: 'preview',
  typeChangeUnsafe: 'Existing values cannot be converted safely',
  fieldSavedUndo: 'Saved ✓ · Undo available in configuration history',
  fieldDuplicated: 'Field duplicated',
  fieldHidden: 'Field hidden',
  fieldArchivedConfirm: 'Archive field "{field}"? Existing record values are kept but hidden.',
  registerPreview: 'Preview',
  registerPreviewTitle: 'preview',
  existingSkip: 'Existing · skip',
  noRegistersInTemplate: 'No registers in this template.',
  templateApplied: 'Template applied',
  by: 'by',
  nothingPending: 'Nothing pending. 🎉',
  endOfDayReview: 'End-of-Day review',
  open: 'Open',
  print: 'Print',
  closeDayCarryForward: 'Close day & carry forward',
  tasksInPlay: 'Tasks in play',
  completed: 'Completed',
  completionRate: 'Completion rate',
  pending: 'Pending',
  waitingReview: 'Waiting review',
  timeWorked: 'Time worked',
  byEmployee: 'By employee',
  assigned: 'Assigned',
  done: 'Done',
  overdueHeader: 'Overdue',
  averageProgress: 'Avg progress',
  noDataForDay: 'No data for this day.',
  byTrade: 'By trade',
  noTradeData: 'No trade data for this day.',
  blockersDecision: 'Blockers needing a decision',
  who: 'Who',
  wasDue: 'Was due',
  suggestedPlan: 'Suggested plan for',
  owner: 'Owner',
  whyRanked: 'Why it is ranked here',
  closeDayConfirm: 'Close this day? Running timers are paused and every unfinished task is carried forward.',
  dayClosed: 'Day closed. {count} task(s) carried forward.',
  lowStockAlert: 'Low-stock reorder alert:',
  addStoreItem: 'Add store item',
  itemCode: 'Item code',
  itemName: 'Item name',
  category: 'Category',
  unit: 'Unit',
  minimumStock: 'Minimum stock',
  openingStock: 'Opening stock',
  rackLocation: 'Rack / location',
  addItem: 'Add item',
  code: 'Code',
  inStock: 'In Stock',
  min: 'Min',
  noStoreItems: 'No store items yet.',
  requestStoreIndent: 'Request store indent',
  quantity: 'Quantity',
  purpose: 'Purpose',
  purposePlaceholder: 'Where/why this item is needed',
  submitIndent: 'Submit indent',
  noIndents: 'No indents yet.',
  requestedBy: 'By',
  issued: 'Issued',
  issueStock: 'Issue stock',
  recordGrn: 'Record GRN (Goods Received)',
  quantityReceived: 'Qty received',
  grnRefNo: 'GRN Ref No',
  vendor: 'Vendor',
  postGrn: 'Post GRN',
  time: 'Time',
  movementType: 'Type',
  delta: 'Delta',
  balance: 'Balance',
  refNote: 'Ref / Note',
  noStockMovements: 'No stock movements yet.',
  submitPhysicalCount: 'Submit physical stock count',
  physicalQuantity: 'Physical qty',
  recordCount: 'Record count',
  system: 'System',
  physical: 'Physical',
  variance: 'Variance',
  countedBy: 'Counted by',
  approveAdjustment: 'Approve adjustment',
  noStockTakeCounts: 'No stock-take counts yet.',
  storeItemAdded: 'Store item added',
  indentSubmitted: 'Indent submitted',
  grnPosted: 'GRN posted',
  stockCountRecorded: 'Stock count recorded',
  rejectIndentPrompt: 'Reason for rejecting indent:',
  optionalNote: 'Optional note:',
  indentUpdated: 'Indent updated',
  stockIssued: 'Stock issued',
  stockTakeUpdated: 'Stock-take updated',
  tabsItemsAlerts: '📦 Items & Alerts',
  tabsIndents: '📝 Indents',
  tabsGrnLedger: '📒 GRN & Ledger',
  tabsStockTake: '📋 Stock-Take',
  tabRequestMyIndents: '📝 Request & My Indents',
  statusRequested: 'Requested',
  grn: 'GRN',
  piece: 'Piece',
  reportFault: 'Report fault (20-second request)',
  faultProblem: 'Fault / problem',
  location: 'Location',
  assetCodeQr: 'Asset code / QR',
  optionalAssetTag: 'Optional asset tag',
  priority: 'Priority',
  assignTechnician: 'Assign technician',
  autoSupervisor: 'Auto (Supervisor)',
  details: 'Details',
  faultDescription: 'Short description of the fault',
  submitFaultTicket: 'Submit fault ticket',
  checkSlaEscalate: 'Check SLA & escalate overdue',
  tag: 'Tag',
  tech: 'Tech',
  sla: 'SLA',
  escalated: 'Escalated',
  slaOverdue: 'SLA Overdue',
  rating: 'Rating',
  onTheWay: 'On the way',
  working: 'Working',
  markFixed: 'Mark fixed',
  rateFix: 'Rate fix (1–5 ★)',
  noFaultTickets: 'No fault tickets yet.',
  preventiveMaintenanceSchedules: 'Preventive maintenance schedules',
  runDuePmTasks: 'Run due PM tasks',
  assetName: 'Asset name',
  assetCode: 'Asset code',
  frequency: 'Frequency',
  nextRunDate: 'Next run date',
  assignTo: 'Assign to',
  supervisorSelf: 'Supervisor / self',
  checklist: 'Checklist',
  addSchedule: 'Add schedule',
  nextDue: 'Next due',
  noPmSchedules: 'No PM schedules yet.',
  searchExtensions: 'Search telephone extensions (name, office, number, department)...',
  extension: 'Extension',
  nameOffice: 'Name / Office',
  noExtensions: 'No extensions registered.',
  faultTicketsTab: '🎫 Fault Tickets',
  preventiveMaintenanceTab: '🗓 Preventive Maintenance',
  extensionsTab: '☎️ Extensions',
  scanAssetQr: 'Scan Asset QR',
  scanAssetHint: 'Point camera at equipment QR or enter tag',
  enterAssetTag: 'Enter asset tag:',
  faultTicketSubmitted: 'Fault ticket submitted',
  slaCheckComplete: 'SLA check complete: {count} escalated',
  pmScheduleAdded: 'PM schedule added',
  pmTasksCreated: 'Created {count} PM task(s)',
  ticketUpdated: 'Ticket updated',
  rateFixPrompt: 'Rate the fix from 1 (poor, reopens ticket) to 5 (excellent):',
  optionalFeedbackComment: 'Optional feedback comment:',
  lowRatingReopened: 'Low rating reopened ticket for review',
  thankFeedback: 'Thank you for your feedback',
  daily: 'daily',
  weekly: 'weekly',
  monthly: 'monthly',
});
Object.assign(I18N.ur, {
  templatePickerTitle: 'آپ کون سا کام سنبھالتے ہیں؟',
  templatePreview: 'ٹمپلیٹ پیش منظر', templateApply: 'ٹمپلیٹ لگائیں',
  setupChecklist: 'سیٹ اپ چیک لسٹ', search: 'تلاش', searchPlaceholder: 'شعبے، ماڈیول، رجسٹر تلاش کریں...',
  departmentsReady: 'شعبے تیار ہیں', cameraRegisterReady: 'کیمرہ رجسٹر تیار ہے',
  firstCameraReady: 'پہلا کیمرہ شامل', firstEmployeeReady: 'پہلا ملازم شامل',
  fieldEditor: 'فیلڈ ایڈیٹر', simpleMode: 'سادہ', advancedMode: 'جدید',
  fieldSaved: 'محفوظ ✓', undo: 'واپس', fieldPreview: 'لائیو پیش منظر', moveUp: 'اوپر جائیں', moveDown: 'نیچے جائیں',
  urduLabel: 'اردو لیبل', urduLabelPlaceholder: 'مثلاً کیمرے کا نام',
  duplicateField: 'نقل بنائیں', hideField: 'چھپائیں / غیر فعال', basic: 'بنیادی', guidance: 'راهنمائی',
  typeSpecific: 'قسم کے مطابق', actions: 'اعمال',
  departments: 'شعبے', addDepartment: 'شعبہ شامل کریں', customDepartment: 'اپنا شعبہ…',
  departmentName: 'شعبے کا نام', departmentCode: 'شعبے کا کوڈ', customDepartmentConfirm: 'اس ترتیب کے لیے حذف کا طریقہ ابھی دستیاب نہیں ہے۔',
  inactiveDepartments: 'غیر فعال شعبے', deactivateDepartment: 'غیر فعال کریں', reviveDepartment: 'بحال کریں',
  deactivateDepartmentPrompt: 'اس شعبے کو غیر فعال کرنے کے لیے {code} یا {name} لکھیں۔',
  reviveDepartmentConfirm: 'یہ شعبہ غیر فعال ہے۔ {name} ({code}) بحال کریں؟',
  inactiveDepartmentOffer: 'یہ شعبہ پہلے سے موجود مگر غیر فعال ہے۔ {name} ({code}) بحال کریں؟',
  departmentRevived: 'شعبہ بحال ہو گیا', departmentDeactivated: 'شعبہ غیر فعال ہو گیا',
  departmentInactiveStatus: 'غیر فعال', noInactiveDepartments: 'کوئی غیر فعال شعبہ نہیں۔',
  departmentBlockers: 'غیر فعال نہیں ہو سکتا: {users} فعال ملازم، {tasks} کھلے ٹاسک، {tickets} کھلے خرابی ٹکٹ۔',
  departmentAdminProtected: 'ایڈمن شعبہ غیر فعال نہیں کیا جا سکتا۔',
  departmentConfirmationMismatch: 'تصدیق کے لیے شعبے کا کوڈ یا نام بالکل درست لکھیں۔',
  departmentExistingInactive: 'غیر فعال · بحال کر کے لگائیں', departmentExistingSkip: 'موجود · چھوڑیں',
  departmentCreate: 'بنائیں', departmentCurrentList: 'موجودہ شعبے', noActiveDepartments: 'کوئی فعال شعبہ نہیں۔',
  modules: 'ماڈیولز', moduleCameraWall: 'کیمرہ وال', moduleTelephone: 'ٹیلیفون ایکسچینج',
  moduleFleet: 'گاڑیاں و جی پی ایس', moduleSecurity: 'سیکیورٹی', moduleSupply: 'اسٹور و انڈینٹ',
  moduleTechnical: 'ٹیکنیکل', moduleClerical: 'دستاویزات و ڈاک', moduleAccounts: 'اکاؤنٹس و تنخواہیں',
  moduleToggleHint: 'ماڈیول کی دستیابی صارف کے کردار کی اجازت نہیں بدلتی۔',
  moduleChangeConfirm: 'کیا اس شعبے کے لیے {module} {action} کریں؟', enable: 'فعال', disable: 'غیر فعال',
  moduleEnabled: 'فعال کیا گیا', moduleDisabled: 'غیر فعال کیا گیا',
  moduleUnavailable: 'منتخب شعبے کے لیے یہ ماڈیول بند ہے۔',
  moduleAssignments: 'شعبے کے ماڈیول',
  moduleAssignmentsDescription: 'صرف مطلوبہ ماڈیول فعال کریں۔ صارفین کے کردار کی موجودہ اجازتیں برقرار رہیں گی۔',
  moduleFleetWorkerHint: 'فلیٹ دستیاب ہے، مگر لائیو پوزیشن کے لیے ٹریکار کی ترتیب اور چلتا ہوا سنک ورکر ضروری ہے۔',
  moduleCameraWorkerHint: 'کیمرہ وال دستیاب ہے؛ لائیو فیڈ کے لیے کیمرے کی ترتیب اور RTSP کے لیے گیٹ وے ضروری ہے۔',
  moduleReadOnly: 'ماڈیول کی ترتیبات صرف دیکھی جا سکتی ہیں۔',
  moduleTelephoneCustomHint: 'ٹیلیفون ایکسچینج صرف پہلے سے موجود SSR شعبے میں دستیاب ہے۔',
  setupCameraWall: 'کیمرہ وال ترتیب دیں', cameraWallReady: 'کیمرہ رجسٹر تیار ہے', noCameras: 'ابھی کوئی کیمرہ درج نہیں۔',
  showAllSections: 'تمام حصے دکھائیں', showFewerSections: 'کم حصے دکھائیں',
  cameraSetup: 'کیمرہ سیٹ اپ', cameraRegisterStatus: 'کیمرہ رجسٹر',
  requiredCameraFields: 'کیمرے کی لازمی فیلڈز', setupComplete: 'تیار', setupIncomplete: 'سیٹ اپ درکار ہے',
  cameraFieldName: 'کیمرے کا نام', cameraFieldStreamType: 'اسٹریم کی قسم', cameraFieldStreamUrl: 'اسٹریم یو آر ایل',
  openCameraWall: 'کیمرہ وال کھولیں', fleetSetup: 'فلیٹ سیٹ اپ', traccarStatus: 'ٹریکار کی ترتیب',
  workerStatus: 'شیڈولڈ ورکر', vehicleCount: 'گاڑیاں',
  cameraWallLoading: 'کیمرے لوڈ ہو رہے ہیں…', cameraWallUpdateAvailable: 'نیا ورژن دستیاب ہے · تازہ کریں',
  cameraHealthPending: 'صحت کی جانچ لوڈ ہو رہی ہے…', cameraHealthReady: 'صحت کی جانچ تازہ ہو گئی',
  cameraHealthUnavailable: 'صحت کی جانچ دستیاب نہیں',
  offlinePinPolicy: 'آف لائن ڈیوائس پن پالیسی',
  offlinePinPolicyDescription: 'یہ صرف آئندہ کی پالیسی محفوظ کرتی ہے۔ ڈیوائس اندراج اور والٹ مکمل ہونے تک آف لائن اَن لاک فعال نہیں ہوگا۔',
  offlinePinPolicyEnabled: 'اہل عملے کو آف لائن پن کے لیے ڈیوائس اندراج کی اجازت دیں',
  offlinePinRetention: 'کیش اور آؤٹ باکس کی زیادہ سے زیادہ مدت (دن)',
  offlinePinRetentionHint: '۱ تا ۷ دن منتخب کریں۔ پہلے سے مقرر مدت ۷ دن ہے۔',
  offlinePinAllowedRoles: 'اہل کردار: ہیڈ، سپروائزر، اسٹاف اور فیلڈ۔ اونر، آئی ٹی ایڈمن، آڈیٹر اور وسیع رسائی والے کردار شامل نہیں۔',
  offlinePinSave: 'آف لائن پن پالیسی محفوظ کریں',
  offlinePinSaved: 'آف لائن پن پالیسی محفوظ ہو گئی',
  offlinePinConfirmEnable: 'آئندہ ڈیوائس اندراج کے لیے آف لائن پن پالیسی فعال کریں؟',
  offlinePinConfirmDisable: 'آف لائن پن پالیسی بند کریں؟',
  offlinePinDevices: 'آف لائن پن ڈیوائسز',
  offlinePinDevicesDescription: 'درج شدہ ڈیوائسز کا انتظام کریں۔ ڈیوائس منسوخ کرنے سے اس کے منسلک سرور سیشن فوراً ختم ہوں گے؛ آف لائن ڈیوائس کو دور سے مٹایا نہیں جا سکتا۔',
  offlinePinDevicesRedacted: 'آڈیٹر کا منظر محدود اور صرف مطالعے کے لیے ہے۔',
  offlinePinDeviceUser: 'صارف',
  offlinePinDeviceName: 'ڈیوائس کا نام',
  offlinePinDeviceCreated: 'اندراج',
  offlinePinDeviceLastSeen: 'آخری بار دیکھی گئی',
  offlinePinDeviceStatus: 'حالت',
  offlinePinDeviceActive: 'فعال',
  offlinePinDeviceRevoked: 'منسوخ',
  offlinePinDeviceRevoke: 'منسوخ کریں',
  offlinePinDeviceNoRecords: 'کوئی ڈیوائس درج نہیں۔',
  offlinePinDeviceConfirmRevoke: '{name} کو منسوخ کر کے اس کے منسلک سیشن فوراً ختم کریں؟',
  offlinePinDevicePasswordPrompt: 'ڈیوائس منسوخ کرنے کی تصدیق کے لیے اپنا موجودہ پاس ورڈ درج کریں:',
  offlineSnapshotUnavailable: 'محفوظ آف لائن سیشن دستیاب یا ان لاک نہیں۔ جاری رکھنے کے لیے آن لائن سائن ان کریں۔',
  offlineLoginNetworkError: 'آپ آف لائن لگ رہے ہیں۔ سائن اِن کے لیے انٹرنیٹ کنکشن چاہیے۔',
  addFirstCamera: 'پہلا کیمرہ شامل کریں', noRegisters: 'ابھی کوئی رجسٹر نہیں۔', createFirstRegister: 'پہلا رجسٹر بنائیں',
  noEmployees: 'اس شعبے میں ابھی کوئی ملازم نہیں۔', addFirstEmployee: 'پہلا ملازم شامل کریں',
  clerical: 'دستاویزات و ڈاک', documents: 'دستاویزات', templates: 'نمونے', dispatch: 'ڈائری / ڈاک',
  accounts: 'اکاؤنٹس و تنخواہیں', chart: 'اکاؤنٹس چارٹ', trialBalance: 'ٹرائل بیلنس',
  accountingDocuments: 'مالی دستاویزات', newAccountingDocument: 'نیا واؤچر / جرنل',
  invoice: 'انوائس', receipt: 'رسید', voucher: 'واؤچر', journal: 'جرنل',
  accountCode: 'اکاؤنٹ کوڈ', accountName: 'اکاؤنٹ کا نام', accountType: 'اکاؤنٹ کی قسم',
  asset: 'اثاثہ', liability: 'واجبات', equity: 'سرمایہ', income: 'آمدن', expense: 'خرچ',
  debit: 'ڈیبٹ (PKR)', credit: 'کریڈٹ (PKR)', counterparty: 'پارٹی', memo: 'تفصیل', documentDate: 'دستاویز کی تاریخ',
  addLine: 'لائن شامل کریں', approved: 'منظور شدہ', returned: 'واپس کیا گیا', posted: 'پوسٹ شدہ', draft: 'مسودہ', review: 'جائزے میں',
  post: 'لیجر میں پوسٹ کریں', reverse: 'ریورسل بنائیں', closePeriod: 'مدت بند کریں',
  totalDebits: 'کل ڈیبٹ', totalCredits: 'کل کریڈٹ', balanced: 'متوازن', notBalanced: 'غیر متوازن',
  payroll: 'تنخواہ', payrollProfiles: 'تنخواہ پروفائل', monthlySalary: 'ماہانہ تنخواہ (PKR)', payMonth: 'تنخواہ کا مہینہ',
  expenseAccount: 'تنخواہ خرچ اکاؤنٹ', payableAccount: 'قابلِ ادائیگی تنخواہ اکاؤنٹ', deductionsAccount: 'کٹوتی اکاؤنٹ',
  absenceSummary: 'حاضری و غیر حاضری', scheduledDays: 'مقررہ دن', presentDays: 'حاضر', absenceDays: 'غیر حاضر',
  approvedLeaveDays: 'منظور شدہ چھٹی', allowance: 'الاؤنس (PKR)', deduction: 'کٹوتی (PKR)', netPay: 'خالص تنخواہ (PKR)',
  createPayrun: 'پے رن بنائیں', noChartAccounts: 'دستاویزات سے پہلے اکاؤنٹس چارٹ بنائیں۔',
  noAccountingDocuments: 'ابھی مالی دستاویزات نہیں۔', noPayrollRuns: 'ابھی پے رن نہیں۔',
  closePeriodConfirm: 'یہ اکاؤنٹنگ مدت بند کریں؟ اسے دوبارہ نہیں کھولا جا سکے گا۔',
  employee: 'ملازم', department: 'شعبہ', from: 'سے', to: 'تک', type: 'قسم',
  active: 'فعال', archived: 'غیر فعال', noData: 'کوئی ریکارڈ موجود نہیں۔',
  newDocument: 'نئی دستاویز', newTemplate: 'نمونہ بنائیں', referenceNo: 'حوالہ نمبر', subject: 'موضوع',
  sender: 'بھیجنے والا', recipient: 'وصول کنندہ', direction: 'قسم', incoming: 'موصولہ', outgoing: 'ارسال شدہ',
  status: 'حالت', assignedTo: 'ذمہ دار', dueDate: 'آخری تاریخ', save: 'محفوظ کریں', cancel: 'منسوخ',
  create: 'بنائیں', edit: 'ترمیم', view: 'دیکھیں', submitReview: 'جائزے کے لیے بھیجیں', approve: 'منظور',
  returnForChanges: 'ترمیم کے لیے واپس', issue: 'جاری کریں', uploadPdf: 'پی ڈی ایف اپ لوڈ کریں', printPreview: 'پرنٹ پیش منظر',
  downloadPdf: 'پی ڈی ایف ڈاؤن لوڈ', docDraft: 'مسودہ', docReview: 'جائزے میں', docApproved: 'منظور شدہ',
  docReturned: 'واپس کیا گیا', docIssued: 'جاری شدہ', printHelp: 'اس پیش منظر کو پی ڈی ایف میں پرنٹ کریں، پھر جائزے کے لیے اپ لوڈ کریں۔',
  fieldSchema: 'فیلڈز JSON', templateBody: 'نمونے کا متن', templateExample: 'مثال: محترم {{recipient}}، {{subject}}',
  directionIncoming: 'موصولہ', directionOutgoing: 'ارسال شدہ', registered: 'درج', inProgress: 'جاری',
  replied: 'جواب دیا', closed: 'بند', filed: 'محفوظ', noDocuments: 'ابھی کوئی دستاویز نہیں۔',
  noDispatch: 'ابھی ڈاک کا کوئی اندراج نہیں۔', noTemplates: 'ابھی کوئی نمونہ نہیں۔ منتظم بنا سکتا ہے۔',
  description: 'تفصیل', archive: 'غیر فعال کریں',
  installApp: 'ایپ انسٹال کریں',
  reasonForReturn: 'واپسی کی وجہ:',
  logoutQueuedTitle: 'چیٹ اپ ڈیٹس زیرِ التوا',
  logoutQueuedMessage: 'آپ کے {messages} پیغامات اور {other} دیگر اپ ڈیٹس زیرِ التوا ہیں۔ لاگ آؤٹ کرنے سے یہ اور اس اکاؤنٹ کی محفوظ چیٹ اس ڈیوائس سے حذف ہو جائے گی۔',
  logoutQueuedConfirm: 'حذف کر کے لاگ آؤٹ',
  logoutPendingNotice: 'Secure sign-out jari hai...',
  logoutPendingOffline: 'Secure sign-out jari hai... انٹرنیٹ سے جڑیں؛ لاگ آؤٹ خود دوبارہ کوشش کرے گا۔',
  logoutPendingFailed: 'Secure sign-out jari hai... سرور لاگ آؤٹ کی تصدیق نہیں ہوئی؛ اگلی لاگ اِن کوشش یا آن لائن ایونٹ پر دوبارہ کوشش ہوگی۔',
  playVoiceNote: 'وائس نوٹ چلائیں',
  voiceOfflineReason: 'آڈیو محفوظ نہیں، اس لیے آف لائن وائس نوٹ نہیں چل سکتا۔',
  attachImage: 'تصویر منسلک کریں',
  attachmentOfflineReason: 'منسلکات صرف آن لائن اپ لوڈ ہو سکتی ہیں۔',
  attachmentUnavailableReason: 'چیٹ منسلکات ابھی دستیاب نہیں ہیں۔',
  attachmentStorageNotDurableReason: 'چیٹ منسلکات ابھی دستیاب نہیں ہیں۔',
  attachmentStorageUnavailableReason: 'چیٹ منسلکات ابھی دستیاب نہیں ہیں۔',
  chatLoading: 'چیٹ لوڈ ہو رہی ہے…',
  chatLoadFailed: 'یہ چیٹ لوڈ نہیں ہو سکی۔ دوبارہ کوشش کے لیے بورڈ منتخب کریں۔',
  attachmentNotReadyReason: 'منسلکات ابھی تیار نہیں۔ اپ ڈیٹ کے بعد دوبارہ کوشش کریں۔',
  voiceStorageNotDurableReason: 'وائس نوٹس کے لیے سرور اسٹوریج درکار ہے، جو اس تعیناتی میں دستیاب نہیں۔',
  voiceStorageUnavailableReason: 'وائس نوٹس کے لیے قابلِ تحریر سرور اسٹوریج درکار ہے، جو فی الحال دستیاب نہیں۔',
  voiceStorageNotConfiguredReason: 'وائس نوٹس کے لیے نجی اسٹوریج بکٹ اور سرور کنفیگریشن درکار ہے۔',
  voiceStorageHealthFailedReason: 'نجی وائس نوٹ اسٹوریج سے فی الحال رابطہ نہیں ہو رہا۔',
  attachmentSizeError: 'تصویر 5 ایم بی یا اس سے چھوٹی ہونی چاہیے۔',
  attachmentTypeError: 'JPEG، PNG یا WebP تصویر منتخب کریں۔',
  uploadingAttachment: 'اپ لوڈ اور اسکین ہو رہا ہے…',
  attachmentReady: 'اسکین مکمل، بھیجنے کے لیے تیار',
  removeAttachment: 'منسلکہ ہٹائیں',
  attachmentView: 'تصویر دیکھیں',
  attachmentScanFailed: 'اپ لوڈ مسترد یا قرنطینہ ہوا۔ جاری رکھنے سے پہلے اسے ہٹائیں۔',
  fieldFileChoose: 'فائل منتخب کریں',
  fieldFileView: 'فائل دیکھیں',
  fieldFileRemove: 'فائل ہٹائیں',
  fieldFileStored: 'محفوظ فائل',
  fieldFileUploadFailed: 'یہ فائل اپ لوڈ نہیں ہو سکی۔',
  fieldFileDownloadFailed: 'یہ فائل نہیں کھل سکی۔',
  fieldFileUploading: 'فائل اپ لوڈ ہو رہی ہے…',
  fieldFileSizeError: 'فائل 3 ایم بی سے چھوٹی ہونی چاہیے۔',
  fieldFileNotScanned: 'فائلوں کا میل ویئر اسکین نہیں ہوتا۔ صرف قابلِ اعتماد فائلیں اپ لوڈ کریں۔',
  fieldFileStorageNotDurable: 'اس تعیناتی میں نجی فائل اسٹوریج دستیاب نہیں۔',
  fieldFileStorageUnavailable: 'نجی فائل اسٹوریج فی الحال دستیاب نہیں۔',
  orphanFieldFiles: 'بے ربط کسٹم فیلڈ فائلیں',
  orphanFieldFilesDescription: 'صرف ڈرائی رن رپورٹ۔ کوئی فائل حذف نہیں ہوگی۔',
  orphanFieldFilesAuditor: 'آڈیٹر رپورٹ محدود اور صرف مطالعے کے لیے ہے۔',
  orphanFieldFile: 'فائل',
  orphanFieldFileField: 'فیلڈ',
  orphanFieldFileSize: 'سائز',
  orphanFieldFileCreated: 'بنائی گئی',
  orphanFieldFileUploader: 'اپ لوڈ کرنے والا',
  orphanFieldFilesNone: 'کوئی بے ربط کسٹم فیلڈ فائل نہیں ملی۔',
  orphanFieldFilesNeedDecision: 'مستقبل کی صفائی پالیسی منظوری چاہتی ہے؛ خودکار حذف فعال نہیں ہے۔',
  chooseDepartment: 'شعبہ منتخب کریں',
  optional: 'اختیاری',
  departmentCreated: 'شعبہ بن گیا',
  liveEmployees: 'ملازمین',
  workingNow: 'ابھی کام پر',
  onBreak: 'وقفے پر',
  blocked: 'رکا ہوا',
  notStartedIdle: 'شروع نہیں / فارغ',
  overdueTasks: 'تاخیر والے ٹاسک',
  liveViewHint: 'لائیو منظر۔ {minutes} منٹ تک اپ ڈیٹ نہ دینے والے کام کرتے ملازم کو نشان زد کیا جائے گا۔',
  openTasks: 'کھلے',
  overdue: 'تاخیر',
  progressDone: 'مکمل',
  estimated: 'اندازاً',
  noOpenTask: 'کوئی کھلا ٹاسک نہیں',
  lastUpdate: 'آخری اپ ڈیٹ',
  never: 'کبھی نہیں',
  minutesAgo: '{minutes} منٹ پہلے',
  noEmployeesDepartment: 'اس شعبے میں ابھی کوئی ملازم نہیں۔',
  noActivityToday: 'آج کی کوئی سرگرمی درج نہیں۔',
  statusNotStarted: 'شروع نہیں ہوا',
  statusInProgress: 'جاری',
  statusPaused: 'روکا ہوا',
  statusBlocked: 'رکا ہوا',
  statusReview: 'جائزے کا منتظر',
  statusDone: 'مکمل',
  stateWorking: 'کام پر',
  stateBreak: 'وقفے پر',
  stateBlocked: 'رکا ہوا',
  stateReview: 'جائزے میں',
  stateAssigned: 'مقرر',
  stateIdle: 'فارغ',
  priorityUrgent: 'فوری',
  priorityHigh: 'زیادہ',
  priorityNormal: 'معمول',
  priorityLow: 'کم',
  due: 'آخری تاریخ',
  start: 'شروع کریں',
  pause: 'روکیں',
  finishedAction: 'مکمل',
  whyBlocked: 'یہ کیوں رکا ہوا ہے؟ (لازمی)',
  allEmployees: 'تمام ملازمین',
  anyPriority: 'ہر ترجیح',
  noOpenTasks: '🎉 کوئی کھلا ٹاسک نہیں۔ لطف اٹھائیں!',
  copyQr: 'کیو آر کاپی کریں',
  noActiveEmployees: 'کوئی فعال ملازم نہیں۔',
  attendanceQrCopied: 'حاضری کا کیو آر متن کاپی ہو گیا',
  attendanceQrTitle: 'حاضری کیو آر',
  attendanceQrPayload: 'کیو آر متن: {payload}',
  enterAttendanceQr: 'حاضری کیو آر درج کریں ({payload}):',
  useCode: 'کوڈ استعمال کریں',
  saved: 'محفوظ',
  reasonAttendanceFor: 'اس ملازم کی طرف سے حاضری درج کرنے کی وجہ:',
  gpsUnavailable: 'اس براؤزر میں جی پی ایس مقام دستیاب نہیں',
  gpsReadFailed: 'جی پی ایس مقام نہیں پڑھا جا سکا',
  channel: 'چینل',
  attempts: 'کوششیں',
  error: 'خرابی',
  updated: 'اپ ڈیٹ',
  templateTitle: 'سانچے کا عنوان',
  english: 'انگریزی',
  off: 'بند',
  createShift: 'شفٹ بنائیں',
  shiftName: 'شفٹ کا نام',
  addShift: 'شفٹ شامل کریں',
  assignPost: 'مقام مقرر کریں',
  shift: 'شفٹ',
  rosterPost: 'مقام',
  note: 'نوٹ',
  assign: 'مقرر کریں',
  createShiftBeforePosts: 'مقام مقرر کرنے سے پہلے شفٹ بنائیں۔',
  unassigned: 'غیر مقرر',
  noPostAssigned: 'کوئی مقام مقرر نہیں',
  noEmployeesFound: 'کوئی ملازم نہیں ملا۔',
  remove: 'ہٹائیں',
  shiftCreated: 'شفٹ بن گئی',
  rosterAssigned: 'روسٹر مقرر ہو گیا',
  rosterRemoved: 'روسٹر کی تعیناتی ہٹا دی گئی',
  requestLeave: 'چھٹی کی درخواست',
  annual: 'سالانہ',
  sick: 'بیماری',
  personal: 'ذاتی',
  unpaid: 'بلا معاوضہ',
  other: 'دیگر',
  through: 'تک',
  reason: 'وجہ',
  leaveReasonPlaceholder: 'درخواست کی مختصر وجہ لکھیں',
  submitRequest: 'درخواست جمع کریں',
  reviewerNote: 'جائزہ لینے والے کا نوٹ',
  decisionReason: 'فیصلے کی وجہ',
  reviewedBy: 'جائزہ لیا',
  reject: 'مسترد کریں',
  cancelRequest: 'درخواست منسوخ کریں',
  noLeaveRequests: 'ابھی چھٹی کی کوئی درخواست نہیں۔',
  leaveSubmitted: 'چھٹی کی درخواست جمع ہو گئی',
  rejectLeavePrompt: 'چھٹی کی درخواست مسترد کرنے کی وجہ:',
  optionalReviewerNote: 'جائزہ لینے والے کا اختیاری نوٹ:',
  leaveApproved: 'چھٹی منظور ہو گئی',
  leaveRejected: 'چھٹی مسترد ہو گئی',
  leaveCancelled: 'چھٹی کی درخواست منسوخ ہو گئی',
  setupIntro: 'یہاں کی تمام ترتیب شعبہ خود طے کرتا ہے؛ پروگرامر کی ضرورت نہیں۔ تبدیلیاں پورے شعبے پر فوراً لاگو ہوتی ہیں۔',
  fieldName: 'فیلڈ کا نام',
  fieldNamePlaceholder: 'مثلاً کیمرے کا نام',
  fieldLabelHelp: 'وہ لیبل درج کریں جو صارفین کو نظر آئے گا۔',
  fieldType: 'فیلڈ کی قسم',
  chooseDataType: 'ڈیٹا کی قسم منتخب کریں۔',
  fieldOptions: 'فیلڈ کے اختیارات',
  optionsPlaceholder: 'اختیارات (الف، ب، ج)',
  selectOptionsHelp: 'منتخب فیلڈ کے لیے اختیارات کوما سے الگ درج کریں۔',
  lookupRegister: 'رجسٹر تلاش کریں',
  fieldFormula: 'فیلڈ کا فارمولا',
  formulaPlaceholder: 'مثلاً hours*rate',
  formulaHelp: 'فیلڈ کیز اور بنیادی حساب استعمال کریں۔',
  expiryAlertDays: 'میعاد ختم ہونے کے الرٹ کے دن (تاریخ والی فیلڈز)',
  required: 'لازمی',
  addField: 'فیلڈ شامل کریں',
  noFieldsYet: 'ابھی فیلڈز نہیں۔ نیچے پہلی فیلڈ شامل کریں۔',
  employeeExpiryDates: 'ملازمین کی میعاد ختم ہونے کی تاریخیں',
  field: 'فیلڈ',
  expiryDate: 'میعاد کی تاریخ',
  alertThresholds: 'الرٹ کی حدیں',
  noEmployeeDateFields: 'ملازم کی تاریخ والی کوئی فیلڈ نہیں۔',
  expiredDaysAgo: '{days} دن پہلے میعاد ختم',
  dueToday: 'آج آخری دن',
  daysLeft: '{days} دن باقی',
  invalidDate: 'غلط تاریخ',
  notSet: 'درج نہیں',
  name: 'نام',
  username: 'صارف نام',
  role: 'کردار',
  trades: 'ہنر',
  expiry: 'میعاد',
  directSupervisor: 'براہِ راست سپروائزر',
  employeeData: 'ملازم کا ڈیٹا',
  account: 'اکاؤنٹ',
  unavailableAssignment: 'تعیناتی دستیاب نہیں',
  none: 'کوئی نہیں',
  editTrades: 'ہنر میں ترمیم',
  editFields: 'فیلڈز میں ترمیم',
  resetPassword: 'پاس ورڈ ری سیٹ',
  employeeFullName: 'ملازم کا پورا نام',
  employeeUsername: 'ملازم کا صارف نام',
  employeePassword: 'ملازم کا پاس ورڈ',
  atLeast12Characters: 'کم از کم 12 حروف',
  fieldWorker: 'فیلڈ ورکر',
  staff: 'اسٹاف',
  supervisor: 'سپروائزر',
  head: 'ہیڈ',
  noTrade: 'کوئی ہنر نہیں',
  addEmployee: 'ملازم شامل کریں',
  tradesTypes: 'ہنر / کاریگروں کی اقسام',
  noItems: 'کوئی نہیں',
  newTradeName: 'نئے ہنر کا نام',
  newTradePlaceholder: 'نیا ہنر (مثلاً ویلڈر، پینٹر، مستری)',
  addTrade: 'ہنر شامل کریں',
  fieldMode: 'فیلڈ موڈ',
  extraTaskFields: 'ہر ٹاسک کی اضافی فیلڈز',
  employeeCustomFields: 'ملازم کی کسٹم فیلڈز',
  registersOwnFunctions: 'رجسٹر (آپ کے اپنے کام)',
  clone: 'نقل بنائیں',
  newRegisterIcon: 'نئے رجسٹر کا آئیکن',
  newRegisterName: 'نئے رجسٹر کا نام',
  newRegisterPlaceholder: 'نیا رجسٹر (مثلاً کاریگر جاب کارڈ، باغ کا لاگ)',
  createRegister: 'رجسٹر بنائیں',
  registerPreset: 'رجسٹر کا تیار سانچہ',
  applyPreset: 'سانچہ لگائیں',
  registerHelp: 'رجسٹر بنانے کے بعد اوپر اس کی فیلڈز شامل کریں، پھر رجسٹر مینو سے استعمال کریں۔',
  registerRules: 'رجسٹر کے قواعد',
  ruleName: 'قاعدے کا نام',
  register: 'رجسٹر',
  trigger: 'محرک',
  statusStaysUnchanged: 'حالت تبدیل نہ ہو',
  dateWithinWindow: 'تاریخ مقررہ مدت میں ہو',
  statusTrigger: 'حالت کا محرک',
  statusField: 'حالت کی فیلڈ',
  statusValue: 'حالت کی قدر',
  daysUnchanged: 'تبدیلی کے بغیر دن',
  dateWindow: 'تاریخ کی مدت',
  dateField: 'تاریخ کی فیلڈ',
  daysBefore: 'پہلے کے دن',
  additionalCondition: 'اضافی شرط (اختیاری)',
  operator: 'عمل',
  equals: 'برابر ہے',
  doesNotEqual: 'برابر نہیں',
  contains: 'شامل ہے',
  isNotEmpty: 'خالی نہیں',
  isEmpty: 'خالی ہے',
  value: 'قدر',
  action: 'عمل',
  createFollowUpTask: 'فالو اپ ٹاسک بنائیں',
  sendInAppAlert: 'ایپ میں الرٹ بھیجیں',
  taskTitleAlertMessage: 'ٹاسک کا عنوان / الرٹ پیغام',
  recordValuePlaceholder: 'ریکارڈ کی قدر شامل کرنے کے لیے {{field_key}} استعمال کریں',
  saveRule: 'قاعدہ محفوظ کریں',
  useInAppNotification: 'ایپ کی مختصر اطلاع',
  ruleSaved: 'قاعدہ محفوظ ہو گیا',
  exportConfiguration: 'ترتیب برآمد کریں',
  importConfiguration: 'ترتیب درآمد کریں',
  historyRestore: 'تاریخ / بحالی',
  nameHeader: 'نام',
  usernameHeader: 'صارف نام',
  roleHeader: 'کردار',
  tradesHeader: 'ہنر',
  setupTitle: 'سیٹ اپ',
  createDepartmentConfirm: '{name} ({code}) بنائیں؟',
  departmentNameInvalid: 'شعبے کا نام 2 تا 60 حروف کا ہونا چاہیے',
  departmentCodeInvalid: 'شعبے کا کوڈ 2 تا 8 حروف یا اعداد کا ہونا چاہیے',
  departmentChoiceRequired: 'شعبہ منتخب کریں',
  sampleCustomDepartment: 'مثلاً کوالٹی کنٹرول',
  statusLabel: 'حالت',
  visitorOpen: 'کھلا',
  notificationLanguage: 'زبان',
  fieldType_text: 'متن',
  fieldType_textarea: 'طویل متن',
  fieldType_number: 'عدد',
  fieldType_date: 'تاریخ',
  fieldType_datetime: 'تاریخ اور وقت',
  fieldType_time: 'وقت',
  fieldType_select: 'انتخاب',
  fieldType_multiselect: 'متعدد انتخاب',
  fieldType_checkbox: 'چیک باکس',
  fieldType_phone: 'فون',
  fieldType_url: 'یو آر ایل',
  fieldType_email: 'ای میل',
  fieldType_currency: 'کرنسی',
  fieldType_percent: 'فیصد',
  fieldType_rating: 'درجہ بندی',
  fieldType_lookup_user: 'صارف تلاش',
  fieldType_lookup_trade: 'ہنر تلاش',
  fieldType_lookup_record: 'رجسٹر ریکارڈ تلاش',
  fieldType_calculated: 'حساب شدہ',
  fieldType_section: 'سیکشن',
  fieldType_signature_text: 'دستخطی متن',
  fieldType_geo: 'مقام',
  fieldType_qr_code: 'کیو آر کوڈ',
  ownerRole: 'اونر',
  itadminRole: 'آئی ٹی ایڈمن',
  auditorRole: 'آڈیٹر',
  merge: 'ضم کریں',
  fields: 'فیلڈز',
  days: 'دن',
  expired: 'میعاد ختم',
  expiringSoon: 'میعاد قریب',
  template: 'سانچہ',
  urduLanguage: 'اردو',
  statusPending: 'زیرِ التوا',
  statusSent: 'بھیج دیا گیا',
  statusFailed: 'ناکام',
  statusDead: 'مستقل ناکام',
  statusRetry: 'دوبارہ کوشش',
  statusOptedIn: 'رضامندی دی گئی',
  statusOptedOut: 'رضامندی واپس',
  task: 'ٹاسک',
  move: 'منتقل کریں',
  fieldLabel: 'فیلڈ کا لیبل',
  hintPlaceholder: 'اشارہ / جگہ دار متن',
  helpLine: 'مدد کی سطر',
  defaultValue: 'پہلے سے طے شدہ قدر',
  optionsComma: 'اختیارات (کوما سے الگ)',
  formula: 'فارمولا',
  changingTypeWarning: 'قسم تبدیل کرنے سے موجودہ ریکارڈ متاثر ہو سکتے ہیں۔',
  savedValuesTypeLocked: 'محفوظ قدر(یں)؛ قسم کی تبدیلی بند',
  noSavedValuesTypeAvailable: 'کوئی محفوظ قدر نہیں؛ قسم تبدیل کی جا سکتی ہے',
  chooseOption: 'ایک اختیار منتخب کریں',
  preview: 'پیش منظر',
  typeChangeUnsafe: 'موجودہ قدروں کو محفوظ طریقے سے تبدیل نہیں کیا جا سکتا',
  fieldSavedUndo: 'محفوظ ✓ · ترتیب کی تاریخ میں واپسی دستیاب ہے',
  fieldDuplicated: 'فیلڈ کی نقل بن گئی',
  fieldHidden: 'فیلڈ چھپا دی گئی',
  fieldArchivedConfirm: 'فیلڈ "{field}" محفوظ شدہ بنائیں؟ موجودہ ریکارڈ کی قدریں محفوظ مگر پوشیدہ رہیں گی۔',
  registerPreview: 'پیش منظر',
  registerPreviewTitle: 'پیش منظر',
  existingSkip: 'موجود · چھوڑیں',
  noRegistersInTemplate: 'اس سانچے میں کوئی رجسٹر نہیں۔',
  templateApplied: 'سانچہ لاگو ہو گیا',
  by: 'کی طرف سے',
  nothingPending: 'کچھ زیرِ التوا نہیں۔ 🎉',
  endOfDayReview: 'دن کے اختتام کا جائزہ',
  open: 'کھلا',
  print: 'پرنٹ',
  closeDayCarryForward: 'دن بند کریں اور نامکمل کام آگے بھیجیں',
  tasksInPlay: 'جاری ٹاسک',
  completed: 'مکمل',
  completionRate: 'تکمیل کی شرح',
  pending: 'زیرِ التوا',
  waitingReview: 'جائزے کا منتظر',
  timeWorked: 'کام کا وقت',
  byEmployee: 'ملازم کے لحاظ سے',
  assigned: 'مقرر',
  done: 'مکمل',
  overdueHeader: 'تاخیر والے',
  averageProgress: 'اوسط پیش رفت',
  noDataForDay: 'اس دن کا کوئی ڈیٹا نہیں۔',
  byTrade: 'ہنر کے لحاظ سے',
  noTradeData: 'اس دن ہنر کا کوئی ڈیٹا نہیں۔',
  blockersDecision: 'فیصلے کے منتظر مسائل',
  who: 'کون',
  wasDue: 'آخری تاریخ',
  suggestedPlan: 'کے لیے تجویز کردہ منصوبہ',
  owner: 'ذمہ دار',
  whyRanked: 'اس ترتیب کی وجہ',
  closeDayConfirm: 'یہ دن بند کریں؟ چلتے ٹائمر رک جائیں گے اور تمام نامکمل ٹاسک آگے منتقل ہوں گے۔',
  dayClosed: 'دن بند ہو گیا۔ {count} ٹاسک آگے منتقل ہوئے۔',
  lowStockAlert: 'کم اسٹاک دوبارہ منگوانے کا الرٹ:',
  addStoreItem: 'اسٹور کی چیز شامل کریں',
  itemCode: 'چیز کا کوڈ',
  itemName: 'چیز کا نام',
  category: 'زمرہ',
  unit: 'اکائی',
  minimumStock: 'کم از کم اسٹاک',
  openingStock: 'ابتدائی اسٹاک',
  rackLocation: 'ریک / مقام',
  addItem: 'چیز شامل کریں',
  code: 'کوڈ',
  inStock: 'اسٹاک میں',
  min: 'کم از کم',
  noStoreItems: 'اسٹور کی کوئی چیز موجود نہیں۔',
  requestStoreIndent: 'اسٹور انڈینٹ کی درخواست',
  quantity: 'مقدار',
  purpose: 'مقصد',
  purposePlaceholder: 'یہ چیز کہاں یا کیوں درکار ہے؟',
  submitIndent: 'انڈینٹ جمع کریں',
  noIndents: 'کوئی انڈینٹ نہیں۔',
  requestedBy: 'کی طرف سے',
  issued: 'جاری',
  issueStock: 'اسٹاک جاری کریں',
  recordGrn: 'GRN درج کریں (موصول شدہ سامان)',
  quantityReceived: 'موصولہ مقدار',
  grnRefNo: 'GRN حوالہ نمبر',
  vendor: 'فراہم کنندہ',
  postGrn: 'GRN درج کریں',
  time: 'وقت',
  movementType: 'قسم',
  delta: 'فرق',
  balance: 'باقی',
  refNote: 'حوالہ / نوٹ',
  noStockMovements: 'اسٹاک کی کوئی نقل و حرکت نہیں۔',
  submitPhysicalCount: 'اسٹاک کی جسمانی گنتی جمع کریں',
  physicalQuantity: 'جسمانی مقدار',
  recordCount: 'گنتی درج کریں',
  system: 'سسٹم',
  physical: 'جسمانی',
  variance: 'فرق',
  countedBy: 'گنتی کرنے والا',
  approveAdjustment: 'تبدیلی منظور کریں',
  noStockTakeCounts: 'اسٹاک گنتی کا کوئی ریکارڈ نہیں۔',
  storeItemAdded: 'اسٹور کی چیز شامل ہو گئی',
  indentSubmitted: 'انڈینٹ جمع ہو گیا',
  grnPosted: 'GRN درج ہو گیا',
  stockCountRecorded: 'اسٹاک کی گنتی درج ہو گئی',
  rejectIndentPrompt: 'انڈینٹ مسترد کرنے کی وجہ:',
  optionalNote: 'اختیاری نوٹ:',
  indentUpdated: 'انڈینٹ اپ ڈیٹ ہو گیا',
  stockIssued: 'اسٹاک جاری کر دیا گیا',
  stockTakeUpdated: 'اسٹاک گنتی اپ ڈیٹ ہو گئی',
  tabsItemsAlerts: '📦 اشیا اور الرٹس',
  tabsIndents: '📝 انڈینٹس',
  tabsGrnLedger: '📒 GRN اور لیجر',
  tabsStockTake: '📋 اسٹاک گنتی',
  tabRequestMyIndents: '📝 درخواست اور میرے انڈینٹس',
  statusRequested: 'درخواست شدہ',
  grn: 'GRN',
  piece: 'عدد',
  reportFault: 'خرابی کی رپورٹ (20 سیکنڈ کی درخواست)',
  faultProblem: 'خرابی / مسئلہ',
  location: 'مقام',
  assetCodeQr: 'اثاثہ کوڈ / کیو آر',
  optionalAssetTag: 'اختیاری اثاثہ ٹیگ',
  priority: 'ترجیح',
  assignTechnician: 'ٹیکنیشن مقرر کریں',
  autoSupervisor: 'خودکار (سپروائزر)',
  details: 'تفصیلات',
  faultDescription: 'خرابی کی مختصر تفصیل',
  submitFaultTicket: 'خرابی ٹکٹ جمع کریں',
  checkSlaEscalate: 'SLA چیک کریں اور تاخیر آگے بھیجیں',
  tag: 'ٹیگ',
  tech: 'ٹیکنیشن',
  sla: 'SLA',
  escalated: 'آگے بھیجا گیا',
  slaOverdue: 'SLA میں تاخیر',
  rating: 'درجہ',
  onTheWay: 'راستے میں',
  working: 'کام جاری',
  markFixed: 'درست نشان لگائیں',
  rateFix: 'حل کو درجہ دیں (1–5 ★)',
  noFaultTickets: 'ابھی خرابی کا کوئی ٹکٹ نہیں۔',
  preventiveMaintenanceSchedules: 'احتیاطی دیکھ بھال کے شیڈول',
  runDuePmTasks: 'مقررہ PM ٹاسک چلائیں',
  assetName: 'اثاثے کا نام',
  assetCode: 'اثاثے کا کوڈ',
  frequency: 'تکرار',
  nextRunDate: 'اگلی تاریخ',
  assignTo: 'ذمہ دار',
  supervisorSelf: 'سپروائزر / خود',
  checklist: 'چیک لسٹ',
  addSchedule: 'شیڈول شامل کریں',
  nextDue: 'اگلی مقررہ تاریخ',
  noPmSchedules: 'احتیاطی دیکھ بھال کا کوئی شیڈول نہیں۔',
  searchExtensions: 'ٹیلیفون ایکسٹینشن تلاش کریں (نام، دفتر، نمبر، شعبہ)...',
  extension: 'ایکسٹینشن',
  nameOffice: 'نام / دفتر',
  noExtensions: 'کوئی ایکسٹینشن درج نہیں۔',
  faultTicketsTab: '🎫 خرابی کے ٹکٹ',
  preventiveMaintenanceTab: '🗓 احتیاطی دیکھ بھال',
  extensionsTab: '☎️ ایکسٹینشنز',
  scanAssetQr: 'اثاثے کا کیو آر اسکین کریں',
  scanAssetHint: 'آلے کے کیو آر پر کیمرہ رکھیں یا ٹیگ درج کریں',
  enterAssetTag: 'اثاثے کا ٹیگ درج کریں:',
  faultTicketSubmitted: 'خرابی ٹکٹ جمع ہو گیا',
  slaCheckComplete: 'SLA چیک مکمل: {count} آگے بھیجے گئے',
  pmScheduleAdded: 'PM شیڈول شامل ہو گیا',
  pmTasksCreated: '{count} PM ٹاسک بنائے گئے',
  ticketUpdated: 'ٹکٹ اپ ڈیٹ ہو گیا',
  rateFixPrompt: 'حل کو 1 (خراب، ٹکٹ دوبارہ کھلے گا) سے 5 (بہترین) تک درجہ دیں:',
  optionalFeedbackComment: 'اختیاری رائے:',
  lowRatingReopened: 'کم درجہ بندی پر ٹکٹ جائزے کے لیے دوبارہ کھل گیا',
  thankFeedback: 'آپ کی رائے کا شکریہ',
  daily: 'روزانہ',
  weekly: 'ہفتہ وار',
  monthly: 'ماہانہ',
  ticketReceived: 'Received',
  ticketAssigned: 'Assigned',
  ticketOnTheWay: 'On the way',
  ticketFixed: 'Fixed',
  ticketClosed: 'Closed',
  ticketReopened: 'Reopened',
  close: 'Close',
});
Object.assign(I18N.en, {
  biometric: 'Biometric devices', biometricDevices: 'Attendance devices', biometricAdapterOff: 'Mock ingestion is disabled. It is only available for synthetic testing on local or test hosts.',
  biometricMockOnly: 'Mock adapter only. It accepts synthetic attendance events; no fingerprint or face data is collected or stored.',
  addBiometricDevice: 'Add mock device', deviceName: 'Device name', deviceTokenOneTime: 'Copy this device token now. It cannot be viewed again.',
  externalEmployeeId: 'Device employee ID', selectEmployee: 'Select employee', addMapping: 'Add mapping', mappings: 'Employee mappings',
  noBiometricDevices: 'No mock devices are configured.', revoke: 'Revoke', copy: 'Copy', biometricActive: 'Active', biometricRevoked: 'Revoked',
  source: 'Source', sourceManual: 'Manual', sourceBiometric: 'Biometric (mock)',
  notifications: 'Notifications', notificationMockOnly: 'Local/test-only mock. No SMS or WhatsApp messages are sent.',
  notificationDisabled: 'Notifications are off by default. Enable only for local mock testing.',
  notificationConfigured: 'Mock adapter available', notificationUnavailable: 'Mock adapter unavailable on this host.',
  notificationEnable: 'Enable mock notices', notificationSaveTemplate: 'Save template', notificationConsent: 'Record consent',
  notificationOptIn: 'Opted in', notificationOptOut: 'Opted out', notificationSendTest: 'Send test notice',
  notificationOutbox: 'Outbox', notificationNoRows: 'No notification records.', notificationRetry: 'Retry mock notice',
  notificationContact: 'International phone number', notificationNoRecipients: 'No active employee recipients.',
  ticketReceived: 'موصول',
  ticketAssigned: 'مقرر',
  ticketOnTheWay: 'راستے میں',
  ticketFixed: 'درست',
  ticketClosed: 'بند',
  ticketReopened: 'دوبارہ کھولا گیا',
  close: 'بند کریں',
});
Object.assign(I18N.ur, {
  biometric: 'بایومیٹرک آلات', biometricDevices: 'حاضری کے آلات', biometricAdapterOff: 'موک اندراج بند ہے۔ یہ صرف مقامی یا ٹیسٹ سرور پر مصنوعی ٹیسٹنگ کے لیے دستیاب ہے۔',
  biometricMockOnly: 'صرف موک اڈاپٹر۔ یہ مصنوعی حاضری ایونٹس قبول کرتا ہے؛ فنگر پرنٹ یا چہرے کا ڈیٹا جمع یا محفوظ نہیں ہوتا۔',
  addBiometricDevice: 'موک آلہ شامل کریں', deviceName: 'آلے کا نام', deviceTokenOneTime: 'یہ ڈیوائس ٹوکن ابھی کاپی کریں؛ اسے دوبارہ نہیں دیکھا جا سکے گا۔',
  externalEmployeeId: 'آلے کی ملازم آئی ڈی', selectEmployee: 'ملازم منتخب کریں', addMapping: 'میپنگ شامل کریں', mappings: 'ملازم میپنگ',
  noBiometricDevices: 'کوئی موک آلہ ترتیب نہیں دیا گیا۔', revoke: 'منسوخ کریں', copy: 'کاپی کریں', biometricActive: 'فعال', biometricRevoked: 'منسوخ',
  source: 'ذریعہ', sourceManual: 'دستی', sourceBiometric: 'بایومیٹرک (موک)',
  notifications: 'اطلاعات', notificationMockOnly: 'صرف مقامی/ٹیسٹ موک؛ کوئی SMS یا WhatsApp پیغام نہیں بھیجا جاتا۔',
  notificationDisabled: 'اطلاعات پہلے سے بند ہیں۔ صرف مقامی موک ٹیسٹنگ کے لیے فعال کریں۔',
  notificationConfigured: 'موک اڈاپٹر دستیاب ہے', notificationUnavailable: 'اس سرور پر موک اڈاپٹر دستیاب نہیں۔',
  notificationEnable: 'موک اطلاعات فعال کریں', notificationSaveTemplate: 'سانچہ محفوظ کریں', notificationConsent: 'رضامندی درج کریں',
  notificationOptIn: 'رضامندی دی گئی', notificationOptOut: 'رضامندی واپس', notificationSendTest: 'ٹیسٹ اطلاع بھیجیں',
  notificationOutbox: 'آؤٹ باکس', notificationNoRows: 'اطلاع کا کوئی ریکارڈ نہیں۔', notificationRetry: 'موک اطلاع دوبارہ آزمائیں',
  notificationContact: 'بین الاقوامی فون نمبر', notificationNoRecipients: 'کوئی فعال ملازم وصول کنندہ نہیں۔',
});
const t = (k) => (I18N[state.lang] && I18N[state.lang][k]) || I18N.en[k] || k;
const fieldLabel = (field) => state.lang === 'ur' && field?.label_ur ? field.label_ur : (field?.label || '');
const displayDepartmentName = (department) => state.lang === 'ur' && department?.name_ur
  ? department.name_ur : (department?.name || '');
const fieldTypeLabel = (type) => t(`fieldType_${type}`) === `fieldType_${type}` ? type : t(`fieldType_${type}`);
const roleLabel = (role) => t(({ owner: 'ownerRole', itadmin: 'itadminRole', auditor: 'auditorRole', head: 'head', supervisor: 'supervisor', staff: 'staff', field: 'fieldWorker' })[role] || '') || role;
const notificationStatusLabel = (status) => t(({
  pending: 'statusPending', sent: 'statusSent', failed: 'statusFailed', dead: 'statusDead',
  retry: 'statusRetry', opted_in: 'statusOptedIn', opted_out: 'statusOptedOut',
}[status] || '')) || status;
const supplyStatusLabel = (status) => t(({
  requested: 'statusRequested', pending: 'statusPending', approved: 'approved', rejected: 'reject',
  issued: 'issued',
}[status] || '')) || status;
const ticketStatusLabel = (status) => t(({
  received: 'ticketReceived', assigned: 'ticketAssigned', on_the_way: 'ticketOnTheWay',
  working: 'working', fixed: 'ticketFixed', closed: 'ticketClosed', reopened: 'ticketReopened',
}[status] || '')) || String(status || '').replace(/_/g, ' ');
const mediaUnavailableText = (code, reason, detail) => {
  if (code === VOICE_NOTES_UNAVAILABLE_CODE) {
    if (detail === 'storage_not_configured' || detail === 'bucket_not_configured') return t('voiceStorageNotConfiguredReason');
    if (detail === 'storage_health_failed') return t('voiceStorageHealthFailedReason');
    return reason === 'storage_not_durable' ? t('voiceStorageNotDurableReason') : t('voiceStorageUnavailableReason');
  }
  if (code === 'storage_not_durable' || code === 'storage_unavailable') return t('attachmentUnavailableReason');
  return '';
};

const taskStatusLabel = (status) => ({
  not_started: t('statusNotStarted'), in_progress: t('statusInProgress'), paused: t('statusPaused'),
  blocked: t('statusBlocked'), review: t('statusReview'), done: t('statusDone'),
}[status] || status || '');
const liveStateLabel = (status) => ({
  working: t('stateWorking'), break: t('stateBreak'), blocked: t('stateBlocked'),
  review: t('stateReview'), assigned: t('stateAssigned'), idle: t('stateIdle'),
}[status] || status || '');
const taskPriorityLabel = (priority) => ({
  urgent: t('priorityUrgent'), high: t('priorityHigh'), normal: t('priorityNormal'), low: t('priorityLow'),
}[priority] || priority || '');
const isMgr = (u = state.user) => ['owner', 'head', 'supervisor'].includes(u.role);
const canConfig = () => ['owner', 'head', 'itadmin', 'auditor'].includes(state.user.role);
const allDepts = () => ['owner', 'auditor', 'itadmin'].includes(state.user.role);
const dept = () => state.depts.find((d) => d.id === state.deptId);
function departmentColor(department = dept()) {
  const code = String(department?.code || department?.name || 'EMS').toUpperCase();
  let hash = 0;
  for (const char of code) hash = ((hash * 31) + char.charCodeAt(0)) >>> 0;
  const palette = ['#2e75b6', '#1e9e5a', '#7a4fd0', '#d97706', '#0f766e', '#be185d', '#2563eb', '#64748b'];
  return palette[hash % palette.length];
}
const DEPARTMENT_CHOICES = [
  { code: 'CLER', name: 'Clerical & Office', name_ur: 'کلیریکل و دفتر', icon: '📄' },
  { code: 'ACC', name: 'Accounts & Billing', name_ur: 'اکاؤنٹس و بلنگ', icon: '💰' },
  { code: 'VEH', name: 'Vehicular & Transport', name_ur: 'ٹرانسپورٹ', icon: '🚌' },
  { code: 'SUP', name: 'Supply, Store & Logistics', name_ur: 'سپلائی و اسٹور', icon: '📦' },
  { code: 'SEC', name: 'Security', name_ur: 'سیکیورٹی', icon: '🛡️' },
  { code: 'ADM', name: 'Administration & Support Workforce', name_ur: 'انتظامیہ و سپورٹ اسٹاف', icon: '🏢' },
  { code: 'TECH', name: 'Technical', name_ur: 'ٹیکنیکل', icon: '🔧' },
  { code: 'SSR', name: 'SSR (Camera & Telephone Exchange)', name_ur: 'کیمرہ و ٹیلیفون ایکسچینج', icon: '📹' },
];
const DEPARTMENT_MODULES = [
  { key: 'camera_wall', label: 'moduleCameraWall', codes: null, custom: true },
  { key: 'telephone_exchange', label: 'moduleTelephone', codes: ['SSR'] },
  { key: 'fleet_gps', label: 'moduleFleet', codes: ['VEH'], custom: true },
  { key: 'security', label: 'moduleSecurity', codes: ['SEC'], custom: true },
  { key: 'supply', label: 'moduleSupply', codes: ['SUP'], custom: true },
  { key: 'technical', label: 'moduleTechnical', codes: ['TECH'], custom: true },
  { key: 'clerical', label: 'moduleClerical', codes: ['CLER'], custom: true },
  { key: 'accounts', label: 'moduleAccounts', codes: ['ACC'], custom: true },
];
const moduleAvailableForDepartment = (module, department) => Boolean(department && (
  !module.codes || module.codes.includes(department.code)
  || (module.custom && !DEPARTMENT_CHOICES.some((choice) => choice.code === department.code))
));
const departmentMatchesChoice = (existing, choice) => {
  const existingName = String(existing.name || '').trim().toLocaleLowerCase();
  return String(existing.code || '').trim().toUpperCase() === String(choice.code || '').trim().toUpperCase()
    || existingName === String(choice.name || '').trim().toLocaleLowerCase()
    || (String(choice.code || '').trim().toUpperCase() === 'ADM' && existingName === 'admin');
};
const findDepartmentChoice = (departments, choice) => departments.find((existing) => departmentMatchesChoice(existing, choice));
const findInactiveDepartment = (choice) => findDepartmentChoice(state.inactiveDepts, choice);
async function refreshDepartmentLists() {
  state.depts = await api('GET', '/departments');
  state.inactiveDepts = state.user?.role === 'owner' ? await api('GET', '/departments/inactive') : [];
}
async function reviveDepartment(department, promptKey = 'reviveDepartmentConfirm') {
  if (!confirm(t(promptKey).replace('{name}', department.name).replace('{code}', department.code))) return null;
  const revived = await api('PUT', `/departments/${department.id}/active`, { active: true });
  await refreshDepartmentLists();
  return state.depts.find((item) => Number(item.id) === Number(department.id)) || revived;
}

function dur(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m ${String(s).padStart(2, '0')}s`;
}
const hhmm = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const dt = (iso) => (iso ? new Date(iso).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const localDate = () => new Date().toLocaleDateString('en-CA');
const toIso = (v) => (v ? new Date(v).toISOString() : null);

async function refreshAccessToken() {
  if (!refreshInFlight) {
    refreshInFlight = (async () => {
      const res = await fetch('/api/auth/refresh', { method: 'POST', credentials: 'same-origin' });
      if (!res.ok) throw new Error('Session expired');
      const data = await res.json();
      state.token = data.token;
      sessionStorage.setItem('ecmsToken', data.token);
      return data.token;
    })().finally(() => { refreshInFlight = null; });
  }
  return refreshInFlight;
}

async function api(method, url, body, options = {}) {
  const path = String(url).split('?')[0];
  const moduleScoped = ['/vehicles', '/supply', '/clerical', '/accounts', '/security/', '/visitors',
    '/visitor-approvals', '/patrol', '/panic/active'].some((prefix) => path.startsWith(prefix))
    || (path.startsWith('/tech/') && dept()?.modules?.technical);
  const requestUrl = moduleScoped && state.deptId && !/[?&]dept=/.test(String(url))
    ? `${url}${String(url).includes('?') ? '&' : '?'}dept=${encodeURIComponent(state.deptId)}`
    : url;
  const queueable = options.queueable === true;
  const idempotencyKey = options.idempotencyKey || (queueable ? newMutationId() : null);
  const enqueue = async () => {
    if (!queueable || options.replay || !state.user) return null;
    const channelMatch = String(requestUrl).match(/^\/channels\/(\d+)\//);
    await window.ecmsOffline.add({
      idempotencyKey, userId: Number(state.user.id), method, url: requestUrl, body: body || {},
      channelId: Number(options.channelId) || (channelMatch ? Number(channelMatch[1]) : null),
      clientId: body && body.client_id || null,
      createdAt: new Date().toISOString(), status: 'pending',
    });
    await refreshOfflineIndicator();
    toast(state.lang === 'ur' ? 'آف لائن: اپ ڈیٹ محفوظ ہے، کنکشن بحال ہونے پر بھیج دی جائے گی۔' : 'Offline: update saved and will sync when connected.');
    return { queued: true, idempotencyKey };
  };
  if (queueable && !options.replay && !navigator.onLine && state.user) { const queued = await enqueue(); if (queued) return queued; }
  const request = () => fetch('/api' + requestUrl, {
    method, credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(state.token ? { Authorization: 'Bearer ' + state.token } : {}), ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let res;
  try { res = await request(); }
  catch (error) { const queued = await enqueue(); if (queued) return queued; throw error; }
  if (res.status === 401 && !['/auth/login', '/auth/refresh', '/auth/logout'].includes(path)) {
    try { await refreshAccessToken(); res = await request(); }
    catch { expireSession(); const error = new Error('Session expired'); error.status = 401; throw error; }
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.user) { expireSession(); const error = new Error('Session expired'); error.status = 401; throw error; }
  if (!res.ok) {
    let departmentMessage = '';
    if (data.code === 'department_has_blockers') {
      const blockers = data.blockers || {};
      departmentMessage = t('departmentBlockers')
        .replace('{users}', String(blockers.active_employees || 0))
        .replace('{tasks}', String(blockers.open_tasks || 0))
        .replace('{tickets}', String(blockers.open_fault_tickets || 0));
    } else if (data.code === 'admin_department_protected') departmentMessage = t('departmentAdminProtected');
    else if (data.code === 'department_confirmation_mismatch') departmentMessage = t('departmentConfirmationMismatch');
    else if (data.code === 'department_module_disabled') departmentMessage = t('moduleUnavailable');
    const error = new Error(mediaUnavailableText(data.code, data.reason, data.detail) || departmentMessage || data.error || 'Request failed');
    error.status = res.status;
    error.code = data.code;
    error.department = data.department;
    if (res.status >= 500 && error.code !== VOICE_NOTES_UNAVAILABLE_CODE) {
      const queued = await enqueue(); if (queued) return queued;
    }
    throw error;
  }
  return data;
}
function newMutationId() {
  if (globalThis.crypto && crypto.randomUUID) return crypto.randomUUID();
  if (globalThis.crypto && crypto.getRandomValues) {
    const bytes = new Uint8Array(24); crypto.getRandomValues(bytes);
    return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}
function newClientId() {
  if (globalThis.crypto && crypto.randomUUID) return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (globalThis.crypto && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
let offlineSyncInFlight = false;
async function refreshOfflineIndicator() {
  const el = $('#sync-status');
  if (!el || !state.user) return;
  let count = 0;
  try { count = (await window.ecmsOffline.list(state.user.id)).length; } catch {}
  const offline = !navigator.onLine || state.offlineMode;
  el.classList.toggle('offline', offline); el.classList.toggle('pending', count > 0);
  el.textContent = state.lang === 'ur'
    ? (offline ? 'آف لائن · ' + count + ' زیرِ التوا' : count ? count + ' زیرِ التوا' : 'آن لائن')
    : (offline ? 'Offline · ' + count + ' queued' : count ? 'Sync ' + count + ' pending' : 'Online');
  el.title = state.lang === 'ur' ? 'زیرِ التوا اپ ڈیٹس کی ہم وقت سازی کے لیے دبائیں' : 'Click to sync queued updates';
}
async function syncOfflineQueue(retryBlocked = false) {
  if (offlineSyncInFlight || !navigator.onLine || !state.user || !state.token) return;
  if (state.offlineMode) {
    await resumeOnlineSession(false);
    if (state.offlineMode || !state.user || !state.token) return;
  }
  offlineSyncInFlight = true; let synced = 0;
  const blockedChannels = new Set();
  try {
    for (const item of await window.ecmsOffline.list(state.user.id)) {
      if (item.errorCode === VOICE_NOTES_UNAVAILABLE_CODE) continue;
      if (item.channelId && blockedChannels.has(item.channelId)) continue;
      if (['failed', 'blocked'].includes(item.status) && !retryBlocked) {
        if (item.channelId) blockedChannels.add(item.channelId);
        continue;
      }
      await window.ecmsOffline.update(item.idempotencyKey, { status: 'sending', error: null, errorCode: null });
      try {
        const response = await api(item.method, item.url, item.body, { queueable: true, idempotencyKey: item.idempotencyKey, replay: true });
        if (item.clientId && response && response.id) {
          await cacheChatResponse(item.userId, item.channelId, { ...response, sync_status: 'sent' });
        }
        await window.ecmsOffline.update(item.idempotencyKey, { status: 'sent', serverId: response && response.id || null });
        await window.ecmsOffline.remove(item.idempotencyKey); synced++;
      } catch (error) {
        if (error.code === VOICE_NOTES_UNAVAILABLE_CODE
          || (error.status && error.status >= 400 && error.status < 500 && error.status !== 401)) {
          await window.ecmsOffline.update(item.idempotencyKey, { status: 'failed', error: error.message, errorCode: error.code || null });
          if (item.channelId) blockedChannels.add(item.channelId);
          toast('A queued update needs attention: ' + error.message, true); continue;
        }
        await window.ecmsOffline.update(item.idempotencyKey, { status: 'pending', error: error.message });
        if (item.channelId) blockedChannels.add(item.channelId);
        break;
      }
    }
  } finally { offlineSyncInFlight = false; await refreshOfflineIndicator(); }
  if (state.user && !state.offlineMode) {
    try { await backfillCachedChatChannels(); }
    catch (error) { toast('Messages are queued, but chat history could not be refreshed: ' + error.message, true); }
  }
  if ((synced || location.hash === '#/chat') && state.user) route();
}

async function saveOfflineSession() {
  if (!state.user) return;
  const snapshot = {
    user: {
      id: Number(state.user.id), full_name: state.user.full_name,
      role: state.user.role, department_id: state.user.department_id,
    },
    depts: state.depts.map((department) => ({
      id: Number(department.id), code: department.code, name: department.name, name_ur: department.name_ur, icon: department.icon,
    })),
    deptId: state.deptId,
    savedAt: new Date().toISOString(),
  };
  await sessionSnapshot.save({ userId: state.user.id, snapshot });
}

async function restoreOfflineSession() {
  if (!state.token) return false;
  const userId = window.EMSSessionSnapshot.tokenUserId(state.token);
  if (!userId) return false;
  let snapshot;
  try { snapshot = await sessionSnapshot.restore({ userId }); }
  catch (error) {
    console.error('Could not restore the encrypted offline session:', error.message);
    snapshot = null;
  }
  if (!snapshot && sessionSnapshot.enabled) state.snapshotFallback = true;
  if (!snapshot || !snapshot.user || !Number.isSafeInteger(Number(snapshot.user.id)) || !Array.isArray(snapshot.depts)) return false;
  state.user = snapshot.user;
  state.depts = snapshot.depts;
  state.deptId = Number(snapshot.deptId) || Number(state.user.department_id) || (state.depts[0] && Number(state.depts[0].id)) || null;
  state.users = [];
  state.config = { recordTypes: [] };
  state.offlineMode = true;
  if (!location.hash || !location.hash.startsWith('#/chat')) location.hash = '#/chat';
  layout();
  route();
  refreshOfflineIndicator();
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(() => { if (navigator.onLine) resumeOnlineSession(); }, 10000);
  return true;
}

async function resumeOnlineSession(syncQueue = true) {
  if (!state.offlineMode || !navigator.onLine || sessionResumeInFlight) return;
  sessionResumeInFlight = (async () => {
    try {
      state.user = await api('GET', '/me');
      if (state.user.must_change_password) { state.offlineMode = false; return forcedPasswordScreen(); }
      state.depts = await api('GET', '/departments');
      state.deptId = state.user.department_id || (state.depts[0] && state.depts[0].id);
      await loadConfig();
      state.offlineMode = false;
      await saveOfflineSession();
      connectSocket();
      layout();
      if (syncQueue) await syncOfflineQueue();
      else route();
    } catch (error) {
      console.error('Could not resume the authenticated offline chat session:', error.message);
    }
  })().finally(() => { sessionResumeInFlight = null; });
  return sessionResumeInFlight;
}

async function cacheChatResponse(userId, channelId, message) {
  if (!Number(userId) || !Number(channelId) || !message || message.id === undefined) return;
  const cached = await window.ecmsOffline.getChatMessages(userId, channelId) || [];
  await window.ecmsOffline.putChatMessages(userId, channelId, [...cached, message]);
}

function isTransientApiError(error) {
  return !navigator.onLine || !error.status || error.status >= 500;
}

async function chatChannelList() {
  const cached = await window.ecmsOffline.getChatChannels(state.user.id);
  if (state.offlineMode || !navigator.onLine) return cached || [];
  try {
    const channels = await api('GET', '/channels');
    await window.ecmsOffline.putChatChannels(state.user.id, channels);
    return channels;
  } catch (error) {
    if (isTransientApiError(error) && cached !== null) return cached;
    throw error;
  }
}

async function backfillCachedChatChannels() {
  if (!state.user || !navigator.onLine || state.offlineMode) return;
  const channels = await api('GET', '/channels');
  await window.ecmsOffline.putChatChannels(state.user.id, channels);
  for (const channel of channels) {
    let cached = await window.ecmsOffline.getChatMessages(state.user.id, channel.id) || [];
    if (!cached.length) {
      const latest = await api('GET', `/channels/${channel.id}/messages`);
      await window.ecmsOffline.putChatMessages(state.user.id, channel.id, latest);
      continue;
    }
    let cursor = cached.reduce((maximum, message) => Math.max(maximum, Number(message.id) || 0), 0);
    while (cursor > 0) {
      const page = await api('GET', `/channels/${channel.id}/messages?after=${cursor}&limit=100`);
      if (!page.rows.length) break;
      cached = await window.ecmsOffline.putChatMessages(state.user.id, channel.id, page.rows);
      const next = Number(page.next_cursor);
      if (!page.has_more || !Number.isSafeInteger(next) || next <= cursor) break;
      cursor = next;
    }
  }
}

function toast(msg, err) {
  const el = document.createElement('div'); el.className = 'toast' + (err ? ' err' : ''); el.textContent = msg;
  $('#toasts').appendChild(el); setTimeout(() => el.remove(), 4500);
}
const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message, true); } };

function modal(title, html, onMount) {
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal"><h2><span>${title}</span><button class="x" aria-label="Close">&times;</button></h2><div class="mbody">${html}</div></div>`;
  const onKeyDown = (event) => { if (event.key === 'Escape') close(); };
  const close = () => {
    document.removeEventListener('keydown', onKeyDown);
    bg.remove();
  };
  document.addEventListener('keydown', onKeyDown);
  bg.addEventListener('mousedown', (e) => { if (e.target === bg) close(); });
  $('.x', bg).onclick = close;
  document.body.appendChild(bg);
  if (onMount) onMount($('.mbody', bg), close);
  return close;
}

// ---------------------------------------------------------------- custom field rendering (used everywhere)
let customFieldInputId = 0;
function fieldInput(f, value) {
  const name = 'cf_' + f.key; const id = `${name}_${++customFieldInputId}`; const req = f.required ? ' <b style="color:#d33c3c">*</b>' : '';
  const displayLabel = fieldLabel(f);
  const v = value === undefined || value === null ? '' : value;
  const condition = f.visible_when ? `data-visible-when="${esc(JSON.stringify(f.visible_when))}" hidden` : '';
  const options = (f.options || []).map((option) => typeof option === 'string' ? { value: option, label: option } : option);
  let placeholder = f.placeholder || '';
  let help = f.help_text || '';
  if (f.key === 'camera_name') { placeholder = 'e.g. Main Gate'; help = 'Enter a recognizable name for this camera.'; }
  if (f.key === 'stream_type') { placeholder = 'Choose stream type'; help = 'snapshot, mjpeg and hls play in the browser; rtsp needs a gateway.'; }
  if (f.key === 'stream_url') { placeholder = 'e.g. http://192.168.1.50/snapshot.jpg'; help = 'Use an MJPEG/HLS/snapshot URL, or an RTSP URL for gateway setup.'; }
  if (f.key === 'location') { placeholder = 'e.g. Gate 1 / Server Room'; help = 'Where is this item located?'; }
  const hint = help ? `<div class="small muted" style="margin-top:4px">${esc(help)}</div>` : '';
  const ph = placeholder ? ` placeholder="${esc(placeholder)}"` : '';
  let input;
  switch (f.type) {
    case 'textarea': input = `<textarea id="${esc(id)}" name="${esc(name)}"${ph}>${esc(v)}</textarea>`; break;
    case 'number': input = `<input id="${esc(id)}" type="number" step="any" name="${esc(name)}" value="${esc(v)}"${ph}>`; break;
    case 'date': input = `<input id="${esc(id)}" type="date" name="${esc(name)}" value="${esc(String(v).slice(0, 10))}"${ph}>`; break;
    case 'datetime': input = `<input id="${esc(id)}" type="datetime-local" name="${esc(name)}" value="${esc(v ? new Date(v).toLocaleString('sv').replace(' ', 'T').slice(0, 16) : '')}"${ph}>`; break;
    case 'time': input = `<input id="${esc(id)}" type="time" name="${esc(name)}" value="${esc(v)}"${ph}>`; break;
    case 'email': input = `<input id="${esc(id)}" type="email" name="${esc(name)}" value="${esc(v)}"${ph}>`; break;
    case 'currency': case 'percent': case 'rating':
      input = `<input id="${esc(id)}" type="number" step="${f.type === 'rating' ? '1' : 'any'}" name="${esc(name)}" value="${esc(v)}"${ph}>`; break;
    case 'select': input = `<select id="${esc(id)}" name="${esc(name)}"><option value=""></option>${options.filter((o) => o.active !== false).map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(v) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`; break;
    case 'multiselect': input = `<select id="${esc(id)}" name="${esc(name)}" multiple>${options.filter((o) => o.active !== false).map((o) => `<option value="${esc(o.value)}" ${(Array.isArray(v) && v.map(String).includes(String(o.value))) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`; break;
    case 'checkbox': return `<div data-custom-field="${esc(f.key)}"><div class="check"><input id="${esc(id)}" type="checkbox" name="${esc(name)}" ${v ? 'checked' : ''}><label for="${esc(id)}">${esc(displayLabel)}${req}</label></div>${hint}</div>`;
    case 'phone': input = `<input id="${esc(id)}" type="tel" name="${esc(name)}" value="${esc(v)}"${ph}>`; break;
    case 'url': input = `<input id="${esc(id)}" type="url" name="${esc(name)}" value="${esc(v)}"${ph || ' placeholder="https://..."'}>`; break;
    case 'calculated': input = `<input id="${esc(id)}" type="text" name="${esc(name)}" value="${esc(v)}" readonly>`; break;
    case 'section': return `<div class="full"><h3>${esc(displayLabel)}</h3></div>`;
    case 'file': case 'photo': input = `<input type="hidden" name="${esc(name)}" value="${esc(v)}">
      <div class="row"><input id="${esc(id)}" type="file" data-field-file-picker="${esc(f.key)}" data-always-disabled="1" disabled
        accept="${f.type === 'photo' ? 'image/jpeg,image/png,image/webp' : 'image/jpeg,image/png,image/webp,application/pdf'}">
        <button class="btn sec sm" type="button" data-custom-file-open="${esc(v)}" ${v ? '' : 'hidden'}>${t('fieldFileView')}</button>
        <button class="btn sec sm" type="button" data-custom-file-remove="${esc(name)}">${t('fieldFileRemove')}</button></div>
      <div class="small muted" data-field-file-status>${v ? t('fieldFileStored') : ''}</div>
      <div class="small muted">${t('fieldFileNotScanned')}</div>`; break;
    default: input = `<input id="${esc(id)}" type="text" name="${esc(name)}" value="${esc(v)}"${ph}>`;
  }
  return `<div class="${f.type === 'textarea' ? 'full' : ''}" data-custom-field="${esc(f.key)}" ${condition}><label for="${esc(id)}">${esc(displayLabel)}${req}</label>${input}${hint}</div>`;
}
function readFields(root, defs) {
  const out = {};
  for (const f of defs) {
    const el = $(`[name="cf_${f.key}"]`, root); if (!el) continue;
    if (el.closest('[data-custom-field]')?.hidden) continue;
    if (f.type === 'checkbox') out[f.key] = el.checked;
    else if (f.type === 'datetime') out[f.key] = el.value ? new Date(el.value).toISOString() : '';
    else if (f.type === 'multiselect') out[f.key] = Array.from(el.selectedOptions).map((option) => option.value);
    else out[f.key] = el.value;
  }
  return out;
}
async function setupFieldFileControls(form, defs, context) {
  const fields = defs.filter((field) => ['file', 'photo'].includes(field.type));
  if (!fields.length) return;
  const statusText = (reason) => reason === 'storage_not_durable'
    ? t('fieldFileStorageNotDurable') : t('fieldFileStorageUnavailable');
  let capability;
  try { capability = await api('GET', '/field-files/capability'); }
  catch (error) {
    console.warn('Could not check private custom field file capability.', error.message);
    capability = { available: false, reason: 'storage_unavailable' };
  }
  for (const field of fields) {
    const picker = $(`[data-field-file-picker="${CSS.escape(field.key)}"]`, form);
    if (!picker) continue;
    const wrapper = picker.closest('[data-custom-field]');
    const hidden = $(`[name="cf_${CSS.escape(field.key)}"]`, wrapper);
    const status = $('[data-field-file-status]', wrapper);
    const open = $('[data-custom-file-open]', wrapper);
    const remove = $('[data-custom-file-remove]', wrapper);
    if (!capability.available) {
      picker.disabled = true;
      if (status) status.textContent = statusText(capability.reason);
    } else {
      delete picker.dataset.alwaysDisabled;
      picker.disabled = Boolean(wrapper.hidden);
      if (status) status.textContent = t('fieldFileNotScanned');
    }
    picker.addEventListener('change', guard(async () => {
      const file = picker.files && picker.files[0];
      if (!file) return;
      if (file.size >= 3 * 1024 * 1024) throw new Error(t('fieldFileSizeError'));
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error(t('fieldFileUploadFailed')));
        reader.readAsDataURL(file);
      });
      picker.disabled = true;
      if (status) status.textContent = t('fieldFileUploading');
      try {
        const result = await api('POST', '/field-files', {
          data_url: dataUrl,
          name: file.name,
          scope: context.scope,
          department_id: context.departmentId,
          field_id: field.id,
          record_type_id: context.recordTypeId || null,
          entity_id: context.entityId || null,
        });
        hidden.value = result.file_id;
        if (open) { open.dataset.customFileOpen = result.file_id; open.hidden = false; }
        if (status) status.textContent = `${result.name} · ${t('fieldFileNotScanned')}`;
      } finally {
        picker.value = '';
        picker.disabled = !capability.available || Boolean(wrapper.hidden);
      }
    }));
    remove?.addEventListener('click', () => {
      hidden.value = '';
      if (open) { open.dataset.customFileOpen = ''; open.hidden = true; }
      if (status) status.textContent = capability.available ? t('fieldFileNotScanned') : statusText(capability.reason);
    });
  }
}
function syncConditionalFields(form, defs) {
  const values = readFields(form, defs);
  for (const wrapper of form.querySelectorAll('[data-custom-field]')) {
    const definition = defs.find((field) => field.key === wrapper.dataset.customField);
    if (!definition) continue;
    const visible = !definition.visible_when || window.ECMSFieldConditions.matches(definition.visible_when, values);
    const required = definition.required || (definition.required_when
      && window.ECMSFieldConditions.matches(definition.required_when, values));
    wrapper.hidden = !visible;
    for (const control of wrapper.querySelectorAll('input,select,textarea')) {
      control.disabled = !visible || control.dataset.alwaysDisabled === '1';
      control.required = Boolean(required && visible);
    }
  }
}
const showValue = (f, v) => {
  if (v === undefined || v === null || v === '') return '';
  if (f.type === 'file' || f.type === 'photo') {
    return `<button class="btn sec sm" type="button" data-custom-file-open="${esc(v)}">${t('fieldFileView')}</button>`;
  }
  if (f.type === 'checkbox') return v ? 'Yes' : 'No';
  if (f.type === 'datetime') return dt(v);
  if (f.type === 'url') return `<a href="${esc(v)}" target="_blank" rel="noopener">link</a>`;
  if (f.type === 'select' || f.type === 'multiselect') {
    const options = (f.options || []).map((option) => typeof option === 'string' ? { value: option, label: option } : option);
    const values = Array.isArray(v) ? v : [v];
    return values.map((value) => esc((options.find((option) => String(option.value) === String(value)) || {}).label || value)).join(', ');
  }
  return esc(v);
};
document.addEventListener('click', guard(async (event) => {
  const button = event.target.closest('[data-custom-file-open]');
  const fileId = button && button.dataset.customFileOpen;
  if (!fileId) return;
  event.preventDefault();
  const response = await fetch(`/api/field-files/${encodeURIComponent(fileId)}`, {
    headers: state.token ? { Authorization: `Bearer ${state.token}` } : {},
  });
  if (!response.ok) throw new Error(t('fieldFileDownloadFailed'));
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  if (blob.type.startsWith('image/')) {
    modal(t('fieldFileView'), `<img src="${objectUrl}" alt="${esc(t('fieldFileView'))}" style="max-width:100%;max-height:70vh;border-radius:10px">`,
      (content) => $('img', content).addEventListener('load', () => URL.revokeObjectURL(objectUrl), { once: true }));
    return;
  }
  const encodedName = response.headers.get('Content-Disposition')?.match(/filename\\*=UTF-8''([^;]+)/i)?.[1];
  const filename = encodedName ? decodeURIComponent(encodedName) : 'field-file';
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
}));

// ---------------------------------------------------------------- auth + boot
function updatePendingLogoutStatus(message) {
  let status = $('#pending-logout-status');
  if (!state.pendingLogout) {
    if (status) status.parentElement.remove();
    return;
  }
  if (!status) {
    const card = document.createElement('div');
    card.className = 'card';
    card.setAttribute('role', 'status');
    status = document.createElement('p');
    status.id = 'pending-logout-status';
    card.append(status);
    const anchor = $('#kiosk-login') || $('#lf');
    if (!anchor) return;
    anchor.insertAdjacentElement('afterend', card);
  }
  status.textContent = message || t('logoutPendingNotice');
}

function loginScreen(forceRender = false) {
  document.body.dir = state.lang === 'ur' ? 'rtl' : 'ltr';
  if (!forceRender && $('#lf')) {
    updatePendingLogoutStatus();
    return;
  }
  $('#app').innerHTML = `<div class="login-wrap"><div class="login-card">
    <h1>ECMS</h1><p>Enterprise Command &amp; Management System</p>
    <div class="tabs"><button class="active" id="password-tab">${t('passwordLogin')}</button><button id="kiosk-tab">${t('kiosk')}</button></div>
    <form id="lf"><label for="login-username">${t('username')}</label><input id="login-username" name="u" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" autofocus required>
      <label for="login-password">${t('password')}</label><input id="login-password" name="p" type="password" autocomplete="current-password" required>
      <div class="row" style="margin-top:16px"><button class="btn grow" type="submit">${t('login')}</button></div></form>
    <form id="kiosk-login" hidden><label for="kiosk-user">${t('employeeId')}</label><div class="row"><input id="kiosk-user" class="grow" autocomplete="username" required><button class="btn sec" type="button" id="scan-id">📷 ${t('scanId')}</button></div>
      <label for="kiosk-pin">${t('pin')}</label><input id="kiosk-pin" type="password" inputmode="numeric" pattern="[0-9]{6,8}" maxlength="8" autocomplete="one-time-code" required>
      <div class="pin-pad">${'1234567890'.split('').map((n) => `<button class="btn sec" type="button" data-pin="${n}">${n}</button>`).join('')}<button class="btn sec" type="button" data-pin="clear">⌫</button></div>
      <button class="btn green big grow" type="submit">🪪 ${t('login')}</button></form>
    ${state.snapshotFallback ? `<div class="card" role="status"><p>${t('offlineSnapshotUnavailable')}</p></div>` : ''}
    ${state.pendingLogout ? `<div class="card" role="status"><p id="pending-logout-status">${t('logoutPendingNotice')}</p></div>` : ''}
    <div class="row end" style="margin-top:14px"><button class="btn sec" type="button" id="lang">${state.lang === 'en' ? 'اردو' : 'English'}</button></div></div></div>`;
  const passwordForm = $('#lf'); const kioskForm = $('#kiosk-login');
  const setMode = (kiosk) => { passwordForm.hidden = kiosk; kioskForm.hidden = !kiosk; $('#password-tab').classList.toggle('active', !kiosk); $('#kiosk-tab').classList.toggle('active', kiosk); (kiosk ? $('#kiosk-user') : passwordForm.elements.u).focus(); };
  $('#password-tab').onclick = () => setMode(false); $('#kiosk-tab').onclick = () => setMode(true);
  $$('.pin-pad [data-pin]').forEach((button) => button.onclick = () => {
    const input = $('#kiosk-pin');
    if (button.dataset.pin === 'clear') input.value = input.value.slice(0, -1);
    else if (input.value.length < 8) input.value += button.dataset.pin;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  $('#lang').onclick = () => { state.lang = state.lang === 'en' ? 'ur' : 'en'; localStorage.setItem('ecmsLang', state.lang); loginScreen(true); };
  const doLogin = async (body, passwordLogin = false) => {
    await processPendingLogout();
    if (state.pendingLogout) return;
    try { const r = await api('POST', '/auth/login', body); state.token = r.token; state.snapshotFallback = false; sessionStorage.setItem('ecmsToken', r.token); await boot(); }
    catch (err) {
      const networkFailure = passwordLogin && err.status !== 401 && (
        !navigator.onLine
        || err.name === 'TypeError'
        || /failed to fetch|networkerror|load failed/i.test(String(err.message || ''))
      );
      toast(networkFailure ? t('offlineLoginNetworkError') : err.message, true);
    }
  };
  passwordForm.onsubmit = async (e) => {
    e.preventDefault();
    await doLogin({ username: e.target.u.value, password: e.target.p.value }, true);
  };
  kioskForm.onsubmit = async (e) => { e.preventDefault(); await doLogin({ username: $('#kiosk-user').value.trim(), pin: $('#kiosk-pin').value }); };
  $('#scan-id').onclick = guard(scanKioskId);
}

async function scanKioskId() {
  if (!window.BarcodeDetector || !navigator.mediaDevices?.getUserMedia) throw new Error('QR scanning is unavailable; enter the employee ID manually');
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
  const detector = new BarcodeDetector({ formats: ['qr_code'] });
  let active = true; let frame = 0;
  const stop = () => { active = false; cancelAnimationFrame(frame); stream.getTracks().forEach((track) => track.stop()); };
  modal(t('scanId'), '<video id="qr-camera" autoplay playsinline style="width:100%;border-radius:10px"></video><p class="muted">QR text format: EMS:employee-id</p>', (body, close) => {
    const video = $('#qr-camera', body); video.srcObject = stream;
    const box = body.closest('.modal-bg');
    box.addEventListener('mousedown', (event) => { if (event.target === box) stop(); });
    $('.x', box).onclick = () => { stop(); close(); };
    const scan = async () => {
      if (!active) return;
      try {
        const codes = await detector.detect(video); const value = codes[0]?.rawValue?.trim();
        if (value) {
          const username = value.replace(/^EMS:/i, '').trim();
          if (!/^[\w.-]{1,80}$/.test(username)) throw new Error('That QR code is not a valid EMS employee ID');
          $('#kiosk-user').value = username; stop(); close(); $('#kiosk-pin').focus(); return;
        }
      } catch (error) { if (error.message.includes('valid EMS')) { stop(); close(); toast(error.message, true); return; } }
      frame = requestAnimationFrame(scan);
    };
    video.onloadedmetadata = () => { video.play(); frame = requestAnimationFrame(scan); };
  });
}

function confirmDiscardOutbox(messageCount, otherCount) {
  const message = t('logoutQueuedMessage')
    .replace('{messages}', String(messageCount))
    .replace('{other}', String(otherCount));
  return new Promise((resolve) => {
    let settled = false;
    const finish = (discard) => {
      if (settled) return;
      settled = true;
      close();
      resolve(discard);
    };
    const close = modal(t('logoutQueuedTitle'), `<p>${esc(message)}</p>
      <div class="row end" style="margin-top:14px">
        <button id="logout-cancel" class="btn sec" type="button" autofocus>${t('cancel')}</button>
        <button id="logout-discard" class="btn red" type="button">${t('logoutQueuedConfirm')}</button>
      </div>`);
    const overlay = $$('.modal-bg').at(-1);
    $('#logout-cancel', overlay).onclick = () => finish(false);
    $('#logout-discard', overlay).onclick = () => finish(true);
    $('.x', overlay).onclick = () => finish(false);
    overlay.addEventListener('mousedown', (event) => {
      if (event.target === overlay) finish(false);
    }, true);
    overlay.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') finish(false);
    });
    $('#logout-cancel', overlay).focus();
  });
}

async function endSession({ skipServerLogout = false } = {}) {
  if (!skipServerLogout) fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
  const userId = state.user && state.user.id;
  sessionStorage.removeItem('ecmsToken');
  await sessionSnapshot.clear({ userId });
  localStorage.removeItem('ecmsToken'); state.token = null; state.user = null; state.offlineMode = false;
  if (state.cleanup) { state.cleanup(); state.cleanup = null; }
  state.onEvent = null;
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
  if (state.socket) state.socket.close(); state.socket = null;
  loginScreen();
}

async function expireSession() {
  await endSession();
}

async function processPendingLogout() {
  if (pendingLogoutInFlight) return pendingLogoutInFlight;
  pendingLogoutInFlight = (async () => {
    let pending;
    try { pending = await window.ecmsOffline.getPendingLogout(); }
    catch (error) {
      state.pendingLogout = true;
      console.error('Could not check for a pending logout:', error.message);
      if (state.user || state.token) await endSession({ skipServerLogout: true });
      if (!$('#lf')) loginScreen();
      updatePendingLogoutStatus(t('logoutPendingFailed'));
      return true;
    }
    if (!pending) {
      const wasPending = state.pendingLogout;
      state.pendingLogout = false;
      if (wasPending && !state.user) loginScreen();
      return false;
    }

    state.pendingLogout = true;
    if (state.user || state.token) await endSession({ skipServerLogout: true });
    if (!$('#lf')) loginScreen();
    updatePendingLogoutStatus();
    try {
      if (Number.isSafeInteger(Number(pending.userId)) && Number(pending.userId) > 0) {
        await window.ecmsOffline.clearUserData(pending.userId);
      }
      if (!navigator.onLine) {
        updatePendingLogoutStatus(t('logoutPendingOffline'));
        return true;
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), PENDING_LOGOUT_TIMEOUT_MS);
      let response;
      try {
        response = await fetch('/api/auth/logout', {
          method: 'POST',
          credentials: 'same-origin',
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }
      if (!response.ok) throw new Error(`Server logout failed (${response.status}).`);
      await window.ecmsOffline.clearPendingLogout();
      state.pendingLogout = false;
      loginScreen();
      return true;
    } catch (error) {
      state.pendingLogout = true;
      console.error('Could not complete the pending server logout:', error.message);
      if (!$('#lf')) loginScreen();
      updatePendingLogoutStatus(navigator.onLine ? t('logoutPendingFailed') : t('logoutPendingOffline'));
      return true;
    }
  })().finally(() => { pendingLogoutInFlight = null; });
  return pendingLogoutInFlight;
}

async function logout() {
  const userId = state.user && Number(state.user.id);
  if (!userId) {
    await endSession();
    return;
  }
  const queued = await window.ecmsOffline.list(userId);
  if (queued.length) {
    const messageCount = queued.filter((item) => /\/(?:messages|voice-notes)$/.test(item.url)).length;
    if (!await confirmDiscardOutbox(messageCount, queued.length - messageCount)) return;
  }
  await window.ecmsOffline.markLogoutPending(userId);
  state.pendingLogout = true;
  await endSession({ skipServerLogout: true });
  await processPendingLogout();
}

function changePasswordModal() {
  modal(t('changePassword'), `<form id="pwf"><label>Current password</label><input name="current" type="password" autocomplete="current-password" required>
    <label>New password (12 to 128 characters)</label><input name="next" type="password" minlength="12" maxlength="128" autocomplete="new-password" required>
    <div class="row end" style="margin-top:14px"><button class="btn" type="submit">${t('changePassword')}</button></div></form>`, (body, close) => {
    $('#pwf', body).onsubmit = guard(async (e) => {
      e.preventDefault();
      const form = e.target;
      const result = await api('POST', '/auth/change-password', { current_password: form.elements['current'].value, new_password: form.elements['next'].value });
      state.token = result.token;
      sessionStorage.setItem('ecmsToken', result.token);
      if (state.socket) state.socket.close();
      connectSocket();
      close();
      toast('Password changed. Other sessions were signed out.');
    });
  });
}

function kioskPinModal() {
  modal(t('setKioskPin'), `<form id="kiosk-pin-form"><p class="muted">Use a private 6–8 digit PIN for the shared-device kiosk. Leave the PIN blank to remove it.</p>
    <label>${t('password')}</label><input name="current" type="password" autocomplete="current-password" required>
    <label>${t('pin')}</label><input name="pin" type="password" inputmode="numeric" pattern="([0-9]{6,8})?" maxlength="8" autocomplete="new-password">
    <div class="row end" style="margin-top:14px"><button class="btn" type="submit">Save PIN</button></div></form>`, (body, close) => {
    $('#kiosk-pin-form', body).onsubmit = guard(async (e) => {
      e.preventDefault(); const form = e.target;
      const result = await api('POST', '/auth/kiosk-pin', { current_password: form.elements.current.value, pin: form.elements.pin.value });
      state.user.kiosk_pin_enabled = result.enabled; close(); toast(result.enabled ? 'Kiosk PIN saved' : 'Kiosk PIN removed');
    });
  });
}

function forcedPasswordScreen() {
  document.body.dir = state.lang === 'ur' ? 'rtl' : 'ltr';
  $('#app').innerHTML = `<div class="login-wrap"><form class="login-card" id="required-pw">
    <h1>${t('changePassword')}</h1><p>Your account has a temporary password. Change it to continue.</p>
    <label>Temporary password</label><input name="current" type="password" autocomplete="current-password" required>
    <label>New password (12 to 128 characters)</label><input name="next" type="password" minlength="12" maxlength="128" autocomplete="new-password" required>
    <label>Confirm new password</label><input name="confirm" type="password" minlength="12" maxlength="128" autocomplete="new-password" required>
    <button class="btn grow" type="submit">${t('changePassword')}</button></form></div>`;
  $('#required-pw').onsubmit = guard(async (e) => {
    e.preventDefault();
    const form = e.target;
    if (form.elements.next.value !== form.elements.confirm.value) return toast('New passwords do not match', true);
    const result = await api('POST', '/auth/change-password', { current_password: form.elements.current.value, new_password: form.elements.next.value });
    state.token = result.token;
    sessionStorage.setItem('ecmsToken', result.token);
    await boot();
  });
}

async function boot() {
  if (await processPendingLogout()) return;
  if (!state.token) {
    try { await refreshAccessToken(); } catch { return await restoreOfflineSession() || loginScreen(); }
  }
  try {
    state.user = await api('GET', '/me');
    if (state.user.must_change_password) return forcedPasswordScreen();
    state.depts = await api('GET', '/departments');
  } catch (error) {
    if ((!error.status || error.status >= 500) && await restoreOfflineSession()) return;
    return loginScreen();
  }
  state.deptId = state.user.department_id || (state.depts[0] && state.depts[0].id);
  if (!state.deptId) { emptyOrganizationScreen(); return; }
  try { await loadConfig(); }
  catch (error) {
    if ((!error.status || error.status >= 500) && await restoreOfflineSession()) return;
    throw error;
  }
  state.offlineMode = false;
  await saveOfflineSession();
  connectSocket();
  layout();
  route();
  refreshOfflineIndicator();
  if (navigator.onLine) syncOfflineQueue();
}

function emptyOrganizationScreen() {
  document.body.dir = state.lang === 'ur' ? 'rtl' : 'ltr';
  const ownerForm = state.user?.role === 'owner'
    ? `<p class="muted">Your Supabase workspace is connected. Add the first department to start setting up EMS.</p>
       <form id="first-dept-form"><label>Department name *</label><input name="name" required minlength="2" maxlength="60" placeholder="e.g. Technical">
       <label>Short code * (2–8 letters/numbers)</label><input name="code" required maxlength="8" pattern="[A-Za-z0-9]{2,8}" placeholder="e.g. TECH">
       <label>Urdu name</label><input name="name_ur" maxlength="120"><label>Icon (optional)</label><input name="icon" maxlength="16" placeholder="🔧">
       <button class="btn grow" style="margin-top:14px">${t('addDepartment')}</button></form>
       <section class="card" style="margin-top:14px"><h2>${t('inactiveDepartments')}</h2><div id="empty-inactive-departments">${t('noInactiveDepartments')}</div></section>`
    : '<p class="muted">No department has been set up yet. Ask your EMS owner to create the first department.</p>';
  $('#app').innerHTML = `<div class="login-wrap"><section class="login-card"><h1>Set up EMS</h1>${ownerForm}<button id="empty-logout" class="btn sec" style="margin-top:12px">${t('logout')}</button></section></div>`;
  $('#empty-logout').onclick = guard(logout);
  if (state.user?.role === 'owner') {
    api('GET', '/departments/inactive').then((departments) => {
      state.inactiveDepts = departments;
      const container = $('#empty-inactive-departments');
      if (!container) return;
      container.innerHTML = departments.length ? departments.map((department) =>
        `<p><span class="pill blocked">${t('departmentInactiveStatus')}</span> <b>${esc(department.name)}</b> <code>${esc(department.code)}</code> <button class="btn sec sm" data-empty-department-revive="${Number(department.id)}">${t('reviveDepartment')}</button></p>`
      ).join('') : t('noInactiveDepartments');
      $$('[data-empty-department-revive]', container).forEach((button) => {
        button.onclick = guard(async () => {
          const department = state.inactiveDepts.find((item) => Number(item.id) === Number(button.dataset.emptyDepartmentRevive));
          if (!department || !(await reviveDepartment(department))) return;
          state.deptId = Number(state.depts[0]?.id || department.id);
          await loadConfig();
          connectSocket();
          layout();
          route();
        });
      });
    }).catch((error) => toast(error.message, true));
  }
  const form = $('#first-dept-form');
  if (form) form.onsubmit = guard(async (event) => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(form));
    let created;
    let wasRevived = false;
    try { created = await api('POST', '/departments', values); }
    catch (error) {
      if (error.code !== 'inactive_department_conflict' || !error.department) throw error;
      created = await reviveDepartment(error.department, 'inactiveDepartmentOffer');
      if (!created) return;
      wasRevived = true;
    }
    await refreshDepartmentLists();
    state.deptId = Number(created.id) || state.depts[0]?.id || null;
    if (!state.deptId) throw new Error('Department was created but is not available to this account');
    await loadConfig(); connectSocket(); layout(); route();
    toast(wasRevived ? t('departmentRevived') : 'Department created');
  });
}

async function loadConfig() {
  state.config = state.deptId ? await api('GET', `/departments/${state.deptId}/config`) : null;
  state.users = state.deptId ? await api('GET', `/users?dept=${state.deptId}`) : [];
}

function connectSocket() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
  if (state.socket) state.socket.close();
  if (typeof io !== 'function') {
    state.socket = null;
    // Vercel Functions do not keep this Express process alive for Socket.IO. Refresh the
    // current view over the authenticated HTTP API so chat and roster stay synchronized.
    state.pollTimer = setInterval(() => {
      if (!state.user || !navigator.onLine) return;
      refreshPanicBanner();
      if (!state.onEvent) return;
      for (const ev of ['task:update', 'live:update', 'message:new', 'notice:ack', 'record:change', 'attendance:update', 'roster:update', 'leave:update', 'visitor:update', 'patrol:update', 'handover:update', 'incident:update', 'panic:alert', 'gate:update', 'equipment:update', 'ticket:update', 'pm:update', 'ssr:health', 'ssr:calls', 'supply:update', 'vehicle:update', 'vehicle:geofence']) state.onEvent(ev, {});
    }, 10000);
    return;
  }
  state.socket = io({ auth: { token: state.token } });
  const socket = state.socket;
  socket.on('connect_error', async (err) => {
    if (err.message !== 'unauthorized') return;
    try {
      const token = await refreshAccessToken();
      if (state.socket !== socket) return;
      socket.auth = { token };
      socket.connect();
    } catch { expireSession(); }
  });
  socket.on('disconnect', async (reason) => {
    if (reason !== 'io server disconnect' || state.socket !== socket) return;
    try {
      const token = await refreshAccessToken();
      if (state.socket !== socket) return;
      socket.auth = { token };
      socket.connect();
    } catch { expireSession(); }
  });
  for (const ev of ['task:update', 'live:update', 'message:new', 'notice:ack', 'record:change', 'attendance:update', 'roster:update', 'leave:update', 'visitor:update', 'patrol:update', 'handover:update', 'incident:update', 'panic:alert', 'gate:update', 'equipment:update', 'ticket:update', 'pm:update', 'ssr:health', 'ssr:calls', 'supply:update', 'vehicle:update', 'vehicle:geofence', 'presence']) {
    state.socket.on(ev, (p) => {
      if (ev === 'panic:alert') {
        if (p && p.status === 'active') toast(`🚨 PANIC: ${p.triggered_by_name || 'Security'}${p.location ? ' @ ' + p.location : ''} — ${p.message || 'Emergency!'}`, true);
        refreshPanicBanner();
      }
      if (ev === 'vehicle:geofence' && p?.reg_no) {
        toast(`⚠ Geofence alert: ${p.reg_no} outside ${(p.breaches || []).map((b) => b.geofence_name).join(', ')}`, true);
      }
      if (state.onEvent) state.onEvent(ev, p);
    });
  }
  state.socket.on('notify', (p) => { if (p.user_id === state.user.id) toast(p.text); });
}

async function refreshPanicBanner() {
  const el = $('#panic-banner');
  if (!el || !state.user) return;
  try {
    const active = await api('GET', '/panic/active');
    if (!active.length) { el.innerHTML = ''; return; }
    const top = active[0];
    el.innerHTML = `<div class="panic-banner"><b class="grow">🚨 ${esc(top.status === 'active' ? 'EMERGENCY PANIC ALERT' : 'Panic acknowledged')} · ${esc(top.triggered_by_name)}${top.location ? ` (${esc(top.location)})` : ''}: ${esc(top.message || '')}</b>${state.user.role !== 'auditor' && top.status === 'active' ? `<button class="btn sm" data-banner-ack="${top.id}">Acknowledge</button>` : ''}<a class="btn sm" href="#/secops">Open Security Ops</a></div>`;
    const ackBtn = $('[data-banner-ack]', el);
    if (ackBtn) ackBtn.onclick = guard(async () => { await api('POST', `/security/panic/${ackBtn.dataset.bannerAck}/ack`); toast('Panic alert acknowledged'); refreshPanicBanner(); });
  } catch { el.innerHTML = ''; }
}

// ---------------------------------------------------------------- layout + router
function navItems() {
  const items = [];
  const isField = state.user.role === 'field';
  const d = dept();
  const modules = d?.modules || {};
  if (state.user.role === 'owner') items.push(['#/departments', '🏢', t('departments')]);
  items.push(['#/my', '✅', t('my')]);
  if (!isField) items.push(['#/live', '📡', t('live')]);
  items.push(['#/tasks', '🗂️', t('tasks')]);
  items.push(['#/tickets', '🎫', t('tickets')]);
  if (modules.supply) items.push(['#/supply', '📦', t('supply')]);
  if (modules.clerical) items.push(['#/clerical', '📄', t('clerical')]);
  if (modules.accounts) items.push(['#/accounts', '💰', t('accounts')]);
  items.push(['#/chat', '💬', t('chat')]);
  items.push(['#/attendance', '🕘', t('attendance')]);
  if (['owner', 'auditor'].includes(state.user.role)) items.push(['#/notifications', '🔔', t('notifications')]);
  if (['owner', 'itadmin'].includes(state.user.role)) items.push(['#/biometric', '🪪', t('biometric')]);
  items.push(['#/roster', '📅', t('roster')]);
  items.push(['#/leave', '📝', t('leave')]);
  if (!isField) items.push(['#/eod', '🌙', t('eod')]);
  if (modules.fleet_gps) items.push(['#/fleet', '🚌', t('fleet')]);
  if (modules.camera_wall) items.push(['#/wall', '📹', t('wall')]);
  if (modules.security) items.push(['#/visitors', '🪪', t('visitors')]);
  if (modules.security) items.push(['#/patrol', '🛡️', t('patrol')]);
  if (modules.security) items.push(['#/secops', '🚨', t('secops')]);
  const rts = ((state.config && state.config.recordTypes) || []).filter((recordType) =>
    !(recordType.code === 'camera' && !modules.camera_wall)
    && !(d?.code === 'SSR' && !modules.telephone_exchange && ['extension', 'call_log'].includes(recordType.code)));
  return { items, rts };
}

function layout() {
  document.body.dir = state.lang === 'ur' ? 'rtl' : 'ltr';
  const { items, rts } = navItems();
  const d = dept();
  const departmentAccent = departmentColor(d);
  $('#app').innerHTML = `<div class="shell">
    <nav class="side" id="side" style="--department-accent:${departmentAccent}"><div class="brand">ECMS</div>
      ${items.map(([h, i, l]) => `<a href="${h}" data-h="${h}"><span>${i}</span>${esc(l)}</a>`).join('')}
      ${rts.length ? `<div class="group">${t('registers')}</div>` : ''}
      ${rts.map((r) => `<a href="#/rec/${r.id}" data-h="#/rec/${r.id}"><span>${esc(r.icon || '📋')}</span>${esc(r.name)}</a>`).join('')}
      ${canConfig() ? `<div class="group">&nbsp;</div><a href="#/admin" data-h="#/admin"><span>⚙️</span>${t('admin')}</a>` : ''}
      <div class="spacer"></div>
      <a id="langbtn"><span>🌐</span>${state.lang === 'en' ? 'اردو' : 'English'}</a>
      <a id="pwchange"><span>🔑</span>${t('changePassword')}</a>
      <a id="kiosk-pin"><span>🪪</span>${t('setKioskPin')}</a>
      <a id="logout"><span>🚪</span>${t('logout')}</a></nav>
    <div class="main"><div class="top">
      <button class="btn sec menu-btn" id="menu">☰</button>
      <div class="title department-accent" style="--department-accent:${departmentAccent}">${d ? esc(d.icon || '') + ' ' + esc(d.name) : 'ECMS'}</div>
      <button class="btn sec sm" id="search-button" type="button" title="Search (Ctrl+K)">🔍 ${t('search')}</button>
      ${allDepts() ? `<select id="deptsel" aria-label="Department">${state.depts.map((x) => `<option value="${x.id}" ${x.id === state.deptId ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>` : ''}
      <span class="muted small">${esc(state.user.full_name)} · ${esc(state.user.role)}</span><button id="sync-status" class="sync-status" type="button" aria-live="polite"></button></div>
      <div id="panic-banner"></div><div id="view"></div></div></div>`;
  $('#logout').onclick = guard(logout);
  updateInstallButton();
  $('#pwchange').onclick = changePasswordModal;
  $('#kiosk-pin').onclick = kioskPinModal;
  $('#langbtn').onclick = () => { state.lang = state.lang === 'en' ? 'ur' : 'en'; localStorage.setItem('ecmsLang', state.lang); layout(); route(); };
  $('#search-button')?.addEventListener('click', () => openSearchModal());
  $('#menu').onclick = () => $('#side').classList.toggle('open');
  $('#side').addEventListener('click', (e) => { if (e.target.closest('a[href]')) $('#side').classList.remove('open'); });
  const sel = $('#deptsel');
  if (sel) sel.onchange = async () => { state.deptId = Number(sel.value); await loadConfig(); layout(); if (!/^#\/(live|tasks|tickets|supply|clerical|accounts|chat|attendance|roster|leave|visitors|patrol|secops|fleet|eod|admin|my)/.test(location.hash)) location.hash = '#/live'; route(); };
  refreshOfflineIndicator();
  refreshPanicBanner();
  $('#sync-status').onclick = () => syncOfflineQueue(true);
}

function openSearchModal(initial = '') {
  const items = [];
  if (state.user.role === 'owner') items.push({ label: t('departments'), detail: 'Owner setup', hash: '#/departments' });
  if (allDepts()) state.depts.forEach((department) => items.push({
    label: department.name, detail: t('department'), hash: '#/live', icon: department.icon || '🏢',
    departmentId: Number(department.id),
  }));
  navItems().items.forEach(([hash, icon, label]) => items.push({ label, detail: 'Module', hash, icon }));
  navItems().rts.forEach((rt) => items.push({ label: rt.name, detail: 'Register', hash: `#/rec/${rt.id}`, icon: rt.icon || '📋' }));
  if (canConfig()) ['Departments','Employees','Registers','Fields','Rules','Camera setup'].forEach((section) =>
    items.push({ label: section, detail: 'Setup section', hash: '#/admin' }));
  modal(`🔍 ${t('search')}`, `<input id="global-search" placeholder="${esc(t('searchPlaceholder'))}" value="${esc(initial)}" autofocus><div id="global-search-results" class="global-search-results"></div>`, (body, close) => {
    const input = $('#global-search', body);
    const results = $('#global-search-results', body);
    const draw = () => {
      const query = input.value.trim().toLocaleLowerCase();
      const matches = items.filter((item) => !query
        || item.label.toLocaleLowerCase().includes(query)
        || item.detail.toLocaleLowerCase().includes(query)).slice(0, 20);
      results.innerHTML = matches.length ? matches.map((item, index) =>
        `<button type="button" class="global-search-result" data-search-hash="${esc(item.hash)}" ${item.departmentId ? `data-search-department="${item.departmentId}"` : ''}><span class="grow"><b>${esc(item.label)}</b><span class="muted small"> · ${esc(item.detail)}</span></span><span>${esc(item.icon || '→')}</span></button>`
      ).join('') : '<div class="muted">No matching departments, modules or registers.</div>';
      $$('[data-search-hash]', results).forEach((button) => {
        button.onclick = guard(async () => {
          close();
          if (button.dataset.searchDepartment) {
            const departmentId = Number(button.dataset.searchDepartment);
            if (departmentId !== state.deptId) {
              state.deptId = departmentId;
              await loadConfig();
              layout();
            }
            if (location.hash === '#/live') route();
            else location.hash = '#/live';
            return;
          }
          location.hash = button.dataset.searchHash;
        });
      });
    };
    input.oninput = draw;
    draw();
  });
  setTimeout(() => $('#global-search')?.focus(), 0);
}

window.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === 'k') {
    event.preventDefault();
    if (state.user) openSearchModal();
  }
});

function updateInstallButton() {
  let button = $('#install-app');
  if (!deferredInstallPrompt || appInstalled) {
    if (button) button.remove();
    return;
  }
  const side = $('#side');
  if (!side) return;
  if (!button) {
    button = document.createElement('a');
    button.id = 'install-app';
    button.href = '#';
    const icon = document.createElement('span');
    icon.textContent = '⬇️';
    button.append(icon, document.createTextNode(t('installApp')));
    side.insertBefore(button, $('#langbtn'));
  }
  button.onclick = guard(async (event) => {
    event.preventDefault();
    const prompt = deferredInstallPrompt;
    if (!prompt) return;
    deferredInstallPrompt = null;
    const promptResult = prompt.prompt();
    updateInstallButton();
    await promptResult;
    await prompt.userChoice;
  });
}

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  deferredInstallPrompt = event;
  updateInstallButton();
});
window.addEventListener('appinstalled', () => {
  appInstalled = true;
  deferredInstallPrompt = null;
  updateInstallButton();
});

window.addEventListener('online', () => {
  processPendingLogout().then((pending) => {
    if (pending) return;
    if (state.offlineMode) return resumeOnlineSession();
    return syncOfflineQueue();
  });
});
window.addEventListener('offline', () => {
  if (location.hash.startsWith('#/chat')) route();
});

function route() {
  if (!state.user) return;
  if (state.cleanup) { state.cleanup(); state.cleanup = null; }
  state.onEvent = null;
  const h = location.hash || (state.user.role === 'field' ? '#/my' : '#/live');
  if (state.offlineMode && !h.startsWith('#/chat')) { location.hash = '#/chat'; return; }
  $$('#side a[data-h]').forEach((a) => a.classList.toggle('active',
    a.dataset.h === h || (a.dataset.h === '#/admin' && h.startsWith('#/admin/')) || (h.startsWith('#/rec') && a.dataset.h === h)));
  const [, name, arg] = h.split('/');
  const recordType = name === 'rec'
    ? (state.config?.recordTypes || []).find((item) => String(item.id) === String(arg))
    : null;
  const moduleForRoute = {
    supply: 'supply', clerical: 'clerical', accounts: 'accounts',
    fleet: 'fleet_gps', wall: 'camera_wall', visitors: 'security',
    patrol: 'security', secops: 'security',
  }[name] || (dept()?.code === 'SSR' && ['extension', 'call_log'].includes(recordType?.code)
    ? 'telephone_exchange'
    : null);
  const view = moduleForRoute && !dept()?.modules?.[moduleForRoute]
    ? (root) => { root.innerHTML = `<div class="card">${t('moduleUnavailable')}</div>`; }
    : views[name] || views.live;
  const generation = routeGeneration.next();
  const root = document.createElement('div');
  root.dataset.routeGeneration = String(generation);
  $('#view').replaceChildren(root);
  Promise.resolve(view(root, arg)).catch((e) => {
    if (routeGeneration.isCurrent(generation)) root.innerHTML = `<div class="card">⚠️ ${esc(e.message)}</div>`;
  });
}
window.addEventListener('hashchange', route);

// ---------------------------------------------------------------- views
const views = {};

views.departments = async (root) => {
  if (state.user.role !== 'owner') {
    root.innerHTML = '<div class="card">Departments are managed by the owner.</div>';
    return;
  }
  await refreshDepartmentLists();
  const standardCodes = new Set(DEPARTMENT_CHOICES.map((choice) => choice.code));
  const existingCodes = new Set(state.depts.map((item) => String(item.code || '').trim().toUpperCase()));
  const existingNames = new Set(state.depts.map((item) => String(item.name || '').trim().toLocaleLowerCase()));
  const choices = DEPARTMENT_CHOICES.filter((choice) =>
    !existingCodes.has(choice.code)
    && !existingNames.has(choice.name.toLocaleLowerCase())
    && !(choice.code === 'ADM' && existingNames.has('admin')));
  const activeRows = state.depts.map((item) => {
    const available = DEPARTMENT_MODULES.filter((module) => moduleAvailableForDepartment(module, item));
    const toggles = available.map((module) => `<label class="small" style="display:inline-flex;align-items:center;gap:4px;margin:3px 8px 3px 0"><input type="checkbox" data-module-toggle="${esc(module.key)}" data-dept-id="${Number(item.id)}" ${item.modules?.[module.key] ? 'checked' : ''}>${t(module.label)}</label>`).join('');
    return `<tr><td>${esc(item.icon || '🏢')}</td><td><b>${esc(displayDepartmentName(item))}</b></td><td><code>${esc(item.code)}</code></td><td><span class="pill done">${t('active')}</span></td><td><div>${toggles}</div><span class="muted small">${t('moduleToggleHint')}</span></td><td><button class="btn amber sm" type="button" data-department-deactivate="${Number(item.id)}">${t('deactivateDepartment')}</button></td></tr>`;
  }).join('');
  const inactiveRows = state.inactiveDepts.map((item) =>
    `<tr><td>${esc(item.icon || '🏢')}</td><td><b>${esc(displayDepartmentName(item))}</b></td><td><code>${esc(item.code)}</code></td><td><span class="pill blocked">${t('departmentInactiveStatus')}</span></td><td><button class="btn sec sm" type="button" data-department-revive="${Number(item.id)}">${t('reviveDepartment')}</button></td></tr>`
  ).join('');
  root.innerHTML = `<h2>${t('departments')}</h2>
    <div class="card" style="margin-bottom:14px"><h3 style="margin-top:0">${t('addDepartment')}</h3>
      <form id="department-page-form">
        <label for="department-choice">${t('department')}</label>
        <select id="department-choice" name="choice" required><option value="">${t('chooseDepartment')}</option>${choices.map((choice) => `<option value="${esc(choice.code)}">${esc(displayDepartmentName(choice))}</option>`).join('')}<option value="CUSTOM">${esc(t('customDepartment'))}</option></select>
        <div id="custom-department-fields" hidden>
          <label for="custom-department-name">${t('departmentName')} *</label>
          <input id="custom-department-name" name="name" minlength="2" maxlength="60" placeholder="${t('sampleCustomDepartment')}">
          <label for="custom-department-code">${t('departmentCode')} (${t('optional')})</label>
          <input id="custom-department-code" name="code" minlength="2" maxlength="8" pattern="[A-Za-z0-9]{2,8}" placeholder="e.g. QC">
        </div>
        <p class="small muted">${esc(t('customDepartmentConfirm'))}</p>
        <div class="row end"><button class="btn" type="submit">${t('addDepartment')}</button></div>
      </form>
    </div>
    <div class="card"><h3 style="margin-top:0">${t('departmentCurrentList')}</h3>
      ${activeRows ? `<div class="tablewrap"><table><tr><th></th><th>${t('department')}</th><th>${t('departmentCode')}</th><th>${t('status')}</th><th>${t('modules')}</th><th></th></tr>${activeRows}</table></div>` : `<p class="muted">${t('noActiveDepartments')}</p>`}
    </div>
    <div class="card" style="margin-top:14px"><h3 style="margin-top:0">${t('inactiveDepartments')}</h3>
      ${inactiveRows ? `<div class="tablewrap"><table><tr><th></th><th>${t('department')}</th><th>${t('departmentCode')}</th><th>${t('status')}</th><th></th></tr>${inactiveRows}</table></div>` : `<p class="muted">${t('noInactiveDepartments')}</p>`}
    </div>`;
  const choice = $('#department-choice', root);
  const customFields = $('#custom-department-fields', root);
  const nameInput = $('#custom-department-name', root);
  const codeInput = $('#custom-department-code', root);
  choice.onchange = () => {
    const custom = choice.value === 'CUSTOM';
    customFields.hidden = !custom;
    nameInput.required = custom;
    codeInput.required = false;
  };
  nameInput.oninput = () => {
    if (!codeInput.dataset.edited) {
      const suggested = nameInput.value.trim().split(/\s+/).filter(Boolean).slice(0, 4)
        .map((word) => word[0]).join('').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8);
      codeInput.value = suggested;
    }
  };
  codeInput.oninput = () => { codeInput.dataset.edited = '1'; };
  $('#department-page-form', root).onsubmit = guard(async (event) => {
    event.preventDefault();
    let payload;
    if (choice.value === 'CUSTOM') {
      const name = nameInput.value.trim();
      const code = (codeInput.value.trim() || name.split(/\s+/).map((word) => word[0]).join('').replace(/[^A-Za-z0-9]/g, '').toUpperCase()).slice(0, 8);
      if (name.length < 2 || name.length > 60) throw new Error(t('departmentNameInvalid'));
      if (!/^[A-Z0-9]{2,8}$/.test(code)) throw new Error(t('departmentCodeInvalid'));
      payload = { code, name, name_ur: '', icon: '🏢' };
    } else {
      payload = DEPARTMENT_CHOICES.find((item) => item.code === choice.value);
      if (!payload) throw new Error(t('departmentChoiceRequired'));
    }
    if (!confirm(t('createDepartmentConfirm').replace('{name}', displayDepartmentName(payload)).replace('{code}', payload.code))) return;
    let created;
    let wasRevived = false;
    const inactive = findInactiveDepartment(payload);
    if (inactive) {
      created = await reviveDepartment(inactive, 'inactiveDepartmentOffer');
      if (!created) return;
      wasRevived = true;
    } else {
      try { created = await api('POST', '/departments', payload); }
      catch (error) {
        if (error.code !== 'inactive_department_conflict' || !error.department) throw error;
        created = await reviveDepartment(error.department, 'inactiveDepartmentOffer');
        if (!created) return;
        wasRevived = true;
      }
    }
    await refreshDepartmentLists();
    state.deptId = Number(created.id);
    await loadConfig();
    layout();
    route();
    toast(wasRevived ? t('departmentRevived') : t('departmentCreated'));
  });
  $$('[data-department-deactivate]', root).forEach((button) => {
    button.onclick = guard(async () => {
      const departmentId = Number(button.dataset.departmentDeactivate);
      const department = state.depts.find((item) => Number(item.id) === departmentId);
      if (!department) return;
      const confirmation = prompt(t('deactivateDepartmentPrompt')
        .replace('{code}', department.code).replace('{name}', department.name));
      if (confirmation === null) return;
      await api('PUT', `/departments/${departmentId}/active`, { active: false, confirmation });
      await refreshDepartmentLists();
      toast(t('departmentDeactivated'));
      if (Number(state.deptId) === departmentId) {
        state.deptId = Number(state.depts[0]?.id) || null;
        if (!state.deptId) { emptyOrganizationScreen(); return; }
      }
      await loadConfig();
      layout();
      route();
    });
  });
  $$('[data-department-revive]', root).forEach((button) => {
    button.onclick = guard(async () => {
      const department = state.inactiveDepts.find((item) => Number(item.id) === Number(button.dataset.departmentRevive));
      if (!department || !(await reviveDepartment(department))) return;
      layout();
      route();
      toast(t('departmentRevived'));
    });
  });
  $$('[data-module-toggle]', root).forEach((input) => {
    input.onchange = guard(async () => {
      const departmentId = Number(input.dataset.deptId);
      const module = DEPARTMENT_MODULES.find((item) => item.key === input.dataset.moduleToggle);
      if (!module) throw new Error('Unknown department module');
      const enabled = input.checked;
      const action = enabled ? t('enable') : t('disable');
      if (!confirm(t('moduleChangeConfirm').replace('{action}', action).replace('{module}', t(module.label)))) {
        input.checked = !enabled;
        return;
      }
      try {
        const result = await api('PUT', `/departments/${departmentId}/modules`, { modules: { [module.key]: enabled } });
        state.depts = state.depts.map((item) => item.id === departmentId ? { ...item, modules: result.modules } : item);
        await views.departments(root);
        if (state.deptId === departmentId) {
          await loadConfig();
          layout();
          route();
        }
        toast(`${t(module.label)} ${t(enabled ? 'moduleEnabled' : 'moduleDisabled')}`);
      } catch (error) {
        input.checked = !enabled;
        throw error;
      }
    });
  });
};

// ===== Live dashboard =====
views.live = async (root) => {
  let people = []; let threshold = 30; let base = Date.now();
  async function load() {
    const r = await api('GET', `/live?dept=${state.deptId}`);
    people = r.people; threshold = r.idle_threshold_minutes; base = Date.now(); draw();
  }
  function draw() {
    const c = (s) => people.filter((p) => p.state === s).length;
    root.innerHTML = `<div class="tiles">
      <div class="tile"><b>${people.length}</b><span>${t('liveEmployees')}</span></div>
      <div class="tile"><b style="color:var(--green)">${c('working')}</b><span>${t('workingNow')}</span></div>
      <div class="tile"><b style="color:var(--amber)">${c('break')}</b><span>${t('onBreak')}</span></div>
      <div class="tile"><b style="color:var(--red)">${c('blocked')}</b><span>${t('blocked')}</span></div>
      <div class="tile"><b>${c('idle') + c('assigned')}</b><span>${t('notStartedIdle')}</span></div>
      <div class="tile"><b style="color:var(--red)">${people.reduce((a, p) => a + p.overdue, 0)}</b><span>${t('overdueTasks')}</span></div></div>
      <div class="muted small" style="margin-bottom:8px">${t('liveViewHint').replace('{minutes}', threshold)}</div>
      <div class="grid cols">${people.map((p) => `<div class="card person clickable ${p.state}" data-id="${p.id}">
        <div class="row"><span class="name grow"><span class="dot ${p.online ? 'on' : ''}"></span>${esc(p.full_name)}</span><span class="pill ${p.state}">${liveStateLabel(p.state)}</span></div>
        <div class="muted small">${esc(p.trade || p.role)} · ${p.open_tasks} ${t('openTasks')}${p.overdue ? ` · <b style="color:var(--red)">${p.overdue} ${t('overdue')}</b>` : ''}</div>
        ${p.current ? `<div style="margin-top:8px"><b>${esc(p.current.title)}</b>
          <div class="bar"><i style="width:${p.current.progress}%"></i></div>
          <div class="row small muted"><span class="grow">${p.current.progress}% ${t('progressDone')}</span>${p.current.status === 'in_progress' ? `<span class="tick" data-s="${p.current.seconds}">${dur(p.current.seconds)}</span>` : `<span>${dur(p.current.seconds)}</span>`}${p.current.est_minutes ? `<span>/ ${t('estimated')} ${p.current.est_minutes}m</span>` : ''}</div>
          ${p.current.blocked_reason ? `<div class="small">⛔ ${esc(p.current.blocked_reason)}</div>` : ''}</div>` : `<div class="muted" style="margin-top:8px">${t('noOpenTask')}</div>`}
        <div class="small muted" style="margin-top:6px">${t('lastUpdate')}: ${p.last_update_minutes === null ? t('never') : t('minutesAgo').replace('{minutes}', p.last_update_minutes)}</div>
        ${p.alert ? `<div class="alert">⚠ ${esc(p.alert)}</div>` : ''}</div>`).join('') || `<div class="card">${t('noEmployeesDepartment')}</div>`}</div>`;
    $$('.person', root).forEach((el) => (el.onclick = () => timeline(Number(el.dataset.id))));
  }
  const timer = setInterval(() => $$('.tick', root).forEach((el) => { el.textContent = dur(Number(el.dataset.s) + (Date.now() - base) / 1000); }), 1000);
  const poll = setInterval(() => guard(load)(), 60000);
  let deb; state.onEvent = (ev, p) => { if (ev === 'live:update' || ev === 'presence') { clearTimeout(deb); deb = setTimeout(() => guard(load)(), 400); } };
  state.cleanup = () => { clearInterval(timer); clearInterval(poll); };
  await load();
};

async function timeline(userId, date) {
  const r = await api('GET', `/users/${userId}/timeline?date=${date || localDate()}`);
  modal(`🕒 ${esc(r.user.full_name)} - ${r.date}`, `<ul class="tl">${r.events.map((e) => `<li><span class="time">${hhmm(e.created_at)}</span> <b>${esc(e.type)}</b> · ${esc(e.title)}${e.to_status ? ` → <span class="pill ${e.to_status}">${taskStatusLabel(e.to_status)}</span>` : ''} ${e.progress !== null ? `<span class="muted small">(${e.progress}%)</span>` : ''}${e.note ? `<div class="muted small">${esc(e.note)}</div>` : ''}</li>`).join('') || `<li class="muted">${t('noActivityToday')}</li>`}</ul>`);
}

// ===== Tasks (kanban + my day) =====
function taskCard(tk, big) {
  const overdue = tk.due_at && tk.status !== 'done' && Date.parse(tk.due_at) < Date.now();
  return `<div class="tcard" data-id="${tk.id}">
    <div class="t">${esc(tk.title)}</div>
    <div class="row small"><span class="pill ${tk.priority}">${taskPriorityLabel(tk.priority)}</span>${big ? `<span class="pill ${tk.status}">${taskStatusLabel(tk.status)}</span>` : ''}<span class="muted grow">${esc(tk.assignee_name || '')}</span></div>
    ${tk.trade_name ? `<div class="small muted">🔧 ${esc(tk.trade_name)}</div>` : ''}
    ${tk.due_at ? `<div class="small ${overdue ? '' : 'muted'}" ${overdue ? 'style="color:var(--red);font-weight:600"' : ''}>${t('due')} ${dt(tk.due_at)}${overdue ? ` (${t('overdue')})` : ''}</div>` : ''}
    <div class="bar"><i style="width:${tk.progress}%"></i></div>
    ${tk.blocked_reason && tk.status === 'blocked' ? `<div class="small">⛔ ${esc(tk.blocked_reason)}</div>` : ''}
    ${big ? quickButtons(tk) : ''}</div>`;
}
function quickButtons(tk) {
  const b = [];
  if (['not_started', 'paused', 'blocked'].includes(tk.status)) b.push(`<button class="btn green big grow" data-act="start" data-id="${tk.id}">▶ ${t('start')}</button>`);
  if (tk.status === 'in_progress') {
    b.push(`<button class="btn amber big" data-act="pause" data-id="${tk.id}">⏸ ${t('pause')}</button>`);
    b.push(`<button class="btn green big grow" data-act="done" data-id="${tk.id}">✔ ${t('finishedAction')}</button>`);
  }
  if (['in_progress', 'paused', 'not_started'].includes(tk.status)) b.push(`<button class="btn red big" data-act="block" data-id="${tk.id}">⛔</button>`);
  return b.length ? `<div class="row" style="margin-top:8px">${b.join('')}</div>` : '';
}
async function doAction(id, action, extra = {}) {
  return api('POST', `/tasks/${id}/action`, { action, ...extra }, { queueable: true });
}
function wireQuick(root, reload) {
  root.onclick = guard(async (e) => {
    const btn = e.target.closest('[data-act]');
    if (btn) {
      e.stopPropagation();
      const act = btn.dataset.act; const id = btn.dataset.id;
      let result;
      if (act === 'block') { const note = prompt(t('whyBlocked')); if (!note) return; result = await doAction(id, 'block', { note }); }
      else result = await doAction(id, act);
      if (!result.queued) return reload();
      return;
    }
    const card = e.target.closest('.tcard');
    if (card) taskModal(Number(card.dataset.id), reload);
  });
}

views.my = async (root) => {
  const canCreateTask = state.user.role !== 'auditor';
  async function load() {
    const list = await api('GET', '/tasks?assignee=me&open=1');
    root.innerHTML = `<div class="row" style="margin-bottom:12px"><h2 class="grow" style="margin:0">${t('my')}</h2>${canCreateTask ? `<button class="btn" id="nt">+ ${t('newTask')}</button>` : ''}</div>
      <div class="grid cols" id="mine">${list.map((x) => taskCard(x, true)).join('') || `<div class="card">${t('noOpenTasks')}</div>`}</div>`;
    if (canCreateTask) $('#nt').onclick = () => newTaskModal(load, true);
    wireQuick($('#mine'), load);
  }
  state.onEvent = (ev) => { if (ev === 'task:update') guard(load)(); };
  await load();
};

views.tasks = async (root) => {
  const canCreateTask = state.user.role !== 'auditor';
  const cols = ['not_started', 'in_progress', 'paused', 'blocked', 'review', 'done'];
  let list = []; let f = { assignee: '', priority: '' };
  async function load() { list = await api('GET', `/tasks?dept=${state.deptId}`); draw(); }
  function draw() {
    const shown = list.filter((x) => (!f.assignee || String(x.assignee_id) === f.assignee) && (!f.priority || x.priority === f.priority));
    root.innerHTML = `<div class="row" style="margin-bottom:12px">
      <select id="fa" class="inline"><option value="">${t('allEmployees')}</option>${state.users.map((u) => `<option value="${u.id}" ${String(u.id) === f.assignee ? 'selected' : ''}>${esc(u.full_name)}</option>`).join('')}</select>
      <select id="fp" class="inline"><option value="">${t('anyPriority')}</option>${['urgent', 'high', 'normal', 'low'].map((p) => `<option value="${p}" ${p === f.priority ? 'selected' : ''}>${taskPriorityLabel(p)}</option>`).join('')}</select>
      <span class="grow"></span>${canCreateTask ? `<button class="btn" id="nt">+ ${t('newTask')}</button>` : ''}</div>
      <div class="board">${cols.map((c) => { const items = shown.filter((x) => x.status === c); return `<div class="col"><h4><span>${taskStatusLabel(c)}</span><span>${items.length}</span></h4>${items.map((x) => taskCard(x)).join('')}</div>`; }).join('')}</div>`;
    $('#fa').onchange = (e) => { f.assignee = e.target.value; draw(); };
    $('#fp').onchange = (e) => { f.priority = e.target.value; draw(); };
    if (canCreateTask) $('#nt').onclick = () => newTaskModal(load, false);
    wireQuick($('.board', root), load);
  }
  state.onEvent = (ev) => { if (ev === 'task:update') guard(load)(); };
  await load();
};

// ===== Attendance =====
function readPosition() {
  if (!navigator.geolocation) return Promise.reject(new Error(t('gpsUnavailable')));
  return new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(
    (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
    (err) => reject(new Error(err.message || t('gpsReadFailed'))),
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 },
  ));
}

async function scanTextQr(title, hint, prefixPattern, fallbackPrompt) {
  if (!window.BarcodeDetector || !navigator.mediaDevices?.getUserMedia) {
    const manual = prompt(fallbackPrompt);
    return manual ? manual.trim() : null;
  }
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
  const detector = new BarcodeDetector({ formats: ['qr_code'] });
  let active = true; let frame = 0;
  const stop = () => { active = false; cancelAnimationFrame(frame); stream.getTracks().forEach((tr) => tr.stop()); };
  return new Promise((resolve) => {
    modal(title, `<video id="qr-scan-vid" autoplay playsinline style="width:100%;border-radius:10px"></video><p class="muted small">${esc(hint)}</p><form id="qr-manual-form" class="row"><input name="code" class="grow" placeholder="${esc(hint)}"><button class="btn sec sm">${t('useCode')}</button></form>`, (body, close) => {
      const done = (val) => { stop(); close(); resolve(val || null); };
      const box = body.closest('.modal-bg');
      box.addEventListener('mousedown', (ev) => { if (ev.target === box) done(null); });
      $('.x', box).onclick = () => done(null);
      $('#qr-manual-form', body).onsubmit = (ev) => { ev.preventDefault(); const v = new FormData(ev.currentTarget).get('code'); done(String(v || '').trim()); };
      const video = $('#qr-scan-vid', body); video.srcObject = stream;
      const tick = async () => {
        if (!active) return;
        try {
          const codes = await detector.detect(video); const val = codes[0]?.rawValue?.trim();
          if (val && (!prefixPattern || prefixPattern.test(val))) return done(val);
        } catch {}
        frame = requestAnimationFrame(tick);
      };
      video.onloadedmetadata = () => { video.play(); frame = requestAnimationFrame(tick); };
    });
  });
}

views.attendance = async (root) => {
  const canManage = isMgr() && (state.user.role === 'owner' || state.user.department_id === state.deptId);
  const canViewTeam = canManage || state.user.role === 'auditor';
  async function load() {
    const data = await api('GET', `/attendance?dept=${state.deptId}`);
    const own = data.rows.find((row) => row.user_id === state.user.id);
    const stateText = (row) => row.clock_out_at ? t('finished') : row.clock_in_at ? t('present') : t('notClocked');
    const actionButton = (row) => {
      if (!state.user || state.user.role === 'auditor' || row.clock_out_at) return '';
      const action = row.clock_in_at ? 'out' : 'in';
      const self = row.user_id === state.user.id;
      return `<button class="btn ${action === 'in' ? 'green' : 'amber'}" data-attend="${action}" data-user="${row.user_id}">${action === 'in' ? t('clockIn') : t('clockOut')}</button>${self ? `<button class="btn sec sm" data-attend-qr="${action}" title="QR">📷 ${t('clockQr')}</button><button class="btn sec sm" data-attend-gps="${action}" title="GPS">📍 ${t('clockGps')}</button>` : ''}`;
    };
    const metaText = (method, lat, lng, qr) => {
      const bits = [];
      if (method && method !== 'manual') bits.push(method.toUpperCase());
      if (qr) bits.push(qr);
      if (lat !== null && lat !== undefined && lng !== null && lng !== undefined) bits.push(`${Number(lat).toFixed(4)}, ${Number(lng).toFixed(4)}`);
      return bits.length ? ` (${bits.join(' · ')})` : '';
    };
    const sourceMeta = (source, actor) => `${t('source')}: ${source === 'biometric' ? t('sourceBiometric') : t('sourceManual')}${source === 'biometric' ? '' : ` · ${t('recordedBy')} ${esc(actor || '')}`}`;
    const details = (row) => `<div class="small muted">${row.clock_in_at ? `${t('clockIn')}: ${dt(row.clock_in_at)} · ${sourceMeta(row.clock_in_source, row.clock_in_by_name)}${esc(metaText(row.clock_in_method, row.clock_in_lat, row.clock_in_lng, row.clock_in_qr))}` : ''}${row.clock_out_at ? `<br>${t('clockOut')}: ${dt(row.clock_out_at)} · ${sourceMeta(row.clock_out_source, row.clock_out_by_name)}${esc(metaText(row.clock_out_method, row.clock_out_lat, row.clock_out_lng, row.clock_out_qr))}` : ''}</div>${row.clock_in_note || row.clock_out_note ? `<div class="small muted">${esc([row.clock_in_note, row.clock_out_note].filter(Boolean).join(' · '))}</div>` : ''}`;
    root.innerHTML = `<div class="row" style="margin-bottom:12px"><h2 class="grow" style="margin:0">${t('attendance')} · ${data.date}</h2>${canManage && data.attendance_qr ? `<button class="btn sec sm" id="copy-attend-qr">${t('copyQr')}: ${esc(data.attendance_qr)}</button>` : ''}</div>
      ${!canViewTeam ? `<div class="card" style="margin-bottom:14px"><div class="row" style="flex-wrap:wrap"><b class="grow">${esc(own?.full_name || state.user.full_name)}</b><span class="pill ${own?.clock_out_at ? 'done' : own?.clock_in_at ? 'working' : 'idle'}">${stateText(own || {})}</span>${own ? actionButton(own) : ''}</div>${own ? details(own) : ''}</div>` : ''}
      ${canViewTeam ? `<h3>${t('teamAttendance')}</h3><div class="grid cols">${data.rows.map((row) => `<div class="card"><div class="row"><b class="grow">${esc(row.full_name)}</b><span class="pill ${row.clock_out_at ? 'done' : row.clock_in_at ? 'working' : 'idle'}">${stateText(row)}</span></div>${details(row)}<div class="row end" style="margin-top:8px;flex-wrap:wrap">${canManage || row.user_id === state.user.id ? actionButton(row) : ''}</div></div>`).join('') || `<div class="card muted">${t('noActiveEmployees')}</div>`}</div>` : ''}`;
    $('#copy-attend-qr', root)?.addEventListener('click', guard(async () => { await navigator.clipboard.writeText(data.attendance_qr); toast(t('attendanceQrCopied')); }));
    root.onclick = guard(async (event) => {
      const qrBtn = event.target.closest('[data-attend-qr]');
      if (qrBtn) {
        const action = qrBtn.dataset.attendQr;
        const qr = await scanTextQr(t('attendanceQrTitle'), t('attendanceQrPayload').replace('{payload}', data.attendance_qr), /^EMS-ATTEND:/i, t('enterAttendanceQr').replace('{payload}', data.attendance_qr));
        if (!qr) return;
        await api('POST', '/attendance/clock', { action, method: 'qr', qr_code: qr });
        toast(`${action === 'in' ? t('clockIn') : t('clockOut')} (QR) ${t('saved')}`);
        await load(); return;
      }
      const gpsBtn = event.target.closest('[data-attend-gps]');
      if (gpsBtn) {
        const action = gpsBtn.dataset.attendGps;
        const pos = await readPosition();
        await api('POST', '/attendance/clock', { action, method: 'gps', lat: pos.lat, lng: pos.lng });
        toast(`${action === 'in' ? t('clockIn') : t('clockOut')} (GPS) ${t('saved')}`);
        await load(); return;
      }
      const button = event.target.closest('[data-attend]'); if (!button) return;
      const userId = Number(button.dataset.user); const action = button.dataset.attend;
      if (canManage && userId !== state.user.id) {
        const note = prompt(t('reasonAttendanceFor'));
        if (!note || !note.trim()) return;
        await api('POST', '/attendance/mark', { user_id: userId, action, note: note.trim() });
      } else await api('POST', '/attendance/clock', { action });
      toast(action === 'in' ? `${t('clockIn')} ${t('saved')}` : `${t('clockOut')} ${t('saved')}`);
      await load();
    });
  }
  state.onEvent = (event) => { if (event === 'attendance:update') guard(load)(); };
  await load();
};

views.biometric = async (root) => {
  if (!['owner', 'itadmin'].includes(state.user.role)) {
    root.innerHTML = `<div class="card">${esc(t('moduleUnavailable'))}</div>`;
    return;
  }
  let oneTimeToken = '';
  async function load() {
    const [data, employees] = await Promise.all([
      api('GET', '/biometric/devices'),
      api('GET', '/biometric/employees'),
    ]);
    root.innerHTML = `<h2>${t('biometricDevices')}</h2>
      <div class="card" style="margin-bottom:14px"><p>${t('biometricMockOnly')}</p>${data.enabled ? '' : `<p class="muted">${esc(t('biometricAdapterOff'))}</p>`}
      ${oneTimeToken ? `<div class="card"><b>${esc(t('deviceTokenOneTime'))}</b><div class="row"><code class="grow" id="biometric-token">${esc(oneTimeToken)}</code><button class="btn sec sm" id="copy-biometric-token">${esc(t('copy'))}</button></div></div>` : ''}
      <form id="biometric-device-form" class="row"><input name="name" required maxlength="80" placeholder="${esc(t('deviceName'))}" class="grow"><button class="btn green">${esc(t('addBiometricDevice'))}</button></form></div>
      <div class="grid cols">${data.devices.map((device) => `<section class="card">
        <div class="row"><b class="grow">${esc(device.name)}</b><span class="pill ${device.revoked_at ? 'blocked' : 'done'}">${device.revoked_at ? esc(t('biometricRevoked')) : esc(t('biometricActive'))}</span>
        ${device.revoked_at ? '' : `<button class="btn sec sm" data-revoke-device="${device.id}">${esc(t('revoke'))}</button>`}</div>
        ${device.revoked_at ? '' : `<form class="row biometric-mapping-form" data-device="${device.id}" style="margin:10px 0">
          <input name="external_employee_id" required maxlength="120" placeholder="${esc(t('externalEmployeeId'))}" class="grow">
          <select name="user_id" required><option value="">${esc(t('selectEmployee'))}</option>${employees.map((employee) => `<option value="${employee.id}">${esc(employee.department_name)} · ${esc(employee.full_name)}</option>`).join('')}</select>
          <button class="btn sec sm">${esc(t('addMapping'))}</button></form>`}
        <h3>${esc(t('mappings'))}</h3>
        ${device.mappings.map((mapping) => `<div class="row small" style="margin:6px 0"><span class="grow">${esc(mapping.external_employee_id)} → ${esc(mapping.department_name || '')} · ${esc(mapping.full_name)}${mapping.revoked_at ? ` (${esc(t('biometricRevoked'))})` : ''}</span>${mapping.revoked_at ? '' : `<button class="btn sec sm" data-revoke-mapping="${mapping.id}">${esc(t('revoke'))}</button>`}</div>`).join('') || '<span class="muted small">—</span>'}
      </section>`).join('') || `<div class="card muted">${esc(t('noBiometricDevices'))}</div>`}</div>`;
    $('#biometric-device-form', root).onsubmit = guard(async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const result = await api('POST', '/biometric/devices', { name: form.elements.name.value });
      oneTimeToken = result.token;
      await load();
    });
    $$('.biometric-mapping-form', root).forEach((form) => {
      form.onsubmit = guard(async (event) => {
        event.preventDefault();
        await api('POST', `/biometric/devices/${form.dataset.device}/mappings`, {
          external_employee_id: form.elements.external_employee_id.value,
          user_id: Number(form.elements.user_id.value),
        });
        await load();
      });
    });
    root.onclick = guard(async (event) => {
      const revokeDevice = event.target.closest('[data-revoke-device]');
      if (revokeDevice) {
        if (!confirm(`${t('revoke')} ${revokeDevice.closest('section').querySelector('b').textContent}?`)) return;
        await api('POST', `/biometric/devices/${revokeDevice.dataset.revokeDevice}/revoke`, {});
        await load(); return;
      }
      const revokeMapping = event.target.closest('[data-revoke-mapping]');
      if (revokeMapping) {
        await api('POST', `/biometric/mappings/${revokeMapping.dataset.revokeMapping}/revoke`, {});
        await load(); return;
      }
      if (event.target.closest('#copy-biometric-token')) {
        await navigator.clipboard.writeText(oneTimeToken);
        toast(t('copy'));
      }
    });
  }
  await load();
};

views.notifications = async (root) => {
  const isOwner = state.user.role === 'owner';
  if (!isOwner && state.user.role !== 'auditor') {
    root.innerHTML = `<div class="card">${esc(t('moduleUnavailable'))}</div>`;
    return;
  }
  async function load() {
    const [status, outbox, recipients, templates, consents] = await Promise.all([
      api('GET', '/notifications/status'),
      api('GET', '/notifications/outbox?limit=50'),
      isOwner ? api('GET', '/notifications/recipients') : Promise.resolve([]),
      isOwner ? api('GET', '/notifications/templates') : Promise.resolve([]),
      isOwner ? api('GET', '/notifications/consents') : Promise.resolve([]),
    ]);
    const templateFor = (language) => templates.find((item) => item.language === language);
    root.innerHTML = `<h2>${esc(t('notifications'))}</h2>
      <div class="card" style="margin-bottom:14px">
        <p>${esc(t('notificationMockOnly'))}</p>
        <p class="muted">${status.configured ? esc(t('notificationConfigured')) : esc(t('notificationUnavailable'))}
          · ${esc(status.adapter || t('off'))} · ${esc(JSON.stringify(status.counts || {}))}</p>
        ${isOwner ? `<p class="muted">${esc(t('notificationDisabled'))}</p>
          <label class="check"><input id="notification-enabled" type="checkbox" ${status.settings_enabled ? 'checked' : ''}> ${esc(t('notificationEnable'))}</label>` : ''}
      </div>
      ${isOwner ? `<div class="grid cols">
        ${['en', 'ur'].map((language) => {
          const template = templateFor(language) || { title: '', body: '' };
          return `<form class="card notification-template" data-language="${language}">
            <h3>${language === 'ur' ? 'اردو' : t('english')} test_notice</h3>
            <input name="title" maxlength="100" required value="${esc(template.title)}" aria-label="${t('templateTitle')}">
            <textarea name="body" maxlength="500" required aria-label="${t('templateBody')}" ${language === 'ur' ? 'dir="rtl"' : ''}>${esc(template.body)}</textarea>
            <button class="btn sec sm">${esc(t('notificationSaveTemplate'))}</button>
          </form>`;
        }).join('')}
      </div>
      <div class="card" style="margin-top:14px"><h3>${esc(t('notificationConsent'))}</h3>
        <form id="notification-consent-form" class="row">
          <select name="user_id" required><option value="">${esc(t('selectEmployee'))}</option>
            ${recipients.map((item) => `<option value="${item.id}" data-phone="${esc(item.phone || '')}">${esc(item.department_name || '')} · ${esc(item.full_name)}</option>`).join('')}</select>
          <select name="channel"><option value="sms">SMS</option><option value="whatsapp">WhatsApp</option></select>
          <input name="contact" type="tel" required maxlength="20" placeholder="${esc(t('notificationContact'))}" class="grow">
          <select name="opted_in"><option value="true">${esc(t('notificationOptIn'))}</option><option value="false">${esc(t('notificationOptOut'))}</option></select>
          <button class="btn sec sm">${esc(t('notificationConsent'))}</button>
        </form>
        ${recipients.length ? '' : `<p class="muted">${esc(t('notificationNoRecipients'))}</p>`}
        <div class="tablewrap"><table><tr><th>${t('employee')}</th><th>${t('channel')}</th><th>${esc(t('notificationContact'))}</th><th>${t('statusLabel')}</th></tr>
          ${consents.map((item) => `<tr><td>${esc(item.full_name)}</td><td>${esc(item.channel.toUpperCase())}</td><td>${esc(item.contact)}</td><td>${esc(notificationStatusLabel(item.status))}</td></tr>`).join('') || `<tr><td colspan="4" class="muted">${esc(t('notificationNoRows'))}</td></tr>`}
        </table></div>
      </div>
      <div class="card" style="margin-top:14px"><h3>${esc(t('notificationSendTest'))}</h3>
        <form id="notification-test-form" class="row">
          <select name="recipient_id" required><option value="">${esc(t('selectEmployee'))}</option>
            ${recipients.map((item) => `<option value="${item.id}">${esc(item.department_name || '')} · ${esc(item.full_name)}</option>`).join('')}</select>
          <select name="channel"><option value="sms">SMS</option><option value="whatsapp">WhatsApp</option></select>
          <select name="language"><option value="en">${t('english')}</option><option value="ur">${t('urduLanguage')}</option></select>
          <button class="btn green sm">${esc(t('notificationSendTest'))}</button>
        </form>
      </div>` : ''}
      <div class="card" style="margin-top:14px"><h3>${esc(t('notificationOutbox'))}</h3>
        <div class="tablewrap"><table><tr>${isOwner ? `<th>${t('employee')}</th>` : ''}<th>${t('channel')}</th><th>${t('template')}</th><th>${t('statusLabel')}</th><th>${t('attempts')}</th><th>${t('error')}</th><th>${t('updated')}</th>${isOwner ? '<th></th>' : ''}</tr>
          ${outbox.rows.map((item) => `<tr>${isOwner ? `<td>${esc(item.full_name)}</td>` : ''}<td>${esc(item.channel.toUpperCase())}</td><td>${esc(item.template_key)} · ${item.language === 'ur' ? t('urduLanguage') : t('english')}</td><td>${esc(notificationStatusLabel(item.status))}</td><td>${esc(item.attempts)}</td><td>${esc(item.last_error_code || '—')}</td><td>${esc(item.updated_at)}</td>${isOwner ? `<td>${['dead', 'retry'].includes(item.status) ? `<button class="btn sec sm" data-notification-retry="${esc(item.id)}">${esc(t('notificationRetry'))}</button>` : ''}</td>` : ''}</tr>`).join('') || `<tr><td colspan="${isOwner ? 8 : 6}" class="muted">${esc(t('notificationNoRows'))}</td></tr>`}
        </table></div>
      </div>`;
    $('#notification-enabled', root)?.addEventListener('change', guard(async (event) => {
      const checkbox = event.currentTarget;
      try {
        await api('PUT', '/notifications/settings', { enabled: checkbox.checked });
        await load();
      } catch (error) {
        checkbox.checked = !checkbox.checked;
        throw error;
      }
    }));
    $$('.notification-template', root).forEach((form) => {
      form.onsubmit = guard(async (event) => {
        event.preventDefault();
        await api('PUT', `/notifications/templates/test_notice/${form.dataset.language}`, {
          title: form.elements.title.value, body: form.elements.body.value,
        });
        toast(t('notificationSaveTemplate'));
        await load();
      });
    });
    $('#notification-consent-form', root)?.addEventListener('change', (event) => {
      if (event.target.name === 'user_id') {
        const selected = event.target.selectedOptions[0];
        if (selected.dataset.phone) event.currentTarget.elements.contact.value = selected.dataset.phone;
      }
    });
    $('#notification-consent-form', root)?.addEventListener('submit', guard(async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      await api('PUT', `/notifications/consents/${form.elements.user_id.value}/${form.elements.channel.value}`, {
        contact: form.elements.contact.value, opted_in: form.elements.opted_in.value === 'true',
      });
      toast(t('notificationConsent'));
      await load();
    }));
    $('#notification-test-form', root)?.addEventListener('submit', guard(async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      await api('POST', '/notifications/test', {
        recipient_id: Number(form.elements.recipient_id.value),
        channel: form.elements.channel.value,
        language: form.elements.language.value,
        idempotency_key: newMutationId(),
      });
      toast(t('notificationSendTest'));
      await load();
    }));
    root.onclick = guard(async (event) => {
      const button = event.target.closest('[data-notification-retry]');
      if (!button || !confirm(t('notificationRetry') + '?')) return;
      await api('POST', `/notifications/outbox/${button.dataset.notificationRetry}/retry`, {});
      await load();
    });
  }
  await load();
};

// ===== Shift roster =====
views.roster = async (root) => {
  const canManage = isMgr() && (state.user.role === 'owner' || state.user.department_id === state.deptId);
  let date = localDate();
  async function load() {
    const [data, shifts] = await Promise.all([
      api('GET', `/roster?dept=${state.deptId}&date=${encodeURIComponent(date)}`),
      api('GET', `/shifts?dept=${state.deptId}`),
    ]);
    const rows = data.rows || [];
    root.innerHTML = `<div class="row" style="margin-bottom:12px"><h2 class="grow" style="margin:0">${t('roster')}</h2><input id="roster-date" type="date" value="${esc(date)}"></div>
      ${canManage ? `<div class="card" style="margin-bottom:14px"><h3>${t('createShift')}</h3><form id="shift-form" class="row"><input name="name" placeholder="${t('shiftName')}" required maxlength="80"><input name="starts_at" type="time" required><input name="ends_at" type="time" required><button class="btn green">${t('addShift')}</button></form></div>
      ${shifts.length ? `<div class="card" style="margin-bottom:14px"><h3>${t('assignPost')}</h3><form id="roster-form" class="form-grid"><label>${t('employee')}<select name="user_id" required>${state.users.filter((u) => u.role !== 'auditor').map((u) => `<option value="${u.id}">${esc(u.full_name)}</option>`).join('')}</select></label><label>${t('shift')}<select name="shift_id" required>${shifts.map((s) => `<option value="${s.id}">${esc(s.name)} · ${esc(s.starts_at)}–${esc(s.ends_at)}</option>`).join('')}</select></label><label>${t('rosterPost')}<input name="post" required maxlength="120" placeholder="e.g. Gate A"></label><label>${t('note')}<input name="note" maxlength="500"></label><button class="btn green">${t('assign')}</button></form></div>` : `<div class="card muted" style="margin-bottom:14px">${t('createShiftBeforePosts')}</div>`}` : ''}
      <div class="grid cols">${rows.map((row) => `<div class="card"><div class="row"><b class="grow">${esc(row.full_name)}</b><span class="pill">${row.shift_name ? esc(row.shift_name) : t('unassigned')}</span></div>${row.shift_name ? `<div>${esc(row.starts_at)}–${esc(row.ends_at)} · <b>${esc(row.post)}</b></div><div class="small muted">${esc(row.note || '')}</div>${canManage && row.id ? `<button class="btn sec sm" data-remove-roster="${row.id}">${t('remove')}</button>` : ''}` : `<div class="muted">${t('noPostAssigned')}</div>`}</div>`).join('') || `<div class="card muted">${t('noEmployeesFound')}</div>`}</div>`;
    $('#roster-date', root).onchange = guard(async (e) => { date = e.target.value || localDate(); await load(); });
    $('#shift-form', root)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.currentTarget)); await api('POST', '/shifts', { ...f, department_id: state.deptId }); toast(t('shiftCreated')); await load(); }));
    $('#roster-form', root)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.currentTarget)); await api('POST', '/roster', { ...f, shift_date: date }); toast(t('rosterAssigned')); await load(); }));
    root.onclick = guard(async (e) => { const btn = e.target.closest('[data-remove-roster]'); if (!btn) return; await api('DELETE', `/roster/${btn.dataset.removeRoster}`); toast(t('rosterRemoved')); await load(); });
  }
  state.onEvent = (event) => { if (event === 'roster:update') guard(load)(); };
  await load();
};

// ===== Leave requests =====
views.leave = async (root) => {
  const canReview = isMgr() && (state.user.role === 'owner' || state.user.department_id === state.deptId);
  const canApply = state.user.role !== 'auditor' && state.user.department_id === state.deptId;
  const typeLabels = { annual: t('annual'), sick: t('sick'), personal: t('personal'), unpaid: t('unpaid'), other: t('other') };
  async function load() {
    const data = await api('GET', `/leave?dept=${state.deptId}`);
    const rows = data.rows || [];
    root.innerHTML = `<div class="row" style="margin-bottom:12px"><h2 class="grow" style="margin:0">${t('leave')}</h2></div>
      ${canApply ? `<div class="card" style="margin-bottom:14px"><h3>${t('requestLeave')}</h3><form id="leave-form" class="form-grid"><label>${t('type')}<select name="leave_type" required>${Object.entries(typeLabels).map(([key, label]) => `<option value="${key}">${label}</option>`).join('')}</select></label><label>${t('from')}<input name="starts_on" type="date" required></label><label>${t('through')}<input name="ends_on" type="date" required></label><label class="full">${t('reason')}<textarea name="reason" required maxlength="1000" placeholder="${t('leaveReasonPlaceholder')}"></textarea></label><button class="btn green">${t('submitRequest')}</button></form></div>` : ''}
      <div class="grid cols">${rows.map((row) => `<div class="card"><div class="row"><b class="grow">${esc(row.full_name)}</b><span class="pill ${esc(row.status)}">${esc(row.status === 'approved' ? t('approved') : row.status === 'rejected' ? t('reject') : t('statusPending'))}</span></div><div><b>${esc(typeLabels[row.leave_type] || row.leave_type)}</b> · ${esc(row.starts_on)} – ${esc(row.ends_on)}</div><div style="white-space:pre-wrap;margin-top:6px">${esc(row.reason)}</div>${row.decision_note ? `<div class="small muted" style="margin-top:6px">${row.status === 'approved' ? t('reviewerNote') : t('decisionReason')}: ${esc(row.decision_note)}</div>` : ''}${row.decided_by_name ? `<div class="small muted">${t('reviewedBy')} ${esc(row.decided_by_name)}</div>` : ''}${row.status === 'pending' ? `<div class="row end" style="margin-top:10px">${canReview && row.user_id !== state.user.id ? `<button class="btn green sm" data-leave-decision="approved" data-leave-id="${row.id}">${t('approve')}</button><button class="btn amber sm" data-leave-decision="rejected" data-leave-id="${row.id}">${t('reject')}</button>` : ''}${row.user_id === state.user.id ? `<button class="btn sec sm" data-leave-cancel="${row.id}">${t('cancelRequest')}</button>` : ''}</div>` : ''}</div>`).join('') || `<div class="card muted">${t('noLeaveRequests')}</div>`}</div>`;
    $('#leave-form', root)?.addEventListener('submit', guard(async (event) => { event.preventDefault(); const values = Object.fromEntries(new FormData(event.currentTarget)); await api('POST', '/leave', { ...values, department_id: state.deptId }); toast(t('leaveSubmitted')); await load(); }));
    root.onclick = guard(async (event) => {
      const decision = event.target.closest('[data-leave-decision]');
      if (decision) {
        const note = decision.dataset.leaveDecision === 'rejected' ? prompt(t('rejectLeavePrompt')) : (prompt(t('optionalReviewerNote')) || '');
        if (decision.dataset.leaveDecision === 'rejected' && !note?.trim()) return;
        await api('POST', `/leave/${decision.dataset.leaveId}/decision`, { decision: decision.dataset.leaveDecision, note: (note || '').trim() });
        toast(decision.dataset.leaveDecision === 'approved' ? t('leaveApproved') : t('leaveRejected')); await load(); return;
      }
      const cancel = event.target.closest('[data-leave-cancel]');
      if (cancel) { await api('POST', `/leave/${cancel.dataset.leaveCancel}/cancel`); toast(t('leaveCancelled')); await load(); }
    });
  }
  state.onEvent = (event) => { if (event === 'leave:update') guard(load)(); };
  await load();
};

// ===== Security visitors =====
views.patrol = async (root) => {
  const canManage = isMgr() && (state.user.role === 'owner' || state.user.department_id === state.deptId);
  const ownRound = () => patrol?.rounds?.find((round) => round.user_id === state.user.id && round.status === 'in_progress');
  let patrol = null; let cameraStream = null; let scanning = false;
  const stopCamera = () => { scanning = false; cameraStream?.getTracks().forEach((track) => track.stop()); cameraStream = null; };
  state.cleanup = stopCamera;
  async function load() {
    patrol = await api('GET', `/patrol?dept=${state.deptId}`);
    const active = ownRound();
    const openAlerts = patrol.alerts.filter((alert) => alert.status === 'open').length;
    root.innerHTML = `<div class="row" style="margin-bottom:12px"><h2 class="grow" style="margin:0">${t('patrol')}</h2><span class="pill ${openAlerts ? 'blocked' : 'working'}">${openAlerts} open alert${openAlerts === 1 ? '' : 's'}</span></div>
      <div class="card muted" style="margin-bottom:14px">Follow checkpoints in sequence. Print each checkpoint code as a QR label using <code>EMS-PATROL:&lt;code&gt;</code>; scan it with the camera or enter the code below.</div>
      ${canManage ? `<div class="card" style="margin-bottom:14px"><h3>Configure checkpoints</h3><form id="patrol-checkpoint-form" class="row"><input name="name" required maxlength="100" placeholder="Checkpoint name"><input name="sequence" type="number" required min="1" max="100" placeholder="Sequence"><button class="btn green">Add checkpoint</button></form><div class="small muted" style="margin-top:8px">Sequence numbers must be unique. Existing codes stay the same.</div></div>` : ''}
      <div class="grid cols" style="margin-bottom:14px">${patrol.checkpoints.map((checkpoint) => `<div class="card"><div class="row"><b class="grow">${checkpoint.sequence}. ${esc(checkpoint.name)}</b><button class="btn sec sm" data-copy-patrol="${esc(checkpoint.code)}">Copy QR payload</button></div><code>EMS-PATROL:${esc(checkpoint.code)}</code></div>`).join('') || '<div class="card muted">No checkpoints configured yet.</div>'}</div>
      ${active ? `<div class="card" style="margin-bottom:14px"><div class="row"><h3 class="grow" style="margin:0">Patrol in progress · ${esc(active.officer_name)}</h3><button class="btn amber sm" data-cancel-round="${active.id}">Cancel patrol</button></div><p>${active.next_checkpoint ? `Next expected: <b>${active.next_checkpoint.sequence}. ${esc(active.next_checkpoint.name)}</b>` : 'All checkpoints scanned.'}</p><div class="small muted">Scanned: ${active.scans.map((scan) => `${scan.sequence}. ${esc(scan.checkpoint_name)} · ${hhmm(scan.scanned_at)}`).join(' → ') || 'None yet'}</div>
        <div class="row" style="margin-top:12px"><button class="btn" id="patrol-camera">Scan QR with camera</button><span id="patrol-scan-status" class="small muted"></span></div><video id="patrol-video" playsinline muted style="display:none;width:100%;max-height:280px;margin-top:10px;border-radius:8px"></video><form id="patrol-scan-form" class="row" style="margin-top:10px"><input name="code" required placeholder="EMS-PATROL:ABCDEF012345"><button class="btn green">Record checkpoint</button></form></div>` : `<div class="card" style="margin-bottom:14px"><h3>Start a patrol</h3><p class="muted">${patrol.checkpoints.length ? `${patrol.checkpoints.length} checkpoints in this route.` : 'A Security supervisor must configure checkpoints first.'}</p><button class="btn green" id="patrol-start" ${!patrol.checkpoints.length || state.user.role === 'auditor' ? 'disabled' : ''}>Start patrol</button></div>`}
      ${canManage ? `<h3>Missed checkpoint alerts</h3><div class="grid cols" style="margin-bottom:14px">${patrol.alerts.map((alert) => `<div class="card"><div class="row"><b class="grow">${alert.status === 'open' ? '⚠ Open' : '✓ Resolved'} · ${esc(alert.officer_name)}</b><span class="small muted">${dt(alert.created_at)}</span></div><div>Skipped ${esc(alert.missed_checkpoint_name)} and scanned ${esc(alert.observed_checkpoint_name)}</div>${alert.resolution_note ? `<div class="small muted">Resolution: ${esc(alert.resolution_note)}</div>` : ''}${alert.status === 'open' ? `<button class="btn green sm" style="margin-top:8px" data-resolve-alert="${alert.id}">Resolve alert</button>` : ''}</div>`).join('') || '<div class="card muted">No checkpoint alerts.</div>'}</div>
      <h3>Recent patrols</h3><div class="grid cols">${patrol.rounds.map((round) => `<div class="card"><div class="row"><b class="grow">${esc(round.officer_name)}</b><span class="pill ${round.status === 'completed' ? 'done' : round.status === 'in_progress' ? 'working' : 'idle'}">${esc(round.status.replace('_', ' '))}</span></div><div class="small muted">Started ${dt(round.started_at)}${round.completed_at ? ` · Ended ${dt(round.completed_at)}` : ''}</div><div class="small">${round.scans.map((scan) => `${scan.sequence}. ${esc(scan.checkpoint_name)}`).join(' → ') || 'No scans'}</div></div>`).join('') || '<div class="card muted">No patrols recorded.</div>'}</div>` : ''}`;
    $('#patrol-checkpoint-form', root)?.addEventListener('submit', guard(async (event) => { event.preventDefault(); const form = Object.fromEntries(new FormData(event.currentTarget)); await api('POST', '/patrol/checkpoints', { department_id: state.deptId, ...form, sequence: Number(form.sequence) }); toast('Checkpoint added'); await load(); }));
    $('#patrol-start', root)?.addEventListener('click', guard(async () => { await api('POST', '/patrol/rounds', { department_id: state.deptId }); toast('Patrol started'); await load(); }));
    $('#patrol-scan-form', root)?.addEventListener('submit', guard(async (event) => { event.preventDefault(); const code = new FormData(event.currentTarget).get('code'); await api('POST', `/patrol/rounds/${active.id}/scan`, { code }); stopCamera(); toast('Checkpoint recorded'); await load(); }));
    $('#patrol-camera', root)?.addEventListener('click', guard(async () => {
      if (!window.BarcodeDetector || !navigator.mediaDevices?.getUserMedia) { $('#patrol-scan-status', root).textContent = 'Camera QR scanning is unsupported here; enter the QR payload manually.'; return; }
      try {
        const detector = new BarcodeDetector({ formats: ['qr_code'] }); const video = $('#patrol-video', root); cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        video.srcObject = cameraStream; video.style.display = 'block'; await video.play(); scanning = true; $('#patrol-scan-status', root).textContent = 'Point the camera at a checkpoint label.';
        const detect = async () => { if (!scanning) return; try { const codes = await detector.detect(video); if (codes[0]?.rawValue) { scanning = false; $('#patrol-scan-form [name="code"]', root).value = codes[0].rawValue; $('#patrol-scan-status', root).textContent = 'QR captured. Press Record checkpoint to save.'; stopCamera(); return; } } catch {} requestAnimationFrame(detect); }; requestAnimationFrame(detect);
      } catch (error) { $('#patrol-scan-status', root).textContent = `Could not start camera: ${error.message}. Enter the code manually.`; }
    }));
    root.onclick = guard(async (event) => {
      const copy = event.target.closest('[data-copy-patrol]'); if (copy) { await navigator.clipboard.writeText(`EMS-PATROL:${copy.dataset.copyPatrol}`); toast('QR payload copied'); return; }
      const cancel = event.target.closest('[data-cancel-round]'); if (cancel) { const reason = prompt('Reason for cancelling this patrol:'); if (!reason?.trim()) return; await api('POST', `/patrol/rounds/${cancel.dataset.cancelRound}/cancel`, { reason: reason.trim() }); toast('Patrol cancelled'); await load(); return; }
      const resolve = event.target.closest('[data-resolve-alert]'); if (resolve) { const note = prompt('Resolution note:'); if (!note?.trim()) return; await api('POST', `/patrol/alerts/${resolve.dataset.resolveAlert}/resolve`, { note: note.trim() }); toast('Alert resolved'); await load(); }
    });
  }
  state.onEvent = (event) => { if (event === 'patrol:update') guard(load)(); };
  await load();
};

views.visitors = async (root) => {
  if (!dept()?.modules?.security) { root.innerHTML = `<div class="card">${t('moduleUnavailable')}</div>`; return; }
  const canOperateGate = isMgr() && (state.user.role === 'owner' || state.user.department_id === state.deptId);
  async function load() {
    const [data, approvals] = await Promise.all([
      api('GET', `/visitors?dept=${state.deptId}`),
      api('GET', '/visitor-approvals'),
    ]);
    const rows = data.rows || [];
    root.innerHTML = `<div class="row" style="margin-bottom:12px"><h2 class="grow" style="margin:0">${t('visitors')}</h2></div>
      ${approvals.length ? `<h3>Visits awaiting your approval</h3><div class="grid cols" style="margin-bottom:14px">${approvals.map((v) => `<div class="card"><div class="row"><b class="grow">${esc(v.visitor_name)}</b><span class="pill pending">Pending</span></div><div>${esc(v.department_name)} · Host: ${esc(v.host_name)}</div><div>${esc(v.purpose)}</div><div class="small muted">Requested by ${esc(v.created_by_name)} · ${esc(v.created_at)}</div><div class="row end" style="margin-top:8px"><button class="btn green sm" data-visitor-decision="approved" data-visitor-id="${v.id}">Approve</button><button class="btn amber sm" data-visitor-decision="rejected" data-visitor-id="${v.id}">Reject</button></div></div>`).join('')}</div>` : ''}
      <div class="card" style="margin-bottom:14px"><h3>Request a visitor</h3><form id="visitor-form" class="form-grid"><label>Visitor name *<input name="visitor_name" required maxlength="120"></label><label>Host *<select name="host_user_id" required>${state.users.filter((u) => u.role !== 'auditor' && u.id !== state.user.id).map((u) => `<option value="${u.id}">${esc(u.full_name)}</option>`).join('')}</select></label><label>ID / passport<input name="id_number" maxlength="60"></label><label>Phone<input name="phone" type="tel" maxlength="40"></label><label class="full">Purpose *<textarea name="purpose" required maxlength="500"></textarea></label><label>Vehicle number<input name="vehicle_no" maxlength="40"></label><button class="btn green">Request host approval</button></form></div>
      <h3>Security gate log</h3><div class="grid cols">${rows.map((v) => `<div class="card"><div class="row"><b class="grow">${esc(v.visitor_name)}</b><span class="pill ${esc(v.status)}">${esc(v.status.replace('_', ' '))}</span></div><div>Host: ${esc(v.host_name)} · ${esc(v.purpose)}</div>${v.id_number ? `<div class="small">ID: ${esc(v.id_number)}</div>` : ''}${v.phone ? `<div class="small">Phone: ${esc(v.phone)}</div>` : ''}${v.vehicle_no ? `<div class="small">Vehicle: ${esc(v.vehicle_no)}</div>` : ''}${v.gate_pass ? `<div class="pill" style="margin-top:6px">Gate pass: ${esc(v.gate_pass)}</div>` : ''}${v.decision_note ? `<div class="small muted">Decision note: ${esc(v.decision_note)}</div>` : ''}<div class="small muted">Requested by ${esc(v.created_by_name)}${v.checked_in_by_name ? ` · In: ${esc(v.checked_in_at)} (${esc(v.checked_in_by_name)})` : ''}${v.checked_out_by_name ? ` · Out: ${esc(v.checked_out_at)} (${esc(v.checked_out_by_name)})` : ''}</div>${canOperateGate && v.status === 'approved' ? `<button class="btn green sm" style="margin-top:8px" data-visitor-checkin="${v.id}">Check in</button>` : ''}${canOperateGate && v.status === 'checked_in' ? `<button class="btn amber sm" style="margin-top:8px" data-visitor-checkout="${v.id}">Check out</button>` : ''}</div>`).join('') || '<div class="card muted">No visitor requests yet.</div>'}</div>`;
    $('#visitor-form', root)?.addEventListener('submit', guard(async (event) => { event.preventDefault(); const form = Object.fromEntries(new FormData(event.currentTarget)); await api('POST', '/visitors', { ...form, department_id: state.deptId }); toast('Visitor request sent to host'); await load(); }));
    root.onclick = guard(async (event) => {
      const decision = event.target.closest('[data-visitor-decision]');
      if (decision) {
        const note = decision.dataset.visitorDecision === 'rejected' ? prompt('Reason for rejecting this visit:') : '';
        if (decision.dataset.visitorDecision === 'rejected' && !note?.trim()) return;
        const result = await api('POST', `/visitors/${decision.dataset.visitorId}/decision`, { decision: decision.dataset.visitorDecision, note: (note || '').trim() });
        toast(result.status === 'approved' ? `Approved. Gate pass ${result.gate_pass}` : 'Visitor request rejected'); await load(); return;
      }
      const checkIn = event.target.closest('[data-visitor-checkin]');
      if (checkIn) { await api('POST', `/visitors/${checkIn.dataset.visitorCheckin}/check-in`); toast('Visitor checked in'); await load(); return; }
      const checkOut = event.target.closest('[data-visitor-checkout]');
      if (checkOut) { await api('POST', `/visitors/${checkOut.dataset.visitorCheckout}/check-out`); toast('Visitor checked out'); await load(); }
    });
  }
  state.onEvent = (event) => { if (event === 'visitor:update') guard(load)(); };
  await load();
};

// ===== Security Ops (Handover, Incidents, Panic, Gate & Equipment Logs) =====
views.secops = async (root) => {
  if (!dept()?.modules?.security) { root.innerHTML = `<div class="card">${t('moduleUnavailable')}</div>`; return; }
  const canManage = isMgr() && (state.user.role === 'owner' || state.user.department_id === state.deptId);
  const canWrite = state.user.role !== 'auditor' && (state.user.department_id === state.deptId || state.user.role === 'owner');
  let tab = 'handover';
  const tabs = [['handover', '🤝 ' + t('handover')], ['incidents', '⚠️ ' + t('incidents')], ['panic', '🚨 ' + t('panic')], ['gate', '🚛 ' + t('gateLog')], ['equipment', '🔑 ' + t('equipment')]];

  async function load() {
    const employees = state.users.filter((u) => u.role !== 'auditor');
    let bodyHtml = '';
    if (tab === 'handover') {
      const [data, shifts] = await Promise.all([api('GET', `/security/handovers?dept=${state.deptId}`), api('GET', `/shifts?dept=${state.deptId}`)]);
      bodyHtml = `${canWrite ? `<div class="card" style="margin-bottom:14px"><h3>New shift handover</h3><form id="handover-form" class="form-grid">
        <label>Shift<select name="shift_id"><option value="">Optional</option>${shifts.map((s) => `<option value="${s.id}">${esc(s.name)} (${esc(s.starts_at)}–${esc(s.ends_at)})</option>`).join('')}</select></label>
        <label>Incoming officer<select name="incoming_user_id"><option value="">Any next-shift officer</option>${employees.filter((u) => u.id !== state.user.id).map((u) => `<option value="${u.id}">${esc(u.full_name)}</option>`).join('')}</select></label>
        <label class="full">Handover summary *<textarea name="summary" required maxlength="1000" placeholder="Gate status, visitors inside, key notes"></textarea></label>
        <label>Keys / equipment handed over<input name="keys_equipment" maxlength="500" placeholder="e.g. Gate key, Radio #2"></label>
        <label>Pending issues<input name="pending_issues" maxlength="1000"></label>
        <button class="btn green">Submit handover</button></form></div>` : ''}
        <div class="grid cols">${(data.rows || []).map((h) => {
          const canAck = canWrite && h.status === 'pending' && h.outgoing_user_id !== state.user.id && (!h.incoming_user_id || h.incoming_user_id === state.user.id || canManage);
          return `<div class="card"><div class="row"><b class="grow">${esc(h.outgoing_name)}${h.incoming_name ? ` → ${esc(h.incoming_name)}` : ''}</b><span class="pill ${esc(h.status)}">${esc(h.status)}</span></div>
            ${h.shift_name ? `<div class="small muted">${esc(h.shift_name)}</div>` : ''}
            <div style="white-space:pre-wrap;margin-top:6px">${esc(h.summary)}</div>
            ${h.keys_equipment ? `<div class="small">🔑 ${esc(h.keys_equipment)}</div>` : ''}
            ${h.pending_issues ? `<div class="small muted">Pending: ${esc(h.pending_issues)}</div>` : ''}
            <div class="small muted" style="margin-top:4px">${dt(h.created_at)}${h.acknowledged_by_name ? ` · Ack by ${esc(h.acknowledged_by_name)} (${dt(h.acknowledged_at)})` : ''}</div>
            ${h.ack_note ? `<div class="small muted">Ack note: ${esc(h.ack_note)}</div>` : ''}
            ${canAck ? `<button class="btn green sm" style="margin-top:8px" data-ack-handover="${h.id}">Acknowledge receipt</button>` : ''}</div>`;
        }).join('') || '<div class="card muted">No shift handovers yet.</div>'}</div>`;
    } else if (tab === 'incidents') {
      const data = await api('GET', `/security/incidents?dept=${state.deptId}`);
      bodyHtml = `${canWrite ? `<div class="card" style="margin-bottom:14px"><h3>Report incident (auto-creates task)</h3><form id="incident-form" class="form-grid">
        <label>Type *<select name="incident_type" required>${['suspicious', 'trespass', 'theft', 'fire', 'fight', 'damage', 'other'].map((x) => `<option value="${x}">${x}</option>`).join('')}</select></label>
        <label>Severity *<select name="severity" required>${['low', 'medium', 'high', 'critical'].map((x) => `<option value="${x}" ${x === 'medium' ? 'selected' : ''}>${x}</option>`).join('')}</select></label>
        <label>Location *<input name="location" required maxlength="120" placeholder="e.g. Main Gate"></label>
        ${canManage ? `<label>Assign task to<select name="assignee_id"><option value="">Auto (Security supervisor)</option>${employees.map((u) => `<option value="${u.id}">${esc(u.full_name)}</option>`).join('')}</select></label>` : '<div></div>'}
        <label class="full">Description *<textarea name="description" required maxlength="2000"></textarea></label>
        <button class="btn red">Report incident</button></form></div>` : ''}
        <div class="grid cols">${(data.rows || []).map((i) => `<div class="card"><div class="row"><b class="grow">${esc(i.incident_type.toUpperCase())} · ${esc(i.location)}</b><span class="pill ${esc(i.severity)}">${esc(i.severity)}</span><span class="pill ${esc(i.status)}">${esc(i.status)}</span></div>
          <div style="white-space:pre-wrap;margin-top:6px">${esc(i.description)}</div>
          ${i.task_id ? `<div class="small" style="margin-top:6px">📌 Auto Task #${i.task_id}: <span class="pill ${esc(i.task_status || '')}">${esc(taskStatusLabel(i.task_status))}</span> (${i.task_progress ?? 0}% · ${esc(i.task_assignee_name || '')})</div>` : ''}
          <div class="small muted">Reported by ${esc(i.reported_by_name)} · ${dt(i.created_at)}</div>
          ${i.resolution_note ? `<div class="small muted">Resolution: ${esc(i.resolution_note)} (${esc(i.resolved_by_name || '')})</div>` : ''}
          ${canManage && i.status === 'open' ? `<button class="btn green sm" style="margin-top:8px" data-resolve-incident="${i.id}">Resolve incident</button>` : ''}</div>`).join('') || '<div class="card muted">No incidents reported.</div>'}</div>`;
    } else if (tab === 'panic') {
      const data = await api('GET', `/security/panic?dept=${state.deptId}`);
      bodyHtml = `${canWrite ? `<div class="card" style="margin-bottom:14px;border:2px solid var(--red)"><h3 style="color:var(--red)">Emergency Panic Broadcast</h3><form id="panic-form" class="form-grid">
        <label>Location<input name="location" maxlength="120" placeholder="e.g. Gate 2 / North Wing"></label>
        <label>Message<input name="message" maxlength="500" placeholder="Emergency assistance requested!"></label>
        <button class="btn red big full">🚨 SEND PANIC BROADCAST</button></form></div>` : ''}
        <div class="grid cols">${(data.rows || []).map((p) => `<div class="card"><div class="row"><b class="grow">🚨 ${esc(p.triggered_by_name)}${p.location ? ' · ' + esc(p.location) : ''}</b><span class="pill ${esc(p.status)}">${esc(p.status)}</span></div>
          <div>${esc(p.message || '')}</div>
          <div class="small muted">${dt(p.created_at)}${p.acknowledged_by_name ? ` · Ack: ${esc(p.acknowledged_by_name)}` : ''}${p.resolved_by_name ? ` · Resolved: ${esc(p.resolved_by_name)}` : ''}</div>
          ${p.resolution_note ? `<div class="small muted">Note: ${esc(p.resolution_note)}</div>` : ''}
          <div class="row end" style="margin-top:8px">${canWrite && p.status === 'active' ? `<button class="btn amber sm" data-ack-panic="${p.id}">Acknowledge</button>` : ''}${canManage && p.status !== 'resolved' ? `<button class="btn green sm" data-resolve-panic="${p.id}">Resolve</button>` : ''}</div></div>`).join('') || '<div class="card muted">No panic alerts recorded.</div>'}</div>`;
    } else if (tab === 'gate') {
      const data = await api('GET', `/security/gate-logs?dept=${state.deptId}`);
      bodyHtml = `${canWrite ? `<div class="card" style="margin-bottom:14px"><h3>Log vehicle or material movement</h3><form id="gate-form" class="form-grid">
        <label>Kind *<select name="entry_kind"><option value="vehicle">Vehicle</option><option value="material">Material</option></select></label>
        <label>Direction *<select name="direction"><option value="in">In</option><option value="out">Out</option></select></label>
        <label>Vehicle no<input name="vehicle_no" maxlength="40" placeholder="e.g. LEA-1234"></label>
        <label>Driver / carrier<input name="driver_name" maxlength="120"></label>
        <label>Material description<input name="material_desc" maxlength="300"></label>
        <label>Gate pass ref<input name="gate_pass_ref" maxlength="40"></label>
        <label class="full">Purpose *<input name="purpose" required maxlength="500"></label>
        <button class="btn green">Save gate entry</button></form></div>` : ''}
        <div class="grid cols">${(data.rows || []).map((g) => `<div class="card"><div class="row"><b class="grow">${g.entry_kind === 'vehicle' ? '🚛 ' + esc(g.vehicle_no) : '📦 ' + esc(g.material_desc)}</b><span class="pill ${g.exited_at ? 'done' : 'working'}">${g.exited_at ? 'exited' : esc(g.direction)}</span></div>
          <div>${esc(g.purpose)}${g.driver_name ? ` · ${esc(g.driver_name)}` : ''}${g.gate_pass_ref ? ` · Pass: ${esc(g.gate_pass_ref)}` : ''}</div>
          <div class="small muted">Logged by ${esc(g.logged_by_name)} · ${dt(g.logged_at)}${g.exited_at ? ` · Out: ${dt(g.exited_at)} (${esc(g.exited_by_name || '')})` : ''}</div>
          ${canWrite && g.direction === 'in' && !g.exited_at ? `<button class="btn amber sm" style="margin-top:8px" data-gate-exit="${g.id}">Mark exit</button>` : ''}</div>`).join('') || '<div class="card muted">No vehicle or material entries yet.</div>'}</div>`;
    } else {
      const data = await api('GET', `/security/equipment?dept=${state.deptId}`);
      bodyHtml = `${canWrite ? `<div class="card" style="margin-bottom:14px"><h3>Issue key / radio / equipment</h3><form id="equip-form" class="form-grid">
        <label>Item name *<input name="item_name" required maxlength="120" placeholder="e.g. Main Gate Keys / Radio #1"></label>
        <label>Tag / code<input name="item_code" maxlength="60"></label>
        <label>Issued to *<select name="issued_to" required>${employees.map((u) => `<option value="${u.id}">${esc(u.full_name)}</option>`).join('')}</select></label>
        <label>Note<input name="issue_note" maxlength="500"></label>
        <button class="btn green">Issue item</button></form></div>` : ''}
        <div class="grid cols">${(data.rows || []).map((e) => `<div class="card"><div class="row"><b class="grow">🔑 ${esc(e.item_name)}${e.item_code ? ` (${esc(e.item_code)})` : ''}</b><span class="pill ${e.returned_at ? 'done' : 'working'}">${e.returned_at ? 'returned' : 'issued'}</span></div>
          <div>Holder: <b>${esc(e.issued_to_name)}</b></div>
          <div class="small muted">Issued by ${esc(e.issued_by_name)} · ${dt(e.issued_at)}${e.returned_at ? ` · Returned: ${dt(e.returned_at)} (${esc(e.returned_by_name || '')})` : ''}</div>
          ${e.issue_note ? `<div class="small muted">Note: ${esc(e.issue_note)}</div>` : ''}
          ${e.return_note ? `<div class="small muted">Return note: ${esc(e.return_note)}</div>` : ''}
          ${canWrite && !e.returned_at ? `<button class="btn amber sm" style="margin-top:8px" data-equip-return="${e.id}">Mark returned</button>` : ''}</div>`).join('') || '<div class="card muted">No keys or equipment issued.</div>'}</div>`;
    }

    root.innerHTML = `<div class="row" style="margin-bottom:12px"><h2 class="grow" style="margin:0">${t('secops')}</h2></div>
      <div class="tabs">${tabs.map(([k, l]) => `<button data-sec-tab="${k}" class="${k === tab ? 'active' : ''}">${esc(l)}</button>`).join('')}</div>${bodyHtml}`;
    $$('[data-sec-tab]', root).forEach((b) => (b.onclick = guard(() => { tab = b.dataset.secTab; return load(); })));
    $('#handover-form', root)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.currentTarget)); await api('POST', '/security/handovers', { ...f, department_id: state.deptId }); toast('Shift handover submitted'); await load(); }));
    $('#incident-form', root)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.currentTarget)); await api('POST', '/security/incidents', { ...f, department_id: state.deptId }); toast('Incident reported and task created'); await load(); }));
    $('#panic-form', root)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); if (!confirm('Broadcast emergency panic alert to all Security staff and supervisors?')) return; const f = Object.fromEntries(new FormData(e.currentTarget)); await api('POST', '/security/panic', { ...f, department_id: state.deptId }); toast('Panic alert broadcast sent'); refreshPanicBanner(); await load(); }));
    $('#gate-form', root)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.currentTarget)); await api('POST', '/security/gate-logs', { ...f, department_id: state.deptId }); toast('Gate entry saved'); await load(); }));
    $('#equip-form', root)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.currentTarget)); await api('POST', '/security/equipment', { ...f, department_id: state.deptId }); toast('Item issued'); await load(); }));
    root.onclick = guard(async (ev) => {
      const ackH = ev.target.closest('[data-ack-handover]'); if (ackH) { const ack_note = prompt('Optional acknowledgement note:') || ''; await api('POST', `/security/handovers/${ackH.dataset.ackHandover}/ack`, { ack_note: ack_note.trim() }); toast('Handover acknowledged'); await load(); return; }
      const resI = ev.target.closest('[data-resolve-incident]'); if (resI) { const resolution_note = prompt('Resolution note (required):'); if (!resolution_note?.trim()) return; await api('POST', `/security/incidents/${resI.dataset.resolveIncident}/resolve`, { resolution_note: resolution_note.trim() }); toast('Incident resolved'); await load(); return; }
      const ackP = ev.target.closest('[data-ack-panic]'); if (ackP) { await api('POST', `/security/panic/${ackP.dataset.ackPanic}/ack`); toast('Panic acknowledged'); refreshPanicBanner(); await load(); return; }
      const resP = ev.target.closest('[data-resolve-panic]'); if (resP) { const resolution_note = prompt('Resolution note (required):'); if (!resolution_note?.trim()) return; await api('POST', `/security/panic/${resP.dataset.resolvePanic}/resolve`, { resolution_note: resolution_note.trim() }); toast('Panic resolved'); refreshPanicBanner(); await load(); return; }
      const gateExit = ev.target.closest('[data-gate-exit]'); if (gateExit) { await api('POST', `/security/gate-logs/${gateExit.dataset.gateExit}/exit`); toast('Exit recorded'); await load(); return; }
      const eqRet = ev.target.closest('[data-equip-return]'); if (eqRet) { const return_note = prompt('Optional return condition note:') || ''; await api('POST', `/security/equipment/${eqRet.dataset.equipReturn}/return`, { return_note: return_note.trim() }); toast('Item marked returned'); await load(); }
    });
  }
  state.onEvent = (event) => { if (['handover:update', 'incident:update', 'panic:alert', 'gate:update', 'equipment:update'].includes(event)) guard(load)(); };
  await load();
};

function newTaskModal(reload, selfOnly) {
  const cfg = state.config; const mgr = isMgr() && !selfOnly;
  const users = mgr ? state.users.filter((u) => u.role !== 'auditor') : state.users.filter((u) => u.id === state.user.id);
  const dtLocal = (h) => new Date(Date.now() + h * 3600000 - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  modal('New task', `<form id="ntf"><div class="form-grid">
    <div class="full"><label>Title *</label><input name="title" required></div>
    <div class="full"><label>Description</label><textarea name="description"></textarea></div>
    <div><label>Assign to</label><select name="assignee_id">${users.map((u) => `<option value="${u.id}" ${u.id === state.user.id && !mgr ? 'selected' : ''}>${esc(u.full_name)}${u.trade ? ' (' + esc(u.trade) + ')' : ''}</option>`).join('')}</select></div>
    <div><label>Trade / skill needed</label><select name="trade_id"><option value=""></option>${cfg.trades.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select></div>
    <div><label>Priority</label><select name="priority"><option>normal</option><option>urgent</option><option>high</option><option>low</option></select></div>
    <div><label>Due</label><input type="datetime-local" name="due_at" value="${dtLocal(8)}"></div>
    <div><label>Estimated minutes</label><input type="number" name="est_minutes" min="1"></div>
    ${cfg.taskFields.length ? `<div class="full"><h3>${esc(dept().name)} fields</h3></div>` : ''}
    ${cfg.taskFields.map((f) => fieldInput(f)).join('')}
    </div><div class="row end" style="margin-top:14px"><button class="btn" type="submit">Create task</button></div></form>`, (body, close) => {
    const form = $('#ntf', body);
    setupFieldFileControls(form, cfg.taskFields, { scope: 'task', departmentId: state.deptId });
    form.onsubmit = guard(async (e) => {
      e.preventDefault(); const fd = new FormData(e.target);
      await api('POST', '/tasks', { department_id: state.deptId, title: fd.get('title'), description: fd.get('description'), assignee_id: Number(fd.get('assignee_id')),
        trade_id: fd.get('trade_id') ? Number(fd.get('trade_id')) : null, priority: fd.get('priority'), due_at: toIso(fd.get('due_at')), est_minutes: fd.get('est_minutes') ? Number(fd.get('est_minutes')) : null,
        custom: readFields(e.target, cfg.taskFields) });
      close(); toast('Task created'); reload();
    });
  });
}

async function taskModal(id, reload) {
  const tk = await api('GET', `/tasks/${id}`);
  const mgr = isMgr() && (state.user.role === 'owner' || state.user.department_id === tk.department_id);
  const mine = tk.assignee_id === state.user.id;
  const defs = state.config.taskFields;
  const can = (mgr || mine) && state.user.role !== 'auditor';
  const show = (x) => {
    const proof = x.type === 'photo_proof' && x.note && x.note.match(/^photo-proof:([0-9a-f-]{36})$/i);
    return `<li><span class="time">${dt(x.created_at)}</span> <b>${proof ? 'Photo proof' : esc(x.type)}</b> ${x.to_status ? `→ <span class="pill ${x.to_status}">${taskStatusLabel(x.to_status)}</span>` : ''} ${esc(x.user_name || '')}${proof ? `<div><button class="btn sec sm" data-proof="${proof[1]}">View photo</button></div>` : x.note ? `<div class="muted small">${esc(x.note)}</div>` : ''}</li>`;
  };
  modal(esc(tk.title), `
    <div class="row"><span class="pill ${tk.status}">${taskStatusLabel(tk.status)}</span><span class="pill ${tk.priority}">${taskPriorityLabel(tk.priority)}</span>${tk.trade_name ? `<span class="muted small">🔧 ${esc(tk.trade_name)}</span>` : ''}<span class="grow"></span><span class="muted small">${t('assignedTo')} <b>${esc(tk.assignee_name)}</b> ${t('by')} ${esc(tk.assigner_name || '-')}</span></div>
    ${tk.description ? `<p>${esc(tk.description)}</p>` : ''}
    <div class="bar"><i style="width:${tk.progress}%"></i></div>
    <div class="row small muted"><span>${tk.progress}% complete</span><span>Time spent: <b id="tspent" data-s="${tk.live_seconds}">${dur(tk.live_seconds)}</b></span>${tk.est_minutes ? `<span>Estimate: ${tk.est_minutes}m</span>` : ''}${tk.due_at ? `<span>Due: ${dt(tk.due_at)}</span>` : ''}</div>
    ${tk.blocked_reason && tk.status === 'blocked' ? `<div class="alert">⛔ ${esc(tk.blocked_reason)}</div>` : ''}
    ${defs.length ? `<h3>Details</h3><div class="small">${defs.map((f) => `<div><span class="muted">${esc(fieldLabel(f))}:</span> ${showValue(f, tk.custom[f.key]) || '-'}</div>`).join('')}</div>` : ''}
    ${can && tk.status !== 'done' ? `<h3>Update</h3><div class="row" id="acts">
      ${['not_started', 'paused', 'blocked'].includes(tk.status) ? `<button class="btn green" data-a="start">▶ ${t('start')}</button>` : ''}
      ${tk.status === 'in_progress' ? '<button class="btn amber" data-a="pause">⏸ Pause</button>' : ''}
      ${tk.status !== 'review' ? '<button class="btn red" data-a="block">⛔ Blocked</button>' : ''}
      <button class="btn" data-a="done">${mgr ? '✔ Mark done' : '✔ Send for review'}</button></div>
      <div class="row" style="margin-top:10px"><input type="range" id="pr" min="0" max="100" step="5" value="${tk.progress}" class="grow"><b id="prv">${tk.progress}%</b><button class="btn sec sm" id="prs">Save progress</button></div>` : ''}
    ${mgr && tk.status === 'done' ? '<div class="row" style="margin-top:10px"><button class="btn sec" data-a="reopen">Reopen</button></div>' : ''}
    ${mgr && tk.status === 'review' ? '<div class="row" style="margin-top:10px"><button class="btn green" data-a="done">✔ Approve &amp; close</button><button class="btn sec" data-a="reopen">Send back</button></div>' : ''}
    ${can ? '<h3>Photo proof</h3><form id="proof-form" class="row"><input id="proof-file" type="file" accept="image/jpeg,image/png,image/webp" capture="environment" required><button class="btn sec" type="submit">Add photo</button></form><div class="muted small">JPEG, PNG or WebP · up to 2 MB</div>' : ''}
    <h3>History</h3><ul class="tl">${tk.events.slice().reverse().map(show).join('')}</ul>`, (body, close) => {
    const tick = tk.status === 'in_progress' ? setInterval(() => { const el = $('#tspent', body); if (!el || !document.body.contains(el)) return clearInterval(tick); el.textContent = dur(Number(el.dataset.s) + (Date.now() - t0) / 1000); }, 1000) : null; const t0 = Date.now();
    body.onclick = guard(async (e) => {
      const proof = e.target.closest('[data-proof]');
      if (proof) {
        const response = await fetch(`/api/tasks/${id}/proof/${proof.dataset.proof}`, { headers: { Authorization: `Bearer ${state.token}` } });
        if (!response.ok) throw new Error('Could not load photo proof');
        const url = URL.createObjectURL(await response.blob());
        modal('Task photo proof', `<img src="${url}" alt="Task photo proof" style="max-width:100%;border-radius:10px">`, (content) => $('img', content).addEventListener('load', () => URL.revokeObjectURL(url), { once: true }));
        return;
      }
      const b = e.target.closest('[data-a]'); if (!b) return;
      const a = b.dataset.a; let extra = {};
      if (a === 'block') { const note = prompt('Why is this blocked? (required)'); if (!note) return; extra = { note }; }
      const result = await doAction(id, a, extra); if (tick) clearInterval(tick); close(); if (!result.queued) reload();
    });
    const proofForm = $('#proof-form', body);
    if (proofForm) proofForm.onsubmit = guard(async (e) => {
      e.preventDefault(); const file = $('#proof-file', body).files[0]; if (!file) return;
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) throw new Error('Choose a JPEG, PNG or WebP photo');
      let upload = file;
      if (file.size > 2 * 1024 * 1024) {
        if (!window.createImageBitmap) throw new Error('This photo is over 2 MB and cannot be compressed in this browser');
        const bitmap = await createImageBitmap(file); const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
        const canvas = document.createElement('canvas'); canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
        const ctx = canvas.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height); bitmap.close();
        upload = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.78));
        if (!upload || upload.size > 2 * 1024 * 1024) throw new Error('Could not compress this photo below 2 MB');
      }
      const mime = upload.type || file.type;
      const dataUrl = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(new Error('Could not read the photo')); reader.readAsDataURL(upload); });
      await api('POST', `/tasks/${id}/proof`, { mime, dataUrl }); close(); toast('Photo proof added'); reload();
    });
    const pr = $('#pr', body); if (pr) { pr.oninput = () => ($('#prv', body).textContent = pr.value + '%'); $('#prs', body).onclick = guard(async () => { const result = await doAction(id, 'progress', { progress: Number(pr.value) }); if (tick) clearInterval(tick); close(); if (!result.queued) reload(); }); }
  });
}

// ===== Chat boards =====
views.chat = async (root) => {
  let cancelled = false;
  let channelLoad = 0;
  const cleanup = () => { cancelled = true; channelLoad++; };
  state.cleanup = cleanup;
  let channels = await chatChannelList();
  if (cancelled) return;
  const channelStorageKey = `ecmsChatChannel:${Number(state.user.id)}`;
  const savedChannelId = Number(sessionStorage.getItem(channelStorageKey));
  let cur = channels.find((c) => Number(c.id) === savedChannelId)
    || channels.find((c) => Number(c.department_id) === Number(state.deptId))
    || channels[0] || null;
  let msgs = []; let channelItems = []; let kindFilter = '';
  let recorder = null; let voiceStream = null; let voiceChunks = [];
  let uploadedAttachment = null; let quarantinedAttachmentId = null; let attachmentObjectUrl = null;
  let attachmentCapability = null;
  let uploadingAttachment = false;
  let channelLoading = false;
  const KIND_ICON = { discussion: '💬', task: '📌', query: '❓', notice: '📢', status: '📍', suggestion: '💡' };
  const statusLabel = { pending: 'Pending', sending: 'Sending', failed: 'Failed', blocked: 'Failed', sent: 'Sent' };
  async function channelOutbox(channelId) {
    return (await window.ecmsOffline.list(state.user.id)).filter((item) => Number(item.channelId) === Number(channelId));
  }
  function localMessage(item) {
    const voice = /\/voice-notes$/.test(item.url);
    const clientId = item.clientId || item.body?.client_id;
    return {
      id: `pending-${clientId || item.idempotencyKey}`,
      client_id: clientId,
      user_id: Number(state.user.id),
      user_name: state.user.full_name,
      kind: voice ? 'discussion' : item.body?.kind || 'discussion',
      body: voice ? `voice-note:${clientId || item.idempotencyKey}` : item.body?.body || '',
      created_at: item.body?.client_created_at || item.createdAt,
      pending: true,
      sync_status: item.status === 'blocked' ? 'failed' : item.status || 'pending',
      queue_sequence: item.sequence,
      queue_key: item.idempotencyKey,
      queue_error: item.error,
      queue_error_code: item.errorCode || null,
      acks: 0,
      acked: false,
    };
  }
  async function openChannel(ch) {
    const requestId = ++channelLoad;
    cur = ch;
    if (!cur) { msgs = []; draw(false); return; }
    channelLoading = true;
    draw(false);
    try {
      const channelId = Number(ch.id);
      sessionStorage.setItem(channelStorageKey, String(channelId));
      if (!state.offlineMode && navigator.onLine) {
        try {
          attachmentCapability = await api('GET', '/chat/attachments/capability');
        } catch (error) {
          attachmentCapability = {
            attachmentsEnabled: false, imageEnabled: false, reason: 'not_ready',
            voiceNotesEnabled: false, voiceNotesReason: 'storage_unavailable',
          };
          toast(error.message, true);
        }
      }
      if (cancelled || requestId !== channelLoad) return;
      const cachedMessages = await window.ecmsOffline.getChatMessages(state.user.id, channelId);
      if (cancelled || requestId !== channelLoad) return;
      const cache = cachedMessages || [];
      let messages = cache;
      if (state.offlineMode || !navigator.onLine) messages = cache;
      else {
        try {
          const url = `/channels/${channelId}/messages${kindFilter ? '?kind=' + kindFilter : ''}`;
          const latest = await api('GET', url);
          if (cancelled || requestId !== channelLoad) return;
          messages = await window.ecmsOffline.putChatMessages(state.user.id, channelId, latest);
        } catch (error) {
          if (cancelled || requestId !== channelLoad) return;
          if (!isTransientApiError(error) || cachedMessages === null) throw error;
          messages = cache;
        }
      }
      if (cancelled || requestId !== channelLoad) return;
      msgs = kindFilter ? messages.filter((message) => message.kind === kindFilter) : messages;
      channelItems = await channelOutbox(channelId);
      if (cancelled || requestId !== channelLoad) return;
      const pendingAcks = new Set(channelItems.map((item) => {
        const match = String(item.url).match(/^\/messages\/(\d+)\/ack$/);
        return match ? Number(match[1]) : null;
      }).filter(Boolean));
      msgs = window.ecmsOffline.reconcileMessages(
        msgs.map((message) => pendingAcks.has(Number(message.id)) ? { ...message, acked: true, ack_pending: true } : message),
        channelItems.filter((item) => /\/(?:messages|voice-notes)$/.test(item.url)).map(localMessage),
      );
      cur = channels.find((channel) => Number(channel.id) === channelId) || ch;
      const lastMessageId = msgs.reduce((maximum, message) => Math.max(maximum, Number(message.id) || 0), 0);
      if (state.user.role !== 'auditor' && lastMessageId > Number(cur.last_read_message_id || 0)) {
        cur.last_read_message_id = lastMessageId;
        cur.unread_count = 0;
        await window.ecmsOffline.putChatChannels(state.user.id, channels);
        if (cancelled || requestId !== channelLoad) return;
        const result = await api('POST', `/channels/${channelId}/read-cursor`, { last_read_message_id: lastMessageId }, { queueable: true, channelId });
        if (cancelled || requestId !== channelLoad) return;
        if (!result.queued) {
          cur.last_read_message_id = Number(result.last_read_message_id);
          await window.ecmsOffline.putChatChannels(state.user.id, channels);
        } else channelItems = await channelOutbox(channelId);
      }
      if (cancelled || requestId !== channelLoad) return;
      channelLoading = false;
      draw(true);
    } catch (error) {
      if (!cancelled && requestId === channelLoad) {
        channelLoading = false;
        root.innerHTML = `<div class="card">${esc(t('chatLoadFailed'))}</div>`;
      }
      throw error;
    } finally {
      if (requestId === channelLoad) channelLoading = false;
    }
  }
  async function refreshChannelList() {
    channels = await chatChannelList();
    if (cancelled) return;
    const selectedChannel = cur && channels.find((channel) => Number(channel.id) === Number(cur.id));
    if (selectedChannel) cur = selectedChannel;
    else {
      cur = channels.find((channel) => Number(channel.department_id) === Number(state.deptId)) || channels[0] || null;
      return openChannel(cur);
    }
    const list = $('.chlist', root);
    if (list) {
      list.innerHTML = channels.map(channelLinkHtml).join('');
      bindChannelLinks(list);
    }
  }
  function channelLinkHtml(channel) {
    return `<a data-c="${channel.id}" class="${Number(channel.id) === Number(cur && cur.id) ? 'active' : ''}"># ${esc(channel.name)}${Number(channel.unread_count) ? ` <b class="pill">${Number(channel.unread_count)}</b>` : ''}<div class="small muted">${esc(channel.department_name || 'Whole organization')}</div></a>`;
  }
  function bindChannelLinks(container) {
    $$('[data-c]', container).forEach((link) => {
      link.onclick = guard(() => openChannel(channels.find((channel) => Number(channel.id) === Number(link.dataset.c))));
    });
  }
  const mgrHere = () => cur && (cur.department_id ? (state.user.role === 'owner' || (isMgr() && Number(state.user.department_id) === Number(cur.department_id))) : ['owner', 'head'].includes(state.user.role));
  function msgHtml(m) {
    const mine = Number(m.user_id) === Number(state.user.id);
    const voice = /^voice-note:([0-9a-f-]{36})$/i.exec(m.body || '');
    const voiceUnavailable = state.offlineMode || !navigator.onLine;
    const syncStatus = m.sync_status || (m.pending ? 'pending' : '');
    const syncControls = m.pending ? `<span class="small ${syncStatus === 'failed' ? 'sync-error' : 'muted'}"> · ${esc(statusLabel[syncStatus] || 'Pending')}${m.queue_error ? `: ${esc(m.queue_error)}` : ''}</span>${m.queue_error_code === VOICE_NOTES_UNAVAILABLE_CODE ? '' : `<button class="btn sm" data-retry="${esc(m.queue_key)}">Retry</button>`}<button class="btn sec sm" data-discard="${esc(m.queue_key)}">Discard</button>` : syncStatus === 'sent' ? '<span class="small muted"> · Sent</span>' : '';
    return `<div class="msg k-${esc(m.kind)} ${mine ? 'mine' : ''} ${syncStatus === 'failed' ? 'sync-failed' : ''}" data-id="${esc(m.id)}">
      <div><span class="who">${esc(m.user_name)}</span><span class="when">${KIND_ICON[m.kind]} ${esc(m.kind)} · ${dt(m.created_at)}${syncControls}</span></div>
      ${voice ? `<div>${m.pending ? '<span class="muted small">Voice note is stored on this device</span>' : voiceUnavailable ? `<button class="btn sec sm" type="button" disabled title="${esc(t('voiceOfflineReason'))}">▶ ${esc(t('playVoiceNote'))}</button><span class="muted small">${esc(t('voiceOfflineReason'))}</span>` : `<button class="btn sec sm" data-voice="${voice[1]}">▶ ${esc(t('playVoiceNote'))}</button>`}</div>` : m.body ? `<div dir="auto" style="white-space:pre-wrap">${esc(m.body)}</div>` : ''}
      ${(m.attachments || []).map((attachment) => `<div class="chat-attachment">${voiceUnavailable ? `<span class="btn sec sm" title="${esc(t('attachmentOfflineReason'))}">🖼 ${esc(attachment.original_name)}</span><span class="small muted">${esc(t('attachmentOfflineReason'))}</span>` : `<button class="btn sec sm" type="button" data-attachment="${esc(attachment.id)}">🖼 ${esc(attachment.original_name || t('attachmentView'))}</button>`}</div>`).join('')}
      ${m.task_id ? `<div class="small" style="margin-top:4px">📌 Task #${m.task_id}: <span class="pill ${m.task_status}">${esc(taskStatusLabel(m.task_status))}</span> ${m.task_progress ?? 0}%</div>` : ''}
      ${m.kind === 'notice' ? `<div class="row small" style="margin-top:4px"><span class="muted">👁 ${m.acks || 0} seen</span>${m.acked ? `<span class="muted">✓ ${m.ack_pending ? 'Acknowledgement queued' : 'You acknowledged'}</span>` : state.user.role === 'auditor' ? '' : `<button class="btn sm" data-ack="${m.id}">Got it ✓</button>`}${!state.offlineMode && (Number(m.user_id) === Number(state.user.id) || mgrHere()) ? `<button class="btn sec sm" data-who="${m.id}">Who?</button>` : ''}</div>` : ''}
      ${!state.offlineMode && !m.task_id && ['query', 'discussion', 'suggestion', 'status'].includes(m.kind) && isMgr() ? `<div class="row end"><button class="btn sec sm" data-totask="${m.id}">→ Make task</button></div>` : ''}</div>`;
  }
  function draw(scroll) {
    if (cancelled) return;
    if (channelLoading) {
      root.innerHTML = `<div class="card muted">${esc(t('chatLoading'))}</div>`;
      return;
    }
    if (!cur) {
      root.innerHTML = `<div class="card">${state.offlineMode ? 'No cached chat boards are available in this tab.' : 'No chat boards are available.'}</div>`;
      return;
    }
    const renderedChannelId = Number(cur.id);
    const taskOk = !state.offlineMode && cur.department_id ? mgrHere() : false;
    const attachmentDisabledReason = () => {
      if (state.offlineMode || !navigator.onLine) return t('attachmentOfflineReason');
      if (!attachmentCapability || !attachmentCapability.attachmentsEnabled || !attachmentCapability.imageEnabled) {
        if (attachmentCapability && attachmentCapability.reason === 'not_ready') return t('attachmentNotReadyReason');
        if (attachmentCapability && attachmentCapability.reason === 'storage_not_durable') return t('attachmentStorageNotDurableReason');
        if (attachmentCapability && attachmentCapability.reason === 'storage_unavailable') return t('attachmentStorageUnavailableReason');
        return t('attachmentUnavailableReason');
      }
      return '';
    };
    const voiceNoteDisabledReason = () => {
      if (attachmentCapability && attachmentCapability.voiceNotesEnabled === false) {
        if (attachmentCapability.voiceNotesDetail === 'storage_not_configured'
          || attachmentCapability.voiceNotesDetail === 'bucket_not_configured') return t('voiceStorageNotConfiguredReason');
        if (attachmentCapability.voiceNotesDetail === 'storage_health_failed') return t('voiceStorageHealthFailedReason');
        return attachmentCapability.voiceNotesReason === 'storage_not_durable'
          ? t('voiceStorageNotDurableReason') : t('voiceStorageUnavailableReason');
      }
      if (state.offlineMode || !navigator.onLine) return '';
      return !attachmentCapability || attachmentCapability.voiceNotesEnabled !== true
        ? t('voiceStorageUnavailableReason') : '';
    };
    const auxiliaryQueue = channelItems.filter((item) => !/\/(?:messages|voice-notes)$/.test(item.url));
    const queueLabel = (item) => /\/ack$/.test(item.url) ? 'Notice acknowledgement'
      : /\/read-cursor$/.test(item.url) ? 'Read position update' : 'Chat update';
    root.innerHTML = `<div class="chat">
      <div class="card chlist">${channels.map(channelLinkHtml).join('')}</div>
      <div class="chatbox"><div class="row" style="padding:8px 12px;border-bottom:1px solid var(--line)"><b class="grow"># ${esc(cur.name)}</b>
        <select id="kf" class="inline"><option value="">All messages</option>${['notice', 'task', 'query', 'suggestion', 'status', 'discussion'].map((k) => `<option value="${k}" ${k === kindFilter ? 'selected' : ''}>${KIND_ICON[k]} ${k}</option>`).join('')}</select></div>
        ${state.offlineMode ? '<div class="small muted" style="padding:8px 12px">Cached history is read-only. New text, voice notes, acknowledgements and read updates stay on this tab until authenticated sync returns.</div>' : ''}
        ${auxiliaryQueue.length ? `<div class="card" style="margin:8px"><b>Queued chat updates</b>${auxiliaryQueue.map((item) => `<div class="row small" style="margin-top:6px"><span class="grow ${item.status === 'failed' ? 'sync-error' : ''}">${esc(queueLabel(item))} · ${esc(statusLabel[item.status] || 'Pending')}${item.error ? `: ${esc(item.error)}` : ''}</span><button class="btn sm" data-retry="${esc(item.idempotencyKey)}">Retry</button><button class="btn sec sm" data-discard="${esc(item.idempotencyKey)}">Discard</button></div>`).join('')}</div>` : ''}
        <div class="msgs" id="msgs">${msgs.map(msgHtml).join('') || '<div class="muted" style="margin:auto">No messages yet.</div>'}</div>
        ${state.user.role === 'auditor' ? '<div class="composer muted">Read-only (auditor)</div>' : `<form class="composer" id="cf">
          <div class="row"><select name="kind" class="inline"><option value="discussion">💬 Discussion</option><option value="query">❓ Query</option><option value="status">📍 Status update</option><option value="suggestion">💡 Suggestion</option>${!state.offlineMode && mgrHere() ? '<option value="notice">📢 Notice</option>' : ''}${taskOk ? '<option value="task">📌 Assign task</option>' : ''}</select>
          <select name="assignee_id" class="inline" id="asg" style="display:none">${state.users.filter((u) => u.department_id === cur.department_id && u.role !== 'auditor').map((u) => `<option value="${u.id}">${esc(u.full_name)}</option>`).join('')}</select></div>
          <div class="row"><textarea name="body" dir="auto" class="grow" style="min-height:44px" placeholder="Type a message..."></textarea><button class="btn sec" type="button" id="voice-note" ${voiceNoteDisabledReason() ? `disabled title="${esc(voiceNoteDisabledReason())}"` : ''}>🎙 Voice note</button><button class="btn sec" type="button" id="attach-image" ${attachmentDisabledReason() ? `disabled title="${esc(attachmentDisabledReason())}"` : ''}>🖼 ${esc(t('attachImage'))}</button><input id="chat-attachment-input" type="file" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp" hidden><button class="btn" type="submit">Send</button></div>
          ${voiceNoteDisabledReason() ? `<div class="small muted">${esc(voiceNoteDisabledReason())}</div>` : ''}
          <div id="chat-attachment-status" class="small muted">${esc(attachmentDisabledReason())}</div>
          <div id="chat-attachment-preview"></div></form>`}</div></div>`;
    bindChannelLinks(root);
    $('#kf', root).onchange = guard((e) => { kindFilter = e.target.value; return openChannel(channels.find((channel) => Number(channel.id) === renderedChannelId)); });
    const form = $('#cf', root);
    if (form) {
      form.elements.kind.onchange = () => ($('#asg', root).style.display = form.elements.kind.value === 'task' ? '' : 'none');
      $('#voice-note', form).onclick = guard(async () => {
        if (voiceNoteDisabledReason()) throw new Error(voiceNoteDisabledReason());
        const button = $('#voice-note', form);
        if (recorder && recorder.state === 'recording') { recorder.stop(); button.disabled = true; button.textContent = 'Saving…'; return; }
        if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw new Error('Voice recording is not supported in this browser');
        voiceStream = await navigator.mediaDevices.getUserMedia({ audio: true }); voiceChunks = [];
        const preferred = ['audio/webm;codecs=opus', 'audio/mp4'].find((type) => MediaRecorder.isTypeSupported(type));
        recorder = preferred ? new MediaRecorder(voiceStream, { mimeType: preferred }) : new MediaRecorder(voiceStream);
        recorder.ondataavailable = (event) => { if (event.data.size) voiceChunks.push(event.data); };
        recorder.onerror = () => { voiceStream?.getTracks().forEach((track) => track.stop()); voiceStream = null; toast('Voice recording failed', true); };
        recorder.onstop = guard(async () => {
          voiceStream?.getTracks().forEach((track) => track.stop()); voiceStream = null;
          const blob = new Blob(voiceChunks, { type: recorder.mimeType || 'audio/webm' }); voiceChunks = [];
          if (!blob.size) { button.disabled = false; button.textContent = '🎙 Voice note'; return; }
          if (blob.size > 2 * 1024 * 1024) { button.disabled = false; button.textContent = '🎙 Voice note'; throw new Error('Voice note must be 2 MB or smaller'); }
          const mime = blob.type.split(';')[0];
          if (!['audio/webm', 'audio/mp4'].includes(mime)) { button.disabled = false; button.textContent = '🎙 Voice note'; throw new Error('This browser produced an unsupported audio format'); }
          const dataUrl = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(new Error('Could not read the recording')); reader.readAsDataURL(blob); });
          await api('POST', `/channels/${renderedChannelId}/voice-notes`, {
            mime, dataUrl, client_id: newClientId(), client_created_at: new Date().toISOString(),
          }, { queueable: true, channelId: renderedChannelId });
          button.disabled = false; button.textContent = '🎙 Voice note';
          if (Number(cur && cur.id) === renderedChannelId) await openChannel(cur);
        });
        recorder.start(); button.textContent = '⏹ Stop recording';
      });
      const attachmentInput = $('#chat-attachment-input', form);
      const attachmentButton = $('#attach-image', form);
      const attachmentStatus = $('#chat-attachment-status', form);
      const attachmentPreview = $('#chat-attachment-preview', form);
      const clearAttachmentPreview = () => {
        if (attachmentObjectUrl) URL.revokeObjectURL(attachmentObjectUrl);
        attachmentObjectUrl = null;
        attachmentPreview.replaceChildren();
      };
      const updateAttachmentPreview = () => {
        if (attachmentObjectUrl) URL.revokeObjectURL(attachmentObjectUrl);
        attachmentObjectUrl = null;
        attachmentPreview.replaceChildren();
        if (!uploadedAttachment && !quarantinedAttachmentId) return;
        const label = document.createElement('span');
        label.className = 'chat-attachment-chip';
        label.textContent = `${uploadedAttachment ? uploadedAttachment.original_name : 'Quarantined upload'} · ${uploadedAttachment ? t('attachmentReady') : t('attachmentScanFailed')}`;
        const remove = document.createElement('button');
        remove.className = 'btn sec sm';
        remove.type = 'button';
        remove.dataset.removeComposerAttachment = '';
        remove.textContent = t('removeAttachment');
        attachmentPreview.append(label, remove);
      };
      const uploadFile = (file, retried = false) => new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        const formData = new FormData();
        formData.append('file', file, file.name);
        xhr.open('POST', `/api/channels/${renderedChannelId}/attachments`);
        xhr.withCredentials = true;
        if (state.token) xhr.setRequestHeader('Authorization', `Bearer ${state.token}`);
        xhr.timeout = 120000;
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) attachmentStatus.textContent = `${t('uploadingAttachment')} ${Math.round(event.loaded / event.total * 100)}%`;
        };
        xhr.onerror = () => reject(new Error('Network error while uploading attachment.'));
        xhr.ontimeout = () => reject(new Error('Attachment upload timed out.'));
        xhr.onload = async () => {
          let result;
          try { result = JSON.parse(xhr.responseText || '{}'); } catch { result = {}; }
          if (xhr.status === 401 && !retried) {
            try { state.token = await refreshAccessToken(); resolve(await uploadFile(file, true)); }
            catch { reject(new Error('Session expired. Sign in again before uploading.')); }
            return;
          }
          if (xhr.status < 200 || xhr.status >= 300) {
            const error = new Error(mediaUnavailableText(result.code, result.reason, result.detail) || result.error || 'Could not upload this attachment.');
            error.attachmentId = result.attachment_id;
            reject(error);
            return;
          }
          resolve(result);
        };
        xhr.send(formData);
      });
      attachmentButton.onclick = () => attachmentInput.click();
      attachmentInput.onchange = guard(async () => {
        const file = attachmentInput.files && attachmentInput.files[0];
        attachmentInput.value = '';
        if (!file) return;
        if (attachmentDisabledReason()) { attachmentStatus.textContent = attachmentDisabledReason(); return; }
        const extension = file.name.toLowerCase().split('.').pop();
        if (!['jpg', 'jpeg', 'png', 'webp'].includes(extension)
          || (file.type && !['image/jpeg', 'image/png', 'image/webp'].includes(file.type))) {
          attachmentStatus.textContent = t('attachmentTypeError'); return;
        }
        if (file.size > 5 * 1024 * 1024) { attachmentStatus.textContent = t('attachmentSizeError'); return; }
        if (uploadedAttachment || quarantinedAttachmentId) {
          attachmentStatus.textContent = t('removeAttachment'); return;
        }
        uploadingAttachment = true;
        attachmentObjectUrl = URL.createObjectURL(file);
        const preview = document.createElement('img');
        preview.className = 'chat-attachment-thumb';
        preview.alt = file.name;
        preview.src = attachmentObjectUrl;
        attachmentPreview.replaceChildren(preview);
        attachmentStatus.textContent = t('uploadingAttachment');
        attachmentButton.disabled = true;
        try {
          uploadedAttachment = await uploadFile(file);
          attachmentStatus.textContent = t('attachmentReady');
          updateAttachmentPreview();
        } catch (error) {
          quarantinedAttachmentId = error.attachmentId || null;
          attachmentStatus.textContent = error.message;
          updateAttachmentPreview();
        } finally {
          uploadingAttachment = false;
          attachmentButton.disabled = Boolean(attachmentDisabledReason());
        }
      });
      form.onsubmit = guard(async (e) => {
        e.preventDefault();
        if (uploadingAttachment) throw new Error(t('uploadingAttachment'));
        if (uploadedAttachment && (state.offlineMode || !navigator.onLine)) throw new Error(t('attachmentOfflineReason'));
        const content = form.elements.body.value.trim();
        if (!content && !uploadedAttachment) throw new Error('Type a message or attach an image.');
        const payload = { kind: form.elements.kind.value, body: content, client_id: newClientId(), client_created_at: new Date().toISOString() };
        if (uploadedAttachment) payload.attachment_ids = [uploadedAttachment.id];
        if (payload.kind === 'task') payload.assignee_id = Number(form.elements.assignee_id.value);
        await api('POST', `/channels/${renderedChannelId}/messages`, payload, {
          queueable: !uploadedAttachment && ['discussion', 'query', 'status', 'suggestion'].includes(payload.kind), channelId: renderedChannelId,
        });
        form.elements.body.value = '';
        clearAttachmentPreview();
        uploadedAttachment = null;
        quarantinedAttachmentId = null;
        if (Number(cur && cur.id) === renderedChannelId) await openChannel(cur);
      });
      attachmentPreview.onclick = guard(async (event) => {
        const remove = event.target.closest('[data-remove-composer-attachment]');
        if (!remove) return;
        const attachmentId = uploadedAttachment && uploadedAttachment.id || quarantinedAttachmentId;
        if (attachmentId) await api('DELETE', `/attachments/${attachmentId}`);
        uploadedAttachment = null;
        quarantinedAttachmentId = null;
        clearAttachmentPreview();
        attachmentStatus.textContent = '';
        attachmentButton.disabled = Boolean(attachmentDisabledReason());
      });
    }
    const box = $('#msgs', root); if (scroll) box.scrollTop = box.scrollHeight;
    root.onclick = guard(async (e) => {
      const voice = e.target.closest('[data-voice]'); const ack = e.target.closest('[data-ack]'); const who = e.target.closest('[data-who]'); const tt = e.target.closest('[data-totask]');
      const retry = e.target.closest('[data-retry]'); const discard = e.target.closest('[data-discard]');
      if (retry) {
        await window.ecmsOffline.update(retry.dataset.retry, { status: 'pending', error: null, errorCode: null });
        await syncOfflineQueue(true);
        if (Number(cur && cur.id) === renderedChannelId) return openChannel(cur);
        return;
      }
      if (discard) {
        await window.ecmsOffline.remove(discard.dataset.discard);
        await refreshOfflineIndicator();
        if (Number(cur && cur.id) === renderedChannelId) return openChannel(cur);
        return;
      }
      if (voice) {
        const response = await fetch(`/api/channels/${renderedChannelId}/voice-notes/${voice.dataset.voice}`, { headers: { Authorization: `Bearer ${state.token}` } });
        if (!response.ok) throw new Error('Could not load voice note');
        const url = URL.createObjectURL(await response.blob()); const audio = document.createElement('audio'); audio.controls = true; audio.autoplay = true; audio.src = url;
        audio.addEventListener('ended', () => URL.revokeObjectURL(url), { once: true }); voice.replaceWith(audio); return;
      }
      const attachment = e.target.closest('[data-attachment]');
      if (attachment) {
        const response = await fetch(`/api/attachments/${encodeURIComponent(attachment.dataset.attachment)}`, {
          headers: { Authorization: `Bearer ${state.token}` },
        });
        if (!response.ok) throw new Error('Could not load this attachment.');
        const url = URL.createObjectURL(await response.blob());
        const preview = document.createElement('img');
        preview.className = 'chat-attachment-thumb';
        preview.alt = attachment.textContent.trim();
        preview.src = url;
        attachment.replaceWith(preview);
        return;
      }
      if (ack) {
        await api('POST', `/messages/${ack.dataset.ack}/ack`, {}, { queueable: true, channelId: renderedChannelId });
        if (Number(cur && cur.id) === renderedChannelId) return openChannel(cur);
        return;
      }
      if (who) { const r = await api('GET', `/messages/${who.dataset.who}/acks`); modal('Notice acknowledgements', `<h3>✓ Seen (${r.seen.length})</h3>${r.seen.map((u) => esc(u.full_name)).join(', ') || '-'}<h3>⏳ Pending (${r.pending.length})</h3>${r.pending.map((u) => esc(u.full_name)).join(', ') || '-'}`); }
      if (tt) {
        const dep = cur.department_id || state.deptId;
        const emps = state.users.filter((u) => u.department_id === dep && u.role !== 'auditor');
        modal('Make this a task', `<label>Assign to</label><select id="who">${emps.map((u) => `<option value="${u.id}">${esc(u.full_name)}</option>`).join('')}</select><label>Priority</label><select id="pri"><option>normal</option><option>urgent</option><option>high</option><option>low</option></select><div class="row end" style="margin-top:14px"><button class="btn" id="go">Create task</button></div>`, (b, close) => {
          $('#go', b).onclick = guard(async () => { await api('POST', `/messages/${tt.dataset.totask}/to-task`, { assignee_id: Number($('#who', b).value), priority: $('#pri', b).value }); close(); toast('Task created'); if (Number(cur && cur.id) === renderedChannelId) openChannel(cur); });
        });
      }
    });
  }
  state.onEvent = (ev, p = {}) => {
    if (ev === 'message:new') guard(async () => {
      await refreshChannelList();
      if (!p.channel_id || Number(p.channel_id) === Number(cur && cur.id)) await openChannel(cur);
    })();
    if (ev === 'notice:ack') guard(async () => {
      await refreshChannelList();
      await openChannel(cur);
    })();
    if (ev === 'task:update') guard(() => openChannel(cur))();
  };
  await openChannel(cur);
};

// ===== End-of-Day =====
views.eod = async (root) => {
  let date = localDate();
  async function load() {
    const r = await api('GET', `/eod?dept=${state.deptId}&date=${date}`);
    const T = r.totals;
    root.innerHTML = `<div class="row" style="margin-bottom:12px"><h2 class="grow" style="margin:0">${t('endOfDayReview')} ${r.closed ? `<span class="pill done">${t('closed')}</span>` : `<span class="pill paused">${t('open')}</span>`}</h2>
      <input type="date" id="dt" value="${date}" class="inline"><button class="btn sec" id="print-eod">🖨 ${t('print')}</button>
      ${isMgr() && !r.closed ? `<button class="btn red" id="close">${t('closeDayCarryForward')}</button>` : ''}</div>
      <div class="tiles">
        <div class="tile"><b>${T.planned}</b><span>${t('tasksInPlay')}</span></div>
        <div class="tile"><b style="color:var(--green)">${T.done}</b><span>${t('completed')}</span></div>
        <div class="tile"><b>${T.completion_rate}%</b><span>${t('completionRate')}</span></div>
        <div class="tile"><b>${T.in_progress + T.paused + T.not_started}</b><span>${t('pending')}</span></div>
        <div class="tile"><b style="color:var(--red)">${T.blocked}</b><span>${t('blocked')}</span></div>
        <div class="tile"><b style="color:var(--purple)">${T.review}</b><span>${t('waitingReview')}</span></div>
        <div class="tile"><b>${dur(T.worked_seconds)}</b><span>${t('timeWorked')}</span></div></div>
      <h3>${t('byEmployee')}</h3><div class="tablewrap"><table><tr><th>${t('employee')}</th><th>${t('assigned')}</th><th>${t('done')}</th><th>${t('open')}</th><th>${t('blocked')}</th><th>${t('overdueHeader')}</th><th>${t('averageProgress')}</th><th>${t('timeWorked')}</th></tr>
      ${r.per_employee.map((p) => `<tr><td>${esc(p.name)}</td><td>${p.assigned}</td><td>${p.done}</td><td>${p.open}</td><td>${p.blocked}</td><td>${p.overdue}</td><td>${p.avg_progress}%</td><td>${dur(p.worked_seconds)}</td></tr>`).join('') || `<tr><td colspan="8" class="muted">${t('noDataForDay')}</td></tr>`}</table></div>
      <h3>${t('byTrade')}</h3><div class="tablewrap"><table><tr><th>${t('trades')}</th><th>${t('assigned')}</th><th>${t('done')}</th><th>${t('open')}</th><th>${t('blocked')}</th><th>${t('overdueHeader')}</th><th>${t('timeWorked')}</th></tr>
      ${(r.per_trade || []).map((trade) => `<tr><td>${esc(trade.name)}</td><td>${trade.assigned}</td><td>${trade.done}</td><td>${trade.open}</td><td>${trade.blocked}</td><td>${trade.overdue}</td><td>${dur(trade.worked_seconds)}</td></tr>`).join('') || `<tr><td colspan="7" class="muted">${t('noTradeData')}</td></tr>`}</table></div>
      ${r.blockers.length ? `<h3>⛔ ${t('blockersDecision')}</h3><div class="tablewrap"><table><tr><th>${t('task')}</th><th>${t('who')}</th><th>${t('reason')}</th></tr>${r.blockers.map((b) => `<tr><td>${esc(b.title)}</td><td>${esc(b.assignee)}</td><td>${esc(b.reason)}</td></tr>`).join('')}</table></div>` : ''}
      ${r.overdue.length ? `<h3>⏰ ${t('overdueHeader')}</h3><div class="tablewrap"><table><tr><th>${t('task')}</th><th>${t('who')}</th><th>${t('wasDue')}</th></tr>${r.overdue.map((b) => `<tr><td>${esc(b.title)}</td><td>${esc(b.assignee)}</td><td>${dt(b.due_at)}</td></tr>`).join('')}</table></div>` : ''}
      <h3>🗓 ${t('suggestedPlan')} ${r.tomorrow.date}</h3>
      ${r.tomorrow.suggestions.map((s) => `<div class="card small" style="margin-bottom:6px">${s.type === 'reassign' ? `🔀 ${t('move')} <b>${esc(s.title)}</b> ${t('from')} ${esc(s.from)} ${t('to')} ${esc(s.to)}. ` : s.type === 'capacity' ? '🟢 ' : '⚠ '}${esc(s.why)}</div>`).join('')}
      <div class="tablewrap"><table><tr><th>#</th><th>${t('task')}</th><th>${t('owner')}</th><th>${t('statusLabel')}</th><th>${t('whyRanked')}</th></tr>
      ${r.tomorrow.plan.map((p, i) => `<tr><td>${i + 1}</td><td>${esc(p.title)}</td><td>${esc(p.assignee)}</td><td><span class="pill ${p.status}">${taskStatusLabel(p.status)}</span> ${p.progress}%</td><td class="small muted">${esc(p.reasons.join(', '))}</td></tr>`).join('') || `<tr><td colspan="5" class="muted">${t('nothingPending')}</td></tr>`}</table></div>`;
    $('#dt', root).onchange = (e) => { date = e.target.value; guard(load)(); };
    $('#print-eod', root).onclick = () => window.print();
    const c = $('#close', root);
    if (c) c.onclick = guard(async () => {
      if (!confirm(t('closeDayConfirm'))) return;
      const res = await api('POST', '/eod/close', { dept: state.deptId, date }); toast(t('dayClosed').replace('{count}', res.carried)); load();
    });
  }
  await load();
};

// ===== Registers (department record types, including custom ones) =====
function lowStock(rt, d) { const q = Object.keys(d).find((k) => /^qty/.test(k)); return q !== undefined && d.min_qty !== undefined && d.min_qty !== '' && Number(d[q]) <= Number(d.min_qty); }
function expiryClass(f, v) {
  if (f.type !== 'date' || !/expiry|due_date|next_service/.test(f.key) || !v) return '';
  const days = (Date.parse(v) - Date.now()) / 86400000;
  return days < 0 ? 'expired' : days <= 30 ? 'warn' : '';
}
function renderRegister(root, rt, opts = {}) {
  let rows = []; let q = ''; let page = 1; let result = { total: 0, pages: 0 }; let savedViews = null; let activeView = null; let boardMode = false;
  async function load() {
    if (savedViews === null) savedViews = await api('GET', `/saved-views?record_type=${rt.id}`);
    const params = new URLSearchParams({ record_type: rt.id, q, page, page_size: 50 });
    const config = activeView && activeView.config || {};
    for (const [key, value] of Object.entries(config.filters || {})) params.set(`filter[${key}]`, String(value));
    if (config.sort) params.set('sort', config.sort);
    if (config.direction) params.set('direction', config.direction);
    result = await api('GET', `/records?${params.toString()}`);
    rows = result.rows || []; page = result.page || 1; draw();
  }
  function draw() {
    const canEdit = state.user.role !== 'auditor';
    const fields = activeView && activeView.config.columns && activeView.config.columns.length
      ? rt.fields.filter((field) => activeView.config.columns.includes(field.key)) : rt.fields;
    const statusKey = rt.status_field_key || (rt.fields.some((field) => field.key === 'status') ? 'status' : '');
    const statusField = rt.fields.find((field) => field.key === statusKey && field.type === 'select');
    const statusOptions = statusField ? (statusField.options || []).map((option) => typeof option === 'string'
      ? { value: option, label: option, active: true }
      : { ...option, value: String(option.value), label: String(option.label ?? option.value) }).filter((option) => option.active !== false) : [];
    const registerEditRoles = rt.config?.permissions?.edit || ['owner', 'head', 'supervisor', 'staff'];
    const canChangeStatus = Boolean(statusField && state.user.role !== 'auditor' && registerEditRoles.includes(state.user.role)
      && (!statusField.edit_roles?.length || statusField.edit_roles.includes(state.user.role)));
    const canBoard = Boolean(statusField && statusOptions.length);
    const hasStock = rt.fields.some((f) => /^qty/.test(f.key)) && rt.fields.some((f) => f.key === 'min_qty');
    const hasExpiry = rt.fields.some((f) => f.type === 'date' && /expiry|due_date|next_service/.test(f.key));
    const legend = [hasStock ? 'Orange row = stock at or below minimum.' : '', hasExpiry ? 'Red date = expired, amber = within 30 days.' : ''].filter(Boolean).join(' ');
    const recordList = boardMode && canBoard
      ? `<div class="kanban-board">${(() => {
        const buckets = statusOptions.map((option) => ({
          value: option.value, label: option.label,
          records: rows.filter((record) => String(record.data[statusKey] ?? '') === String(option.value)),
        }));
        const otherRecords = rows.filter((record) => !statusOptions.some((option) => String(option.value) === String(record.data[statusKey] ?? '')));
        if (otherRecords.length) buckets.push({ value: null, label: 'Other / unset', records: otherRecords });
        return buckets.map((bucket) => `<section class="kanban-column"><div class="row"><b class="grow">${esc(bucket.label)}</b><span class="pill">${bucket.records.length}</span></div>
          <div class="kanban-cards">${bucket.records.map((record) => {
            const currentStatus = String(record.data[statusKey] ?? '');
            const optionIsKnown = statusOptions.some((option) => String(option.value) === currentStatus);
            const summary = fields.filter((field) => field.key !== statusKey && field.type !== 'section'
              && record.data[field.key] !== undefined && record.data[field.key] !== null && record.data[field.key] !== '')
              .slice(0, 3).map((field) => `<div class="small muted">${esc(fieldLabel(field))}: ${showValue(field, record.data[field.key])}</div>`).join('');
            return `<article class="kanban-card"><div class="row"><b class="grow">${esc(record.title || `Record #${record.id}`)}</b>${canEdit && state.user.role !== 'field' ? `<button class="btn sec sm" data-e="${record.id}">Edit</button>` : ''}</div>
              ${summary}${canChangeStatus ? `<select data-board-status="${record.id}" aria-label="Status for ${esc(record.title || `record ${record.id}`)}">
                ${!optionIsKnown ? `<option value="${esc(currentStatus)}" selected>${esc(currentStatus || 'No status')}</option>` : ''}
                ${statusOptions.map((option) => `<option value="${esc(option.value)}" ${String(option.value) === currentStatus ? 'selected' : ''}>${esc(option.label)}</option>`).join('')}
              </select>` : `<span class="pill">${esc(currentStatus || 'No status')}</span>`}</article>`;
          }).join('') || '<div class="muted small">No records</div>'}</div></section>`).join('');
      })()}</div>`
      : `<div class="tablewrap"><table><tr>${isMgr() ? '<th><input id="select-all" type="checkbox" aria-label="Select records"></th>' : ''}${fields.map((f) => `<th>${esc(fieldLabel(f))}</th>`).join('')}<th></th></tr>
        ${rows.map((r) => `<tr class="${lowStock(rt, r.data) ? 'low' : ''}">${isMgr() ? `<td><input class="record-select" type="checkbox" value="${r.id}" aria-label="${esc(`Select ${r.title || `record ${r.id}`}`)}"></td>` : ''}${fields.map((f) => `<td class="${expiryClass(f, r.data[f.key])}">${showValue(f, r.data[f.key])}</td>`).join('')}<td style="white-space:nowrap">${canEdit && (state.user.role !== 'field') ? `<button class="btn sec sm" data-e="${r.id}">Edit</button>` : ''}${isMgr() ? ` <button class="btn sec sm" data-d="${r.id}">✕</button>` : ''}</td></tr>`).join('') || `<tr><td colspan="${fields.length + 1 + (isMgr() ? 1 : 0)}" class="muted">No records yet.</td></tr>`}</table></div>`;
    root.innerHTML = `<div class="row" style="margin-bottom:10px">${opts.noTitle ? '' : `<h2 class="grow" style="margin:0">${esc(rt.icon || '')} ${esc(rt.name)}</h2>`}${opts.noTitle ? '<span class="grow"></span>' : ''}
      <select id="saved-view" class="inline" aria-label="Saved register view"><option value="">All records</option>${(savedViews || []).map((view) => `<option value="${view.id}" ${activeView && activeView.id === view.id ? 'selected' : ''}>${esc(view.name)}${view.shared ? ' · shared' : ''}</option>`).join('')}</select>
      <input id="q" class="inline" aria-label="Search register records" placeholder="Search..." value="${esc(q)}" style="min-width:160px">${canEdit ? '<button class="btn" id="add">+ Add</button><button class="btn sec sm" id="save-view">Save view</button>' : ''}
      ${canBoard ? `<button class="btn sec sm" id="toggle-board">${boardMode ? 'Table' : 'Board'}</button>` : ''}
      ${isMgr() ? '<button class="btn sec sm" id="export-csv">Export CSV</button><button class="btn sec sm" id="import-csv">Import CSV</button>' : ''}</div>
      ${recordList}
      ${isMgr() ? '<div class="row" style="margin-top:8px"><button class="btn sec sm" id="bulk-archive">Archive selected</button></div>' : ''}
      <div class="row" style="margin-top:8px"><span class="muted small">${result.total || 0} records · page ${page} of ${Math.max(1, result.pages || 0)}</span><span class="grow"></span><button class="btn sec sm" id="prev" ${page <= 1 ? 'disabled' : ''}>Previous</button><button class="btn sec sm" id="next" ${page >= (result.pages || 0) ? 'disabled' : ''}>Next</button></div>
      ${legend ? `<div class="muted small" style="margin-top:6px">${legend}</div>` : ''}`;
    $('#toggle-board', root)?.addEventListener('click', () => { boardMode = !boardMode; draw(); });
    let tm; $('#q', root).oninput = (e) => { q = e.target.value; page = 1; clearTimeout(tm); tm = setTimeout(() => guard(load)(), 250); };
    $('#saved-view', root).onchange = guard(async (e) => {
      activeView = (savedViews || []).find((view) => String(view.id) === e.target.value) || null;
      q = activeView && activeView.config.search || ''; page = 1; await load();
    });
    $('#prev', root).onclick = guard(async () => { if (page > 1) { page--; await load(); } });
    $('#next', root).onclick = guard(async () => { if (page < result.pages) { page++; await load(); } });
    const saveView = $('#save-view', root);
    if (saveView) saveView.onclick = () => modal('Save register view', `<form id="save-register-view"><label for="saved-register-view-name">Name</label><input id="saved-register-view-name" name="name" maxlength="80" required>${['owner', 'head'].includes(state.user.role) ? '<label class="check"><input name="shared" type="checkbox"> Share with department</label>' : ''}<div class="row end" style="margin-top:14px"><button class="btn">Save view</button></div></form>`, (body, close) => {
      $('#save-register-view', body).onsubmit = guard(async (event) => {
        event.preventDefault(); const form = event.currentTarget;
        const sharedInput = form.elements.shared;
        const config = { columns: fields.map((field) => field.key), filters: {}, sort: 'id', direction: 'desc', search: q };
        const saved = await api('POST', '/saved-views', { record_type_id: rt.id, name: form.elements.name.value, shared: Boolean(sharedInput && sharedInput.checked), config });
        close(); savedViews = null; activeView = saved; await load();
      });
    });
    const exportCsv = $('#export-csv', root);
    if (exportCsv) exportCsv.onclick = guard(async () => {
      const response = await fetch(`/api/records/export?record_type=${rt.id}`, { headers: { Authorization: `Bearer ${state.token}` } });
      if (!response.ok) throw new Error('Could not export register records');
      const blob = await response.blob(); const link = document.createElement('a');
      link.href = URL.createObjectURL(blob); link.download = `${rt.code || 'register'}-records.csv`; link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    });
    const importCsv = $('#import-csv', root);
    if (importCsv) importCsv.onclick = () => modal('Import CSV records', '<form id="register-import"><input name="file" type="file" accept=".csv,text/csv" aria-label="CSV file to import" required><div class="row end" style="margin-top:14px"><button class="btn">Preview and import</button></div></form>', (body, close) => {
      $('#register-import', body).onsubmit = guard(async (event) => {
        event.preventDefault(); const file = event.currentTarget.elements.file.files[0]; if (!file) return;
        const csv = await file.text();
        const preview = await api('POST', '/records/import/preview', { record_type_id: rt.id, csv });
        if (preview.errors.length) throw new Error(`CSV has ${preview.errors.length} invalid row(s); no records were imported`);
        if (!confirm(`Import ${preview.valid} records?`)) return;
        const applied = await api('POST', '/records/import/apply', { record_type_id: rt.id, csv });
        close(); toast(`Imported ${applied.imported} records`); await load();
      });
    });
    const selectAll = $('#select-all', root);
    if (selectAll) selectAll.onchange = () => $$('.record-select', root).forEach((input) => { input.checked = selectAll.checked; });
    $$('[data-board-status]', root).forEach((select) => {
      select.onchange = guard(async (event) => {
        const record = rows.find((item) => item.id === Number(event.currentTarget.dataset.boardStatus));
        if (!record || !statusField) return;
        const data = { ...record.data, [statusKey]: event.currentTarget.value };
        const revealsRequiredField = rt.fields.some((field) => field.required_when
          && window.ECMSFieldConditions.matches(field.required_when, data)
          && !window.ECMSFieldConditions.matches(field.required_when, record.data));
        if (revealsRequiredField) {
          event.currentTarget.value = String(record.data[statusKey] ?? '');
          edit(record, { [statusKey]: data[statusKey] });
          return;
        }
        await api('PUT', `/records/${record.id}`, { data });
        toast('Status updated'); await load();
      });
    });
    const bulkArchive = $('#bulk-archive', root);
    if (bulkArchive) bulkArchive.onclick = guard(async () => {
      const ids = $$('.record-select:checked', root).map((input) => Number(input.value));
      if (!ids.length) return toast('Select at least one record.', true);
      if (!confirm(`Archive ${ids.length} selected record(s)?`)) return;
      await api('POST', '/records/bulk', { action: 'archive', ids }); await load();
    });
    const add = $('#add', root); if (add) add.onclick = () => edit();
    $$('[data-e]', root).forEach((b) => (b.onclick = () => edit(rows.find((r) => r.id === Number(b.dataset.e)))));
    $$('[data-d]', root).forEach((b) => (b.onclick = guard(async () => {
      const record = rows.find((item) => item.id === Number(b.dataset.d));
      if (!record) return;
      const title = record.title || `Record #${record.id}`;
      if (prompt(`Type "${title}" to archive this record:`) !== title) return;
      await api('DELETE', `/records/${b.dataset.d}`); load();
    })));
  }
  function edit(rec, overrides = {}) {
    modal(`${rec ? 'Edit' : 'Add'} - ${esc(rt.name)}`, `<form id="rf"><div class="form-grid">${rt.fields.map((f) => fieldInput(f, Object.hasOwn(overrides, f.key) ? overrides[f.key] : rec && rec.data[f.key])).join('')}</div><div class="row end" style="margin-top:14px"><button class="btn" type="submit">Save</button></div></form>`, (body, close) => {
      const form = $('#rf', body);
      const syncFields = () => syncConditionalFields(form, rt.fields);
      form.addEventListener('input', syncFields); form.addEventListener('change', syncFields);
      syncFields();
      setupFieldFileControls(form, rt.fields, {
        scope: 'record', departmentId: rt.department_id, recordTypeId: rt.id, entityId: rec && rec.id,
      });
      form.onsubmit = guard(async (e) => {
        e.preventDefault(); const data = readFields(e.target, rt.fields);
        if (rec) await api('PUT', `/records/${rec.id}`, { data }); else await api('POST', '/records', { record_type_id: rt.id, data });
        close(); toast('Saved'); load();
      });
    });
  }
  state.onEvent = (ev, p) => { if (ev === 'record:change' && p.record_type_id === rt.id) guard(load)(); };
  return load();
}
views.rec = async (root, id) => {
  const rt = state.config.recordTypes.find((r) => r.id === Number(id));
  if (!rt) { root.innerHTML = '<div class="card">Register not found.</div>'; return; }
  await renderRegister(root, rt);
};

// ===== Technical Fault Tickets & Preventive Maintenance =====
views.tickets = async (root) => {
  const isTechDept = Boolean(dept()?.modules?.technical) || state.user.role === 'owner';
  const canManageTech = isMgr() && (state.user.role === 'owner' || (dept()?.modules?.technical && state.user.department_id === state.deptId));
  const canSubmit = state.user.role !== 'auditor';
  let tab = 'tickets';
  const ticketPill = { received: 'idle', assigned: 'assigned', on_the_way: 'working', working: 'working', fixed: 'review', closed: 'done', reopened: 'blocked' };

  async function load() {
    const [ticketsData, pmData, extData] = await Promise.all([
      api('GET', '/tech/tickets'),
      isTechDept ? api('GET', '/tech/pm').catch(() => ({ rows: [] })) : Promise.resolve({ rows: [] }),
      api('GET', '/ssr/exchange/extensions').catch(() => ({ rows: [] })),
    ]);
    const tickets = ticketsData.rows || [];
    const pmRows = pmData.rows || [];
    const exts = extData.rows || [];
    const techUsers = dept()?.modules?.technical ? state.users.filter((u) => u.role !== 'auditor') : [];

    let bodyHtml = '';
    if (tab === 'tickets') {
      bodyHtml = `${canSubmit ? `<div class="card" style="margin-bottom:14px"><h3>${t('reportFault')}</h3><form id="ticket-form" class="form-grid">
        <label>${t('faultProblem')} *<input name="title" required maxlength="200" placeholder="e.g. Corridor lights flickering"></label>
        <label>${t('location')} *<input name="location" required maxlength="120" placeholder="e.g. Block A, Room 204"></label>
        <label>${t('assetCodeQr')}<div class="row"><input name="asset_code" id="ticket-asset" maxlength="80" class="grow" placeholder="${t('optionalAssetTag')}"><button class="btn sec sm" type="button" id="scan-asset">📷 QR</button></div></label>
        <label>${t('priority')}<select name="priority"><option value="normal">${taskPriorityLabel('normal')} (8h SLA)</option><option value="high">${taskPriorityLabel('high')} (4h SLA)</option><option value="urgent">${taskPriorityLabel('urgent')} (1h SLA)</option><option value="low">${taskPriorityLabel('low')} (24h SLA)</option></select></label>
        ${canManageTech && techUsers.length ? `<label>${t('assignTechnician')}<select name="assigned_to"><option value="">${t('autoSupervisor')}</option>${techUsers.map((u) => `<option value="${u.id}">${esc(u.full_name)}</option>`).join('')}</select></label>` : ''}
        <label class="full">${t('details')}<textarea name="description" maxlength="2000" placeholder="${t('faultDescription')}"></textarea></label>
        <button class="btn green">${t('submitFaultTicket')}</button></form></div>` : ''}
        ${canManageTech ? `<div class="row" style="margin-bottom:10px"><button class="btn amber sm" id="check-sla">${t('checkSlaEscalate')}</button></div>` : ''}
        <div class="grid cols">${tickets.map((tk) => {
          const isTechnician = tk.assigned_to === state.user.id || canManageTech;
          const canRate = tk.requester_id === state.user.id && ['fixed', 'closed'].includes(tk.status) && state.user.role !== 'auditor';
          const breached = !['fixed', 'closed'].includes(tk.status) && Date.parse(tk.sla_due_at) < Date.now();
          return `<div class="card"><div class="row"><b class="grow">#${tk.id} ${esc(tk.title)}</b><span class="pill ${ticketPill[tk.status] || ''}">${ticketStatusLabel(tk.status)}</span><span class="pill ${esc(tk.priority)}">${taskPriorityLabel(tk.priority)}</span></div>
            <div class="small">📍 ${esc(tk.location)}${tk.asset_code ? ` · ${t('tag')}: <code>${esc(tk.asset_code)}</code>` : ''}</div>
            ${tk.description ? `<div class="small muted" style="white-space:pre-wrap;margin-top:4px">${esc(tk.description)}</div>` : ''}
            <div class="small muted" style="margin-top:4px">${t('by')} ${esc(tk.requester_name)}${tk.assigned_to_name ? ` · ${t('tech')}: <b>${esc(tk.assigned_to_name)}</b>` : ''} · ${t('sla')}: ${dt(tk.sla_due_at)}${tk.escalated_at ? ` <b style="color:var(--red)">(${t('escalated')})</b>` : breached ? ` <b style="color:var(--red)">(${t('slaOverdue')})</b>` : ''}</div>
            ${tk.rating ? `<div class="small" style="margin-top:4px">⭐ ${t('rating')}: <b>${tk.rating}/5</b>${tk.feedback_comment ? ` — ${esc(tk.feedback_comment)}` : ''}</div>` : ''}
            ${isTechnician && tk.status !== 'closed' ? `<div class="row" style="margin-top:8px">${['received', 'assigned', 'reopened'].includes(tk.status) ? `<button class="btn sm" data-tstat="on_the_way" data-tid="${tk.id}">${t('onTheWay')}</button>` : ''}${['received', 'assigned', 'on_the_way', 'reopened'].includes(tk.status) ? `<button class="btn green sm" data-tstat="working" data-tid="${tk.id}">${t('working')}</button>` : ''}${tk.status !== 'fixed' ? `<button class="btn amber sm" data-tstat="fixed" data-tid="${tk.id}">${t('markFixed')}</button>` : ''}${canManageTech ? `<button class="btn sec sm" data-tstat="closed" data-tid="${tk.id}">${t('close')}</button>` : ''}</div>` : ''}
            ${canRate ? `<div class="row" style="margin-top:8px"><button class="btn green sm" data-rate-ticket="${tk.id}">${t('rateFix')}</button></div>` : ''}</div>`;
        }).join('') || `<div class="card muted">${t('noFaultTickets')}</div>`}</div>`;
    } else if (tab === 'pm') {
      bodyHtml = `${canManageTech ? `<div class="card" style="margin-bottom:14px"><div class="row"><h3 class="grow" style="margin:0">${t('preventiveMaintenanceSchedules')}</h3><button class="btn amber sm" id="run-pm">${t('runDuePmTasks')}</button></div>
        <form id="pm-form" class="form-grid" style="margin-top:8px"><label>${t('assetName')} *<input name="asset_name" required maxlength="120" placeholder="e.g. Main Generator 250kVA"></label>
        <label>${t('assetCode')}<input name="asset_code" maxlength="60"></label><label>${t('location')}<input name="location" maxlength="120"></label>
        <label>${t('frequency')} *<select name="frequency"><option value="daily">${t('daily')}</option><option value="weekly" selected>${t('weekly')}</option><option value="monthly">${t('monthly')}</option></select></label>
        <label>${t('nextRunDate')} *<input name="next_run_date" type="date" value="${localDate()}" required></label>
        <label>${t('assignTo')}<select name="assignee_id"><option value="">${t('supervisorSelf')}</option>${techUsers.map((u) => `<option value="${u.id}">${esc(u.full_name)}</option>`).join('')}</select></label>
        <label class="full">${t('checklist')}<textarea name="checklist" maxlength="1000" placeholder="Oil level, coolant, battery voltage..."></textarea></label>
        <button class="btn green">${t('addSchedule')}</button></form></div>` : ''}
        <div class="grid cols">${pmRows.map((p) => `<div class="card"><div class="row"><b class="grow">${esc(p.asset_name)}</b><span class="pill normal">${esc(p.frequency)}</span></div>
          <div class="small muted">${p.location ? esc(p.location) + ' · ' : ''}${t('nextDue')}: <b>${esc(p.next_run_date)}</b>${p.assignee_name ? ` · ${esc(p.assignee_name)}` : ''}</div>
          ${p.checklist ? `<div class="small" style="white-space:pre-wrap;margin-top:4px">${esc(p.checklist)}</div>` : ''}</div>`).join('') || `<div class="card muted">${t('noPmSchedules')}</div>`}</div>`;
    } else {
      bodyHtml = `<div class="card" style="margin-bottom:14px"><input id="ext-q" placeholder="${t('searchExtensions')}"></div>
        <div class="tablewrap"><table id="ext-table"><tr><th>${t('extension')}</th><th>${t('nameOffice')}</th><th>${t('department')}</th><th>${t('type')}</th><th>${t('location')}</th></tr>
        ${exts.map((e) => `<tr><td><b>${esc(e.extension_no || '')}</b></td><td>${esc(e.name_office || '')}</td><td>${esc(e.department || '')}</td><td>${esc(e.line_type || '')}</td><td>${esc(e.location || '')}</td></tr>`).join('') || `<tr><td colspan="5" class="muted">${t('noExtensions')}</td></tr>`}</table></div>`;
    }

    root.innerHTML = `<div class="row" style="margin-bottom:12px"><h2 class="grow" style="margin:0">${t('tickets')}</h2></div>
      <div class="tabs"><button data-tk-tab="tickets" class="${tab === 'tickets' ? 'active' : ''}">${t('faultTicketsTab')}</button>${isTechDept ? `<button data-tk-tab="pm" class="${tab === 'pm' ? 'active' : ''}">${t('preventiveMaintenanceTab')}</button>` : ''}<button data-tk-tab="dir" class="${tab === 'dir' ? 'active' : ''}">${t('extensionsTab')}</button></div>${bodyHtml}`;
    $$('[data-tk-tab]', root).forEach((b) => (b.onclick = guard(() => { tab = b.dataset.tkTab; return load(); })));
    $('#scan-asset', root)?.addEventListener('click', guard(async () => { const code = await scanTextQr(t('scanAssetQr'), t('scanAssetHint'), null, t('enterAssetTag')); if (code) $('#ticket-asset', root).value = code; }));
    $('#ticket-form', root)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.currentTarget)); await api('POST', '/tech/tickets', f); toast(t('faultTicketSubmitted')); await load(); }));
    $('#check-sla', root)?.addEventListener('click', guard(async () => { const r = await api('POST', '/tech/tickets/check-sla'); toast(t('slaCheckComplete').replace('{count}', r.escalated_count)); await load(); }));
    $('#pm-form', root)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.currentTarget)); await api('POST', '/tech/pm', f); toast(t('pmScheduleAdded')); await load(); }));
    $('#run-pm', root)?.addEventListener('click', guard(async () => { const r = await api('POST', '/tech/pm/run'); toast(t('pmTasksCreated').replace('{count}', r.created_count)); await load(); }));
    $('#ext-q', root)?.addEventListener('input', (e) => { const v = e.target.value.toLowerCase(); $$('#ext-table tr:not(:first-child)', root).forEach((tr) => { tr.style.display = tr.textContent.toLowerCase().includes(v) ? '' : 'none'; }); });
    root.onclick = guard(async (ev) => {
      const st = ev.target.closest('[data-tstat]');
      if (st) { await api('POST', `/tech/tickets/${st.dataset.tid}/status`, { status: st.dataset.tstat }); toast(t('ticketUpdated')); await load(); return; }
      const rate = ev.target.closest('[data-rate-ticket]');
      if (rate) {
        const rating = Number(prompt(t('rateFixPrompt')));
        if (!rating) return;
        const comment = prompt(t('optionalFeedbackComment')) || '';
        const res = await api('POST', `/tech/tickets/${rate.dataset.rateTicket}/feedback`, { rating, comment });
        toast(res.status === 'reopened' ? t('lowRatingReopened') : t('thankFeedback'));
        await load();
      }
    });
  }
  state.onEvent = (ev) => { if (['ticket:update', 'pm:update'].includes(ev)) guard(load)(); };
  await load();
};

// ===== SSR: camera wall + exchange =====
const CAMERA_WALL_REQUIRED_FIELDS = ['camera_name', 'stream_type', 'stream_url'];
function cameraWallSetupComplete(recordTypes) {
  const cameraType = (recordTypes || []).find((recordType) => recordType.code === 'camera');
  return Boolean(cameraType && CAMERA_WALL_REQUIRED_FIELDS.every((key) =>
    (cameraType.fields || []).some((field) => field.key === key)));
}

async function setupCameraWall() {
  if (state.user.role !== 'owner') throw new Error('Only the owner can set up Camera Wall');
  const department = dept();
  if (!department?.modules?.camera_wall) throw new Error('Camera Wall is not enabled for this department');
  await loadConfig();
  const existingTypes = await api('GET', `/record-types?dept=${department.id}`);
  state.config.recordTypes = existingTypes;
  let cameraType = existingTypes.find((rt) => rt.code === 'camera');
  if (!cameraType) {
    const created = await api('POST', '/record-types', {
      department_id: department.id, code: 'camera', name: 'Camera', icon: '📹',
      title_field_key: 'camera_name',
    });
    await loadConfig();
    cameraType = state.config.recordTypes.find((rt) => rt.id === Number(created.id) || rt.code === 'camera');
  }
  if (!cameraType) throw new Error('Camera register could not be prepared');
  const desiredFields = [
    { key: 'camera_name', label: 'Camera Name', type: 'text', required: true, placeholder: 'e.g. Main Gate', help_text: 'Enter a recognizable name for this camera.' },
    { key: 'location', label: 'Location', type: 'text', required: false, placeholder: 'e.g. Gate 1', help_text: 'Where is this camera located?' },
    { key: 'stream_type', label: 'Stream Type', type: 'select', required: true, options: ['snapshot', 'mjpeg', 'hls', 'rtsp'], placeholder: 'Choose stream type', help_text: 'snapshot, mjpeg and hls play in the browser; rtsp needs a gateway.' },
    { key: 'stream_url', label: 'Stream URL', type: 'url', required: false, placeholder: 'e.g. http://192.168.1.50/snapshot.jpg', help_text: 'Use an MJPEG/HLS/snapshot URL, or an RTSP URL for gateway setup.' },
    { key: 'status', label: 'Status', type: 'select', required: false, options: ['Online', 'Offline', 'Maintenance'] },
    { key: 'recording', label: 'Recording', type: 'checkbox', required: false },
    { key: 'last_checked', label: 'Last Checked', type: 'datetime', required: false },
  ];
  const allFields = await api('GET', `/fields?dept=${department.id}&scope=record&record_type=${cameraType.id}&include_archived=1`);
  for (const field of desiredFields) {
    if (allFields.some((existing) => existing.key === field.key && !existing.archived)) continue;
    const archivedField = allFields.find((existing) => existing.key === field.key && existing.archived);
    if (archivedField) {
      await api('POST', `/fields/${archivedField.id}/restore`);
      archivedField.archived = false;
      continue;
    }
    const created = await api('POST', '/fields', {
      department_id: department.id, scope: 'record', record_type_id: cameraType.id,
      key: field.key, label: field.label, type: field.type, required: field.required,
      options: field.options, placeholder: field.placeholder, help_text: field.help_text,
    });
    allFields.push({ id: Number(created.id), key: field.key, archived: false });
  }
  const refreshedTypes = await api('GET', `/record-types?dept=${department.id}`);
  state.config.recordTypes = refreshedTypes;
  toast('Camera Wall is ready');
}

views.wall = async (root) => {
  if (!dept()?.modules?.camera_wall) {
    root.innerHTML = `<div class="card">${t('moduleUnavailable')}</div>`;
    return;
  }
  const departmentId = state.deptId;
  root.innerHTML = `<div class="card" role="status">${t('cameraWallLoading')}</div>`;
  const freshTypes = await api('GET', `/record-types?dept=${departmentId}`);
  if (!root.isConnected || state.deptId !== departmentId) return;
  state.config = { ...state.config, recordTypes: freshTypes };
  const byCode = (code) => (state.config?.recordTypes || []).find((recordType) => recordType.code === code);
  const isSsr = dept()?.code === 'SSR';
  const tabs = [['wall', '📹 Camera Wall']];
  if (isSsr && dept()?.modules?.telephone_exchange) {
    tabs.push(['ami', '☎️ PBX Live Status'], ['extension', '☎️ Extensions'], ['call_log', '📞 Call Log'], ['cdr', '📊 CDR Import & Stats']);
  }
  tabs.push(['camera', '🗃 Camera Register']);
  if (isSsr) tabs.push(['ssr_issue', '🛠 Faults']);
  let tab = 'wall'; let cols = 3; let refresh = null; let drawGeneration = 0;
  root.innerHTML = `<div class="card" role="status">${t('cameraWallLoading')}</div>`;
  async function draw() {
    const currentDraw = ++drawGeneration;
    if (refresh) clearInterval(refresh);
    root.innerHTML = `${state.user.role === 'owner' && !cameraWallSetupComplete(state.config?.recordTypes) ? `<div class="card" style="margin-bottom:14px"><div class="row"><div class="grow"><h3 style="margin-top:0">${t('setupCameraWall')}</h3><p class="muted small">Create the Camera register and all required camera fields.</p></div><button class="btn" id="setup-camera-wall">${t('setupCameraWall')}</button></div></div>` : ''}
      <div class="row end" style="margin-bottom:10px"><a class="btn sec sm" href="#/admin/camera">${t('cameraSetup')}</a></div>
      <div class="tabs">${tabs.map(([k, l]) => `<button data-t="${k}" class="${k === tab ? 'active' : ''}">${l}</button>`).join('')}</div><div id="tab"></div>`;
    $('#setup-camera-wall', root)?.addEventListener('click', guard(async () => { await setupCameraWall(); await draw(); }));
    $$('[data-t]', root).forEach((b) => (b.onclick = () => { tab = b.dataset.t; draw(); }));
    const box = $('#tab', root);
    box.addEventListener('error', (event) => {
      const image = event.target;
      if (!(image instanceof HTMLImageElement)) return;
      const fallback = document.createElement('div');
      fallback.className = 'ph';
      fallback.textContent = image.dataset.snap ? 'Snapshot unavailable' : 'Stream unreachable';
      image.replaceWith(fallback);
    }, true);
    if (tab === 'cdr') {
      const [stats, logs] = await Promise.all([api('GET', '/ssr/exchange/stats'), api('GET', '/ssr/exchange/call-logs')]);
      box.innerHTML = `<div class="tiles"><div class="tile"><b>${stats.total_calls}</b><span>Calls today (${stats.date})</span></div>
        <div class="tile"><b>${dur(stats.total_duration_seconds)}</b><span>Total duration</span></div>
        <div class="tile"><b>${stats.by_direction.incoming || 0} / ${stats.by_direction.outgoing || 0}</b><span>In / Out</span></div></div>
        ${state.user.role !== 'auditor' ? `<div class="card" style="margin-bottom:14px"><h3>Import PBX CDR CSV</h3><form id="cdr-form"><textarea name="csv" rows="4" placeholder="call_at,from_ext,to_ext,direction,duration_seconds,note,external_ref&#10;2026-12-06T09:00:00Z,101,110,internal,95,Gate check,cdr-001" required></textarea><div class="row end" style="margin-top:8px"><button class="btn green sm">Import CSV</button></div></form></div>` : ''}
        <div class="tablewrap"><table><tr><th>Time</th><th>From</th><th>To</th><th>Direction</th><th>Duration</th><th>Note</th></tr>
        ${(logs.rows || []).map((l) => `<tr><td class="small">${dt(l.call_at)}</td><td><b>${esc(l.from_ext)}</b></td><td><b>${esc(l.to_ext)}</b></td><td>${esc(l.direction)}</td><td>${dur(l.duration_seconds)}</td><td class="small muted">${esc(l.note || '')}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No imported CDR call logs yet.</td></tr>'}</table></div>`;
      $('#cdr-form', box)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); const csv = new FormData(e.currentTarget).get('csv'); const r = await api('POST', '/ssr/exchange/cdr-import', { csv }); toast(`Imported ${r.imported}, skipped ${r.skipped}`); await draw(); }));
      return;
    }
    if (tab === 'ami') {
      let liveStatus;
      try { liveStatus = await api('GET', '/ssr/exchange/live-status'); }
      catch (error) {
        liveStatus = { available: false, status: 'unavailable', error: error.message || 'Asterisk AMI is unavailable', channels: [] };
      }
      box.innerHTML = `<div class="card"><h3>Asterisk / FreePBX live channels</h3>
        <p class="muted">${esc(liveStatus.error || (liveStatus.available ? 'AMI connection available.' : 'Asterisk AMI is unavailable.'))}</p>
        <p><span class="pill ${liveStatus.available ? 'Online' : 'Offline'}">${esc(liveStatus.status)}</span> ${liveStatus.available ? `${liveStatus.channels.length} active channel(s)` : ''}</p>
        ${liveStatus.available && liveStatus.channels.length ? `<div class="tablewrap"><table><tr><th>Channel</th><th>Caller</th><th>Connected line</th><th>Duration</th><th>State</th></tr>${liveStatus.channels.map((channel) => `<tr><td>${esc(channel.channel)}</td><td>${esc(channel.caller)}</td><td>${esc(channel.connectedLine)}</td><td>${esc(channel.duration)}</td><td>${esc(channel.state)}</td></tr>`).join('')}</table></div>` : ''}
      </div>`;
      return;
    }
    if (tab !== 'wall') { const rt = byCode(tab); return rt ? renderRegister(box, rt, { noTitle: true }) : (box.innerHTML = '<div class="card">Register missing.</div>'); }
    const cameraType = byCode('camera');
    if (!cameraType) {
      box.innerHTML = '<div class="card">Camera register is not configured for this department. Add a Camera register in Setup to use Camera Wall.</div>';
      return;
    }
    box.innerHTML = `<div class="card" role="status">${t('cameraWallLoading')}</div>`;
    const camsRaw = await api('GET', `/records?record_type=${cameraType.id}&page_size=100`);
    if (currentDraw !== drawGeneration || !root.isConnected || state.deptId !== departmentId) return;
    const cams = (camsRaw.rows || []).filter((c) => c.data.camera_name);
    const online = cams.filter((c) => c.data.status === 'Online').length;
    box.innerHTML = `    <div class="row" style="margin-bottom:10px"><span class="pill Online">${online} online</span><span class="pill Offline">${cams.length - online} not online</span>${isSsr && state.user.role !== 'auditor' ? '<button class="btn sec sm" id="run-cam-health">🩺 Run health check</button>' : ''}<span class="grow"></span>
      <label style="margin:0">Columns</label><select id="cols" class="inline">${[1, 2, 3, 4].map((n) => `<option ${n === cols ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
      <div class="wall" style="grid-template-columns:repeat(${cols},minmax(0,1fr))">${cams.map((c) => tile(c.data)).join('') || `<div class="card"><b>${t('noCameras')}</b><p class="muted small">Add camera name, stream details and status to see it here.</p><button class="btn sm" id="add-camera">${t('addFirstCamera')}</button></div>`}</div>
      <div class="muted small" style="margin-top:10px">Snapshot cameras refresh every 5 seconds. Browsers cannot play RTSP directly: run a gateway (for example go2rtc or MediaMTX) and register its HLS / MJPEG / snapshot URL instead.</div>
      ${dept()?.code === 'SSR' ? `<div class="row" style="margin-top:10px"><span id="camera-health-status" class="pill idle">${t('cameraHealthPending')}</span></div><div id="camera-health"></div>` : ''}`;
    $('#cols', box).onchange = (e) => { cols = Number(e.target.value); draw(); };
    if (dept()?.code === 'SSR') {
      const renderHealth = (rows) => rows.length
        ? `<h3>Recent health checks</h3><div class="tablewrap"><table><tr><th>Camera</th><th>Status</th><th>HTTP / Latency</th><th>Note</th><th>Checked</th></tr>${rows.slice(0, 15).map((h) => `<tr><td>${esc(h.camera_name)}</td><td><span class="pill ${h.status === 'online' ? 'Online' : 'Offline'}">${esc(h.status)}</span></td><td class="small">${h.http_status || '-'} / ${h.latency_ms ?? '-'}ms</td><td class="small muted">${esc(h.error_note || '')}${h.fault_task_id ? ` (Task #${h.fault_task_id})` : ''}</td><td class="small muted">${dt(h.checked_at)}</td></tr>`).join('')}</table></div>`
        : '';
      api('GET', '/ssr/cameras/health').then((health) => {
        if (currentDraw !== drawGeneration || !root.isConnected || state.deptId !== departmentId) return;
        const status = $('#camera-health-status', box);
        status.className = 'pill Online';
        status.textContent = t('cameraHealthReady');
        $('#camera-health', box).innerHTML = renderHealth(health.rows || []);
      }).catch((error) => {
        if (currentDraw !== drawGeneration || !root.isConnected || state.deptId !== departmentId) return;
        const status = $('#camera-health-status', box);
        status.className = 'pill Offline';
        status.textContent = `${t('cameraHealthUnavailable')}: ${error.message || ''}`;
      });
    }
    $('#add-camera', box)?.addEventListener('click', () => {
      if (!cameraType) return;
      tab = 'camera';
      draw();
    });
    $('#run-cam-health', box)?.addEventListener('click', guard(async () => { const r = await api('POST', '/ssr/cameras/health-check'); toast(`Health check: ${r.online} online, ${r.offline} offline`); await draw(); }));
    refresh = setInterval(() => $$('img[data-snap]', box).forEach((img) => { img.src = img.dataset.snap + (img.dataset.snap.includes('?') ? '&' : '?') + '_=' + Date.now(); }), 5000);
  }
  function tile(c) {
    const url = c.stream_url || '';
    let inner;
    if (c.status === 'Offline' || c.status === 'Maintenance') inner = `<div class="ph">${c.status === 'Offline' ? '⚫ Camera offline' : '🛠 Under maintenance'}</div>`;
    else if (!url) inner = '<div class="ph">No stream URL set</div>';
    else if (c.stream_type === 'rtsp') inner = `<div class="ph">RTSP stream.<br>Needs a gateway to show in the browser.<br><code>${esc(url)}</code></div>`;
    else if (c.stream_type === 'hls') inner = `<video src="${esc(url)}" autoplay muted playsinline controls></video>`;
    else if (c.stream_type === 'mjpeg') inner = `<img src="${esc(url)}" alt="${esc(c.camera_name)}">`;
    else inner = `<img data-snap="${esc(url)}" src="${esc(url)}" alt="${esc(c.camera_name)}">`;
    return `<div class="cam">${inner}<div class="label"><span><b>${esc(c.camera_name)}</b> <span class="muted">${esc(c.location || '')}</span></span><span class="pill ${esc(c.status || '')}">${esc(c.status || '')}</span></div></div>`;
  }
  state.cleanup = () => refresh && clearInterval(refresh);
  state.onEvent = (ev) => { if (['ssr:health', 'ssr:calls'].includes(ev)) guard(draw)(); };
  await draw();
};

// ===== Supply Store & Indents =====
views.supply = async (root) => {
  const isSupStaff = Boolean(dept()?.modules?.supply) && state.user.department_id === state.deptId;
  const isSupView = Boolean(dept()?.modules?.supply);
  const canManageSup = isMgr() && (state.user.role === 'owner' || (dept()?.modules?.supply && state.user.department_id === state.deptId));
  const canIssue = state.user.role !== 'auditor' && (isSupStaff || state.user.role === 'owner');
  let tab = isSupView ? 'items' : 'indents';
  const tabs = isSupView
    ? [['items', 'tabsItemsAlerts'], ['indents', 'tabsIndents'], ['ledger', 'tabsGrnLedger'], ['stocktake', 'tabsStockTake']]
    : [['indents', 'tabRequestMyIndents']];

  async function load() {
    const [itemsRes, indentsRes, alertsRes, ledgerRes, stRes] = await Promise.all([
      api('GET', '/supply/items'),
      api('GET', '/supply/indents'),
      isSupView ? api('GET', '/supply/alerts').catch(() => ({ rows: [] })) : Promise.resolve({ rows: [] }),
      isSupView && tab === 'ledger' ? api('GET', '/supply/ledger').catch(() => ({ rows: [] })) : Promise.resolve({ rows: [] }),
      isSupView && tab === 'stocktake' ? api('GET', '/supply/stock-take').catch(() => ({ rows: [] })) : Promise.resolve({ rows: [] }),
    ]);
    const items = itemsRes.rows || [];
    const indents = indentsRes.rows || [];
    const alerts = alertsRes.rows || [];
    let bodyHtml = '';

    if (tab === 'items') {
      bodyHtml = `${alerts.length ? `<div class="alert" style="margin-bottom:12px">⚠ ${t('lowStockAlert')} ${alerts.map((a) => `${esc(a.name)} (${a.current_qty}/${a.min_qty} ${esc(a.unit)})`).join(', ')}</div>` : ''}
        ${canManageSup ? `<div class="card" style="margin-bottom:14px"><h3>${t('addStoreItem')}</h3><form id="sup-item-form" class="form-grid">
          <label>${t('itemCode')} *<input name="item_code" required maxlength="40" placeholder="e.g. EL-101"></label>
          <label>${t('itemName')} *<input name="name" required maxlength="120" placeholder="e.g. LED Bulb 12W"></label>
          <label>${t('category')}<input name="category" maxlength="80"></label>
          <label>${t('unit')}<input name="unit" value="Piece" maxlength="30"></label>
          <label>${t('minimumStock')}<input name="min_qty" type="number" step="any" min="0" value="5"></label>
          <label>${t('openingStock')}<input name="opening_qty" type="number" step="any" min="0" value="0"></label>
          <label class="full">${t('rackLocation')}<input name="location" maxlength="100"></label>
          <button class="btn green">${t('addItem')}</button></form></div>` : ''}
        <div class="tablewrap"><table><tr><th>${t('code')}</th><th>${t('nameHeader')}</th><th>${t('unit')}</th><th>${t('inStock')}</th><th>${t('min')}</th><th>${t('location')}</th></tr>
        ${items.map((i) => `<tr class="${Number(i.current_qty) <= Number(i.min_qty) ? 'low' : ''}"><td><b>${esc(i.item_code)}</b></td><td>${esc(i.name)}${i.category ? ` <span class="muted small">(${esc(i.category)})</span>` : ''}</td><td>${esc(i.unit)}</td><td><b>${i.current_qty}</b></td><td>${i.min_qty}</td><td class="small muted">${esc(i.location || '')}</td></tr>`).join('') || `<tr><td colspan="6" class="muted">${t('noStoreItems')}</td></tr>`}</table></div>`;
    } else if (tab === 'indents') {
      bodyHtml = `${state.user.role !== 'auditor' ? `<div class="card" style="margin-bottom:14px"><h3>${t('requestStoreIndent')}</h3><form id="indent-form" class="form-grid">
        <label>${t('itemName')} *<select name="item_id" required>${items.map((i) => `<option value="${i.id}">${esc(i.item_code)} · ${esc(i.name)} (${i.current_qty} ${esc(i.unit)})</option>`).join('')}</select></label>
        <label>${t('quantity')} *<input name="qty_requested" type="number" step="any" min="0.01" required></label>
        <label class="full">${t('purpose')} *<input name="purpose" required maxlength="500" placeholder="${t('purposePlaceholder')}"></label>
        <button class="btn green">${t('submitIndent')}</button></form></div>` : ''}
        <div class="grid cols">${indents.map((ind) => `<div class="card"><div class="row"><b class="grow">#${ind.id} ${esc(ind.item_name)} (${ind.qty_requested} ${esc(ind.unit)})</b><span class="pill ${ind.status === 'issued' ? 'done' : ind.status === 'approved' ? 'working' : ind.status === 'rejected' ? 'blocked' : 'paused'}">${esc(supplyStatusLabel(ind.status))}</span></div>
          <div class="small">${esc(ind.requesting_dept_name)} · ${t('requestedBy')} ${esc(ind.requested_by_name)}</div>
          <div class="small muted">${esc(ind.purpose)}</div>
          ${ind.decision_note ? `<div class="small muted">${t('note')}: ${esc(ind.decision_note)}</div>` : ''}
          ${ind.status === 'issued' ? `<div class="small muted">${t('issued')}: ${ind.qty_issued} ${esc(ind.unit)} ${t('by')} ${esc(ind.issued_by_name || '')}</div>` : ''}
          <div class="row end" style="margin-top:8px">
            ${canManageSup && ind.status === 'requested' ? `<button class="btn green sm" data-ind-dec="approved" data-ind-id="${ind.id}">${t('approve')}</button><button class="btn amber sm" data-ind-dec="rejected" data-ind-id="${ind.id}">${t('reject')}</button>` : ''}
            ${canIssue && ind.status === 'approved' ? `<button class="btn green sm" data-ind-issue="${ind.id}">${t('issueStock')}</button>` : ''}
          </div></div>`).join('') || `<div class="card muted">${t('noIndents')}</div>`}</div>`;
    } else if (tab === 'ledger') {
      bodyHtml = `${canIssue ? `<div class="card" style="margin-bottom:14px"><h3>${t('recordGrn')}</h3><form id="grn-form" class="form-grid">
        <label>${t('itemName')} *<select name="item_id" required>${items.map((i) => `<option value="${i.id}">${esc(i.item_code)} · ${esc(i.name)}</option>`).join('')}</select></label>
        <label>${t('quantityReceived')} *<input name="qty" type="number" step="any" min="0.01" required></label>
        <label>${t('grnRefNo')} *<input name="ref_no" required maxlength="80" placeholder="e.g. GRN-2026-01"></label>
        <label>${t('vendor')}<input name="vendor_name" maxlength="120"></label>
        <label class="full">${t('note')}<input name="note" maxlength="500"></label>
        <button class="btn green">${t('postGrn')}</button></form></div>` : ''}
        <div class="tablewrap"><table><tr><th>${t('time')}</th><th>${t('itemName')}</th><th>${t('movementType')}</th><th>${t('delta')}</th><th>${t('balance')}</th><th>${t('refNote')}</th></tr>
        ${(ledgerRes.rows || []).map((l) => `<tr><td class="small">${dt(l.created_at)}</td><td>${esc(l.item_code)} · ${esc(l.item_name)}</td><td><span class="pill normal">${esc(l.movement_type)}</span></td><td><b>${l.qty_delta > 0 ? '+' + l.qty_delta : l.qty_delta}</b></td><td><b>${l.balance_after}</b></td><td class="small muted">${esc(l.ref_no || '')} ${esc(l.vendor_name || '')} ${esc(l.note || '')}</td></tr>`).join('') || `<tr><td colspan="6" class="muted">${t('noStockMovements')}</td></tr>`}</table></div>`;
    } else {
      bodyHtml = `${canIssue ? `<div class="card" style="margin-bottom:14px"><h3>${t('submitPhysicalCount')}</h3><form id="st-form" class="form-grid">
        <label>${t('itemName')} *<select name="item_id" required>${items.map((i) => `<option value="${i.id}">${esc(i.item_code)} · ${esc(i.name)} (${t('system')}: ${i.current_qty})</option>`).join('')}</select></label>
        <label>${t('physicalQuantity')} *<input name="physical_qty" type="number" step="any" min="0" required></label>
        <label class="full">${t('note')}<input name="note" maxlength="500"></label>
        <button class="btn green">${t('recordCount')}</button></form></div>` : ''}
        <div class="grid cols">${(stRes.rows || []).map((st) => `<div class="card"><div class="row"><b class="grow">${esc(st.item_code)} · ${esc(st.item_name)}</b><span class="pill ${st.status === 'approved' ? 'done' : st.status === 'rejected' ? 'blocked' : 'paused'}">${esc(supplyStatusLabel(st.status))}</span></div>
          <div class="small">${t('system')}: ${st.system_qty} · ${t('physical')}: ${st.physical_qty} · ${t('variance')}: <b>${st.variance > 0 ? '+' + st.variance : st.variance}</b></div>
          <div class="small muted">${t('countedBy')} ${esc(st.counted_by_name)} · ${dt(st.counted_at)}</div>
          ${canManageSup && st.status === 'pending' ? `<div class="row end" style="margin-top:8px"><button class="btn green sm" data-st-dec="approved" data-st-id="${st.id}">${t('approveAdjustment')}</button><button class="btn amber sm" data-st-dec="rejected" data-st-id="${st.id}">${t('reject')}</button></div>` : ''}</div>`).join('') || `<div class="card muted">${t('noStockTakeCounts')}</div>`}</div>`;
    }

    root.innerHTML = `<div class="row" style="margin-bottom:12px"><h2 class="grow" style="margin:0">${t('supply')}</h2></div>
      <div class="tabs">${tabs.map(([k, labelKey]) => `<button data-sup-tab="${k}" class="${k === tab ? 'active' : ''}">${t(labelKey)}</button>`).join('')}</div>${bodyHtml}`;
    $$('[data-sup-tab]', root).forEach((b) => (b.onclick = guard(() => { tab = b.dataset.supTab; return load(); })));
    $('#sup-item-form', root)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); await api('POST', '/supply/items', Object.fromEntries(new FormData(e.currentTarget))); toast(t('storeItemAdded')); await load(); }));
    $('#indent-form', root)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); await api('POST', '/supply/indents', Object.fromEntries(new FormData(e.currentTarget))); toast(t('indentSubmitted')); await load(); }));
    $('#grn-form', root)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); await api('POST', '/supply/grn', Object.fromEntries(new FormData(e.currentTarget))); toast(t('grnPosted')); await load(); }));
    $('#st-form', root)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); await api('POST', '/supply/stock-take', Object.fromEntries(new FormData(e.currentTarget))); toast(t('stockCountRecorded')); await load(); }));
    root.onclick = guard(async (ev) => {
      const dec = ev.target.closest('[data-ind-dec]');
      if (dec) {
        const note = dec.dataset.indDec === 'rejected' ? prompt(t('rejectIndentPrompt')) : (prompt(t('optionalNote')) || '');
        if (dec.dataset.indDec === 'rejected' && !note?.trim()) return;
        await api('POST', `/supply/indents/${dec.dataset.indId}/decide`, { decision: dec.dataset.indDec, note: (note || '').trim() });
        toast(t('indentUpdated')); await load(); return;
      }
      const iss = ev.target.closest('[data-ind-issue]');
      if (iss) { await api('POST', `/supply/indents/${iss.dataset.indIssue}/issue`, {}); toast(t('stockIssued')); await load(); return; }
      const stDec = ev.target.closest('[data-st-dec]');
      if (stDec) { await api('POST', `/supply/stock-take/${stDec.dataset.stId}/decide`, { decision: stDec.dataset.stDec }); toast(t('stockTakeUpdated')); await load(); }
    });
  }
  state.onEvent = (ev) => { if (ev === 'supply:update') guard(load)(); };
  await load();
};

// ===== Vehicular & GPS Fleet =====
views.fleet = async (root) => {
  if (!dept()?.modules?.fleet_gps) { root.innerHTML = `<div class="card">${t('moduleUnavailable')}</div>`; return; }
  const canManage = isMgr() && (state.user.role === 'owner' || state.user.department_id === state.deptId);
  const canLog = state.user.role !== 'auditor' && (state.user.department_id === state.deptId || state.user.role === 'owner');
  let tab = 'map'; let selectedVehicleId = null;
  const tabs = [['map', '🗺 Live Map & Trail'], ['trips', '🛣 Trips & Fuel'], ['maint', '🔧 Maintenance & Alerts'], ['fences', '⭕ Geofences']];

  function renderSvgMap(vehicles, fences, trail) {
    const pts = [];
    for (const v of vehicles) if (v.latest_position) pts.push({ lat: v.latest_position.lat, lng: v.latest_position.lng, label: v.reg_no, type: 'veh' });
    for (const f of fences) pts.push({ lat: f.center_lat, lng: f.center_lng, label: f.name, type: 'fence' });
    for (const p of trail) pts.push({ lat: p.lat, lng: p.lng, type: 'trail' });
    if (!pts.length) return '<div class="card muted" style="margin-bottom:12px">No GPS pings recorded yet. Send a GPS ping or sync Traccar to display positions.</div>';
    let minLat = Math.min(...pts.map((p) => p.lat)); let maxLat = Math.max(...pts.map((p) => p.lat));
    let minLng = Math.min(...pts.map((p) => p.lng)); let maxLng = Math.max(...pts.map((p) => p.lng));
    const padLat = Math.max(0.01, (maxLat - minLat) * 0.2); const padLng = Math.max(0.01, (maxLng - minLng) * 0.2);
    minLat -= padLat; maxLat += padLat; minLng -= padLng; maxLng += padLng;
    const x = (lng) => ((lng - minLng) / (maxLng - minLng)) * 560 + 20;
    const y = (lat) => 220 - ((lat - minLat) / (maxLat - minLat)) * 200;
    const trailLine = trail.length > 1 ? `<polyline fill="none" stroke="#2E75B6" stroke-width="2.5" points="${trail.map((p) => `${x(p.lng).toFixed(1)},${y(p.lat).toFixed(1)}`).join(' ')}"/>` : '';
    const fenceEls = fences.map((f) => `<circle cx="${x(f.center_lng).toFixed(1)}" cy="${y(f.center_lat).toFixed(1)}" r="22" fill="#e0a10022" stroke="#e0a100" stroke-dasharray="4 3"/><text x="${x(f.center_lng).toFixed(1)}" y="${(y(f.center_lat) - 25).toFixed(1)}" font-size="11" fill="#8d5b00" text-anchor="middle">${esc(f.name)}</text>`).join('');
    const vehEls = vehicles.filter((v) => v.latest_position).map((v) => {
      const px = x(v.latest_position.lng).toFixed(1); const py = y(v.latest_position.lat).toFixed(1);
      return `<circle cx="${px}" cy="${py}" r="6" fill="#1e9e5a" stroke="#fff" stroke-width="2"/><text x="${px}" y="${(Number(py) - 10).toFixed(1)}" font-size="12" font-weight="700" fill="#1F3A5F" text-anchor="middle">${esc(v.reg_no)}</text>`;
    }).join('');
    return `<svg class="fleet-map" viewBox="0 0 600 240" style="margin-bottom:12px">${fenceEls}${trailLine}${vehEls}</svg>`;
  }

  async function load() {
    const [vehRes, alertsRes, fencesRes, tripsRes, maintRes] = await Promise.all([
      api('GET', '/vehicles'),
      api('GET', '/vehicles/alerts'),
      api('GET', '/vehicles/geofences'),
      tab === 'trips' ? api('GET', '/vehicles/trips') : Promise.resolve({ rows: [] }),
      tab === 'maint' ? api('GET', '/vehicles/maintenance') : Promise.resolve({ rows: [] }),
    ]);
    const vehicles = vehRes.rows || [];
    const alerts = alertsRes.alerts || [];
    const fences = fencesRes.rows || [];
    if (!selectedVehicleId && vehicles[0]) selectedVehicleId = vehicles[0].id;
    const trail = selectedVehicleId && tab === 'map' ? (await api('GET', `/vehicles/${selectedVehicleId}/trail`).catch(() => ({ points: [] }))).points : [];
    const drivers = state.users.filter((u) => u.role !== 'auditor');
    let bodyHtml = '';

    if (tab === 'map') {
      bodyHtml = `${alerts.length ? `<div class="alert" style="margin-bottom:12px">⚠ ${alerts.length} vehicle alert(s): ${alerts.map((a) => a.kind === 'service' ? `${esc(a.reg_no)} service due (${a.current_km}/${a.next_service_km} km)` : `${esc(a.reg_no)} ${esc(a.doc)} ${esc(a.severity)} (${esc(a.date)})`).join(' · ')}</div>` : ''}
        <div class="muted small" data-testid="traccar-sync-status">Traccar: ${vehRes.traccar_configured ? 'configured' : 'not configured (set TRACCAR_URL and optional TRACCAR_TOKEN in the server environment)'} · Scheduled worker: ${vehRes.traccar_worker_enabled ? 'enabled; separate worker process required' : 'disabled'}</div>
        <div class="row" style="margin-bottom:10px">${canManage && vehRes.traccar_configured ? '<button class="btn sec sm" id="sync-traccar">📡 Sync Traccar</button>' : ''}
          ${vehicles.length ? `<label style="margin:0">Trail vehicle:</label><select id="trail-veh" class="inline">${vehicles.map((v) => `<option value="${v.id}" ${v.id === selectedVehicleId ? 'selected' : ''}>${esc(v.reg_no)}</option>`).join('')}</select>` : ''}</div>
        ${renderSvgMap(vehicles, fences, trail)}
        <div class="grid cols">${vehicles.map((v) => `<div class="card"><div class="row"><b class="grow">🚌 ${esc(v.reg_no)} (${esc(v.vehicle_type)})</b><span class="pill ${v.service_due ? 'blocked' : 'working'}">${v.current_km} km</span></div>
          <div class="small muted">${v.driver_name ? `Driver: ${esc(v.driver_name)} · ` : ''}Next service: ${v.next_service_km ?? '-'} km</div>
          ${v.latest_position ? `<div class="small">📍 ${v.latest_position.lat}, ${v.latest_position.lng} (${v.latest_position.speed_kph ?? 0} km/h · ${esc(v.latest_position.source)}) · <a target="_blank" rel="noopener" href="https://www.openstreetmap.org/?mlat=${v.latest_position.lat}&mlon=${v.latest_position.lng}#map=15/${v.latest_position.lat}/${v.latest_position.lng}">OpenStreetMap</a></div>` : '<div class="small muted">No GPS position yet</div>'}
          ${canLog ? `<div class="row end" style="margin-top:8px"><button class="btn sec sm" data-ping-gps="${v.id}">📍 Send Phone GPS</button></div>` : ''}</div>`).join('') || '<div class="card muted">No vehicles added yet. Add vehicles in Maintenance & Alerts tab.</div>'}</div>`;
    } else if (tab === 'trips') {
      bodyHtml = `${canLog && vehicles.length ? `<div class="card" style="margin-bottom:14px"><h3>Log trip &amp; fuel</h3><form id="trip-form" class="form-grid">
        <label>Vehicle *<select name="vehicle_id" required>${vehicles.map((v) => `<option value="${v.id}">${esc(v.reg_no)} (${v.current_km} km)</option>`).join('')}</select></label>
        <label>Route *<input name="route_name" required maxlength="120" placeholder="e.g. Campus Route 3"></label>
        <label>Start KM *<input name="start_km" type="number" step="any" min="0" required></label>
        <label>End KM *<input name="end_km" type="number" step="any" min="0" required></label>
        <label>Fuel (litres)<input name="fuel_litres" type="number" step="any" min="0"></label>
        <label>Fuel cost<input name="fuel_cost" type="number" step="any" min="0"></label>
        <button class="btn green">Save trip</button></form></div>` : ''}
        <div class="tablewrap"><table><tr><th>Vehicle</th><th>Route</th><th>Driver</th><th>Distance</th><th>Fuel</th><th>Time</th></tr>
        ${(tripsRes.rows || []).map((tr) => `<tr><td><b>${esc(tr.reg_no)}</b></td><td>${esc(tr.route_name)}</td><td>${esc(tr.driver_name || '')}</td><td>${Math.round((tr.end_km - tr.start_km) * 10) / 10} km (${tr.start_km}→${tr.end_km})</td><td>${tr.fuel_litres ? `${tr.fuel_litres} L` : '-'}</td><td class="small muted">${dt(tr.ended_at)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No trips logged yet.</td></tr>'}</table></div>`;
    } else if (tab === 'maint') {
      bodyHtml = `${canManage ? `<div class="card" style="margin-bottom:14px"><h3>Add vehicle</h3><form id="veh-form" class="form-grid">
        <label>Registration *<input name="reg_no" required maxlength="40" placeholder="e.g. LEA-1234"></label>
        <label>Type<select name="vehicle_type"><option>Bus</option><option>Coaster</option><option>Car</option><option>Truck</option></select></label>
        <label>Driver<select name="driver_id"><option value="">Unassigned</option>${drivers.map((u) => `<option value="${u.id}">${esc(u.full_name)}</option>`).join('')}</select></label>
        <label>Current KM<input name="current_km" type="number" step="any" min="0" value="0"></label>
        <label>Service interval KM<input name="service_interval_km" type="number" step="any" min="100" value="5000"></label>
        <label>Traccar device ID<input name="traccar_device_id" maxlength="80"></label>
        <label>Fitness expiry<input name="fitness_expiry" type="date"></label>
        <label>Insurance expiry<input name="insurance_expiry" type="date"></label>
        <label>Permit expiry<input name="permit_expiry" type="date"></label>
        <button class="btn green">Add vehicle</button></form></div>
        ${vehicles.length ? `<div class="card" style="margin-bottom:14px"><h3>Record service / maintenance</h3><form id="maint-form" class="form-grid">
          <label>Vehicle *<select name="vehicle_id" required>${vehicles.map((v) => `<option value="${v.id}">${esc(v.reg_no)}</option>`).join('')}</select></label>
          <label>Service type *<input name="service_type" required maxlength="100" placeholder="e.g. Oil & filter change"></label>
          <label>Odometer KM *<input name="odometer_km" type="number" step="any" min="0" required></label>
          <label>Cost<input name="cost" type="number" step="any" min="0"></label>
          <label class="full">Notes<input name="description" maxlength="1000"></label>
          <button class="btn green">Save maintenance</button></form></div>` : ''}` : ''}
        <div class="tablewrap"><table><tr><th>Vehicle</th><th>Service</th><th>Odometer</th><th>Cost</th><th>Date</th></tr>
        ${(maintRes.rows || []).map((m) => `<tr><td><b>${esc(m.reg_no)}</b></td><td>${esc(m.service_type)}</td><td>${m.odometer_km} km</td><td>${m.cost ?? '-'}</td><td class="small muted">${dt(m.serviced_at)}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No maintenance records yet.</td></tr>'}</table></div>`;
    } else {
      bodyHtml = `${canManage ? `<div class="card" style="margin-bottom:14px"><h3>Add geofence</h3><form id="fence-form" class="form-grid">
        <label>Zone name *<input name="name" required maxlength="100" placeholder="e.g. Main Campus"></label>
        <label>Radius (meters) *<input name="radius_m" type="number" min="10" max="100000" value="500" required></label>
        <label>Center Latitude *<input name="center_lat" type="number" step="any" required placeholder="31.5204"></label>
        <label>Center Longitude *<input name="center_lng" type="number" step="any" required placeholder="74.3587"></label>
        <button class="btn green">Create geofence</button></form></div>` : ''}
        <div class="grid cols">${fences.map((f) => `<div class="card"><b>⭕ ${esc(f.name)}</b><div class="small muted">${f.center_lat}, ${f.center_lng} · Radius: ${f.radius_m} m</div></div>`).join('') || '<div class="card muted">No geofences configured.</div>'}</div>`;
    }

    root.innerHTML = `<div class="row" style="margin-bottom:12px"><h2 class="grow" style="margin:0">${t('fleet')}</h2><a class="btn sec sm" href="#/admin/fleet">${t('fleetSetup')}</a></div>
      <div class="tabs">${tabs.map(([k, l]) => `<button data-fl-tab="${k}" class="${k === tab ? 'active' : ''}">${esc(l)}</button>`).join('')}</div>${bodyHtml}`;
    $$('[data-fl-tab]', root).forEach((b) => (b.onclick = guard(() => { tab = b.dataset.flTab; return load(); })));
    $('#trail-veh', root)?.addEventListener('change', guard((e) => { selectedVehicleId = Number(e.target.value); return load(); }));
    $('#sync-traccar', root)?.addEventListener('click', guard(async () => { const r = await api('POST', '/vehicles/traccar-sync'); toast(`Synced ${r.synced} vehicle(s) from Traccar`); await load(); }));
    $('#trip-form', root)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); const r = await api('POST', '/vehicles/trips', Object.fromEntries(new FormData(e.currentTarget))); toast(r.service_task_id ? 'Trip saved (Service task created!)' : 'Trip saved'); await load(); }));
    $('#veh-form', root)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); await api('POST', '/vehicles', Object.fromEntries(new FormData(e.currentTarget))); toast('Vehicle added'); await load(); }));
    $('#maint-form', root)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); await api('POST', '/vehicles/maintenance', Object.fromEntries(new FormData(e.currentTarget))); toast('Maintenance saved'); await load(); }));
    $('#fence-form', root)?.addEventListener('submit', guard(async (e) => { e.preventDefault(); await api('POST', '/vehicles/geofences', Object.fromEntries(new FormData(e.currentTarget))); toast('Geofence created'); await load(); }));
    root.onclick = guard(async (ev) => {
      const ping = ev.target.closest('[data-ping-gps]');
      if (ping) {
        const pos = await readPosition();
        const r = await api('POST', `/vehicles/${ping.dataset.pingGps}/position`, { lat: pos.lat, lng: pos.lng });
        toast(r.geofence_breaches?.length ? `Position saved (Outside geofence!)` : 'GPS position updated');
        await load();
      }
    });
  }
  state.onEvent = (ev) => { if (['vehicle:update', 'vehicle:geofence'].includes(ev)) guard(load)(); };
  await load();
};

views.clerical = async (root) => {
  const isClerical = Boolean(dept()?.modules?.clerical);
  const canManage = state.user.role === 'owner'
    || (['head', 'supervisor'].includes(state.user.role) && state.user.department_id === state.deptId && isClerical);
  const canCreate = state.user.role !== 'auditor' && isClerical;
  let tab = 'documents';
  let selectedId = null;
  let editingId = null;
  let editingTemplateId = null;

  const documentStatus = (status) => ({
    draft: t('docDraft'), review: t('docReview'), approved: t('docApproved'), returned: t('docReturned'), issued: t('docIssued'),
  }[status] || status);
  const dispatchStatus = (status) => ({
    registered: t('registered'), in_progress: t('inProgress'), replied: t('replied'), closed: t('closed'), filed: t('filed'),
  }[status] || status);

  let clericalFieldInputId = 0;
  function fieldInputs(fields, values = {}) {
    return fields.map((field) => {
      const value = values[field.key] === undefined || values[field.key] === null ? '' : values[field.key];
      const required = field.required ? 'required' : '';
      const id = `clerical_doc_field_${++clericalFieldInputId}`;
      let input;
      if (field.type === 'textarea') {
        input = `<textarea id="${id}" name="${esc(field.key)}" maxlength="${field.max_length}" ${required}>${esc(value)}</textarea>`;
      } else if (field.type === 'select') {
        input = `<select id="${id}" name="${esc(field.key)}" ${required}><option value="">—</option>${field.options.map((option) => `<option value="${esc(option)}" ${String(value) === option ? 'selected' : ''}>${esc(option)}</option>`).join('')}</select>`;
      } else {
        const type = field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text';
        input = `<input id="${id}" name="${esc(field.key)}" type="${type}" value="${esc(value)}" ${field.type === 'number' ? 'step="any"' : ''} ${field.type === 'text' ? `maxlength="${field.max_length}"` : ''} ${required}>`;
      }
      return `<div><label for="${id}">${esc(fieldLabel(field))}${field.required ? ' *' : ''}</label>${input}</div>`;
    }).join('');
  }

  async function downloadPdf(id) {
    const url = `/api/clerical/documents/${id}/pdf`;
    const request = () => fetch(url, { credentials: 'same-origin', headers: state.token ? { Authorization: `Bearer ${state.token}` } : {} });
    let response = await request();
    if (response.status === 401) {
      await refreshAccessToken();
      response = await request();
    }
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || 'Could not download PDF');
    }
    const blob = await response.blob();
    const link = document.createElement('a');
    const objectUrl = URL.createObjectURL(blob);
    link.href = objectUrl;
    link.download = `clerical-${id}.pdf`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }

  function printPreview(document) {
    const text = document.version.template_body.replace(/\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g, (_match, key) => {
      const value = document.version.data[key];
      return value === undefined || value === null ? '' : String(value);
    });
    const printWindow = window.open('', '_blank');
    if (!printWindow) throw new Error('Allow pop-ups to print this document');
    printWindow.document.open();
    printWindow.document.write(`<!doctype html><html lang="${esc(state.lang)}" dir="auto"><head><meta charset="utf-8"><title>${esc(document.title)}</title>
      <style>body{font-family:"Noto Nastaliq Urdu","Segoe UI",Tahoma,Arial,sans-serif;margin:24mm;color:#111}h1{font-size:20pt}p{font-size:11pt;color:#444}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:12pt/1.8 inherit}</style>
      </head><body><h1>${esc(document.title)}</h1><p>${esc(t('referenceNo'))}: ${esc(document.reference_no)}</p><pre>${esc(text)}</pre></body></html>`);
    printWindow.document.close();
    printWindow.focus();
    setTimeout(() => printWindow.print(), 250);
  }

  async function load() {
    const [templateResult, documentResult] = await Promise.all([
      api('GET', '/clerical/templates'),
      api('GET', '/clerical/documents'),
    ]);
    const templates = templateResult.rows || [];
    const documents = documentResult.rows || [];
    const dispatchResult = tab === 'dispatch' ? await api('GET', '/clerical/dispatch') : { rows: [] };
    const dispatchRows = dispatchResult.rows || [];
    const editingDocument = editingId ? await api('GET', `/clerical/documents/${editingId}`) : null;
    let selectedDocument = selectedId ? await api('GET', `/clerical/documents/${selectedId}`) : null;
    if (selectedDocument && selectedId === editingId) selectedDocument = editingDocument;
    const editingTemplate = editingTemplateId ? templates.find((item) => Number(item.id) === Number(editingTemplateId)) : null;

    root.innerHTML = `<div class="row clerical-heading"><h2 class="grow">${t('clerical')}</h2>
      <div class="tabs"><button class="${tab === 'documents' ? 'active' : ''}" data-clerical-tab="documents">${t('documents')}</button>
      <button class="${tab === 'dispatch' ? 'active' : ''}" data-clerical-tab="dispatch">${t('dispatch')}</button>
      ${canManage ? `<button class="${tab === 'templates' ? 'active' : ''}" data-clerical-tab="templates">${t('templates')}</button>` : ''}</div></div>`;

    if (tab === 'templates') {
      root.innerHTML += `<div class="card clerical-card"><h3>${editingTemplate ? t('edit') : t('newTemplate')}</h3>
        <form id="clerical-template-form" class="form-grid">
          <label>Code<input name="code" maxlength="40" required pattern="[A-Za-z0-9_-]{2,40}" value="${esc(editingTemplate?.code || '')}"></label>
          <label>Name<input name="name" maxlength="120" required value="${esc(editingTemplate?.name || '')}"></label>
          <label class="full">${t('description')}<input name="description" maxlength="500" value="${esc(editingTemplate?.description || '')}"></label>
          <label class="full">${t('fieldSchema')}<textarea name="fields" rows="5" required>${esc(JSON.stringify(editingTemplate?.fields || [
            { key: 'recipient', label: 'Recipient', type: 'text', required: true },
            { key: 'subject', label: 'Subject', type: 'text', required: true },
            { key: 'body', label: 'Body', type: 'textarea', required: true },
          ], null, 2))}</textarea><span class="small muted">JSON field list; keys become {{placeholders}}.</span></label>
          <label class="full">${t('templateBody')}<textarea name="body" rows="7" required placeholder="${esc(t('templateExample'))}">${esc(editingTemplate?.body || t('templateExample'))}</textarea></label>
          <div class="row full"><button class="btn green">${editingTemplate ? t('save') : t('create')}</button>${editingTemplate ? `<button class="btn sec" type="button" id="clerical-template-cancel">${t('cancel')}</button>` : ''}</div>
        </form></div>
        <div class="grid cols clerical-template-list">${templates.map((template) => `<div class="card"><b>${esc(template.name)}</b><div class="small muted">${esc(template.code)} · v${template.version}</div>
          <p>${esc(template.description || '')}</p><div class="small">${template.fields.map((field) => esc(fieldLabel(field))).join(' · ')}</div>
          <div class="row clerical-actions"><button class="btn sec sm" data-template-edit="${template.id}">${t('edit')}</button>${Number(template.active) ? `<button class="btn amber sm" data-template-archive="${template.id}">${t('archive')}</button>` : ''}</div></div>`).join('') || `<div class="card muted">${t('noTemplates')}</div>`}</div>`;
      $('#clerical-template-form', root).onsubmit = guard(async (event) => {
        event.preventDefault();
        const form = event.target;
        let fields;
        try { fields = JSON.parse(form.elements.fields.value); }
        catch { throw new Error('Fields JSON is not valid'); }
        const payload = {
          code: form.elements.code.value,
          name: form.elements.name.value,
          description: form.elements.description.value,
          fields,
          body: form.elements.body.value,
        };
        if (editingTemplate) await api('PUT', `/clerical/templates/${editingTemplate.id}`, payload);
        else await api('POST', '/clerical/templates', payload);
        editingTemplateId = null;
        toast(t('save'));
        await load();
      });
      $('#clerical-template-cancel', root)?.addEventListener('click', () => { editingTemplateId = null; load(); });
      $$('[data-template-edit]', root).forEach((button) => {
        button.onclick = () => { editingTemplateId = Number(button.dataset.templateEdit); load(); };
      });
      $$('[data-template-archive]', root).forEach((button) => {
        button.onclick = guard(async () => {
          await api('POST', `/clerical/templates/${button.dataset.templateArchive}/archive`, {});
          await load();
        });
      });
    } else if (tab === 'dispatch') {
      const clericalUsers = (state.users || []).filter((user) => Number(user.department_id) === Number(state.deptId) && user.role !== 'auditor');
      root.innerHTML += `${canCreate ? `<div class="card clerical-card"><h3>${t('dispatch')}</h3><form id="clerical-dispatch-form" class="form-grid">
        <label>${t('direction')}<select name="direction"><option value="incoming">${t('directionIncoming')}</option><option value="outgoing">${t('directionOutgoing')}</option></select></label>
        <label>${t('referenceNo')}<input name="reference_no" maxlength="80" required></label>
        <label class="full">${t('subject')}<input name="subject" maxlength="200" required></label>
        <label>${t('sender')}<input name="sender" maxlength="160"></label><label>${t('recipient')}<input name="recipient" maxlength="160"></label>
        ${canManage ? `<label>${t('assignedTo')}<select name="assigned_to"><option value="">—</option>${clericalUsers.map((user) => `<option value="${user.id}">${esc(user.full_name)}</option>`).join('')}</select></label>` : ''}
        <label>${t('dueDate')}<input name="due_date" type="date"></label><button class="btn green">${t('create')}</button></form></div>` : ''}
        <div class="grid cols clerical-dispatch-list">${dispatchRows.map((entry) => `<article class="card clerical-entry">
          <div class="row"><b class="grow">${esc(entry.reference_no)} · ${esc(entry.subject)}</b><span class="pill ${esc(entry.status)}">${esc(dispatchStatus(entry.status))}</span></div>
          <div class="small muted">${esc(entry.direction === 'incoming' ? t('directionIncoming') : t('directionOutgoing'))} · ${esc(entry.sender || '—')} → ${esc(entry.recipient || '—')}</div>
          <div class="small muted">${t('assignedTo')}: ${esc(entry.assigned_name || '—')} · ${t('dueDate')}: ${esc(entry.due_date || '—')}</div>
          ${entry.document_id ? `<div class="small">${t('documents')}: #${entry.document_id} ${esc(entry.document_title || '')}</div>` : ''}
          ${canManage ? `<form class="row clerical-dispatch-update" data-dispatch-id="${entry.id}">
            <select name="status">${[['registered','registered'],['in_progress','inProgress'],['replied','replied'],['closed','closed'],['filed','filed']].map(([value,key]) => `<option value="${value}" ${entry.status === value ? 'selected' : ''}>${t(key)}</option>`).join('')}</select>
            <button class="btn sec sm">${t('save')}</button></form>` : ''}</article>`).join('') || `<div class="card muted">${t('noDispatch')}</div>`}</div>`;
      const dispatchForm = $('#clerical-dispatch-form', root);
      if (dispatchForm) dispatchForm.onsubmit = guard(async (event) => {
        event.preventDefault();
        const form = event.target;
        await api('POST', '/clerical/dispatch', {
          direction: form.elements.direction.value,
          reference_no: form.elements.reference_no.value,
          subject: form.elements.subject.value,
          sender: form.elements.sender.value,
          recipient: form.elements.recipient.value,
          assigned_to: form.elements.assigned_to?.value || null,
          due_date: form.elements.due_date.value || null,
        });
        toast(t('create'));
        await load();
      });
      $$('.clerical-dispatch-update', root).forEach((form) => {
        form.onsubmit = guard(async (event) => {
          event.preventDefault();
          await api('PUT', `/clerical/dispatch/${form.dataset.dispatchId}`, { status: form.elements.status.value });
          await load();
        });
      });
    } else {
      const editVersion = editingDocument && editingDocument.version;
      const selectedTemplateId = editingDocument ? editingDocument.template_id : (templates[0] && templates[0].id);
      const selectedTemplate = templates.find((template) => Number(template.id) === Number(selectedTemplateId));
      const editorFields = editVersion ? editVersion.fields : (selectedTemplate ? selectedTemplate.fields : []);
      const editorData = editVersion ? editVersion.data : {};
      const documentForm = canCreate && (editingDocument || templates.length) ? `<div class="card clerical-card"><h3>${editingDocument ? t('edit') : t('newDocument')}</h3>
        <form id="clerical-document-form" class="form-grid">
          ${editingDocument ? `<div class="full small muted">${esc(editingDocument.reference_no)}</div>` : `<div class="full"><label for="clerical-template-select">${t('templates')}</label><select name="template_id" id="clerical-template-select" required>${templates.map((template) => `<option value="${template.id}" ${Number(template.id) === Number(selectedTemplateId) ? 'selected' : ''}>${esc(template.name)}</option>`).join('')}</select></div>`}
          <div><label for="clerical-reference-no">${t('referenceNo')}</label><input id="clerical-reference-no" name="reference_no" maxlength="80" required value="${esc(editingDocument?.reference_no || '')}"></div>
          <div><label for="clerical-document-title">${t('subject')}</label><input id="clerical-document-title" name="title" maxlength="200" required value="${esc(editingDocument?.title || '')}"></div>
          <div id="clerical-document-fields" class="form-grid full">${fieldInputs(editorFields, editorData)}</div>
          <div class="row full"><button class="btn green">${t('save')}</button>${editingDocument ? `<button class="btn sec" type="button" id="clerical-cancel-edit">${t('cancel')}</button>` : ''}</div>
        </form></div>` : (!templates.length ? `<div class="card muted">${t('noTemplates')}</div>` : '');
      root.innerHTML += `${documentForm}<div class="grid cols clerical-document-list">
        ${documents.map((document) => `<article class="card clerical-entry"><div class="row"><b class="grow">${esc(document.reference_no)} · ${esc(document.title)}</b><span class="pill ${esc(document.status)}">${esc(documentStatus(document.status))}</span></div>
          <div class="small muted">#${document.id} · v${document.current_version}</div>
          <div class="row" style="margin-top:8px"><button class="btn sec sm" data-document-view="${document.id}">${t('view')}</button>
          ${canCreate && ['draft','returned'].includes(document.status) && (canManage || Number(document.created_by) === Number(state.user.id)) ? `<button class="btn sec sm" data-document-edit="${document.id}">${t('edit')}</button>` : ''}</div></article>`).join('') || `<div class="card muted">${t('noDocuments')}</div>`}</div>
        ${selectedDocument ? `<article class="card clerical-document-detail"><div class="row"><h3 class="grow">${esc(selectedDocument.title)}</h3><span class="pill ${esc(selectedDocument.status)}">${esc(documentStatus(selectedDocument.status))}</span></div>
          <div class="small muted">${esc(selectedDocument.reference_no)} · v${selectedDocument.version.version} · ${t('referenceNo')}: ${esc(selectedDocument.version.content_sha256.slice(0, 12))}</div>
          <pre class="clerical-preview">${esc(selectedDocument.version.template_body.replace(/\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g, (_match, key) => selectedDocument.version.data[key] ?? ''))}</pre>
          <div class="row clerical-actions">
            <button class="btn sec sm" id="clerical-print">${t('printPreview')}</button>
            ${selectedDocument.version.has_pdf ? `<button class="btn sec sm" id="clerical-download">${t('downloadPdf')}</button>` : ''}
            ${canCreate && ['draft','returned'].includes(selectedDocument.status) && (canManage || Number(selectedDocument.created_by) === Number(state.user.id)) && !selectedDocument.version.has_pdf ? `<form id="clerical-pdf-form" class="row"><input type="file" name="pdf" accept="application/pdf" required><button class="btn sec sm">${t('uploadPdf')}</button></form>` : ''}
            ${canCreate && ['draft','returned'].includes(selectedDocument.status) && (canManage || Number(selectedDocument.created_by) === Number(state.user.id)) ? `<button class="btn amber sm" id="clerical-submit" ${selectedDocument.version.has_pdf ? '' : 'disabled'}>${t('submitReview')}</button>` : ''}
            ${canManage && selectedDocument.status === 'review' ? `<button class="btn green sm" id="clerical-approve">${t('approve')}</button><button class="btn amber sm" id="clerical-return">${t('returnForChanges')}</button>` : ''}
            ${canManage && selectedDocument.status === 'approved' ? `<button class="btn green sm" id="clerical-issue">${t('issue')}</button>` : ''}
          </div>
          ${selectedDocument.events.length ? `<details><summary>${t('status')}</summary><ul class="clerical-events">${selectedDocument.events.map((event) => `<li>${esc(event.event_type)} · ${esc(event.actor_name)} · ${dt(event.created_at)}${event.note ? ` · ${esc(event.note)}` : ''}</li>`).join('')}</ul></details>` : ''}</article>` : ''}`;

      const templateSelect = $('#clerical-template-select', root);
      if (templateSelect) templateSelect.onchange = () => {
        const template = templates.find((item) => Number(item.id) === Number(templateSelect.value));
        $('#clerical-document-fields', root).innerHTML = fieldInputs(template ? template.fields : []);
      };
      const form = $('#clerical-document-form', root);
      if (form) form.onsubmit = guard(async (event) => {
        event.preventDefault();
        const selected = editingDocument
          ? { fields: editVersion.fields }
          : templates.find((item) => Number(item.id) === Number(form.elements.template_id.value));
        if (!selected) throw new Error('Choose an active template');
        const data = {};
        for (const field of selected.fields) data[field.key] = form.elements[field.key].value;
        const payload = { title: form.elements.title.value, reference_no: form.elements.reference_no.value, data };
        const result = editingDocument
          ? await api('PUT', `/clerical/documents/${editingDocument.id}`, payload)
          : await api('POST', '/clerical/documents', { ...payload, template_id: Number(form.elements.template_id.value) });
        selectedId = result.id;
        editingId = null;
        toast(t('save'));
        await load();
      });
      const cancelEdit = $('#clerical-cancel-edit', root);
      if (cancelEdit) cancelEdit.onclick = () => { editingId = null; load(); };
      $$('[data-document-view]', root).forEach((button) => {
        button.onclick = () => { selectedId = Number(button.dataset.documentView); editingId = null; load(); };
      });
      $$('[data-document-edit]', root).forEach((button) => {
        button.onclick = () => { selectedId = Number(button.dataset.documentEdit); editingId = Number(button.dataset.documentEdit); load(); };
      });
      const pdfForm = $('#clerical-pdf-form', root);
      if (pdfForm) pdfForm.onsubmit = guard(async (event) => {
        event.preventDefault();
        const file = pdfForm.elements.pdf.files[0];
        if (!file || file.size > 3 * 1024 * 1024) throw new Error('Choose a PDF no larger than 3 MB');
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(new Error('Could not read the selected PDF'));
          reader.readAsDataURL(file);
        });
        await api('POST', `/clerical/documents/${selectedDocument.id}/pdf`, { data_url: dataUrl });
        await load();
      });
      const printButton = $('#clerical-print', root);
      if (printButton) printButton.onclick = guard(() => printPreview(selectedDocument));
      const downloadButton = $('#clerical-download', root);
      if (downloadButton) downloadButton.onclick = guard(() => downloadPdf(selectedDocument.id));
      const submitButton = $('#clerical-submit', root);
      if (submitButton) submitButton.onclick = guard(async () => {
        await api('POST', `/clerical/documents/${selectedDocument.id}/submit`, {});
        await load();
      });
      const approveButton = $('#clerical-approve', root);
      if (approveButton) approveButton.onclick = guard(async () => {
        await api('POST', `/clerical/documents/${selectedDocument.id}/decision`, { decision: 'approved' });
        await load();
      });
      const returnButton = $('#clerical-return', root);
      if (returnButton) returnButton.onclick = guard(async () => {
        const note = window.prompt(t('reasonForReturn'));
        if (note === null) return;
        await api('POST', `/clerical/documents/${selectedDocument.id}/decision`, { decision: 'returned', note });
        await load();
      });
      const issueButton = $('#clerical-issue', root);
      if (issueButton) issueButton.onclick = guard(async () => {
        await api('POST', `/clerical/documents/${selectedDocument.id}/issue`, {});
        await load();
      });
    }

    $$('[data-clerical-tab]', root).forEach((button) => {
      button.onclick = () => { tab = button.dataset.clericalTab; load(); };
    });
    state.onEvent = (event) => {
      if (event === 'document:update' || event === 'dispatch:update') guard(load)();
    };
  }
  return load();
};

// ===== Accounts and payroll =====
views.accounts = async (root) => {
  if (!dept()?.modules?.accounts) {
    root.innerHTML = `<div class="card">${esc(t('moduleUnavailable'))}</div>`;
    return;
  }
  let tab = 'documents';
  let chart = [];
  let periods = [];
  let documents = [];
  let profiles = [];
  let runs = [];
  let selectedDocumentId = null;
  let selectedRunId = null;
  let selectedDocument = null;
  let selectedRun = null;
  let trialBalance = null;
  let absences = [];
  let month = localDate().slice(0, 7);
  let dateFrom = `${month}-01`;
  let dateTo = localDate();
  const canManage = state.user.role === 'owner'
    || (['head', 'supervisor'].includes(state.user.role) && Number(state.user.department_id) === Number(state.deptId));
  const canWrite = state.user.role !== 'auditor' && state.user.role !== 'itadmin';
  const money = (minor) => (Number(minor || 0) / 100).toFixed(2);
  const accountOptions = (items, type, optional = false) => `${optional ? `<option value="">—</option>` : ''}${items.filter((account) => Number(account.active) && (!type || account.account_type === type)).map((account) => `<option value="${account.id}">${esc(account.code)} · ${esc(account.name)}</option>`).join('')}`;
  const statusLabel = (status) => t(status) || status;

  async function load() {
    const [chartResult, periodResult, documentResult, profileResult, runResult, absenceResult] = await Promise.all([
      api('GET', '/accounts/chart'),
      api('GET', '/accounts/periods'),
      api('GET', '/accounts/documents'),
      api('GET', '/accounts/payroll/profiles'),
      api('GET', '/accounts/payroll/runs'),
      api('GET', `/accounts/payroll/absence-summary?month=${encodeURIComponent(month)}`),
    ]);
    chart = chartResult.rows;
    periods = periodResult.rows;
    documents = documentResult.rows;
    profiles = profileResult.rows;
    runs = runResult.rows;
    absences = absenceResult.rows;
    selectedDocument = selectedDocumentId ? await api('GET', `/accounts/documents/${selectedDocumentId}`) : null;
    selectedRun = selectedRunId ? await api('GET', `/accounts/payroll/runs/${selectedRunId}`) : null;
    draw();
  }

  function draw() {
    root.innerHTML = `<div class="row clerical-heading"><h2 class="grow">${t('accounts')}</h2>
      <div class="tabs">
        <button class="${tab === 'documents' ? 'active' : ''}" data-accounts-tab="documents">${t('accountingDocuments')}</button>
        <button class="${tab === 'chart' ? 'active' : ''}" data-accounts-tab="chart">${t('chart')}</button>
        <button class="${tab === 'trial' ? 'active' : ''}" data-accounts-tab="trial">${t('trialBalance')}</button>
        <button class="${tab === 'payroll' ? 'active' : ''}" data-accounts-tab="payroll">${t('payroll')}</button>
      </div></div>`;

    if (tab === 'chart') {
      root.innerHTML += `${canManage ? `<div class="card clerical-card"><h3>${t('chart')}</h3>
        <form id="account-chart-form" class="form-grid">
          <label>${t('accountCode')}<input name="code" maxlength="40" required pattern="[A-Za-z0-9][A-Za-z0-9._\\-]{1,39}"></label>
          <label>${t('accountName')}<input name="name" maxlength="120" required></label>
          <label>${t('accountType')}<select name="account_type">${['asset','liability','equity','income','expense'].map((type) => `<option value="${type}">${t(type)}</option>`).join('')}</select></label>
          <button class="btn green">${t('create')}</button>
        </form></div>` : ''}
        <div class="tablewrap"><table><thead><tr><th>${t('accountCode')}</th><th>${t('accountName')}</th><th>${t('accountType')}</th><th>${t('status')}</th><th></th></tr></thead>
        <tbody>${chart.map((account) => `<tr><td>${esc(account.code)}</td><td>${esc(account.name)}</td><td>${t(account.account_type)}</td><td>${Number(account.active) ? t('active') : t('archived')}</td>
          <td>${canManage && Number(account.active) ? `<button class="btn amber sm" data-account-archive="${account.id}">${t('archive')}</button>` : ''}</td></tr>`).join('') || `<tr><td colspan="5" class="muted">${t('noData')}</td></tr>`}</tbody></table></div>`;
      const chartForm = $('#account-chart-form', root);
      if (chartForm) chartForm.onsubmit = guard(async (event) => {
        event.preventDefault();
        await api('POST', '/accounts/chart', Object.fromEntries(new FormData(chartForm)));
        await load();
      });
      $$('[data-account-archive]', root).forEach((button) => {
        button.onclick = guard(async () => {
          const account = chart.find((entry) => Number(entry.id) === Number(button.dataset.accountArchive));
          await api('PUT', `/accounts/chart/${button.dataset.accountArchive}`, { name: account.name, active: false });
          await load();
        });
      });
    } else if (tab === 'documents') {
      root.innerHTML += `${canWrite ? `<div class="card clerical-card"><h3>${t('newAccountingDocument')}</h3>
        ${chart.some((account) => Number(account.active)) ? `<form id="account-document-form" class="form-grid">
          <label>${t('type')}<select name="doc_type">${['voucher','invoice','receipt','journal'].map((type) => `<option value="${type}">${t(type)}</option>`).join('')}</select></label>
          <label>${t('referenceNo')}<input name="reference_no" maxlength="80" required></label>
          <label>${t('documentDate')}<input name="document_date" type="date" value="${localDate()}" required></label>
          <label>${t('dueDate')}<input name="due_date" type="date"></label>
          <label>${t('counterparty')}<input name="counterparty" maxlength="160"></label>
          <label>${t('memo')}<input name="memo" maxlength="2000"></label>
          <div class="full"><h4>${t('accountingDocuments')}</h4><div id="account-document-lines">
            ${[1, 2].map((index) => `<div class="finance-line" data-finance-line>
              <select name="account_id" aria-label="${t('accountName')}">${accountOptions(chart, null)}</select>
              <input name="description" maxlength="240" placeholder="${t('memo')}">
              <input name="debit_amount" type="number" min="0" step="0.01" value="${index === 1 ? '0.00' : ''}" placeholder="${t('debit')}">
              <input name="credit_amount" type="number" min="0" step="0.01" value="${index === 2 ? '0.00' : ''}" placeholder="${t('credit')}">
            </div>`).join('')}</div>
            <button type="button" class="btn sec sm" id="account-add-line">${t('addLine')}</button>
          </div><button class="btn green">${t('create')}</button>
        </form>` : `<p class="muted">${t('noChartAccounts')}</p>`}</div>` : ''}
        <div class="grid cols clerical-document-list">${documents.map((document) => `<article class="card clerical-entry">
          <div class="row"><b class="grow">${esc(document.reference_no)} · ${t(document.doc_type)}</b><span class="pill ${esc(document.status)}">${esc(statusLabel(document.status))}</span></div>
          <div class="small muted">${esc(document.document_date)} · ${esc(document.creator_name || '')}</div>
          <div class="row clerical-actions"><button class="btn sec sm" data-account-document="${document.id}">${t('view')}</button></div></article>`).join('') || `<div class="card muted">${t('noAccountingDocuments')}</div>`}</div>
        ${selectedDocument ? `<article class="card clerical-document-detail">
          <div class="row"><h3 class="grow">${esc(selectedDocument.reference_no)} · ${t(selectedDocument.doc_type)}</h3><span class="pill ${esc(selectedDocument.status)}">${esc(statusLabel(selectedDocument.status))}</span></div>
          <div class="small muted">${esc(selectedDocument.document_date)} · ${esc(selectedDocument.counterparty || '—')} · ${esc(selectedDocument.memo || '')}</div>
          <div class="tablewrap"><table><thead><tr><th>${t('accountName')}</th><th>${t('memo')}</th><th>${t('debit')}</th><th>${t('credit')}</th></tr></thead><tbody>
            ${selectedDocument.lines.map((line) => `<tr><td>${esc(line.account_code)} · ${esc(line.account_name)}</td><td>${esc(line.description || '')}</td><td>${money(line.debit_minor)}</td><td>${money(line.credit_minor)}</td></tr>`).join('')}
            <tr><th colspan="2">${t('totalDebits')} / ${t('totalCredits')}</th><th>${money(selectedDocument.totals.debits)}</th><th>${money(selectedDocument.totals.credits)}</th></tr>
          </tbody></table></div>
          <div class="row clerical-actions">
            ${canWrite && ['draft','returned'].includes(selectedDocument.status) && (canManage || Number(selectedDocument.created_by) === Number(state.user.id)) ? `<button class="btn sec sm" id="account-submit">${t('submitReview')}</button>` : ''}
            ${canManage && selectedDocument.status === 'review' && Number(selectedDocument.created_by) !== Number(state.user.id) ? `<button class="btn green sm" id="account-approve">${t('approve')}</button><button class="btn amber sm" id="account-return">${t('returnForChanges')}</button>` : ''}
            ${canManage && selectedDocument.status === 'approved' ? `<button class="btn green sm" id="account-post">${t('post')}</button>` : ''}
            ${canManage && selectedDocument.status === 'posted' && !selectedDocument.reversal_of && !selectedDocument.reversed_by ? `<button class="btn amber sm" id="account-reverse">${t('reverse')}</button>` : ''}
          </div></article>` : ''}`;
      const documentForm = $('#account-document-form', root);
      if (documentForm) documentForm.onsubmit = guard(async (event) => {
        event.preventDefault();
        const form = event.target;
        const lines = $$('.finance-line', form).map((line) => ({
          account_id: line.querySelector('[name="account_id"]').value,
          description: line.querySelector('[name="description"]').value,
          debit_amount: line.querySelector('[name="debit_amount"]').value || '0',
          credit_amount: line.querySelector('[name="credit_amount"]').value || '0',
        }));
        const result = await api('POST', '/accounts/documents', {
          doc_type: form.elements.doc_type.value,
          reference_no: form.elements.reference_no.value,
          document_date: form.elements.document_date.value,
          due_date: form.elements.due_date.value || null,
          counterparty: form.elements.counterparty.value,
          memo: form.elements.memo.value,
          lines,
        });
        selectedDocumentId = result.id;
        await load();
      });
      $('#account-add-line', root)?.addEventListener('click', () => {
        const lines = $('#account-document-lines', root);
        const row = document.createElement('div');
        row.className = 'finance-line';
        row.dataset.financeLine = '';
        row.innerHTML = `<select name="account_id" aria-label="${t('accountName')}">${accountOptions(chart, null)}</select>
          <input name="description" maxlength="240" placeholder="${t('memo')}">
          <input name="debit_amount" type="number" min="0" step="0.01" placeholder="${t('debit')}">
          <input name="credit_amount" type="number" min="0" step="0.01" placeholder="${t('credit')}">`;
        lines.appendChild(row);
      });
      $$('[data-account-document]', root).forEach((button) => {
        button.onclick = guard(async () => { selectedDocumentId = Number(button.dataset.accountDocument); await load(); });
      });
      const documentAction = (id, action, payload = {}) => guard(async () => {
        const result = await api('POST', `/accounts/documents/${id}/${action}`, payload);
        if (action === 'reverse') selectedDocumentId = result.id;
        await load();
      });
      $('#account-submit', root)?.addEventListener('click', documentAction(selectedDocumentId, 'submit'));
      $('#account-approve', root)?.addEventListener('click', documentAction(selectedDocumentId, 'decision', { decision: 'approved' }));
      $('#account-return', root)?.addEventListener('click', guard(async () => {
        const note = window.prompt(t('reasonForReturn'));
        if (note === null) return;
        await api('POST', `/accounts/documents/${selectedDocumentId}/decision`, { decision: 'returned', note });
        await load();
      }));
      $('#account-post', root)?.addEventListener('click', documentAction(selectedDocumentId, 'post'));
      $('#account-reverse', root)?.addEventListener('click', guard(async () => {
        const reference_no = window.prompt(t('referenceNo'));
        if (reference_no === null || !reference_no.trim()) return;
        const result = await api('POST', `/accounts/documents/${selectedDocumentId}/reverse`, { reference_no: reference_no.trim(), document_date: localDate() });
        selectedDocumentId = result.id;
        await load();
      }));
    } else if (tab === 'trial') {
      root.innerHTML += `<div class="card clerical-card"><form id="trial-balance-form" class="row" style="flex-wrap:wrap">
        <label>${t('from')}<input name="from" type="date" value="${esc(dateFrom)}" required></label>
        <label>${t('to')}<input name="to" type="date" value="${esc(dateTo)}" required></label>
        <button class="btn green">${t('view')}</button></form>
        ${trialBalance ? `<div class="tablewrap"><table><thead><tr><th>${t('accountCode')}</th><th>${t('accountName')}</th><th>${t('debit')}</th><th>${t('credit')}</th></tr></thead><tbody>
          ${trialBalance.rows.map((row) => `<tr><td>${esc(row.code)}</td><td>${esc(row.name)}</td><td>${money(row.debit_minor)}</td><td>${money(row.credit_minor)}</td></tr>`).join('')}
          <tr><th colspan="2">${t('totalDebits')} / ${t('totalCredits')} · ${trialBalance.balanced ? t('balanced') : t('notBalanced')}</th><th>${money(trialBalance.totals.debit_minor)}</th><th>${money(trialBalance.totals.credit_minor)}</th></tr>
        </tbody></table></div>` : ''}</div>
        <div class="card"><h3>${t('period')}</h3><div class="tablewrap"><table><thead><tr><th>${t('from')}</th><th>${t('to')}</th><th>${t('status')}</th><th></th></tr></thead><tbody>
          ${periods.map((period) => `<tr><td>${esc(period.starts_on)}</td><td>${esc(period.ends_on)}</td><td>${esc(statusLabel(period.status))}</td><td>${canManage && period.status === 'open' ? `<button class="btn amber sm" data-close-period="${period.id}">${t('closePeriod')}</button>` : ''}</td></tr>`).join('') || `<tr><td colspan="4" class="muted">${t('noData')}</td></tr>`}
        </tbody></table></div></div>`;
      $('#trial-balance-form', root).onsubmit = guard(async (event) => {
        event.preventDefault();
        dateFrom = event.target.elements.from.value;
        dateTo = event.target.elements.to.value;
        trialBalance = await api('GET', `/accounts/trial-balance?from=${encodeURIComponent(dateFrom)}&to=${encodeURIComponent(dateTo)}`);
        draw();
      });
      $$('[data-close-period]', root).forEach((button) => {
        button.onclick = guard(async () => {
          if (!window.confirm(t('closePeriodConfirm'))) return;
          await api('POST', `/accounts/periods/${button.dataset.closePeriod}/close`, {});
          await load();
        });
      });
    } else {
      root.innerHTML += `<div class="card clerical-card"><h3>${t('payrollProfiles')}</h3>
        <div class="tablewrap"><table><thead><tr><th>${t('employee')}</th><th>${t('department')}</th><th>${t('monthlySalary')}</th><th></th></tr></thead><tbody>
        ${profiles.map((profile) => `<tr><td>${esc(profile.full_name)}</td><td>${esc(profile.department_name)}</td><td>
          ${canManage ? `<form class="row payroll-profile-form" data-profile-id="${profile.employee_id}"><input type="number" min="0.01" step="0.01" name="monthly_salary" value="${profile.monthly_salary_minor === null ? '' : money(profile.monthly_salary_minor)}" required><button class="btn sec sm">${t('save')}</button></form>` : (profile.monthly_salary_minor === null ? '—' : money(profile.monthly_salary_minor))}</td>
          <td>${canManage && Number(profile.profile_active) ? `<button class="btn amber sm" data-profile-archive="${profile.employee_id}">${t('archive')}</button>` : ''}</td></tr>`).join('') || `<tr><td colspan="4" class="muted">${t('noData')}</td></tr>`}
        </tbody></table></div></div>
        <div class="card clerical-card"><h3>${t('createPayrun')}</h3><form id="payroll-run-form" class="form-grid">
          <label>${t('payMonth')}<input name="month" type="month" value="${esc(month)}" required></label>
          <label>${t('expenseAccount')}<select name="expense_account_id" required>${accountOptions(chart, 'expense')}</select></label>
          <label>${t('payableAccount')}<select name="payable_account_id" required>${accountOptions(chart, 'liability')}</select></label>
          <label>${t('deductionsAccount')}<select name="deductions_account_id">${accountOptions(chart, null, true)}</select></label>
          <button class="btn green" ${canWrite ? '' : 'disabled'}>${t('createPayrun')}</button>
        </form></div>
        <div class="grid cols clerical-document-list">${runs.map((run) => `<article class="card clerical-entry">
          <div class="row"><b class="grow">${esc(run.reference_no)} · ${esc(run.starts_on)}</b><span class="pill ${esc(run.status)}">${esc(statusLabel(run.status))}</span></div>
          <div class="small muted">${esc(run.creator_name || '')} · ${run.employee_count} · ${t('netPay')}: ${money(run.net_minor)}</div>
          <button class="btn sec sm clerical-actions" data-payroll-run="${run.id}">${t('view')}</button></article>`).join('') || `<div class="card muted">${t('noPayrollRuns')}</div>`}</div>
        ${selectedRun ? `<article class="card clerical-document-detail"><div class="row"><h3 class="grow">${esc(selectedRun.reference_no)} · ${esc(selectedRun.pay_month)}</h3><span class="pill ${esc(selectedRun.status)}">${esc(statusLabel(selectedRun.status))}</span></div>
          <div class="small muted">${t('netPay')}: ${money(selectedRun.totals.net_minor)} · ${t('absenceDays')}: ${selectedRun.totals.absence_days}</div>
          <div class="row clerical-actions">
            ${canWrite && ['draft','returned'].includes(selectedRun.status) && (canManage || Number(selectedRun.created_by) === Number(state.user.id)) ? `<button class="btn sec sm" id="payroll-submit">${t('submitReview')}</button>` : ''}
            ${canManage && selectedRun.status === 'review' && Number(selectedRun.created_by) !== Number(state.user.id) ? `<button class="btn green sm" id="payroll-approve">${t('approve')}</button><button class="btn amber sm" id="payroll-return">${t('returnForChanges')}</button>` : ''}
            ${canManage && selectedRun.status === 'approved' ? `<button class="btn green sm" id="payroll-post">${t('post')}</button>` : ''}
          </div>
          <div class="tablewrap"><table><thead><tr><th>${t('employee')}</th><th>${t('department')}</th><th>${t('scheduledDays')}</th><th>${t('presentDays')}</th><th>${t('absenceDays')}</th><th>${t('monthlySalary')}</th><th>${t('allowance')}</th><th>${t('deduction')}</th><th>${t('netPay')}</th></tr></thead><tbody>
          ${selectedRun.items.map((item) => `<tr><td>${esc(item.employee_name)}</td><td>${esc(profiles.find((profile) => Number(profile.employee_id) === Number(item.employee_id))?.department_name || '')}</td><td>${item.scheduled_days}</td><td>${item.present_days}</td><td>${item.absence_days}</td><td>${money(item.monthly_salary_minor)}</td>
            ${canWrite && ['draft','returned'].includes(selectedRun.status) && (canManage || Number(selectedRun.created_by) === Number(state.user.id)) ? `<td colspan="4"><form class="row payroll-item-form" data-payroll-employee="${item.employee_id}"><input type="number" min="0" step="0.01" name="allowance_amount" value="${money(item.allowance_minor)}" aria-label="${t('allowance')}"><input type="number" min="0" step="0.01" name="deduction_amount" value="${money(item.deduction_minor)}" aria-label="${t('deduction')}"><input name="adjustment_note" maxlength="500" value="${esc(item.adjustment_note || '')}" placeholder="${t('memo')}"><span>${money(item.net_minor)}</span><button class="btn sec sm">${t('save')}</button></form></td>` : `<td>${money(item.allowance_minor)}</td><td>${money(item.deduction_minor)}</td><td colspan="2">${money(item.net_minor)}</td>`}</tr>`).join('')}
          </tbody></table></div></article>` : ''}
        <div class="card"><h3>${t('absenceSummary')} · ${esc(month)}</h3><form id="absence-month-form" class="row"><label>${t('payMonth')}<input name="month" type="month" value="${esc(month)}" required></label><button class="btn sec sm">${t('view')}</button></form>
          <div class="tablewrap"><table><thead><tr><th>${t('employee')}</th><th>${t('department')}</th><th>${t('scheduledDays')}</th><th>${t('presentDays')}</th><th>${t('absenceDays')}</th><th>${t('approvedLeaveDays')}</th></tr></thead><tbody>
          ${absences.map((item) => `<tr><td>${esc(item.employee_name)}</td><td>${esc(item.department_name)}</td><td>${item.scheduled_days}</td><td>${item.present_days}</td><td>${item.absence_days}</td><td>${item.approved_leave_days}</td></tr>`).join('') || `<tr><td colspan="6" class="muted">${t('noData')}</td></tr>`}
          </tbody></table></div></div>`;
      $$('.payroll-profile-form', root).forEach((form) => {
        form.onsubmit = guard(async (event) => {
          event.preventDefault();
          await api('PUT', `/accounts/payroll/profiles/${form.dataset.profileId}`, { monthly_salary: form.elements.monthly_salary.value });
          await load();
        });
      });
      $$('[data-profile-archive]', root).forEach((button) => {
        button.onclick = guard(async () => {
          await api('POST', `/accounts/payroll/profiles/${button.dataset.profileArchive}/archive`, {});
          await load();
        });
      });
      $('#payroll-run-form', root).onsubmit = guard(async (event) => {
        event.preventDefault();
        const form = event.target;
        month = form.elements.month.value;
        const run = await api('POST', '/accounts/payroll/runs', {
          month,
          expense_account_id: form.elements.expense_account_id.value,
          payable_account_id: form.elements.payable_account_id.value,
          deductions_account_id: form.elements.deductions_account_id.value || null,
        });
        selectedRunId = run.id;
        await load();
      });
      $('#absence-month-form', root).onsubmit = guard(async (event) => {
        event.preventDefault();
        month = event.target.elements.month.value;
        await load();
      });
      $$('[data-payroll-run]', root).forEach((button) => {
        button.onclick = guard(async () => { selectedRunId = Number(button.dataset.payrollRun); await load(); });
      });
      $$('.payroll-item-form', root).forEach((form) => {
        form.onsubmit = guard(async (event) => {
          event.preventDefault();
          await api('PUT', `/accounts/payroll/runs/${selectedRunId}/items/${form.dataset.payrollEmployee}`, {
            allowance_amount: form.elements.allowance_amount.value,
            deduction_amount: form.elements.deduction_amount.value,
            adjustment_note: form.elements.adjustment_note.value,
          });
          await load();
        });
      });
      const payrollAction = (action, payload = {}) => guard(async () => {
        await api('POST', `/accounts/payroll/runs/${selectedRunId}/${action}`, payload);
        await load();
      });
      $('#payroll-submit', root)?.addEventListener('click', payrollAction('submit'));
      $('#payroll-approve', root)?.addEventListener('click', payrollAction('decision', { decision: 'approved' }));
      $('#payroll-return', root)?.addEventListener('click', guard(async () => {
        const note = window.prompt(t('reasonForReturn'));
        if (note === null) return;
        await api('POST', `/accounts/payroll/runs/${selectedRunId}/decision`, { decision: 'returned', note });
        await load();
      }));
      $('#payroll-post', root)?.addEventListener('click', payrollAction('post'));
    }

    $$('[data-accounts-tab]', root).forEach((button) => {
      button.onclick = () => { tab = button.dataset.accountsTab; draw(); };
    });
  }

  state.onEvent = (event) => {
    if (event === 'accounts:update') guard(load)();
  };
  await load();
};

// ===== Setup: custom fields, record types, trades, employees =====
function orphanFieldFilePanelMarkup(report, role) {
  const rows = report?.rows || [];
  return `<section class="card" id="field-file-orphan-report" style="margin-bottom:14px">
    <h3 style="margin-top:0">${t('orphanFieldFiles')}</h3>
    <p class="muted small">${t('orphanFieldFilesDescription')} ${role === 'auditor' ? t('orphanFieldFilesAuditor') : t('orphanFieldFilesNeedDecision')}</p>
    ${rows.length ? `<div class="tablewrap"><table><tr>
      ${role === 'owner' ? `<th>${t('orphanFieldFile')}</th>` : ''}
      <th>${t('orphanFieldFileField')}</th><th>${t('orphanFieldFileSize')}</th><th>${t('orphanFieldFileCreated')}</th>
      ${role === 'owner' ? `<th>${t('orphanFieldFileUploader')}</th>` : ''}
    </tr>${rows.map((row) => `<tr>
      ${role === 'owner' ? `<td><code>${esc(row.id)}</code></td>` : ''}
      <td>${esc(state.lang === 'ur' && row.field_label_ur ? row.field_label_ur : (row.field_label || row.field))}</td>
      <td>${esc(`${(Number(row.size) / 1024).toFixed(1)} KB`)}</td>
      <td>${esc(row.created_at)}</td>
      ${role === 'owner' ? `<td>${esc(row.uploader)}</td>` : ''}
    </tr>`).join('')}</table></div>` : `<p class="muted small">${t('orphanFieldFilesNone')}</p>`}
  </section>`;
}

function offlineDevicePanelMarkup(devices, role) {
  if (!['owner', 'auditor'].includes(role)) return '';
  return `<section class="card" id="offline-pin-devices-panel" style="margin-bottom:14px">
    <h3 style="margin-top:0">${t('offlinePinDevices')}</h3>
    <p class="muted small">${role === 'auditor' ? t('offlinePinDevicesRedacted') : t('offlinePinDevicesDescription')}</p>
    ${devices.length ? `<div class="tablewrap"><table><tr>
      <th>${t(role === 'auditor' ? 'offlinePinDeviceCreated' : 'offlinePinDeviceUser')}</th>
      ${role === 'owner' ? `<th>${t('offlinePinDeviceName')}</th>` : ''}
      <th>${t('offlinePinDeviceCreated')}</th><th>${t('offlinePinDeviceLastSeen')}</th><th>${t('offlinePinDeviceStatus')}</th>
      ${role === 'owner' ? '<th></th>' : ''}
    </tr>${devices.map((device, index) => {
      const revoked = Boolean(device.revoked_at);
      const label = role === 'auditor'
        ? `${t('offlinePinDeviceCreated')} ${index + 1}`
        : `${device.full_name} (${device.username})`;
      return `<tr><td>${esc(label)}</td>
        ${role === 'owner' ? `<td>${esc(device.name)}</td>` : ''}
        <td>${esc(device.created_at || '—')}</td><td>${esc(device.last_seen_at || '—')}</td>
        <td>${t(revoked ? 'offlinePinDeviceRevoked' : 'offlinePinDeviceActive')}</td>
        ${role === 'owner' ? `<td>${revoked ? '' : `<button class="btn sec sm" type="button" data-offline-device-revoke="${esc(device.id)}" data-device-name="${esc(device.name)}">${t('offlinePinDeviceRevoke')}</button>`}</td>` : ''}
      </tr>`;
    }).join('')}</table></div>` : `<p class="muted small">${t('offlinePinDeviceNoRecords')}</p>`}
  </section>`;
}

views.admin = async (root, panel) => {
  if (state.user.role === 'auditor') {
    await loadConfig();
    const deviceData = await api('GET', '/auth/offline-devices');
    const orphanData = await api('GET', '/field-files/orphans');
    const d = dept();
    const availableModules = DEPARTMENT_MODULES.filter((module) => moduleAvailableForDepartment(module, d));
    root.innerHTML = `<h2>${t('setupTitle')}: ${esc(displayDepartmentName(d))}</h2><section class="card" id="department-module-settings">
      <h3>${t('moduleAssignments')}</h3><p class="muted small">${t('moduleReadOnly')}</p>
      <div class="grid cols">${availableModules.map((module) => `<div class="card"><b>${t(module.label)}</b>
        <span class="pill ${d.modules?.[module.key] ? 'done' : 'idle'}">${t(d.modules?.[module.key] ? 'moduleEnabled' : 'moduleDisabled')}</span>
        ${module.key === 'fleet_gps' && d.modules?.fleet_gps ? `<p class="muted small">${t('moduleFleetWorkerHint')}</p>` : ''}
        ${module.key === 'camera_wall' && d.modules?.camera_wall ? `<p class="muted small">${t('moduleCameraWorkerHint')}</p>` : ''}</div>`).join('')}</div>
      ${!DEPARTMENT_CHOICES.some((choice) => choice.code === d.code) ? `<p class="muted small">${t('moduleTelephoneCustomHint')}</p>` : ''}</section>
      ${offlineDevicePanelMarkup(deviceData.devices || [], 'auditor')}
      ${orphanFieldFilePanelMarkup(orphanData, 'auditor')}`;
    return;
  }
  const FT = ['text', 'textarea', 'number', 'date', 'datetime', 'time', 'select', 'multiselect', 'checkbox', 'phone', 'url', 'email', 'currency', 'percent', 'rating', 'lookup_user', 'lookup_trade', 'lookup_record', 'calculated', 'section', 'signature_text', 'geo', 'qr_code'];
  let showAllSections = false;
  let fieldMode = 'simple';
  async function load() {
    await loadConfig();
    const cfg = state.config; const d = dept();
    const workforceModules = ['security', 'supply', 'technical', 'fleet_gps'];
    const showTrades = d?.code === 'ADM' || workforceModules.some((module) => d?.modules?.[module]);
    const showTaskFields = showTrades;
    let industryTemplates = [];
    try { industryTemplates = await fetch('/templates/industry.json', { credentials: 'same-origin' }).then((response) => response.ok ? response.json() : []); }
    catch { industryTemplates = []; }
    const [employeeFields, presets, rules, expiryData, employeeExpiryData, fleetStatus, offlinePolicy, offlineDeviceData, orphanFieldData] = await Promise.all([
      api('GET', `/fields?dept=${state.deptId}&scope=employee`),
      api('GET', '/register-presets'),
      ['owner', 'head'].includes(state.user.role) ? api('GET', `/rules?dept=${state.deptId}`) : Promise.resolve([]),
      state.user.role === 'head' ? api('GET', `/employee-expiry?dept=${state.deptId}`) : Promise.resolve({ rows: [] }),
      api('GET', `/employee-expiry/badges?dept=${state.deptId}`),
      d?.modules?.fleet_gps ? api('GET', '/vehicles') : Promise.resolve(null),
      state.user.role === 'owner' ? api('GET', '/auth/offline-policy') : Promise.resolve(null),
      ['owner', 'auditor'].includes(state.user.role) ? api('GET', '/auth/offline-devices') : Promise.resolve(null),
      ['owner', 'auditor'].includes(state.user.role) ? api('GET', '/field-files/orphans') : Promise.resolve(null),
    ]);
    const expiryRows = expiryData.rows || [];
    const employeeExpiryBadges = employeeExpiryData.badges || [];
    const expiryBadgesByEmployee = new Map();
    for (const badge of employeeExpiryBadges) {
      const badges = expiryBadgesByEmployee.get(Number(badge.employee_id)) || [];
      badges.push(badge);
      expiryBadgesByEmployee.set(Number(badge.employee_id), badges);
    }
    const canResetUsers = state.user.role === 'owner' || (['head', 'supervisor'].includes(state.user.role) && state.user.department_id === state.deptId);
    const canConfigure = ['owner', 'head'].includes(state.user.role) && (state.user.role === 'owner' || state.user.department_id === state.deptId);
    const ruleFields = (rt, predicate) => rt ? rt.fields.filter(predicate) : [];
    const ruleFieldOptions = (rt, predicate) => ruleFields(rt, predicate).map((field) => `<option value="${esc(field.key)}">${esc(fieldLabel(field))}</option>`).join('');
    const initialRuleType = cfg.recordTypes[0];
    const initialStatusFields = ruleFields(initialRuleType, (field) => ['select', 'text'].includes(field.type));
    const initialDateFields = ruleFields(initialRuleType, (field) => ['date', 'datetime'].includes(field.type));
    const fieldForm = (scope, rtId) => `    <form class="row addfield" data-scope="${scope}" data-rt="${rtId || ''}" style="margin-top:8px">
    <input name="label" aria-label="${t('fieldName')}" placeholder="${t('fieldNamePlaceholder')}" required class="inline"><div class="small muted">${t('fieldLabelHelp')}</div>
    <input name="label_ur" aria-label="${t('urduLabel')}" dir="rtl" placeholder="${t('urduLabelPlaceholder')}" class="inline">
    <select name="type" aria-label="${t('fieldType')}" class="inline">${FT.map((x) => `<option value="${x}">${fieldTypeLabel(x)}</option>`).join('')}</select><div class="small muted">${t('chooseDataType')}</div>
    <input name="options" data-field-type-specific="select,multiselect" aria-label="${t('fieldOptions')}" placeholder="${t('optionsPlaceholder')}" class="inline"><div class="small muted" data-field-type-specific="select,multiselect">${t('selectOptionsHelp')}</div>
    <select name="lookup_register" data-field-type-specific="lookup_record" aria-label="${t('lookupRegister')}" class="inline"><option value="">${t('lookupRegister')}</option>${cfg.recordTypes.map((rt) => `<option value="${rt.id}">${esc(rt.name)}</option>`).join('')}</select>
    <input name="formula" data-field-type-specific="calculated" aria-label="${t('fieldFormula')}" placeholder="${t('formulaPlaceholder')}" class="inline"><div class="small muted" data-field-type-specific="calculated">${t('formulaHelp')}</div>
      ${scope === 'employee' ? `<label class="inline" for="employee-expiry-alert-days">${t('expiryAlertDays')}</label><input id="employee-expiry-alert-days" name="expiry_alert_days" value="30" placeholder="30, 7, 1" class="inline">` : ''}
      <label class="check" for="field-required-${scope}-${rtId || 'new'}" style="margin:0"><input id="field-required-${scope}-${rtId || 'new'}" type="checkbox" name="required"> ${t('required')}</label><button class="btn sm" type="submit">${t('addField')}</button></form>`;
    const fieldList = (defs, scope, rtId) => `${defs.length
      ? `<div class="field-list" data-field-list="${esc(scope)}" data-field-rt="${esc(rtId || '')}" draggable="true">${defs.map((f) => `<button type="button" class="field-row" draggable="true" data-field-edit="${f.id}" data-field-key="${esc(f.key)}"><span class="grow"><b>${esc(fieldLabel(f))}</b> <span class="muted small">${fieldTypeLabel(f.type)}${f.required ? ` · ${t('required')}` : ''}</span></span><span class="muted small">⋮⋮</span></button>`).join('')}</div>`
      : `<span class="muted small">${t('noFieldsYet')}</span>`}<div class="field-ribbon" data-field-ribbon="${esc(scope)}" data-field-rt="${esc(rtId || '')}" hidden></div>`;
    const expiryBadge = (row) => {
      if (row.status === 'expired') return `<span class="pill blocked">${t('expiredDaysAgo').replace('{days}', Math.abs(row.days_until))}</span>`;
      if (row.status === 'due') return `<span class="pill high">${t('dueToday')}</span>`;
      if (row.status === 'expiring') return `<span class="pill high">${t('daysLeft').replace('{days}', row.days_until)}</span>`;
      if (row.status === 'valid') return `<span class="pill done">${t('daysLeft').replace('{days}', row.days_until)}</span>`;
      if (row.status === 'invalid') return `<span class="pill blocked">${t('invalidDate')}</span>`;
      return `<span class="pill idle">${t('notSet')}</span>`;
    };
    const expiryList = state.user.role === 'head' ? `<div class="card" style="margin-bottom:14px"><h3 style="margin-top:0">${t('employeeExpiryDates')}</h3>
      <div class="tablewrap"><table><tr><th>${t('employee')}</th><th>${t('field')}</th><th>${t('expiryDate')}</th><th>${t('alertThresholds')}</th><th>${t('statusLabel')}</th></tr>
      ${expiryRows.map((row) => `<tr><td>${esc(row.employee_name)}</td><td>${esc(state.lang === 'ur' && row.field_label_ur ? row.field_label_ur : row.field_label)}</td><td>${esc(row.expiry_date || '—')}</td><td>${esc(row.alert_thresholds.join(', '))} ${t('days')}</td><td>${expiryBadge(row)}</td></tr>`).join('') || `<tr><td colspan="5" class="muted">${t('noEmployeeDateFields')}</td></tr>`}</table></div></div>` : '';
    let cameraCount = 0;
    const cameraRegister = cfg.recordTypes.find((rt) => rt.code === 'camera');
    if (cameraRegister) {
      try {
        const cameraRecords = await api('GET', `/records?record_type=${cameraRegister.id}&page_size=1`);
        cameraCount = Number(cameraRecords.total || (cameraRecords.rows || []).length);
      } catch { cameraCount = 0; }
    }
    const otherEmployees = state.users.filter((employee) => employee.id !== state.user.id).length;
    const checklistItems = [
      { done: state.depts.length > 0, label: t('departmentsReady'), hash: '#/departments' },
      { done: Boolean(cameraRegister), label: t('cameraRegisterReady'), hash: '#/admin' },
      { done: cameraCount > 0, label: t('firstCameraReady'), hash: d?.code === 'SSR' ? '#/wall' : '#/admin' },
      { done: otherEmployees > 0, label: t('firstEmployeeReady'), hash: '#/admin' },
    ];
    const availableDepartmentModules = DEPARTMENT_MODULES.filter((module) => moduleAvailableForDepartment(module, d));
    const offlineDevicePanel = offlineDevicePanelMarkup(offlineDeviceData?.devices || [], state.user.role);
    const cameraWallEnabled = Boolean(d?.modules?.camera_wall);
    const cameraSetupReady = cameraWallSetupComplete(cfg.recordTypes);
    const cameraFields = new Set((cameraRegister?.fields || []).map((field) => field.key));
    const cameraFieldLabels = {
      camera_name: 'cameraFieldName',
      stream_type: 'cameraFieldStreamType',
      stream_url: 'cameraFieldStreamUrl',
    };
    root.innerHTML = `<h2>${t('setupTitle')}: ${esc(displayDepartmentName(d))}</h2>
      <div class="muted small" style="margin-bottom:12px">${t('setupIntro')}</div>
      <section class="card" id="department-module-settings" style="margin-bottom:14px">
        <h3 style="margin-top:0">${t('moduleAssignments')}</h3><p class="muted small">${t('moduleAssignmentsDescription')}</p>
        <div class="form-grid">${availableDepartmentModules.map((module) => `<label class="check">
          <input type="checkbox" data-module-toggle="${esc(module.key)}" data-dept-id="${Number(d.id)}"
            ${d.modules?.[module.key] ? 'checked' : ''} ${state.user.role === 'owner' ? '' : 'disabled'}>
          <span>${t(module.label)} <span class="muted small">· ${t(d.modules?.[module.key] ? 'moduleEnabled' : 'moduleDisabled')}</span></span></label>`).join('')}</div>
        ${d?.modules?.fleet_gps ? `<p class="muted small">${t('moduleFleetWorkerHint')}</p>` : ''}
        ${d?.modules?.camera_wall ? `<p class="muted small">${t('moduleCameraWorkerHint')}</p>` : ''}
        ${!DEPARTMENT_CHOICES.some((choice) => choice.code === d.code) ? `<p class="muted small">${t('moduleTelephoneCustomHint')}</p>` : ''}
      </section>
      ${state.user.role === 'owner' ? `<section class="card" id="offline-pin-policy-panel" style="margin-bottom:14px"><h3 style="margin-top:0">${t('offlinePinPolicy')}</h3>
        <p class="muted small">${t('offlinePinPolicyDescription')}</p>
        <form id="offline-pin-policy-form" class="form-grid">
          <label class="check full"><input name="enabled" type="checkbox" ${offlinePolicy.enabled ? 'checked' : ''}> ${t('offlinePinPolicyEnabled')}</label>
          <label>${t('offlinePinRetention')}<input name="max_age_days" type="number" min="1" max="7" step="1" value="${offlinePolicy.max_age_days}" required></label>
          <div class="muted small">${t('offlinePinRetentionHint')}</div>
          <div class="muted small full">${t('offlinePinAllowedRoles')}</div>
          <button class="btn" type="submit">${t('offlinePinSave')}</button>
        </form></section>` : ''}
      ${offlineDevicePanel}
      ${orphanFieldFilePanelMarkup(orphanFieldData, 'owner')}
      ${cameraWallEnabled ? `<section class="card" id="camera-setup-panel" style="margin-bottom:14px"><div class="row"><h3 class="grow" style="margin:0">${t('cameraSetup')}</h3><span class="pill ${cameraSetupReady ? 'done' : 'idle'}">${t(cameraSetupReady ? 'setupComplete' : 'setupIncomplete')}</span></div>
        <p class="small">${t('cameraRegisterStatus')}: ${cameraRegister ? esc(cameraRegister.name) : t('setupIncomplete')}</p>
        <div class="small muted">${t('requiredCameraFields')}</div><ul>${CAMERA_WALL_REQUIRED_FIELDS.map((key) => `<li>${cameraFields.has(key) ? '✓' : '○'} ${t(cameraFieldLabels[key])}</li>`).join('')}</ul>
        <div class="row">${state.user.role === 'owner' && !cameraSetupReady ? `<button class="btn" id="setup-camera-wall">${t('setupCameraWall')}</button>` : ''}
          <a class="btn sec sm" href="#/wall">${cameraCount === 0 ? t('addFirstCamera') : t('openCameraWall')}</a></div></section>` : ''}
      ${d?.modules?.fleet_gps ? `<section class="card" id="fleet-setup-panel" style="margin-bottom:14px"><div class="row"><h3 class="grow" style="margin:0">${t('fleetSetup')}</h3><a class="btn sec sm" href="#/fleet">${t('fleet')}</a></div>
        <p class="small">${t('traccarStatus')}: ${fleetStatus?.traccar_configured ? t('setupComplete') : t('setupIncomplete')}</p>
        <p class="small">${t('workerStatus')}: ${fleetStatus?.traccar_worker_enabled ? t('setupComplete') : t('setupIncomplete')}</p>
        <p class="small">${t('vehicleCount')}: ${fleetStatus?.rows?.length ?? 0}</p></section>` : ''}
      <div class="row" style="margin-bottom:12px"><button class="btn sec sm" id="toggle-setup-sections" type="button" aria-expanded="false">${t('showAllSections')}</button></div>
      ${state.user.role === 'owner' ? `<div class="card" id="industry-template-card" data-setup-section="advanced" style="margin-bottom:14px"><h3 style="margin-top:0">${t('templatePickerTitle')}</h3><div class="industry-template-list">${industryTemplates.map((template) => `<article class="industry-template" data-template="${esc(template.id)}"><b>${esc(template.name)}</b><p class="muted small">${esc(template.description)}</p><button class="btn sec sm" type="button" data-template-preview="${esc(template.id)}">${t('templatePreview')}</button></article>`).join('')}</div></div>` : ''}
      ${state.user.role === 'owner' ? `<div class="card setup-checklist" data-setup-section="essential" style="margin-bottom:14px"><h3 style="margin-top:0">${t('setupChecklist')}</h3>${checklistItems.map((item) => `<a href="${item.hash}" class="setup-checklist-item"><span class="pill ${item.done ? 'done' : 'idle'}">${item.done ? '✓' : '○'}</span><span class="grow">${esc(item.label)}</span><span>→</span></a>`).join('')}</div>` : ''}
      ${canConfigure ? `<div class="row" data-setup-section="advanced" style="margin-bottom:10px"><button class="btn sec sm" data-config-export>${t('exportConfiguration')}</button><button class="btn sec sm" data-config-import>${t('importConfiguration')}</button><button class="btn sec sm" data-config-history>${t('historyRestore')}</button></div>` : ''}
      <div class="card" data-setup-section="trades" style="margin-bottom:14px"><h3 style="margin-top:0">🔧 ${t('tradesTypes')}</h3>
        <div>${cfg.trades.map((x) => `<span class="pill review" style="margin:2px">${esc(x.name)} ${canConfigure ? `<button class="btn sec sm" data-et="${x.id}">${t('edit')}</button><button class="btn sec sm" data-mt="${x.id}">${t('merge')}</button>` : ''} <a data-dt="${x.id}" style="cursor:pointer;color:#fff">✕</a></span>`).join('') || `<span class="muted">${t('noItems')}</span>`}</div>
        <form class="row" id="tf" style="margin-top:8px"><input name="name" aria-label="${t('newTradeName')}" placeholder="${t('newTradePlaceholder')}" required class="inline" style="min-width:260px"><button class="btn sm">${t('addTrade')}</button></form></div>
      ${state.user.role === 'owner' ? `<div class="row" style="margin-bottom:10px"><b>${t('fieldMode')}</b><div class="tabs" id="field-mode-toggle"><button type="button" data-field-mode="simple" class="active">${t('simpleMode')}</button><button type="button" data-field-mode="advanced">${t('advancedMode')}</button></div></div>` : ''}
      <div class="card" data-setup-section="task-fields" style="margin-bottom:14px"><h3 style="margin-top:0">🗂 ${t('extraTaskFields')}</h3><div>${fieldList(cfg.taskFields, 'task', '')}</div>${fieldForm('task')}</div>
      <div class="card" data-setup-section="essential" style="margin-bottom:14px"><h3 style="margin-top:0">🧾 ${t('employeeCustomFields')}</h3><div>${fieldList(employeeFields, 'employee', '')}</div>${fieldForm('employee')}</div>
      <div class="card" data-setup-section="essential" style="margin-bottom:14px"><h3 style="margin-top:0">📋 ${t('registersOwnFunctions')}</h3>
        ${cfg.recordTypes.length ? cfg.recordTypes.map((rt) => `<div style="border-top:1px solid var(--line);padding:10px 0"><div class="row"><b class="grow">${esc(rt.icon || '')} ${esc(rt.name)}</b>${canConfigure ? `<button class="btn sec sm" data-clone="${rt.id}">${t('clone')}</button>` : ''}<button class="btn sec sm" data-drt="${rt.id}">${t('archive')}</button></div><div>${fieldList(rt.fields, 'record', rt.id)}</div>${fieldForm('record', rt.id)}</div>`).join('') : `<div class="muted">${t('noRegisters')}</div><button class="btn sec sm" type="button" data-focus-register>${t('createFirstRegister')}</button>`}
        <form class="row" id="rtf" style="border-top:1px solid var(--line);padding-top:10px"><input name="icon" aria-label="${t('newRegisterIcon')}" value="📋" class="inline" style="width:60px"><input name="name" aria-label="${t('newRegisterName')}" placeholder="${t('newRegisterPlaceholder')}" required class="inline" style="min-width:300px"><button class="btn sm">${t('createRegister')}</button></form>
        <form class="row" id="presetForm" style="border-top:1px solid var(--line);padding-top:10px"><select name="preset" aria-label="${t('registerPreset')}" class="inline">${presets.map((p) => `<option value="${esc(p.id)}">${esc(p.category || '')} · ${esc(p.name)} (${p.fields} ${t('fields')})</option>`).join('')}</select><button class="btn sec sm">${t('applyPreset')}</button></form>
        <div class="muted small">${t('registerHelp')}</div></div>
      ${canConfigure ? `<div class="card" data-setup-section="advanced" style="margin-bottom:14px"><h3 style="margin-top:0">⚙️ Register rules</h3>
        <form id="ruleBuilder" class="form-grid" style="margin-bottom:12px">
          <label>${t('ruleName')}<input name="name" maxlength="120" required></label>
          <label>${t('register')}<select name="record_type_id" required>${cfg.recordTypes.map((rt) => `<option value="${rt.id}">${esc(rt.name)}</option>`).join('')}</select></label>
          <label>${t('trigger')}<select name="trigger"><option value="status_for">${t('statusStaysUnchanged')}</option><option value="date_within">${t('dateWithinWindow')}</option></select></label>
          <fieldset data-rule-group="status"><legend>${t('statusTrigger')}</legend>
            <label>${t('statusField')}<select name="status_field">${ruleFieldOptions(initialRuleType, (field) => ['select', 'text'].includes(field.type))}</select></label>
            <label>${t('statusValue')}<input name="status_value" maxlength="120" required></label>
            <label>${t('daysUnchanged')}<input name="days" type="number" min="1" max="3650" value="3" required></label>
          </fieldset>
          <fieldset data-rule-group="date" disabled hidden><legend>${t('dateWindow')}</legend>
            <label>${t('dateField')}<select name="date_field">${ruleFieldOptions(initialRuleType, (field) => ['date', 'datetime'].includes(field.type))}</select></label>
            <label>${t('daysBefore')}<input name="days_before" type="number" min="0" max="3650" value="30" required></label>
          </fieldset>
          <fieldset data-rule-group="condition"><legend>${t('additionalCondition')}</legend>
            <label>${t('field')}<select name="condition_field"><option value="">${t('none')}</option>${ruleFieldOptions(initialRuleType, (field) => !['section', 'calculated'].includes(field.type))}</select></label>
            <label>${t('operator')}<select name="condition_op"><option value="eq">${t('equals')}</option><option value="ne">${t('doesNotEqual')}</option><option value="contains">${t('contains')}</option><option value="not_empty">${t('isNotEmpty')}</option><option value="empty">${t('isEmpty')}</option></select></label>
            <label>${t('value')}<input name="condition_value" maxlength="200"></label>
          </fieldset>
          <label>${t('action')}<select name="action"><option value="create_task">${t('createFollowUpTask')}</option><option value="alert">${t('sendInAppAlert')}</option></select></label>
          <label>${t('taskTitleAlertMessage')}<input name="action_text" maxlength="300" required placeholder="${t('recordValuePlaceholder')}"></label>
          <button class="btn" type="submit">${t('saveRule')}</button>
        </form>
        ${rules.map((rule) => `<div class="row" style="padding:5px 0"><span class="grow">${esc(rule.name)} · ${esc(rule.trigger)}</span><button class="btn sec sm" data-rule-toggle="${rule.id}" data-active="${rule.active ? '1' : '0'}">${rule.active ? t('disable') : t('enable')}</button><button class="btn sec sm" data-rule-delete="${rule.id}">${t('archive')}</button></div>`).join('')}</div>` : ''}
      <div class="card" data-setup-section="essential"><h3 style="margin-top:0">👥 ${t('employee')}</h3>
        ${state.users.length ? `<div class="tablewrap"><table><tr><th>${t('nameHeader')}</th><th>${t('usernameHeader')}</th><th>${t('roleHeader')}</th><th>${t('tradesHeader')}</th>${employeeExpiryBadges.length ? `<th>${t('expiry')}</th>` : ''}${canConfigure ? `<th>${t('directSupervisor')}</th><th>${t('employeeData')}</th>` : ''}${canResetUsers ? `<th>${t('account')}</th>` : ''}</tr>${state.users.map((u) => {
        const supervisors = state.users.filter((candidate) => candidate.role === 'supervisor'
          && Number(candidate.department_id) === Number(u.department_id) && candidate.id !== u.id);
        const currentIsAvailable = supervisors.some((candidate) => Number(candidate.id) === Number(u.supervisor_id));
        const unavailableAssignment = u.supervisor_id && !currentIsAvailable
          ? `<option value="${u.supervisor_id}" selected disabled>${t('unavailableAssignment')}</option>` : '';
        const badges = expiryBadgesByEmployee.get(Number(u.id)) || [];
        const expiryBadgeCells = employeeExpiryBadges.length
          ? `<td>${badges.map((badge) => `<span class="pill ${badge.status === 'expired' ? 'blocked' : 'high'}">${badge.status === 'expired' ? t('expired') : t('expiringSoon')} · ${esc(state.lang === 'ur' && badge.field_label_ur ? badge.field_label_ur : badge.field_label)}</span>`).join(' ') || '<span class="muted">—</span>'}</td>`
          : '';
        return `<tr><td>${esc(u.full_name)}</td><td>${esc(u.username)}</td><td>${roleLabel(u.role)}</td><td>${esc((u.trades || []).map((trade) => trade.name).join(', ') || u.trade || '')}${canConfigure ? ` <button class="btn sec sm" data-trades="${u.id}">${t('editTrades')}</button>` : ''}</td>${expiryBadgeCells}${canConfigure ? `<td><select class="inline" data-supervisor="${u.id}" data-current-supervisor="${u.supervisor_id || ''}" aria-label="${t('directSupervisor')} ${esc(u.full_name)}"><option value="">${t('none')}</option>${unavailableAssignment}${supervisors.map((candidate) => `<option value="${candidate.id}" ${Number(candidate.id) === Number(u.supervisor_id) ? 'selected' : ''}>${esc(candidate.full_name)}</option>`).join('')}</select></td><td><button class="btn sec sm" data-ec="${u.id}">${t('editFields')}</button></td>` : ''}${canResetUsers ? `<td>${u.id === state.user.id ? '<span class="muted">—</span>' : `<button class="btn sec sm" data-reset="${u.id}">${t('resetPassword')}</button>`}</td>` : ''}</tr>`;
      }).join('')}</table></div>` : `<div class="muted">${t('noEmployees')}</div><button class="btn sec sm" type="button" data-focus-employee>${t('addFirstEmployee')}</button>`}
        <form class="row" id="uf" style="margin-top:10px"><input name="full_name" aria-label="${t('employeeFullName')}" placeholder="e.g. Ahmed Khan" maxlength="120" required class="inline"><input name="username" aria-label="${t('employeeUsername')}" placeholder="e.g. ahmed.staff" maxlength="80" required class="inline"><input name="password" aria-label="${t('employeePassword')}" type="password" minlength="12" maxlength="128" placeholder="${t('atLeast12Characters')}" required class="inline">
          <select name="role" aria-label="${t('role')}" class="inline"><option value="field">${t('fieldWorker')}</option><option value="staff">${t('staff')}</option><option value="supervisor">${t('supervisor')}</option>${state.user.role !== 'supervisor' ? `<option value="head">${t('head')}</option>` : ''}</select>
          <select name="trade_id" aria-label="${t('trades')}" class="inline"><option value="">${t('noTrade')}</option>${cfg.trades.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select><button class="btn sm">${t('addEmployee')}</button></form></div>${expiryList}`;
    $('#setup-camera-wall', root)?.addEventListener('click', guard(async () => { await setupCameraWall(); await load(); }));
    $('[data-focus-register]', root)?.addEventListener('click', () => $('#rtf input[name="name"]', root)?.focus());
    $('[data-focus-employee]', root)?.addEventListener('click', () => $('#uf input[name="full_name"]', root)?.focus());
    $$('[data-template-preview]', root).forEach((button) => {
      button.onclick = guard(async () => {
        const template = industryTemplates.find((item) => item.id === button.dataset.templatePreview);
        if (!template) return;
        await refreshDepartmentLists();
        const previewDepartments = [];
        const previewRegisters = [];
        for (const department of template.departments) {
          const existing = findDepartmentChoice(state.depts, department);
          const inactive = existing ? null : findInactiveDepartment(department);
          const current = existing || inactive;
          previewDepartments.push({
            code: department.code, name: department.name,
            existing: Boolean(existing), inactive: Boolean(inactive),
          });
          if (current) {
            const config = await api('GET', `/departments/${current.id}/config`);
            for (const register of template.registers.filter((item) => item.departmentCode === department.code)) {
              previewRegisters.push({
                departmentCode: department.code,
                name: register.name,
                existing: config.recordTypes.some((item) => item.code === register.code),
                fields: register.fields.length,
              });
            }
          } else {
            for (const register of template.registers.filter((item) => item.departmentCode === department.code)) {
              previewRegisters.push({ departmentCode: department.code, name: register.name, existing: false, fields: register.fields.length });
            }
          }
        }
        modal(`${esc(template.name)} preview`, `<div class="card"><h3>Departments</h3>${previewDepartments.map((item) => `<p><b>${esc(item.code)} · ${esc(item.name)}</b><span class="pill ${item.inactive ? 'blocked' : item.existing ? 'done' : 'idle'}">${item.inactive ? t('departmentExistingInactive') : item.existing ? t('departmentExistingSkip') : t('departmentCreate')}</span></p>`).join('')}</div><div class="card"><h3>Registers</h3>${previewRegisters.map((item) => `<p><b>${esc(item.departmentCode)} · ${esc(item.name)}</b> (${item.fields} fields) <span class="pill ${item.existing ? 'done' : 'idle'}">${item.existing ? 'Existing · skip' : 'Create'}</span></p>`).join('') || '<p class="muted">No registers in this template.</p>'}</div>`, (body, close) => {
          const apply = document.createElement('div');
          apply.className = 'row end';
          apply.innerHTML = `<button class="btn" type="button">${t('templateApply')}</button>`;
          body.appendChild(apply);
          apply.querySelector('button').onclick = guard(async () => {
            await refreshDepartmentLists();
            for (const department of template.departments) {
              const inactive = findInactiveDepartment(department);
              if (!inactive) continue;
              const revived = await reviveDepartment(inactive, 'inactiveDepartmentOffer');
              if (!revived) return;
            }
            let selectedDepartmentId = state.deptId;
            for (const department of template.departments) {
              let existing = findDepartmentChoice(state.depts, department);
              if (!existing) {
                try {
                  const created = await api('POST', '/departments', department);
                  state.depts = await api('GET', '/departments');
                  existing = state.depts.find((item) => Number(item.id) === Number(created.id));
                } catch (error) {
                  if (error.code === 'inactive_department_conflict' && error.department) {
                    existing = await reviveDepartment(error.department, 'inactiveDepartmentOffer');
                    if (!existing) return;
                  } else {
                    if (error.status !== 409) throw error;
                    existing = null;
                  }
                }
              }
              if (!existing) continue;
              selectedDepartmentId = selectedDepartmentId || Number(existing.id);
              let config = await api('GET', `/departments/${existing.id}/config`);
              for (const register of template.registers.filter((item) => item.departmentCode === department.code)) {
                let recordType = config.recordTypes.find((item) => item.code === register.code);
                if (!recordType) {
                  recordType = await api('POST', '/record-types', {
                    department_id: existing.id, code: register.code, name: register.name, icon: '📋',
                  });
                  recordType = { id: Number(recordType.id), code: register.code, name: register.name, fields: [] };
                }
                for (const field of register.fields) {
                  if (recordType.fields?.some((item) => item.key === field.key)) continue;
                  await api('POST', '/fields', {
                    department_id: existing.id, scope: 'record', record_type_id: recordType.id,
                    key: field.key, label: field.label, type: field.type, required: Boolean(field.required),
                    options: field.options,
                  });
                }
                config = await api('GET', `/departments/${existing.id}/config`);
              }
            }
            state.deptId = Number(selectedDepartmentId || state.deptId);
            await loadConfig();
            close();
            layout();
            route();
            toast('Template applied');
          });
        });
      });
    });
    const setSetupSections = () => {
      const showAll = showAllSections || fieldMode === 'advanced';
      $$('[data-setup-section]', root).forEach((section) => {
        const category = section.dataset.setupSection;
        section.hidden = !showAll && !(category === 'essential'
          || (category === 'trades' && showTrades)
          || (category === 'task-fields' && showTaskFields));
      });
      const toggle = $('#toggle-setup-sections', root);
      if (toggle) {
        toggle.textContent = t(showAll ? 'showFewerSections' : 'showAllSections');
        toggle.setAttribute('aria-expanded', String(showAll));
        toggle.disabled = fieldMode === 'advanced';
      }
    };
    $('#toggle-setup-sections', root)?.addEventListener('click', () => {
      showAllSections = !showAllSections;
      setSetupSections();
    });
    $$('[data-module-toggle]', root).forEach((input) => {
      input.onchange = guard(async () => {
        const departmentId = Number(input.dataset.deptId);
        const module = DEPARTMENT_MODULES.find((item) => item.key === input.dataset.moduleToggle);
        if (!module) throw new Error('Unknown department module');
        const enabled = input.checked;
        if (!confirm(t('moduleChangeConfirm')
          .replace('{action}', t(enabled ? 'enable' : 'disable'))
          .replace('{module}', t(module.label)))) {
          input.checked = !enabled;
          return;
        }
        try {
          const result = await api('PUT', `/departments/${departmentId}/modules`, { modules: { [module.key]: enabled } });
          state.depts = state.depts.map((item) => Number(item.id) === departmentId ? { ...item, modules: result.modules } : item);
          await loadConfig();
          layout();
          route();
          toast(`${t(module.label)} ${t(enabled ? 'moduleEnabled' : 'moduleDisabled')}`);
        } catch (error) {
          input.checked = !enabled;
          throw error;
        }
      });
    });
    $('#offline-pin-policy-form', root)?.addEventListener('submit', guard(async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const enabled = form.elements.enabled.checked;
      if (!confirm(t(enabled ? 'offlinePinConfirmEnable' : 'offlinePinConfirmDisable'))) return;
      await api('PUT', '/auth/offline-policy', {
        enabled,
        max_age_days: Number(form.elements.max_age_days.value),
      });
      toast(t('offlinePinSaved'));
      await load();
    }));
    $$('[data-offline-device-revoke]', root).forEach((button) => {
      button.onclick = guard(async () => {
        const deviceName = button.dataset.deviceName || '';
        if (!confirm(t('offlinePinDeviceConfirmRevoke').replace('{name}', deviceName))) return;
        const currentPassword = window.prompt(t('offlinePinDevicePasswordPrompt'));
        if (currentPassword === null || !currentPassword) return;
        await api('POST', `/auth/offline-devices/${encodeURIComponent(button.dataset.offlineDeviceRevoke)}/revoke`, {
          current_password: currentPassword,
        });
        toast(t('offlinePinDeviceRevoked'));
        await load();
      });
    });
    const setFieldMode = (mode) => {
      fieldMode = mode;
      $$('[data-field-mode]', root).forEach((button) => button.classList.toggle('active', button.dataset.fieldMode === mode));
      $$('[data-field-advanced]', root).forEach((element) => { element.hidden = mode === 'simple'; });
      setSetupSections();
    };
    setSetupSections();
    $$('[data-field-mode]', root).forEach((button) => { button.onclick = () => setFieldMode(button.dataset.fieldMode); });
    const allFields = [
      ...cfg.taskFields,
      ...employeeFields,
      ...cfg.recordTypes.flatMap((rt) => rt.fields),
    ];
    $$('[data-field-edit]', root).forEach((button) => {
      button.onclick = guard(async () => {
        const field = allFields.find((item) => item.id === Number(button.dataset.fieldEdit));
        if (!field) return;
        const ribbon = $(`[data-field-ribbon="${field.scope}"][data-field-rt="${field.record_type_id || ''}"]`, root);
        if (!ribbon) return;
        $$('.field-ribbon', root).forEach((item) => { if (item !== ribbon) item.hidden = true; });
        const usage = await api('GET', `/fields/${field.id}/usage`);
        const options = Array.isArray(field.options) ? field.options.map((option) => typeof option === 'string' ? option : option.value).join(',') : '';
        const siblings = allFields.filter((item) => item.scope === field.scope
          && Number(item.record_type_id || 0) === Number(field.record_type_id || 0));
        siblings.sort((left, right) => Number(left.sort || 0) - Number(right.sort || 0));
        const index = siblings.findIndex((item) => item.id === field.id);
        ribbon.hidden = false;
        ribbon.innerHTML = `        <div class="field-ribbon-head"><div><b>${esc(fieldLabel(field))}</b><span class="muted small"> · key: <code>${esc(field.key)}</code></span></div><span class="muted small">${usage.count ? `${usage.count} ${t('savedValuesTypeLocked')}` : t('noSavedValuesTypeAvailable')}</span></div>
          <div class="form-grid field-ribbon-form">
          <div><label>${t('fieldLabel')}</label><input name="ribbon-label" value="${esc(field.label)}" placeholder="${t('fieldLabelHelp')}"></div>
            <div><label>${t('urduLabel')}</label><input name="ribbon-label-ur" dir="rtl" value="${esc(field.label_ur || '')}" placeholder="${t('urduLabelPlaceholder')}"></div>
          <div><label>${t('fieldType')}</label><select name="ribbon-type"${usage.count ? ' disabled' : ''}>${FT.map((type) => `<option value="${type}" ${type === field.type ? 'selected' : ''}>${fieldTypeLabel(type)}</option>`).join('')}</select>${usage.count ? `<div class="small muted">${t('changingTypeWarning')}</div>` : ''}</div>
          <label class="check"><input name="ribbon-required" type="checkbox" ${field.required ? 'checked' : ''}> ${t('required')}</label>
          <div><label>${t('hintPlaceholder')}</label><input name="ribbon-placeholder" value="${esc(field.placeholder || '')}" placeholder="e.g. Main Gate"></div>
          <div><label>${t('helpLine')}</label><input name="ribbon-help" value="${esc(field.help_text || '')}" placeholder="${t('fieldLabelHelp')}"></div>
          <div><label>${t('defaultValue')}</label><input name="ribbon-default" value="${esc(field.default_value || '')}" placeholder="${t('optional')}"></div>
          <div data-field-advanced ${fieldMode === 'simple' ? 'hidden' : ''}><label>${t('optionsComma')}</label><input name="ribbon-options" value="${esc(options)}" placeholder="Open,Closed" ${['select', 'multiselect'].includes(field.type) ? '' : 'disabled'}></div>
          <div data-field-advanced ${fieldMode === 'simple' ? 'hidden' : ''}><label>${t('formula')}</label><input name="ribbon-formula" value="${esc(field.formula || '')}" placeholder="hours*rate" ${field.type === 'calculated' ? '' : 'disabled'}></div>
          <div class="full"><label>${t('fieldPreview')}</label><div id="field-live-preview" class="card muted">${esc(field.placeholder || fieldLabel(field))} ${t('preview')}</div></div>
          </div>
          <div class="field-ribbon-actions"><button class="btn" type="button" data-ribbon-save>${t('fieldSaved')}</button><span id="field-ribbon-status" class="small muted"></span><button class="btn sec sm" type="button" data-ribbon-up ${index <= 0 ? 'disabled' : ''}>${t('moveUp')}</button><button class="btn sec sm" type="button" data-ribbon-down ${index >= siblings.length - 1 ? 'disabled' : ''}>${t('moveDown')}</button><button class="btn sec sm" type="button" data-ribbon-duplicate>${t('duplicateField')}</button><button class="btn red sm" type="button" data-ribbon-archive>${t('hideField')}</button></div>`;
        const labelInput = $('[name="ribbon-label"]', ribbon);
        const labelUrInput = $('[name="ribbon-label-ur"]', ribbon);
        const typeInput = $('[name="ribbon-type"]', ribbon);
        const requiredInput = $('[name="ribbon-required"]', ribbon);
        const placeholderInput = $('[name="ribbon-placeholder"]', ribbon);
        const helpInput = $('[name="ribbon-help"]', ribbon);
        const defaultInput = $('[name="ribbon-default"]', ribbon);
        const optionsInput = $('[name="ribbon-options"]', ribbon);
        const formulaInput = $('[name="ribbon-formula"]', ribbon);
        const preview = $('#field-live-preview', ribbon);
        const updatePreview = () => {
          const type = usage.count ? field.type : typeInput.value;
          const previewLabel = state.lang === 'ur'
            ? labelUrInput.value.trim() || labelInput.value || field.label
            : labelInput.value || field.label;
          preview.innerHTML = type === 'checkbox'
            ? `<label class="check"><input type="checkbox" disabled> ${esc(previewLabel)}</label><div class="small muted">${esc(helpInput.value)}</div>`
            : type === 'select'
              ? `<label>${esc(previewLabel)}${requiredInput.checked ? ' *' : ''}</label><select disabled><option>${esc((optionsInput.value || t('chooseOption')).split(',')[0].trim())}</option></select><div class="small muted">${esc(helpInput.value)}</div>`
              : `<label>${esc(previewLabel)}${requiredInput.checked ? ' *' : ''}</label><input disabled value="${esc(defaultInput.value)}" placeholder="${esc(placeholderInput.value)}"><div class="small muted">${esc(helpInput.value)}</div>`;
          optionsInput.disabled = !['select', 'multiselect'].includes(type);
          formulaInput.disabled = type !== 'calculated';
        };
        [labelInput, labelUrInput, typeInput, requiredInput, placeholderInput, helpInput, defaultInput, optionsInput, formulaInput].forEach((input) => input?.addEventListener('input', updatePreview));
        typeInput.addEventListener('change', updatePreview);
        updatePreview();
        let undoPayload = null;
        $('[data-ribbon-save]', ribbon).onclick = guard(async () => {
          undoPayload = {
            label: field.label, type: field.type, required: field.required,
            label_ur: field.label_ur || null,
            placeholder: field.placeholder || null, help_text: field.help_text || null,
            default_value: field.default_value || null,
            options: options, formula: field.formula || null,
          };
          const nextType = usage.count ? field.type : typeInput.value;
          const payload = {
            label: labelInput.value.trim(), type: nextType, required: requiredInput.checked,
            label_ur: labelUrInput.value.trim() || null,
            placeholder: placeholderInput.value.trim() || null, help_text: helpInput.value.trim() || null,
            default_value: defaultInput.value || null,
            options: optionsInput.disabled ? undefined : optionsInput.value,
            formula: formulaInput.disabled ? undefined : formulaInput.value,
          };
          if (nextType !== field.type) {
            const previewResult = await api('POST', `/fields/${field.id}/type-change/preview`, { type: nextType });
            if (previewResult.failures?.length || previewResult.convertible !== previewResult.total) throw new Error(t('typeChangeUnsafe'));
            await api('POST', `/fields/${field.id}/type-change/apply`, { type: nextType, confirm: true });
          }
          await api('PUT', `/fields/${field.id}`, payload);
          toast(t('fieldSavedUndo'));
          await refreshAll();
        });
        const reorder = guard(async (nextIndex) => {
          if (nextIndex < 0 || nextIndex >= siblings.length) return;
          const reordered = siblings.slice();
          const [moved] = reordered.splice(index, 1); reordered.splice(nextIndex, 0, moved);
          await api('POST', '/fields/reorder', { ids: reordered.map((item) => item.id) });
          await refreshAll();
        });
        $('[data-ribbon-up]', ribbon).onclick = () => reorder(index - 1);
        $('[data-ribbon-down]', ribbon).onclick = () => reorder(index + 1);
        $('[data-ribbon-duplicate]', ribbon).onclick = guard(async () => {
          await api('POST', '/fields', {
            department_id: state.deptId, scope: field.scope,
            record_type_id: field.record_type_id || undefined,
            label: `${field.label} copy`, type: field.type, required: field.required,
            options: options, placeholder: field.placeholder, help_text: field.help_text,
            default_value: field.default_value, formula: field.formula,
          });
          await refreshAll();
          toast(t('fieldDuplicated'));
        });
        $('[data-ribbon-archive]', ribbon).onclick = guard(async () => {
          if (!confirm(t('fieldArchivedConfirm').replace('{field}', fieldLabel(field)))) return;
          await api('POST', `/fields/${field.id}/archive`);
          await refreshAll();
          toast(t('fieldHidden'));
        });
      });
    });
    $('#tf', root).onsubmit = guard(async (e) => { e.preventDefault(); await api('POST', '/trades', { department_id: state.deptId, name: e.target.elements.name.value }); await refreshAll(); });
    $('#rtf', root).onsubmit = guard(async (e) => { e.preventDefault(); await api('POST', '/record-types', { department_id: state.deptId, name: e.target.elements.name.value, icon: e.target.elements.icon.value }); await refreshAll(); });
    $('#presetForm', root).onsubmit = guard(async (e) => { e.preventDefault(); await api('POST', `/register-presets/${encodeURIComponent(e.target.elements.preset.value)}/apply`, { department_id: state.deptId }); await refreshAll(); toast('Register preset applied'); });
    $('#uf', root).onsubmit = guard(async (e) => { e.preventDefault(); const f = e.target; await api('POST', '/users', { department_id: state.deptId, full_name: f.elements.full_name.value, username: f.elements.username.value, password: f.elements.password.value, role: f.elements.role.value, trade_id: f.elements.trade_id.value || null }); await refreshAll(); toast('Employee added'); });
    const ruleBuilder = $('#ruleBuilder', root);
    if (ruleBuilder) {
      const selectedRuleType = () => cfg.recordTypes.find((rt) => String(rt.id) === ruleBuilder.elements.record_type_id.value);
      const syncRuleBuilder = () => {
        const type = selectedRuleType(); const statusFields = ruleFields(type, (field) => ['select', 'text'].includes(field.type));
        const dateFields = ruleFields(type, (field) => ['date', 'datetime'].includes(field.type));
        const conditionFields = ruleFields(type, (field) => !['section', 'calculated'].includes(field.type));
        const replaceOptions = (select, fields, includeNone) => {
          const current = select.value;
          select.innerHTML = `${includeNone ? '<option value="">None</option>' : ''}${fields.map((field) => `<option value="${esc(field.key)}">${esc(fieldLabel(field))}</option>`).join('')}`;
          if (fields.some((field) => field.key === current)) select.value = current;
        };
        replaceOptions(ruleBuilder.elements.status_field, statusFields, false);
        replaceOptions(ruleBuilder.elements.date_field, dateFields, false);
        replaceOptions(ruleBuilder.elements.condition_field, conditionFields, true);
        const useStatus = ruleBuilder.elements.trigger.value === 'status_for';
        ruleBuilder.querySelector('[data-rule-group="status"]').hidden = !useStatus;
        ruleBuilder.querySelector('[data-rule-group="status"]').disabled = !useStatus;
        ruleBuilder.querySelector('[data-rule-group="date"]').hidden = useStatus;
        ruleBuilder.querySelector('[data-rule-group="date"]').disabled = useStatus;
        ruleBuilder.elements.action_text.placeholder = ruleBuilder.elements.action.value === 'create_task'
          ? t('recordValuePlaceholder') : t('useInAppNotification');
      };
      ruleBuilder.addEventListener('change', syncRuleBuilder); syncRuleBuilder();
      ruleBuilder.onsubmit = guard(async (event) => {
        event.preventDefault();
        const form = event.currentTarget; const useStatus = form.elements.trigger.value === 'status_for';
        const conditions = useStatus ? {
          status_field: form.elements.status_field.value,
          status_value: form.elements.status_value.value,
          days: Number(form.elements.days.value),
        } : {
          date_field: form.elements.date_field.value,
          days_before: Number(form.elements.days_before.value),
        };
        if (form.elements.condition_field.value) {
          conditions.all = [{
            field: form.elements.condition_field.value,
            op: form.elements.condition_op.value,
            ...(form.elements.condition_op.value === 'empty' || form.elements.condition_op.value === 'not_empty'
              ? {} : { value: form.elements.condition_value.value }),
          }];
        }
        const action = form.elements.action.value === 'create_task'
          ? { type: 'create_task', title: form.elements.action_text.value, assignee: 'supervisor' }
          : { type: 'alert', message: form.elements.action_text.value };
        await api('POST', '/rules', {
          department_id: state.deptId, record_type_id: Number(form.elements.record_type_id.value),
          name: form.elements.name.value, trigger: form.elements.trigger.value, conditions, actions: [action],
        });
        await refreshAll(); toast(t('ruleSaved'));
      });
    }
    $$('.addfield', root).forEach((f) => {
      const syncFieldTypes = () => {
        const type = f.elements.type.value;
        $$('[data-field-type-specific]', f).forEach((control) => {
          const allowed = control.dataset.fieldTypeSpecific.split(',');
          const visible = allowed.includes(type);
          control.hidden = !visible;
          if (control.matches('input,select')) control.disabled = !visible;
        });
      };
      f.elements.type.onchange = syncFieldTypes;
      syncFieldTypes();
      f.onsubmit = guard(async (e) => {
        e.preventDefault();
        await api('POST', '/fields', { department_id: state.deptId, scope: f.dataset.scope, record_type_id: f.dataset.rt ? Number(f.dataset.rt) : undefined, label: f.elements.label.value, label_ur: f.elements.label_ur.value.trim() || null, type: f.elements.type.value, options: f.elements.options.value, lookup: f.elements.lookup_register.value ? { register_id: Number(f.elements.lookup_register.value) } : undefined, formula: f.elements.formula.value, required: f.elements.required.checked, rules: f.dataset.scope === 'employee' && f.elements.type.value === 'date' ? { expiry_alert_days: f.elements.expiry_alert_days.value } : undefined });
        await refreshAll();
      });
    });
    $$('.field-list', root).forEach((list) => {
      let draggedId = null;
      list.querySelectorAll('[data-field-edit]').forEach((row) => {
        row.ondragstart = (event) => {
          draggedId = Number(row.dataset.fieldEdit);
          event.dataTransfer?.setData('text/plain', String(draggedId));
        };
      });
      list.ondragover = (event) => { event.preventDefault(); };
      list.ondrop = guard(async (event) => {
        event.preventDefault();
        const target = event.target.closest('[data-field-edit]');
        if (!target || !draggedId) return;
        const ids = Array.from(list.querySelectorAll('[data-field-edit]')).map((row) => Number(row.dataset.fieldEdit));
        const oldIndex = ids.indexOf(draggedId);
        const newIndex = ids.indexOf(Number(target.dataset.fieldEdit));
        if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;
        ids.splice(oldIndex, 1);
        ids.splice(newIndex, 0, draggedId);
        await api('POST', '/fields/reorder', { ids });
        await refreshAll();
      });
    });
    $$('[data-supervisor]', root).forEach((select) => {
      select.onchange = guard(async (event) => {
        const input = event.currentTarget;
        try {
          await api('PUT', `/users/${input.dataset.supervisor}/supervisor`, {
            supervisor_id: input.value || null,
          });
          await refreshAll();
        } catch (error) {
          input.value = input.dataset.currentSupervisor;
          throw error;
        }
      });
    });
    root.onclick = guard(async (e) => {
      const editTrade = e.target.closest('button[data-et]');
      if (editTrade) {
        const trade = cfg.trades.find((item) => item.id === Number(editTrade.dataset.et));
        if (!trade) return;
        modal(`Edit trade - ${esc(trade.name)}`, `<form id="tradeEdit"><label>Name</label><input name="name" maxlength="100" required value="${esc(trade.name)}"><label>Description</label><input name="description" maxlength="1000" value="${esc(trade.description || '')}"><label>Color</label><input name="color" type="color" value="${/^#[0-9a-f]{6}$/i.test(trade.color || '') ? trade.color : '#2563eb'}"><div class="row end" style="margin-top:14px"><button class="btn">Save</button></div></form>`, (body, close) => {
          $('#tradeEdit', body).onsubmit = guard(async (submitEvent) => { submitEvent.preventDefault(); const form = submitEvent.currentTarget; await api('PUT', `/trades/${trade.id}`, { name: form.elements.name.value, description: form.elements.description.value, color: form.elements.color.value }); close(); await refreshAll(); });
        });
        return;
      }
      const mergeTrade = e.target.closest('button[data-mt]');
      if (mergeTrade) {
        const source = cfg.trades.find((item) => item.id === Number(mergeTrade.dataset.mt));
        const targets = cfg.trades.filter((item) => item.id !== Number(mergeTrade.dataset.mt));
        if (!source || !targets.length) return toast('Add another trade before merging.', true);
        modal(`Merge ${esc(source.name)}`, `<form id="tradeMerge"><label>Merge into</label><select name="target">${targets.map((item) => `<option value="${item.id}">${esc(item.name)}</option>`).join('')}</select><div class="row end" style="margin-top:14px"><button class="btn">Merge</button></div></form>`, (body, close) => {
          $('#tradeMerge', body).onsubmit = guard(async (submitEvent) => { submitEvent.preventDefault(); if (!confirm(`Move assignments and records from ${source.name} into the selected trade?`)) return; await api('POST', '/trades/merge', { source_trade_id: source.id, target_trade_id: Number(submitEvent.currentTarget.elements.target.value) }); close(); await refreshAll(); });
        });
        return;
      }
      const editAssignments = e.target.closest('button[data-trades]');
      if (editAssignments) {
        const employee = state.users.find((item) => item.id === Number(editAssignments.dataset.trades));
        if (!employee) return;
        const current = new Map((employee.trades || []).map((item) => [item.id, item]));
        modal(`Trades - ${esc(employee.full_name)}`, `<form id="employeeTrades"><div class="form-grid">${cfg.trades.map((trade) => {
          const assignment = current.get(trade.id); const level = assignment && assignment.level || 'skilled';
          return `<div class="card"><label class="check"><input type="checkbox" name="trade" value="${trade.id}" ${assignment ? 'checked' : ''}>${esc(trade.name)}</label><label>Level</label><select name="level_${trade.id}"><option ${level === 'apprentice' ? 'selected' : ''}>apprentice</option><option ${level === 'skilled' ? 'selected' : ''}>skilled</option><option ${level === 'master' ? 'selected' : ''}>master</option></select><label class="check"><input type="radio" name="primary" value="${trade.id}" ${assignment && assignment.primary_flag ? 'checked' : ''}>Primary trade</label></div>`;
        }).join('')}</div><div class="row end" style="margin-top:14px"><button class="btn">Save trades</button></div></form>`, (body, close) => {
          $('#employeeTrades', body).onsubmit = guard(async (submitEvent) => {
            submitEvent.preventDefault();
            const form = submitEvent.currentTarget;
            const primary = form.querySelector('input[name="primary"]:checked')?.value;
            const trades = Array.from(form.querySelectorAll('input[name="trade"]:checked')).map((input) => ({
              trade_id: Number(input.value), level: form.elements[`level_${input.value}`].value, primary: input.value === primary,
            }));
            await api('PUT', `/users/${employee.id}/trades`, { trades });
            close(); await refreshAll();
          });
        });
        return;
      }
      const editEmployeeFields = e.target.closest('button[data-ec]');
      if (editEmployeeFields) {
        const employee = state.users.find((item) => item.id === Number(editEmployeeFields.dataset.ec));
        if (!employee) return;
        const response = await api('GET', `/users/${employee.id}/custom`);
        modal(`Employee fields - ${esc(employee.full_name)}`, `<form id="employeeCustom"><div class="form-grid">${employeeFields.map((field) => fieldInput(field, response.data.data[field.key])).join('')}</div><div class="row end" style="margin-top:14px"><button class="btn">Save</button></div></form>`, (body, close) => {
          const form = $('#employeeCustom', body);
          setupFieldFileControls(form, employeeFields, { scope: 'employee', departmentId: employee.department_id, entityId: employee.id });
          form.onsubmit = guard(async (submitEvent) => { submitEvent.preventDefault(); await api('PUT', `/users/${employee.id}/custom`, { data: readFields(submitEvent.currentTarget, employeeFields) }); close(); toast('Employee fields saved'); });
        });
        return;
      }
      const clone = e.target.closest('button[data-clone]');
      if (clone) {
        const source = cfg.recordTypes.find((item) => item.id === Number(clone.dataset.clone));
        if (!source) return;
        const name = prompt('Name for the cloned register:', `${source.name} copy`);
        if (name) { await api('POST', `/record-types/${source.id}/clone`, { name }); await refreshAll(); }
        return;
      }
      const toggleRule = e.target.closest('button[data-rule-toggle]');
      if (toggleRule) { await api('PUT', `/rules/${toggleRule.dataset.ruleToggle}`, { active: toggleRule.dataset.active !== '1' }); await refreshAll(); return; }
      const deleteRule = e.target.closest('button[data-rule-delete]');
      if (deleteRule) { if (confirm('Archive this automation rule?')) { await api('DELETE', `/rules/${deleteRule.dataset.ruleDelete}`); await refreshAll(); } return; }
      const exportConfig = e.target.closest('button[data-config-export]');
      if (exportConfig) {
        const response = await fetch(`/api/configuration/export?dept=${state.deptId}`, { headers: { Authorization: `Bearer ${state.token}` } });
        if (!response.ok) throw new Error('Could not export department configuration');
        const blob = new Blob([JSON.stringify(await response.json(), null, 2)], { type: 'application/json' });
        const link = document.createElement('a'); link.href = URL.createObjectURL(blob); link.download = `${d.code}-configuration.json`; link.click(); URL.revokeObjectURL(link.href);
        return;
      }
      const importConfig = e.target.closest('button[data-config-import]');
      if (importConfig) {
        modal('Import department configuration', `<form id="configImport"><p class="muted small">Imports merge configuration by trade name, register code and field key. Existing record data is preserved.</p><input name="file" type="file" accept="application/json" required><div class="row end" style="margin-top:14px"><button class="btn">Preview and apply</button></div></form>`, (body, close) => {
          $('#configImport', body).onsubmit = guard(async (submitEvent) => {
            submitEvent.preventDefault();
            const file = submitEvent.currentTarget.elements.file.files[0];
            if (!file) return;
            const document = JSON.parse(await file.text());
            const configuration = document.configuration || document;
            const preview = await api('POST', '/configuration/import/preview', { department_id: state.deptId, configuration });
            if (!confirm(`Apply ${preview.counts.registers} registers and ${preview.counts.trades} trades? This is a merge and does not delete existing data.`)) return;
            await api('POST', '/configuration/import/apply', { department_id: state.deptId, configuration });
            close(); await refreshAll(); toast('Configuration imported');
          });
        });
        return;
      }
      const configHistory = e.target.closest('button[data-config-history]');
      if (configHistory) {
        const versions = await api('GET', `/schema-versions?dept=${state.deptId}`);
        modal('Configuration history', `<div class="tablewrap"><table><tr><th>Changed</th><th>Scope</th><th>Note</th><th></th></tr>${versions.map((version) => `<tr><td>${dt(version.created_at)}</td><td>${esc(version.scope)}</td><td>${esc(version.note || '')}</td><td><button class="btn sec sm" data-restore-version="${version.id}">Restore</button></td></tr>`).join('') || '<tr><td colspan="4" class="muted">No configuration versions yet.</td></tr>'}</table></div>`, (body, close) => {
          body.onclick = guard(async (event) => {
            const restore = event.target.closest('button[data-restore-version]');
            if (!restore || !confirm('Restore this configuration snapshot? Existing records will be preserved.')) return;
            await api('POST', `/schema-versions/${restore.dataset.restoreVersion}/restore`, {});
            close(); await refreshAll(); toast('Configuration restored');
          });
        });
        return;
      }
      const reset = e.target.closest('button[data-reset]');
      if (reset) {
        const employee = state.users.find((u) => u.id === Number(reset.dataset.reset));
        if (!employee) return;
        modal(`Reset password - ${esc(employee.full_name)}`, `<form id="rpf"><p class="muted small">Set a temporary password. The employee must change it before using the system.</p><label>Temporary password (12 to 128 characters)</label><input name="temporary_password" type="password" minlength="12" maxlength="128" required><div class="row end" style="margin-top:14px"><button class="btn" type="submit">Reset password</button></div></form>`, (body, close) => {
          $('#rpf', body).onsubmit = guard(async (submitEvent) => {
            submitEvent.preventDefault();
            await api('POST', `/users/${employee.id}/password-reset`, { temporary_password: submitEvent.target.elements.temporary_password.value });
            close();
            toast('Password reset. The employee must change it at next login.');
          });
        });
        return;
      }
      const a = e.target.closest('a[data-df], a[data-dt], button[data-drt]'); if (!a) return;
      if (a.dataset.df) await api('DELETE', `/fields/${a.dataset.df}`);
      if (a.dataset.dt) await api('DELETE', `/trades/${a.dataset.dt}`);
      if (a.dataset.drt) {
        const register = cfg.recordTypes.find((rt) => rt.id === Number(a.dataset.drt));
        if (!register) return;
        if (prompt(`Type "${register.name}" to archive this register. Existing records are kept:`) !== register.name) return;
        await api('DELETE', `/record-types/${a.dataset.drt}`);
      }
      await refreshAll();
    });
  }
  async function refreshAll() { await loadConfig(); layout(); route(); }
  await load();
  if (panel === 'camera') $('#camera-setup-panel', root)?.scrollIntoView();
  if (panel === 'fleet') $('#fleet-setup-panel', root)?.scrollIntoView();
};

// ---------------------------------------------------------------- start
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').then((registration) => {
    registration.addEventListener('updatefound', () => {
      const installing = registration.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        if (installing.state !== 'installed' || !navigator.serviceWorker.controller || $('#sw-update-toast')) return;
        const notice = document.createElement('button');
        notice.id = 'sw-update-toast';
        notice.type = 'button';
        notice.className = 'toast';
        notice.textContent = t('cameraWallUpdateAvailable');
        notice.style.cursor = 'pointer';
        notice.setAttribute('aria-live', 'polite');
        notice.onclick = () => location.reload();
        $('#toasts')?.appendChild(notice);
      });
    });
  }).catch(() => {});
}
window.addEventListener('online', () => { refreshOfflineIndicator(); syncOfflineQueue(); });
window.addEventListener('offline', refreshOfflineIndicator);
boot();
