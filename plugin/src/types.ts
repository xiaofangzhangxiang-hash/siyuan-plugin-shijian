export type Destination = 'native' | 'liuhui';
export interface Target {
  destination: Destination;
  liuhuiScope?: string;
  notebook?: string;
  rootId?: string;
  path?: string;
  label?: string;
  tags?: string[];
  mode?: 'document' | 'daily' | 'append';
}
export interface Rule {
  sourceId: string;
  automatic: boolean;
  target?: Target;
}
export interface TranscriptUpdate {
  updateId: string;
  messageRecordId: string;
  recordId: string;
  sourceId: string;
  messageId: string;
  target: Target;
  version: number;
  inputSha256: string;
  text: string;
  status: 'pending' | 'applied' | 'blocked';
  reason?: string;
  owner?: string;
  generation?: number;
  leaseUntil?: number;
}
export interface Attachment {
  id: string;
  name: string;
  mime: string;
  role?: 'original' | 'playback';
  size: number;
  status: 'pending' | 'ready' | 'failed';
  sha256?: string;
  error?: string;
}
export interface Message {
  id: string;
  sourceId: string;
  sourceName: string;
  messageId: string;
  type: string;
  text: string;
  title: string;
  url?: string;
  description?: string;
  createdAt: string;
  attachments: Attachment[];
  status: 'pending' | 'saved' | 'failed' | 'ignored';
  transcription?: {
    status: 'disabled' | 'queued' | 'running' | 'ready' | 'failed';
    version: number;
    inputSha256?: string;
    text?: string;
    errorCode?: string;
    retryable: boolean;
  };
  error?: string;
  operation?: {
    id: string;
    recordId: string;
    target: Target;
    owner?: string;
    contentVersion?: number;
  };
  receipt?: { recordId: string; destination: string; savedAt: string };
}
export interface Account {
  sourceId: string;
  name: string;
  bound: boolean;
  mediaPermission: string;
  error?: string;
  callbackPath: string;
}
export interface Info {
  backend?: 'cloudbase' | 'docker';
  capabilities?: {
    mediaPrepare?: boolean;
    mediaDownload?: boolean;
    messageTypes?: string[];
    imageMaxBytes?: number;
    maxMediaBytes?: number;
    mediaBudgetBytes?: number;
    voiceDownload?: boolean;
    videoDownload?: boolean;
    videoDownloadMode?: 'direct-only';
    transcription?: boolean;
    transcriptionUpdates?: boolean;
    cleanupEnabled?: boolean;
    cleanupMode?: string;
    mediaStatus?: string;
  };
  authRole?: 'client' | 'admin';
  protocol: number;
  instanceId: string;
  workspaceId: string | null;
  accounts: Account[];
}
export interface Page {
  items: Message[];
  total: number;
  nextCursor: string | null;
}
export interface Query {
  status?: string;
  source?: string;
  q?: string;
  cursor?: string;
  limit?: number;
}
export interface ConnectionProfile {
  id: string;
  name: string;
  mode: 'cloudbase' | 'docker' | 'legacy';
  url: string;
  token: string;
  instanceId?: string;
  rules: Rule[];
  interval: number;
}
export interface Config {
  version: 1;
  profiles?: ConnectionProfile[];
  activeProfileId?: string;
  url: string;
  token: string;
  workspaceId: string;
  instanceId?: string;
  rules: Rule[];
  interval: number;
}
export interface NativeNode {
  id: string;
  name: string;
  notebook: string;
  path: string;
  children?: NativeNode[];
}
export interface UIService {
  config: Config;
  info: Info | null;
  connect(url: string, token: string, confirm: boolean): Promise<Info>;
  connectProfile(profile: ConnectionProfile, confirm: boolean): Promise<Info>;
  retryTranscription(message: Message): Promise<void>;
  applyTranscription(message: Message): Promise<{ applied: number; blocked: number }>;
  list(query: Query): Promise<Page>;
  message(id: string): Promise<Message>;
  refresh(): Promise<Info>;
  save(
    message: Message,
    target: Target,
    tags: string[],
  ): Promise<{ recordId: string; confirmed: boolean }>;
  copy(
    message: Message,
    target: Target,
    tags: string[],
    confirm: boolean,
  ): Promise<{ recordId: string; confirmed: boolean }>;
  ignore(message: Message): Promise<void>;
  retry(message: Message): Promise<void>;
  bind(
    sourceId: string,
    action: 'create' | 'revoke',
    adminToken: string,
  ): Promise<{ code?: string; expiresAt?: string }>;
  notebooks(): Promise<NativeNode[]>;
  children(node: NativeNode): Promise<NativeNode[]>;
  liuhui(): { available: boolean; reason: string; scope?: string };
  settings(): void;
  saveConfig(rules: Rule[], interval: number): Promise<void>;
  recordExists(id: string): Promise<boolean>;
  open(id: string): void;
  media(attachment: Attachment): Promise<Blob>;
}
