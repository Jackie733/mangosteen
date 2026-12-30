export type HubProfileKind = "manual_url" | "local_mac" | "local_windows" | "local_wsl" | "remote_ssh";

export type ConnectionStatus =
  | "idle"
  | "connecting"
  | "online"
  | "offline"
  | "auth_required"
  | "identity_mismatch"
  | "upgrade_required";

export interface HubProfileView {
  id: string;
  name: string;
  url: string;
  kind: HubProfileKind;
  wslDistro?: string | null;
  sshTarget?: string | null;
  sshRemotePort?: number | null;
  useSshTunnel: boolean;
  hasPassword: boolean;
  isActive: boolean;
  runtimeId?: string | null;
  observedRuntimeId?: string | null;
  includeInWorkspace: boolean;
  wslKeepaliveEnabled: boolean;
  bridgeHost: string;
  apiBaseUrl?: string;
  aggregatedApiBaseUrl?: string;
  connectionStatus: ConnectionStatus;
  lastSeenAt?: number | null;
  lastError?: string | null;
  createdAt: number;
  updatedAt: number;
}

export type OobBootstrapState = "idle" | "bootstrapping" | "ready" | "error";

export interface OobStateSnapshot {
  state: OobBootstrapState;
  message?: string | null;
}

export interface DesktopInfo {
  version: string;
  platform: string;
  arch: string;
  bridgeBaseUrl?: string;
  bridgeUrl: string;
  bridgePort: number;
  activeProfileId?: string | null;
  activeProfileName?: string | null;
  activeHubUrl?: string | null;
  activeProfileKind?: HubProfileKind | null;
  activeProfileUsesSshTunnel: boolean;
  activeProfileIsLocal: boolean;
  windowProfileId?: string | null;
  windowRuntimeId?: string | null;
  windowMode?: string | null;
  workspaceMode: boolean;
  badgeManagedByDesktop: boolean;
  nativeWatcherNotifications: boolean;
  desktopNotificationsEnabled?: boolean;
  closeToTray: boolean;
  preferredEditor?: string | null;
  quickBarShortcut: string;
  oobState?: OobStateSnapshot | null;
}

export interface LocalServiceStatus {
  state: "running" | "stopped" | "unreachable" | "unknown" | string;
  detail?: string | null;
  version?: string | null;
  pid?: number | null;
}

export interface DirectConnectionStatus {
  state: ConnectionStatus;
  detail?: string | null;
  via: "loopback" | "wsl_loopback" | "ssh_tunnel" | "direct_http" | string;
}

export interface MobileExportStatus {
  state: "connected" | "disconnected" | "disabled" | "unsupported" | "unknown" | string;
  enabled: boolean;
  connected: boolean;
  configured?: boolean;
  nodeId?: string | null;
  hubUrl?: string | null;
  error?: string | null;
}

export interface WslKeepaliveStatus {
  supported: boolean;
  enabled: boolean;
  active: boolean;
  taskName?: string | null;
  distro?: string | null;
  detail?: string | null;
}

export interface WorkspaceProjectSummary {
  profileId: string;
  runtimeId?: string | null;
  profileName: string;
  id: string;
  name: string;
  root: string;
  isGeneral: boolean;
  initialized: boolean;
  isGitRepo: boolean;
  openCount: number;
  attentionCount: number;
  runningCount: number;
  online: boolean;
  stale: boolean;
}

export interface TaskDiffStats {
  filesChanged?: number;
  additions?: number;
  deletions?: number;
}

export interface WorkspaceInboxTaskItem {
  profileId: string;
  runtimeId?: string | null;
  profileName: string;
  generation?: number | null;
  projectId: string;
  projectName: string;
  isGeneral: boolean;
  taskId: string;
  id?: string;
  title: string;
  derivedStatus: string;
  isRunning: boolean;
  updatedAt: number;
  attentionReason?: string | null;
  waitingElicitationCount?: number;
  task?: {
    id?: string;
    title?: string;
    branch?: string;
    derivedStatus?: string;
    updatedAt?: number;
    diffStats?: TaskDiffStats;
  };
  _sourceOrder?: number;
}

