export type UserRole =
  | 'admin'
  | 'head'
  | 'deputy'
  | 'secretary'
  | 'dept_head'
  | 'dept_member'
  | 'teacher'
  | 'timihirt_teacher'
  | 'mezmur_teacher'
  | 'accountant'
  | 'student';

export type RbacDepartment = 'timihirt' | 'mezmur' | 'member_admin' | 'all';
export type RecordDepartment = 'timihirt' | 'mezmur' | 'member_admin';

export type DelegatedPermission =
  | 'stats'
  | 'finance'
  | 'accounts'
  | 'exams'
  | 'resources';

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
  is_active?: boolean;
  mustChangePassword?: boolean;
  tokenVersion?: number;
  age: number | null;
  educationLevel: string | null;
  assignedGrade: number | null;
  assigned_class_id?: string | null;
  department: DepartmentId | null;
  subDeptId?: string | null;
  subject: string | null;
  phone: string | null;
  delegatedPermissions?: DelegatedPermission[];
  member_admin_attendance_access?: boolean;
  profileImage?: string | null;
  sessionExpireDays?: number;
  lastSeenAt?: string | null;
  createdAt: string;
}

export interface ActiveSessionRecord {
  id: string;
  device_name: string;
  device_type: 'mobile' | 'tablet' | 'desktop';
  browser_name: string;
  ip_address: string;
  location: string;
  created_at: string;
  last_active_at: string;
  is_current: boolean;
}

export type PermanentStorageProvider = 'TELEGRAM' | 'TELECLOUD' | 'TELEDRIVE' | 'BOTH_REDUNDANT';
export type RetentionPolicy = 'TEMP_21_DAYS' | 'UNTIL_UPLOADER_DELETED';
export type TeleDriveEdition = 'senapati484' | 'teldrive';

