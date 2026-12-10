export type UserRole =
  | 'head'
  | 'deputy'
  | 'secretary'
  | 'dept_head'
  | 'dept_member'
  | 'teacher'
  | 'accountant'
  | 'student';

export type UserStatus = 'PENDING' | 'ACTIVE' | 'DISABLED';

export type DepartmentId = string;

export interface DeptPermission {
  deptId: string;
  allowPdf: boolean;
  allowExcel: boolean;
  allowDoc: boolean;
  allowPpt: boolean;
  allowVideo: boolean;
  allowAudio: boolean;
  allowTelegram: boolean;
  allowGdriveTemp: boolean;
  updatedAt?: string;
}

export interface SubDepartment {
  id: string;
  parentDeptId: DepartmentId;
  name: string;
  description: string;
  leaderUserId: number | null;
  createdAt: string;
}

export interface DepartmentRecord {
  id: DepartmentId;
  label: string;
  description: string;
  allowsMedia: boolean;
  permissions?: DeptPermission;
  createdAt?: string;
}

export type DivisionId = 'wetani' | 'maekelawi' | 'wetat';

export type ResourceType = 'pdf' | 'audio' | 'video' | 'doc';

export type AttendanceStatus = 'present' | 'absent' | 'late' | 'excused';

export interface UserRecord {
  id: number;
  username: string;
  email?: string | null;
  password?: string;
  fullName: string;
  role: UserRole;
  status?: UserStatus;
  mustChangePassword?: boolean;
  tokenVersion?: number;
  age: number | null;
  educationLevel: string | null;
  assignedGrade: number | null;
  department: DepartmentId | null;
  subDeptId?: string | null;
  subject: string | null;
  phone: string | null;
  createdAt: string;
}

export interface SystemSettings {
  ethiopian_calendar: boolean;
  absence_alerts: boolean;
  telegram_bridge_notifications: boolean;
  registration_approval_queue: boolean;
  universal_exports: boolean;
  updatedAt?: string;
  updatedBy?: string;
}