export interface WorkspaceInboxSnapshot {
  attention: WorkspaceInboxTaskItem[];
  running: WorkspaceInboxTaskItem[];
  allActive: WorkspaceInboxTaskItem[];
  attentionCount: number;
  runningCount: number;
}

export interface ElicitationFieldOption {
  value: string;
  label?: string;
}

export interface ElicitationField {
  key: string;
  kind?: string;
  type?: string;
  secret?: boolean;
  options?: Array<string | ElicitationFieldOption>;
}

export interface WorkspaceElicitationItem {
  profileId: string;
  runtimeId?: string | null;
  profileName: string;
  generation?: number | null;
  projectId?: string | null;
  projectName?: string | null;
  taskId?: string | null;
  taskTitle?: string | null;
  runId: string;
  elicitationId: string;
  message: string;
  mode?: string | null;
  fields: ElicitationField[];
  createdAt?: number | null;
  raw?: unknown;
}

export interface WorkspaceSourceSnapshot {
  profileId: string;
  runtimeId?: string | null;
  observedRuntimeId?: string | null;
  name: string;
  kind: HubProfileKind;
  url: string;
  wslDistro?: string | null;
  sshTarget?: string | null;
  useSshTunnel: boolean;
  generation: number;
  status: ConnectionStatus;
  stale: boolean;
  lastSeenAt?: number | null;
  error?: string | null;
  hubVersion?: string | null;
  capabilities: string[];
  bridgeUrl?: string | null;
  legacyAggregatedUrl?: string | null;
  apiBaseUrl?: string;
  aggregatedApiBaseUrl?: string;
  localServiceStatus: LocalServiceStatus;
  directStatus: DirectConnectionStatus;
  mobileExportStatus: MobileExportStatus;
  keepaliveStatus: WslKeepaliveStatus;
  projects: WorkspaceProjectSummary[];
  inbox: WorkspaceInboxSnapshot;
  tasks?: WorkspaceInboxTaskItem[];
  elicitations: WorkspaceElicitationItem[];
}

export interface WorkspaceSnapshot {
  sources: WorkspaceSourceSnapshot[];
  mergedAttention: WorkspaceInboxTaskItem[];
  mergedRunning: WorkspaceInboxTaskItem[];
  mergedTasks?: WorkspaceInboxTaskItem[];
  mergedElicitations: WorkspaceElicitationItem[];
  unjoinedProfiles: HubProfileView[];
  activeProfileId?: string | null;
  badgeCount: number;
  generatedAt: number;
}

export interface JoinWorkspaceResponse {
  profile: HubProfileView;
  profiles: HubProfileView[];
  snapshot: WorkspaceSnapshot;
}

export interface LeaveWorkspaceResponse {
  profiles: HubProfileView[];
  snapshot: WorkspaceSnapshot;
}

export interface SetWslKeepaliveResponse {
  profile: HubProfileView;
  keepaliveStatus: WslKeepaliveStatus;
}

export interface HubProbeResult {
  reachable: boolean;
  authenticated: boolean;
  authRequired: boolean;
  hubVersion?: string | null;
  runtimeId?: string | null;
  capabilities: string[];
  supportsScopeLocal: boolean;
  cliRuntimeId?: string | null;
  identityMismatch: boolean;
  duplicateProfileId?: string | null;
  duplicateProfileName?: string | null;
  error?: string | null;
}

export interface SaveProfileInput {
  id?: string | null;
  name: string;
  url: string;
  password?: string | null;
  clearPassword?: boolean;
  activate?: boolean;
  kind?: HubProfileKind | null;
  wslDistro?: string | null;
  sshTarget?: string | null;
  sshRemotePort?: number | null;
  useSshTunnel?: boolean | null;
  includeInWorkspace?: boolean | null;
}

export interface ConnectWslProfileInput {
  distro: string;
  port?: number | null;
  name?: string | null;
  joinWorkspace?: boolean | null;
}

export interface SshForwardInput {
  sshTarget: string;
  remoteHost?: string | null;
  remotePort?: number | null;
  localPort?: number | null;
}