export interface SystemSettings {
  ethiopian_calendar: boolean;
  absence_alerts: boolean;
  telegram_bridge_notifications: boolean;
  registration_approval_queue: boolean;
  universal_exports: boolean;
  student_can_message_head?: boolean;
  student_can_message_members?: boolean;
  restrict_order_to_leadership?: boolean;
  message_rate_limit_per_min?: number;
  permanent_storage_provider?: PermanentStorageProvider;
  telecloud_enabled?: boolean;
  teledrive_enabled?: boolean;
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

export type FileBackupStatus =
  | 'complete'
  | 'telegram_backed_up'
  | 'telecloud_backed_up'
  | 'teledrive_backed_up'
  | 'both_redundant'
  | 'drive_only'
  | 'pending';

export interface FileBackupMetadata {
  driveBackedUp?: boolean;
  telegramBackedUp?: boolean;
  telegramMessageId?: number | null;
  telegramBackedUpAt?: string | null;
  telecloudBackedUp?: boolean;
  telecloudBucket?: string | null;
  telecloudObjectKey?: string | null;
  telecloudEtag?: string | null;
  telecloudSizeBytes?: number | null;
  teledriveBackedUp?: boolean;
  teledriveFileId?: string | null;
  providerId?: string;
  providerEdition?: string | null;
  storageMode?: string;
  retentionPolicy?: RetentionPolicy;
  expiresAt?: number | string | null;
  remoteChannelId?: string | null;
  remoteMsgId?: number | null;
  previewMsgId?: number | null;
  previewCompanionUrl?: string | null;
  sha256Hash?: string | null;
  fileSize?: number | null;
  mimeType?: string | null;
  backupStatus?: FileBackupStatus;
  restoreUrl?: string | null;
}

export interface TeleDrivePublicStatus {
  enabled: boolean;
  configured: boolean;
  mtprotoConnected: boolean;
  edition: TeleDriveEdition;
  channelId: string | null;
  maxFileBytes: number;
  docLimitBytes: number;
  mediaLimitBytes: number;
  batchMaxBytes: number;
  permanentStorageProvider: PermanentStorageProvider;
}

export interface RemoteUploadRef {
  uploadId: string;
  originalFileName: string;
  mimeType: string;
  fileSize: number;
  teledriveFileId?: string | null;
  remoteChannelId?: string | null;
  remoteMsgId?: number | null;
  previewMsgId?: number | null;
  sha256Hash?: string | null;
  providerId?: string;
  providerEdition?: TeleDriveEdition;
  dedupReused?: boolean;
}

export type UploadQueueItemStatus =
  | 'ready'
  | 'hashing'
  | 'uploading'
  | 'retrying'
  | 'throttled'
  | 'paused'
  | 'done'
  | 'over_limit'
  | 'blocked'
  | 'error';

export interface UploadQueueItem {
  id: string;
  file: File;
  name: string;
  size: number;
  mimeType: string;
  category: 'pdf' | 'doc' | 'audio' | 'video' | 'image' | 'other';
  totalParts: number;
  completedParts: number;
  uploadedBytes: number;
  percent: number;
  status: UploadQueueItemStatus;
  statusText: string;
  speedBytesPerSec?: number;
  etaSeconds?: number | null;
  activeStreams?: number;
  networkHint?: string;
  errorText?: string;
  sha256Hash?: string;
  result?: RemoteUploadRef;
  canRetry?: boolean;
}

export type BackgroundUploadKind = 'report' | 'resource' | 'material';
export type BackgroundUploadJobStatus =
  | 'queued'
  | 'preparing'
  | 'uploading'
  | 'retrying'
  | 'throttled'
  | 'paused'
  | 'committing'
  | 'done'
  | 'error';

export interface BackgroundUploadJob {
  id: string;
  kind: BackgroundUploadKind;
  title: string;
  fileCount: number;
  completedFiles: number;
  totalBytes: number;
  uploadedBytes: number;
  percent: number;
  speedBytesPerSec: number;
  etaSeconds: number | null;
  activeStreams: number;
  status: BackgroundUploadJobStatus;
  statusDetail: string;
  networkHint?: string;
  retryCount: number;
  canPauseResume: boolean;
  errorMessage?: string;
  createdAt: number;
  completedAt?: number;
}

export interface EducationalResource extends FileBackupMetadata {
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
  class_id?: string | null;
  department?: RecordDepartment | null;
  subject: string;
  examTitle: string;
  score: number;
  maxScore: number;
  term: string;
  remarks: string;
  recordedBy: number;
  created_by?: number;
  recordedByName?: string;
  updatedAt: string;
}

export interface AttendanceRecord {
  id: number;
  studentId: number;
  studentName?: string;
  grade: number;
  class_id?: string | null;
  department?: RecordDepartment | null;
  date: string;
  status: AttendanceStatus;
  note: string;
  recordedBy: number;
  created_by?: number;
  recordedByName?: string;
  createdAt: string;
}

export interface DepartmentReport extends FileBackupMetadata {
  id: number;
  department: DepartmentId;
  submittedBy: number;
  submitterName: string;
  title: string;
  content: string;
  pdfUrl: string | null;
  pdfName: string | null;
  resourceType?: ResourceType | null;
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

export interface DepartmentMaterial extends FileBackupMetadata {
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

export type MessageKind = 'MESSAGE' | 'ORDER';

export type MessageTargetMode =
  | 'DIRECT_USERS'
  | 'ALL'
  | 'DIVISION'
  | 'GRADE'
  | 'DEPARTMENT'
  | 'TEACHERS';

export type DeliveryStatus = 'UNREAD' | 'READ' | 'ACKNOWLEDGED';

export interface DirectoryRecipient {
  id: number;
  fullName: string;
  role: UserRole;
  department: DepartmentId | null;
  assignedGrade: number | null;
  lastSeenAt?: string | null;
}

export interface MessageRecipientStatus {
  recipientId: number;
  recipientName: string;
  recipientRole: UserRole | string;
  recipientDepartment?: DepartmentId | null;
  recipientGrade?: number | null;
  recipientLastSeenAt?: string | null;
  deliveryStatus: DeliveryStatus;
  readAt?: string | null;
  acknowledgedAt?: string | null;
}

export interface MessageAttachmentSummary {
  materialId?: number | null;
  fileName?: string | null;
  mimeType?: string | null;
  fileType?: ResourceType | null;
  previewUrl?: string | null;
  downloadUrl?: string | null;
}

export interface DirectMessageRecord {
  id: string;
  shardId?: string;
  msgKind: MessageKind;
  targetMode: MessageTargetMode;
  targetValue: string;
  senderId: number;
  senderName: string;
  senderRole: UserRole;
  senderDepartment: DepartmentId | null;
  senderLastSeenAt?: string | null;
  title: string;
  body: string;
  attachmentMaterialId?: number | null;
  attachment?: MessageAttachmentSummary | null;
  deliveryStatus?: DeliveryStatus;
  readAt?: string | null;
  acknowledgedAt?: string | null;
  recipientCount?: number;
  readCount?: number;
  acknowledgedCount?: number;
  recipients?: MessageRecipientStatus[];
  createdAt: string;
}

export interface TargetedMessage {
  id: number | string;
  msgKind?: MessageKind;
  targetMode?: MessageTargetMode;
  senderId: number;
  senderName: string;
  senderRole: UserRole;
  senderDepartment: DepartmentId | null;
  targetType: 'all' | 'division' | 'grade' | 'department' | 'teachers' | 'direct_users';
  targetValue: string;
  title: string;
  body: string;
  attachment?: MessageAttachmentSummary | null;
  deliveryStatus?: DeliveryStatus;
  readAt?: string | null;
  acknowledgedAt?: string | null;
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

export interface InfrastructureShardItem {
  shardId: string;
  shardIndex?: number;
  label?: string;
  orgEmailOrNote?: string;
  orgIndex: number;
  starterIndex: number;
  host?: string;
  port?: number;
  username?: string;
  database: string;
  usedBytes: number;
  maxBytes: number;
  physicalCapacityBytes?: number;
  enabled?: boolean;
  source?: 'admin' | 'env';
  passwordConfigured?: boolean;
  passwordMask?: string;
  connectionUrlConfigured?: boolean;
  status: string;
  latencyMs: number;
  lastCheckedAt?: string | null;
  createdAt?: string | null;
  error: string | null;
}

export interface InfrastructureDriveItem {
  driveId: string;
  accountIndex?: number;
  label: string;
  ownerEmail?: string;
  scriptUrl?: string;
  folderId?: string;
  enabled?: boolean;
  source?: 'admin' | 'env';
  hmacSecretConfigured?: boolean;
  hmacSecretMask?: string;
  limitBytes: number;
  usageBytes: number;
  availableBytes: number;
  pendingReservedBytes?: number;
  pendingReservedUntil?: number;
  mailRemainingQuota: number;
  status: string;
  lastCheckedAt?: string | null;
  updatedAt?: string | null;
  error: string | null;
}

export interface InfrastructurePoolSummary {
  tidb: {
    configuredCount: number;
    activeCount: number;
    unlimited?: boolean;
    maxShards: number | null;
    physicalCapacityBytes: number;
    maxPossibleBytes: number | null;
    softCapTotalBytes: number;
    totalUsedBytes: number;
    activeWriteShardId: string | null;
  };
  drive: {
    configuredCount: number;
    activeCount: number;
    totalLimitBytes: number;
    totalUsageBytes: number;
    totalAvailableBytes: number;
    totalMailRemainingQuota: number;
    activeWriteDriveId: string | null;
  };
}

export interface InfrastructureSnapshot {
  shards: InfrastructureShardItem[];
  drives: InfrastructureDriveItem[];
  pool: InfrastructurePoolSummary;
  checkedAt?: string;
}

export interface TeleCloudConfig {
  enabled: boolean;
  configured: boolean;
  endpointUrl: string;
  region: string;
  bucketName: string;
  accessKeyIdMask: string;
  secretAccessKeyConfigured: boolean;
  secretAccessKeyMask: string;
  keyPrefix: string;
  permanentStorageProvider: PermanentStorageProvider;
  source?: 'admin' | 'env' | 'none';
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface TeleCloudDiagnostics {
  enabled: boolean;
  configured: boolean;
  ok: boolean;
  endpointUrl?: string;
  bucketName?: string;
  region?: string;
  latencyMs?: number;
  status?: string;
  error?: string | null;
  backedUpCount?: number;
  pendingCount?: number;
}

export interface TeleDriveConfig {
  enabled: boolean;
  configured: boolean;
  edition: TeleDriveEdition;
  endpointUrl: string;
  apiTokenConfigured: boolean;
  apiTokenMask: string;
  botTokenConfigured: boolean;
  botTokenMask: string;
  channelId: string;
  apiIdConfigured?: boolean;
  apiId?: string;
  apiHashConfigured?: boolean;
  apiHashMask?: string;
  phoneNumber?: string;
  mtprotoConnected?: boolean;
  mtprotoExpired?: boolean;
  accountName?: string | null;
  accountUsername?: string | null;
  isPremiumTelegram?: boolean;
  maxFileBytes?: number;
  maxFileLabel?: string;
  permanentStorageProvider: PermanentStorageProvider;
  source?: 'admin' | 'env' | 'none';
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface TeleDriveAuthSendCodeResult {
  ok: boolean;
  authSessionId: string;
  phoneNumber: string;
  message?: string;
}

export interface TeleDriveAuthVerifyResult {
  ok: boolean;
  needsPassword?: boolean;
  authSessionId?: string;
  generatedApiToken?: string;
  endpointUrl?: string;
  channelId?: string;
  account?: {
    id: string;
    phone: string;
    username: string | null;
    name: string;
    premium: boolean;
  };
  config?: TeleDriveConfig;
  settings?: SystemSettings;
}

export interface TeleDriveDiagnostics {
  enabled: boolean;
  configured: boolean;
  ok: boolean;
  edition?: TeleDriveEdition;
  endpointUrl?: string;
  channelId?: string;
  mtprotoConnected?: boolean;
  accountLabel?: string | null;
  maxFileBytes?: number;
  latencyMs?: number;
  status?: string;
  error?: string | null;
  backedUpCount?: number;
}

export interface DiagnosticsReport {
  shards: InfrastructureShardItem[];
  drives: InfrastructureDriveItem[];
  pool?: InfrastructurePoolSummary;
  telegram: {
    configured: boolean;
    ok: boolean;
    botUsername: string | null;
    error: string | null;
    source?: 'admin' | 'env' | 'none';
    chatId?: string | null;
    autoRelayOnDriveUpload?: boolean;
    backupEnabled?: boolean;
    backedUpCount?: number;
    pendingCount?: number;
  };
  telecloud?: TeleCloudDiagnostics;
  teledrive?: TeleDriveDiagnostics;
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
  telegramBackupEnabled?: boolean;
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
  uploaded: Array<{ source: string; fileName: string; fileId?: string; telegramFileId: string; telegramMessageId?: number | null }>;
  skipped: Array<{ source: string; fileName: string; reason: string }>;
  failed: Array<{ source: string; fileName: string; error: string }>;
}

export interface BackupQueueItem extends FileBackupMetadata {
  kind: 'resource' | 'material' | 'report';
  id: number;
  title: string;
  fileName: string;
  createdAt: string;
  downloadUrl: string;
}

export interface BackupQueueResponse {
  summary: {
    totalFiles: number;
    driveBackedUpCount: number;
    telegramBackedUpCount: number;
    telegramPendingCount: number;
    telecloudBackedUpCount?: number;
  };
  items: BackupQueueItem[];
}