export interface RegistrationRequest {
  id: number;
  userId: number;
  fullName: string;
  username: string;
  email: string;
  age: number;
  educationLevel: string;
  calculatedGrade: number;
  division: DivisionId;
  phone: string | null;
  assignedRegistrarId: number | null;
  assignedRegistrarName?: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  notes: string;
  verifiedFullName: boolean;
  verifiedGrade: boolean;
  verifiedEmail: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TeacherAssignment {
  id: number;
  teacherId: number;
  teacherName?: string;
  grade: number;
  subject: string;
  term: string;
  division: DivisionId;
  assignedBy: number;
  createdAt: string;
}

export interface StudentTransfer {
  id: number;
  studentId: number;
  studentName?: string;
  fromGrade: number;
  toGrade: number;
  reason: string;
  transferredBy: number;
  transferredByName?: string;
  createdAt: string;
}

export interface AbsenceAlert {
  studentId: number;
  studentName: string;
  grade: number;
  consecutiveAbsences: number;
  recentDates: string[];
}

export interface TelegramPartInfo {
  partIndex: number;
  partLabel: string;
  partFilename: string;
  previewUrl: string;
  downloadUrl: string;
}

export interface EducationalResource {
  id: number;
  title: string;
  description: string;
  resourceType: ResourceType;
  fileUrl: string;
  fileName: string;
  targetGrade: number | null;
  targetDivision: DivisionId | 'all';
  uploadedBy: number;
  uploaderName: string;
  uploaderRole: UserRole;
  groupId?: string | null;
  partIndex?: number | null;
  partLabel?: string | null;
  partFilename?: string | null;
  telegramParts?: TelegramPartInfo[];
  createdAt: string;
}

export interface ExamResult {
  id: number;
  studentId: number;
  studentName?: string;
  grade: number;
  subject: string;
  examTitle: string;
  score: number;
  maxScore: number;
  term: string;
  remarks: string;
  recordedBy: number;
  recordedByName?: string;
  updatedAt: string;
}

export interface AttendanceRecord {
  id: number;
  studentId: number;
  studentName?: string;
  grade: number;
  date: string;
  status: AttendanceStatus;
  note: string;
  recordedBy: number;
  recordedByName?: string;
  createdAt: string;
}

export interface DepartmentReport {
  id: number;
  department: DepartmentId;
  submittedBy: number;
  submitterName: string;
  title: string;
  content: string;
  pdfUrl: string | null;
  pdfName: string | null;
  status: 'pending' | 'reviewed';
  createdAt: string;
}

export interface Directive {
  id: number;
  senderId: number;
  senderName: string;
  senderRole: UserRole;
  targetDepartment: DepartmentId;
  targetScope: 'dept_head' | 'dept_members';
  title: string;
  body: string;
  status: 'active' | 'acknowledged';
  createdAt: string;
}

export interface DepartmentMaterial {
  id: number;
  department: DepartmentId;
  title: string;
  description: string;
  fileType: ResourceType;
  fileUrl: string;
  fileName: string;
  uploadedBy: number;
  uploaderName: string;
  groupId?: string | null;
  partIndex?: number | null;
  partLabel?: string | null;
  partFilename?: string | null;
  telegramParts?: TelegramPartInfo[];
  createdAt: string;
}

export interface TargetedMessage {
  id: number;
  senderId: number;
  senderName: string;
  senderRole: UserRole;
  senderDepartment: DepartmentId | null;
  targetType: 'all' | 'division' | 'grade' | 'department' | 'teachers';
  targetValue: string;
  title: string;
  body: string;
  createdAt: string;
}

export interface FinanceAccount {
  id: string;
  name: string;
  accountType: 'cash' | 'bank' | 'mobile';
  currentBalanceCents: number;
  isActive: boolean;
  createdAt?: string;
}

export interface FinanceCategory {
  id: string;
  name: string;
  txType: 'income' | 'expense';
  deptId: string | null;
  createdAt?: string;
}

export interface FinanceTransaction {
  id: string;
  txCode?: string;
  type: 'income' | 'expense';
  category: string;
  accountId?: string;
  categoryId?: string;
  amount: number;
  amountCents?: number;
  description: string;
  partyName: string;
  memberId?: number | null;
  dateEt?: string;
  transactionDate: string;
  status: 'pending' | 'approved' | 'voided';
  reversalOfId?: string | null;
  recordedBy: string;
  approvedBy?: string | null;
  receiptFileName: string | null;
  createdAt: string;
}

export interface MemberContribution {
  memberId: number;
  memberName: string;
  role: UserRole;
  grade: number | null;
  status: 'paid' | 'unpaid';
  amount: number;
  expectedCents?: number;
  paidCents?: number;
  transactionId: string | null;
  paidAt: string | null;
}

export interface AuditLogEntry {
  id: string;
  actor_id: string | null;
  actor_name: string;
  actor_role: string;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  details: string;
  trace_id: string | null;
  created_at: string;
}

export interface HealthLogEntry {
  id: string;
  trace_id: string;
  stage: string;
  target_node: string;
  message: string;
  details: string;
  status_code: number;
  created_at: number;
}

export interface DiagnosticsReport {
  shards: Array<{
    shardId: string;
    orgIndex: number;
    starterIndex: number;
    database: string;
    usedBytes: number;
    maxBytes: number;
    status: string;
    latencyMs: number;
    error: string | null;
  }>;
  drives: Array<{
    driveId: string;
    label: string;
    limitBytes: number;
    usageBytes: number;
    availableBytes: number;
    mailRemainingQuota: number;
    status: string;
    error: string | null;
  }>;
  telegram: {
    configured: boolean;
    ok: boolean;
    botUsername: string | null;
    error: string | null;
    source?: 'admin' | 'env' | 'none';
    chatId?: string | null;
    autoRelayOnDriveUpload?: boolean;
  };
  resendConfigured: boolean;
  gasOtpConfigured?: boolean;
  tidbConfigured?: boolean;
  healthLogs: HealthLogEntry[];
  auditLogs: AuditLogEntry[];
  checkedAt: string;
}

export interface TelegramBridgeConfig {
  configured: boolean;
  driveScriptConfigured: boolean;
  driveScriptUrl: string;
  driveScriptSource: 'admin' | 'env' | 'none';
  botTokenConfigured: boolean;
  botTokenMask: string;
  chatId: string;
  folderId: string;
  autoRelayOnDriveUpload: boolean;
  botUsername: string | null;
  source: 'admin' | 'env' | 'none';
  resendConfigured?: boolean;
  resendApiKeyMask?: string;
  resendFromEmail?: string;
  gasOtpUrl?: string;
  gasHmacSecretConfigured?: boolean;
  gasHmacSecretMask?: string;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface DriveTelegramSyncResult {
  ok: boolean;
  driveScriptConfigured: boolean;
  uploadedCount: number;
  skippedCount: number;
  failedCount: number;
  uploaded: Array<{ source: string; fileName: string; fileId?: string; telegramFileId: string }>;
  skipped: Array<{ source: string; fileName: string; reason: string }>;
  failed: Array<{ source: string; fileName: string; error: string }>;
}