export interface MigrateDeviceRuntimeInput {
  kind: "local_wsl" | "remote_ssh";
  wslDistro?: string | null;
  sshTarget?: string | null;
  port?: number | null;
  useTunnel?: boolean | null;
  name?: string | null;
  joinWorkspace?: boolean | null;
  migrateLegacyNode?: boolean | null;
  enableMobileExport?: boolean | null;
  allowInsecureLan?: boolean | null;
  sshForward?: SshForwardInput | null;
  enableWslKeepalive?: boolean | null;
  forceUpgrade?: boolean | null;
}

export interface ProvisionResult {
  ok: boolean;
  url: string;
  version?: string | null;
  serviceMode?: string | null;
  logs: string[];
  mode?: string | null;
  migratedLegacyNode: boolean;
  mobileExportEnabled: boolean;
  upgradedBinary: boolean;
  backupDir?: string | null;
}

export interface ProvisionHubResponse {
  provision: ProvisionResult;
  profile: HubProfileView;
  profiles: HubProfileView[];
}

export interface DeviceRuntimeProvisionResponse {
  profile: HubProfileView;
  profiles: HubProfileView[];
  snapshot: WorkspaceSnapshot;
  provision: ProvisionResult;
  keepaliveStatus?: WslKeepaliveStatus | null;
  keepaliveError?: string | null;
}

export interface SetMobileExportInput {
  profileId: string;
  enabled: boolean;
  hubUrl?: string | null;
  nodeId?: string | null;
  token?: string | null;
  allowInsecureLan?: boolean | null;
  sshForward?: SshForwardInput | null;
}

export interface SetMobileExportResponse {
  profile: HubProfileView;
  mobileExportStatus: MobileExportStatus;
  snapshot: WorkspaceSnapshot;
  logs: string[];
}

export interface DesktopEnvironmentInfo {
  platform: string;
  arch: string;
  defaultLocalPort?: number;
  bundledSeedAvailable?: boolean;
  localHubReachable: boolean;
  localHubVersion?: string | null;
  localMgsPath?: string | null;
  wslDistros: string[];
  sshAvailable: boolean;
  sshHosts: string[];
}

export interface DesktopUpdateCheckResult {
  currentVersion: string;
  latestVersion?: string | null;
  updateAvailable: boolean;
  releaseUrl?: string | null;
  downloadUrl?: string | null;
  error?: string | null;
}

export interface DeepLinkCandidate {
  profileId: string;
  runtimeId: string;
  profileName: string;
  projectId: string;
  taskId?: string | null;
}

export interface DeeplinkNotice {
  kind: "unknown_runtime" | "offline" | "ambiguous" | "identity_mismatch" | string;
  message: string;
  runtimeId?: string | null;
  project?: string | null;
  task?: string | null;
  candidates: DeepLinkCandidate[];
}

export interface QuickProjectOption {
  profileId: string;
  runtimeId?: string | null;
  profileName: string;
  generation: number;
  id: string;
  name: string;
  root: string;
  nodeId: string;
  nodeName?: string | null;
  online: boolean;
  stale: boolean;
  isGeneral: boolean;
  isLocalHost?: boolean;
}

export interface QuickProjectsResponse {
  connected: boolean;
  onlineSourceCount: number;
  totalSourceCount: number;
  hubName?: string | null;
  activeProfileId?: string | null;
  activeProjectId?: string | null;
  defaultGeneralProfileId?: string | null;
  projects: QuickProjectOption[];
  error?: string | null;
}

export interface InlineAttachmentInput {
  fileName: string;
  mimeType: string;
  base64: string;
}

export interface QuickDispatchInput {
  profileId: string;
  runtimeId?: string | null;
  generation?: number | null;
  projectId: string;
  nodeId?: string | null;
  prompt: string;
  mode?: string | null;
  attachment?: InlineAttachmentInput | null;
  openMainWindow?: boolean | null;
}

export interface QuickDispatchResult {
  profileId: string;
  runtimeId: string;
  taskId: string;
  projectId: string;
  title: string;
}

export interface TraySnapshot {
  connected: boolean;
  onlineSourceCount: number;
  totalSourceCount: number;
  hubName?: string | null;
  hubUrl?: string | null;
  badgeCount: number;
  sources: WorkspaceSourceSnapshot[];
  tasks: WorkspaceInboxTaskItem[];
  elicitations: WorkspaceElicitationItem[];
  error?: string | null;
}

export interface AnswerElicitationInput {
  profileId: string;
  runtimeId?: string | null;
  generation?: number | null;
  projectId?: string | null;
  taskId?: string | null;
  runId: string;
  elicitationId: string;
  action: string;
  content?: Record<string, unknown> | null;
}

export interface AnswerElicitationResult {
  ok: boolean;
  conflict: boolean;
  unknownOutcome: boolean;
  message?: string | null;
}

export type BridgeRouteMode = "local" | "aggregated";

export interface NavigatePayload {
  view?: "inbox" | "devices" | "settings" | "workspace" | "new-task" | string | null;
  settingsSection?:
    | "general"
    | "notifications"
    | "channels"
    | "models"
    | "mcp"
    | "connections"
    | "devices"
    | "about"
    | string
    | null;
  profileId?: string | null;
  runtimeId?: string | null;
  generation?: number | null;
  mode?: BridgeRouteMode | string | null;
  apiBaseUrl?: string | null;
  project?: string | null;
  task?: string | null;
}

export interface EnsureProfileBridgeResult {
  profileId: string;
  runtimeId?: string | null;
  generation: number;
  mode: BridgeRouteMode | string;
  apiBaseUrl: string;
  status: ConnectionStatus;
}

export interface ActiveDeviceSession {
  profileId: string;
  runtimeId: string | null;
  generation: number;
  mode: BridgeRouteMode;
  apiBaseUrl: string;
  deviceName: string;
}

export interface DesktopAppPreferencesView {
  notificationsEnabled: boolean;
  outputLanguage: "auto" | "zh-CN" | "en" | string;
  outputLanguageConfigured: boolean;
  webhookEnabled: boolean;
  webhookUrl: string;
  publicBaseUrl: string;
  webhookConfigured: boolean;
  defaultGeneralProfileId?: string | null;
}

export interface UpdateAppPreferencesInput {
  notificationsEnabled?: boolean;
  outputLanguage?: "auto" | "zh-CN" | "en";
  webhookEnabled?: boolean;
  webhookUrl?: string;
  publicBaseUrl?: string;
  defaultGeneralProfileId?: string | null;
}

export interface AppSyncReport {
  syncedCount: number;
  failedProfiles: string[];
}

export interface UpdateAppPreferencesResponse {
  preferences: DesktopAppPreferencesView;
  sync: AppSyncReport;
}

export interface WebhookTestResult {
  ok: boolean;
  status?: number | null;
}

export interface SanitizedDesktopMcpServer {
  id: string;
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  command?: string | null;
  args: string[];
  cwd?: string | null;
  envKeys: string[];
  url?: string | null;
  headerKeys: string[];
  scope?: "all" | "selected";
  targetProfileIds: string[];
}

export interface DesktopMcpListResponse {
  managed: boolean;
  servers: SanitizedDesktopMcpServer[];
  sync?: AppSyncReport | null;
}

export interface UpsertDesktopMcpServerInput {
  id: string;
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  command?: string | null;
  args?: string[];
  cwd?: string | null;
  env?: Record<string, string>;
  removeEnvKeys?: string[];
  url?: string | null;
  headers?: Record<string, string>;
  removeHeaderKeys?: string[];
  scope?: "all" | "selected";
  targetProfileIds?: string[];
}

export type DesktopFeishuConnectionState =
  | "disabled"
  | "incomplete"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "failed";

export interface DesktopFeishuDefaultTarget {
  profileId: string;
  projectId: string;
}

export interface DesktopFeishuFocusView {
  profileId?: string | null;
  profileName?: string | null;
  projectId: string;
  taskId: string;
  title: string;
}

export interface DesktopFeishuSettingsView {
  enabled: boolean;
  appId: string;
  openId: string;
  defaultTarget?: DesktopFeishuDefaultTarget | null;
  secretSet: boolean;
  state: DesktopFeishuConnectionState;
  error?: string | null;
  connectedAt?: number | null;
  focus?: DesktopFeishuFocusView | null;
  conflictDevices?: string[];
}

export interface UpdateDesktopFeishuInput {
  enabled?: boolean;
  appId?: string;
  openId?: string;
  defaultTarget?: DesktopFeishuDefaultTarget | null;
  appSecret?: string;
  clearSecret?: boolean;
}
