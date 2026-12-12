import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Collection } from 'mongodb';
import { User } from '@models/User';
import { IUserService } from '@interface/IUser';
import { AccountSuspendedError, UnauthorizedError, ForbiddenError, NotFoundError, RateLimitError } from '@errors/index';
import { Logger } from '@utils/logger';
import { sessionManager } from '@services/session.service';
import { getDatabase } from '@services/mongo.service';
import { addOneCalendarMonth } from '@utils/plan.util';
import {
  decryptSensitive,
  encryptSensitive,
  ensureDataSecurityConfigured,
  hashEmail,
  hashSensitive,
  normalizeEmail
} from '@utils/dataCrypto.util';

interface RateLimitTracker {
  timestamps: number[];
  tempBlockUntil: number;
  violations: number;
  lastSeenAt: number;
  lastViolationAt: number;
}

const MAX_RATE_LIMIT_TRACKERS = 50_000;
const RATE_LIMIT_TRACKER_TTL_MS = 60 * 60 * 1000;
const RATE_LIMIT_CLEANUP_INTERVAL_MS = 60 * 1000;

// IP da conexão direta de cada requisição, registrado pelo servidor HTTP.
// Usado para identificar o cliente quando não há proxy confiável no caminho.
const requestSocketIps = new WeakMap<Request, string>();

/** Registra o IP da conexão direta de uma requisição (fornecido pelo servidor). */
export function bindRequestSocketIp(req: Request, socketIp?: string): void {
  if (socketIp) requestSocketIps.set(req, socketIp);
}
const LEGACY_AUTOBAN_REASON = 'Banido permanentemente por 3 tentativas de ataques DDoS / RateLimit violado.';
export const FREE_DAILY_LIMIT = 100;
export const BASIC_MONTHLY_LIMIT = 1500;
/** Intervalo mínimo entre rotações de chave feitas pelo próprio usuário. */
export const API_KEY_ROTATION_COOLDOWN_MS = 60_000;

export interface RotateApiKeyOptions {
  /**
   * Ignora o cooldown anti-abuso. Reservado à rotação administrativa de
   * emergência; nunca deve vir de entrada do usuário final.
   */
  bypassCooldown?: boolean;
}

export interface RotateApiKeyResult {
  apiKey: string;
  rotatedAt: string;
  rotationCount: number;
}

interface RequestRecordInput {
  method: string;
  path: string;
  status: number;
  timestamp: number;
  durationMs: number;
}

export interface RequestRecord extends RequestRecordInput {
  id: string;
}

export interface UsagePagination {
  page: number;
  limit: number;
  total: number;
  hasMore: boolean;
}

export interface UsageStats {
  daily: Array<{ date: string; count: number }>;
  recent: RequestRecord[];
  pagination: UsagePagination;
  topEndpoints: Array<{ path: string; count: number }>;
  totalRequests: number;
}

export interface UsageStatsOptions {
  page?: number;
  limit?: number;
}

interface UserDocument {
  _id: string;
  plan: User['plan'];
  role: User['role'];
  dailyRequests: number;
  lastResetDate: string;
  monthlyRequests?: number;
  lastMonthlyResetMonth?: string;
  planExpiresAt?: string;
  lastBillingOrderId?: string;
  violationCount: number;
  apiKeyHash?: string;
  apiKeyEnc?: string;
  tokenHash?: string;
  tokenEnc?: string;
  emailHash?: string;
  emailEnc?: string;
  nameEnc?: string;
  pictureEnc?: string;
  googleSubjectHash?: string;
  isSuspended?: boolean;
  suspensionType?: 'temporary' | 'permanent';
  suspendedUntil?: string;
  suspensionReasonEnc?: string;
  docsPreviewDate?: string;
  docsPreviewCount?: number;
  apiKeyRotatedAt?: string;
  apiKeyRotationCount?: number;
  createdAt?: Date;
  updatedAt?: Date;
  apiKey?: string;
  token?: string;
  email?: string;
  name?: string;
  picture?: string;
  googleSubject?: string;
  suspensionReason?: string;
}

interface PersistedUserFields {
  apiKeyHash: string;
  apiKeyEnc: string;
  emailHash: string;
  emailEnc: string;
  plan: User['plan'];
  role: User['role'];
  dailyRequests: number;
  lastResetDate: string;
  monthlyRequests: number;
  lastMonthlyResetMonth: string;
  planExpiresAt?: string;
  lastBillingOrderId?: string;
  violationCount: number;
  nameEnc?: string;
  pictureEnc?: string;
  googleSubjectHash?: string;
  isSuspended?: boolean;
  suspensionType?: 'temporary' | 'permanent';
  suspendedUntil?: string;
  suspensionReasonEnc?: string;
  docsPreviewDate?: string;
  docsPreviewCount?: number;
  apiKeyRotatedAt?: string;
  apiKeyRotationCount?: number;
}

type MutableUserFields = Omit<
  PersistedUserFields,
  'apiKeyHash' | 'apiKeyEnc' | 'emailHash' | 'emailEnc' | 'nameEnc' | 'pictureEnc' | 'googleSubjectHash'
>;

interface RequestRecordDocument {
  _id: string;
  userId: string;
  method: string;
  path: string;
  status: number;
  timestamp: Date;
  durationMs: number;
}

const REQUEST_RETENTION_SECONDS = 30 * 24 * 60 * 60;

const LEGACY_USER_FIELDS = {
  token: '',
  tokenHash: '',
  tokenEnc: '',
  apiKey: '',
  email: '',
  name: '',
  picture: '',
  googleSubject: '',
  suspensionReason: ''
} as const;

function buildMutableFields(user: User): MutableUserFields {
  const fields: MutableUserFields = {
    plan: user.plan,
    role: user.role,
    dailyRequests: user.dailyRequests,
    lastResetDate: user.lastResetDate,
    monthlyRequests: user.monthlyRequests,
    lastMonthlyResetMonth: user.lastMonthlyResetMonth,
    violationCount: user.violationCount ?? 0
  };

  if (user.planExpiresAt !== undefined) fields.planExpiresAt = user.planExpiresAt;
  if (user.lastBillingOrderId !== undefined) fields.lastBillingOrderId = user.lastBillingOrderId;

  if (user.isSuspended !== undefined) fields.isSuspended = user.isSuspended;
  if (user.suspensionType !== undefined) fields.suspensionType = user.suspensionType;
  if (user.suspendedUntil !== undefined) fields.suspendedUntil = user.suspendedUntil;
  if (user.suspensionReason !== undefined) {
    fields.suspensionReasonEnc = encryptSensitive(user.suspensionReason);
  }
  if (user.docsPreviewDate !== undefined) fields.docsPreviewDate = user.docsPreviewDate;
  if (user.docsPreviewCount !== undefined) fields.docsPreviewCount = user.docsPreviewCount;
  if (user.apiKeyRotatedAt !== undefined) fields.apiKeyRotatedAt = user.apiKeyRotatedAt;
  if (user.apiKeyRotationCount !== undefined) fields.apiKeyRotationCount = user.apiKeyRotationCount;

  return fields;
}

function buildUserFields(user: User): PersistedUserFields {
  const key = user.apiKey || user.token || '';
  return {
    ...buildMutableFields(user),
    apiKeyHash: hashSensitive(key),
    apiKeyEnc: encryptSensitive(key),
    emailHash: hashEmail(user.email),
    emailEnc: encryptSensitive(user.email),
    ...(user.name !== undefined ? { nameEnc: encryptSensitive(user.name) } : {}),
    ...(user.picture !== undefined ? { pictureEnc: encryptSensitive(user.picture) } : {}),
    ...(user.googleSubjectHash !== undefined
      ? { googleSubjectHash: user.googleSubjectHash }
      : {})
  };
}

function fromUserDocument(document: UserDocument): User {
  const apiKey = document.apiKeyEnc
    ? decryptSensitive(document.apiKeyEnc)
    : document.apiKey
    ? document.apiKey
    : document.tokenEnc
    ? decryptSensitive(document.tokenEnc)
    : document.token;

  const email = document.emailEnc
    ? decryptSensitive(document.emailEnc)
    : document.email;

  if (!apiKey) {
    throw new Error(`API Key ausente no usuário ${document._id}.`);
  }

  if (!email) {
    throw new Error(`E-mail ausente no usuário ${document._id}.`);
  }

  return {
    id: document._id,
    email,
    apiKey,
    token: apiKey,
    plan: document.plan,
    role: document.role,
    dailyRequests: document.dailyRequests,
    lastResetDate: document.lastResetDate,
    monthlyRequests: document.monthlyRequests ?? 0,
    lastMonthlyResetMonth: document.lastMonthlyResetMonth ?? new Date().toISOString().slice(0, 7),
    ...(document.planExpiresAt ? { planExpiresAt: document.planExpiresAt } : {}),
    ...(document.lastBillingOrderId ? { lastBillingOrderId: document.lastBillingOrderId } : {}),
    violationCount: document.violationCount ?? 0,
    ...(document.nameEnc
      ? { name: decryptSensitive(document.nameEnc) }
      : document.name != null
        ? { name: document.name }
        : {}),
    ...(document.pictureEnc
      ? { picture: decryptSensitive(document.pictureEnc) }
      : document.picture != null
        ? { picture: document.picture }
        : {}),
    ...(document.googleSubjectHash
      ? { googleSubjectHash: document.googleSubjectHash }
      : document.googleSubject
        ? { googleSubjectHash: hashSensitive(document.googleSubject) }
        : {}),
    ...(document.isSuspended != null ? { isSuspended: document.isSuspended } : {}),
    ...(document.suspensionType != null ? { suspensionType: document.suspensionType } : {}),
    ...(document.suspendedUntil != null ? { suspendedUntil: document.suspendedUntil } : {}),
    ...(document.suspensionReasonEnc
      ? { suspensionReason: decryptSensitive(document.suspensionReasonEnc) }
      : document.suspensionReason != null
        ? { suspensionReason: document.suspensionReason }
        : {}),
    ...(document.docsPreviewDate != null ? { docsPreviewDate: document.docsPreviewDate } : {}),
    ...(document.docsPreviewCount != null ? { docsPreviewCount: document.docsPreviewCount } : {}),
    ...(document.apiKeyRotatedAt != null ? { apiKeyRotatedAt: document.apiKeyRotatedAt } : {}),
    ...(document.apiKeyRotationCount != null ? { apiKeyRotationCount: document.apiKeyRotationCount } : {})
  };
}

function needsUserMigration(document: UserDocument): boolean {
  const hasLegacyField = (Object.keys(LEGACY_USER_FIELDS) as Array<keyof typeof LEGACY_USER_FIELDS>)
    .some(key => document[key] !== undefined);

  return (
    hasLegacyField ||
    document.monthlyRequests === undefined ||
    document.lastMonthlyResetMonth === undefined ||
    (!document.planExpiresAt && document.plan !== 'free' && document.role !== 'owner') ||
    !document.apiKeyHash ||
    !document.apiKeyEnc ||
    !document.emailHash ||
    !document.emailEnc
  );
}

function getDocsPreviewDailyLimit(): number {
  const parsed = Number(process.env.DOCS_PREVIEW_DAILY_LIMIT);

  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 100;
}

const USAGE_CACHE_TTL_MS = 5_000;
const USAGE_CACHE_MAX_ENTRIES = 2_000;

interface UsageCacheEntry {
  expiresAt: number;
  value: UsageStats;
}

export interface SeedKeys {
  ownerEmail?: string;
  ownerKey: string;
  adminKey: string;
  publicKey: string;
  generatedDevKeys: boolean;
}

/**
 * Resolve as chaves das contas semeadas a partir do ambiente.
 *
 * Sem chave configurada, nenhuma conta recebe chave conhecida: em
 * produção a conta nem é semeada (chave vazia); fora de produção é
 * gerada uma chave aleatória e efêmera para esta execução (nunca
 * registrada em log). O artefato de produção é compilado com
 * NODE_ENV=production embutido (ver scripts/build.ts), então em
 * produção este caminho nunca gera chave de desenvolvimento.
 */
export function resolveSeedKeys(env: Record<string, string | undefined>): SeedKeys {
  const isProduction = env.NODE_ENV === 'production';
  const ownerEmail = env.OWNER_EMAIL?.trim().toLowerCase() || undefined;

  let generatedDevKeys = false;
  const resolveKey = (envValue: string | undefined): string => {
    const value = envValue?.trim();
    if (value) return value;
    if (isProduction) return '';
    generatedDevKeys = true;
    return `orb_${randomBytes(24).toString('hex')}`;
  };

  return {
    ownerEmail,
    ownerKey: ownerEmail ? resolveKey(env.OWNER_API_KEY) : '',
    adminKey: resolveKey(env.ADMIN_API_KEY),
    publicKey: resolveKey(env.PUBLIC_API_KEY),
    generatedDevKeys
  };
}

class UserDatabase implements IUserService {
  private users: Map<string, User> = new Map();
  private usersById: Map<string, User> = new Map();
  private tokenRateLimits: Map<string, RateLimitTracker> = new Map();
  private fingerprintRateLimits: Map<string, RateLimitTracker> = new Map();
  private lastRateLimitCleanupAt = 0;
  private requestHistory: Map<string, RequestRecord[]> = new Map();
  private requestDailyUsage: Map<string, Map<string, number>> = new Map();
  private requestEndpointUsage: Map<string, Map<string, number>> = new Map();
  private usageCache: Map<string, UsageCacheEntry> = new Map();
  private usageInflight: Map<string, Promise<UsageStats>> = new Map();
  private apiKeyRotationsInFlight: Set<string> = new Set();
  private usersCollection: Collection<UserDocument> | null = null;
  private requestCollection: Collection<RequestRecordDocument> | null = null;

  constructor() {
    this.seedDefaultUsersInMemory();
  }

  private getDefaultSeeds(): User[] {
    // NODE_ENV é lido por acesso direto para o bundler embutir o valor
    // de produção no binário compilado (ver scripts/build.ts); passar
    // só o objeto process.env não seria substituído.
    const { ownerEmail, ownerKey, adminKey, publicKey, generatedDevKeys } = resolveSeedKeys({
      ...process.env,
      NODE_ENV: process.env.NODE_ENV
    });
    if (generatedDevKeys) {
      Logger.warning('Chaves de desenvolvimento foram geradas para esta execução; configure as variáveis de ambiente para chaves estáveis.', 'Seed');
    }

    const seeds: User[] = [
      ...(ownerEmail ? [{
        id: 'usr-owner-01',
        email: ownerEmail,
        apiKey: ownerKey,
        token: ownerKey,
        plan: 'gold' as const,
        role: 'owner' as const,
        dailyRequests: 0,
        lastResetDate: this.getTodayDateString(),
        monthlyRequests: 0,
        lastMonthlyResetMonth: this.getCurrentMonthString(),
        planExpiresAt: undefined,
        violationCount: 0
      }] : []),
      {
        id: 'usr-admin-01',
        email: 'admin@orbit.com',
        apiKey: adminKey,
        token: adminKey,
        plan: 'basic',
        role: 'admin',
        dailyRequests: 0,
        lastResetDate: this.getTodayDateString(),
        monthlyRequests: 0,
        lastMonthlyResetMonth: this.getCurrentMonthString(),
        planExpiresAt: addOneCalendarMonth().toISOString(),
        violationCount: 0
      },
      {
        id: 'usr-free-01',
        email: 'user@free.com',
        apiKey: publicKey,
        token: publicKey,
        plan: 'free',
        role: 'public',
        dailyRequests: 0,
        lastResetDate: this.getTodayDateString(),
        monthlyRequests: 0,
        lastMonthlyResetMonth: this.getCurrentMonthString(),
        violationCount: 0
      }
    ];

    return seeds.filter(seed => Boolean(seed.apiKey || seed.token));
  }

  private seedDefaultUsersInMemory(): void {
    for (const seed of this.getDefaultSeeds()) {
      this.addUserInMemory(seed);
    }
  }

  private addUserInMemory(user: User): User {
    user.violationCount = user.violationCount || 0;
    const key = user.apiKey || user.token || '';
    const existingId = key ? this.users.get(key)?.id : undefined;
    user.apiKey = key;
    user.token = key;
    if (existingId && existingId !== user.id) this.usersById.delete(existingId);
    this.users.set(key, user);
    this.usersById.set(user.id, user);
    return user;
  }

  public async init(): Promise<void> {
    const mongoDatabase = getDatabase();

    if (!mongoDatabase) {
      Logger.warning('Persistência MongoDB desativada; usando memória.', 'MongoDB');
      return;
    }

    ensureDataSecurityConfigured();

    this.usersCollection = mongoDatabase.collection<UserDocument>('users');
    this.requestCollection = mongoDatabase.collection<RequestRecordDocument>('request_records');

    await this.dropLegacyIndexes();

    const documents = await this.usersCollection.find({}).toArray();

    this.users.clear();
    this.usersById.clear();

    for (const document of documents) {
      const user = fromUserDocument(document);
      if (document.monthlyRequests === undefined) {
        const monthStart = new Date();
        monthStart.setUTCDate(1);
        monthStart.setUTCHours(0, 0, 0, 0);
        user.monthlyRequests = this.requestCollection
          ? await this.requestCollection.countDocuments({
              userId: user.id,
              timestamp: { $gte: monthStart }
            })
          : 0;
      }
      if (user.plan !== 'free' && user.role !== 'owner' && !user.planExpiresAt) {
        user.planExpiresAt = addOneCalendarMonth().toISOString();
      }
      const wasRateLimitAutoBanned = user.isSuspended && user.suspensionReason === LEGACY_AUTOBAN_REASON;
      if (wasRateLimitAutoBanned) {
        user.isSuspended = false;
        user.suspensionReason = undefined;
        user.violationCount = 0;
      }
      this.addUserInMemory(user);

      if (wasRateLimitAutoBanned || needsUserMigration(document)) {
        await this.persistUser(user);
      }
    }

    await this.createIndexes();

    const ownerEmail = process.env.OWNER_EMAIL?.trim().toLowerCase();
    if (ownerEmail) {
      for (const user of this.users.values()) {
        const isConfiguredOwner = user.email.trim().toLowerCase() === ownerEmail;
        const nextRole = isConfiguredOwner ? 'owner' : user.role === 'owner' ? 'public' : user.role;
        const nextPlan = isConfiguredOwner ? 'gold' : user.plan;
        if (user.role === nextRole && user.plan === nextPlan) continue;
        user.role = nextRole;
        user.plan = nextPlan;
        await this.saveUser(user);
      }
    }

    for (const seed of this.getDefaultSeeds()) {
      if (this.findById(seed.id) || this.findByEmail(seed.email)) continue;
      await this.addUser(seed);
    }

    Logger.success(
      `MongoDB pronto: ${this.users.size} usuário(s) carregado(s).`,
      'MongoDB'
    );
  }

  private async dropLegacyIndexes(): Promise<void> {
    if (!this.usersCollection) return;

    for (const indexName of ['token_1', 'tokenHash_1', 'email_1', 'googleSubject_1']) {
      try {
        await this.usersCollection.dropIndex(indexName);
      } catch (error) {
        const code = (error as { code?: number }).code;

        if (code !== 26 && code !== 27) throw error;
      }
    }
  }

  private async createIndexes(): Promise<void> {
    if (!this.usersCollection || !this.requestCollection) return;

    await Promise.all([
      this.usersCollection.createIndex({ apiKeyHash: 1 }, { unique: true }),
      this.usersCollection.createIndex({ emailHash: 1 }),
      this.usersCollection.createIndex(
        { googleSubjectHash: 1 },
        {
          unique: true,
          partialFilterExpression: { googleSubjectHash: { $type: 'string' } }
        }
      ),
      this.requestCollection.createIndex({ userId: 1, timestamp: -1 }),
      this.requestCollection.createIndex(
        { timestamp: 1 },
        { expireAfterSeconds: REQUEST_RETENTION_SECONDS }
      )
    ]);
  }

  public async addUser(user: User): Promise<User> {
    this.addUserInMemory(user);

    try {
      await this.persistUser(user);
    } catch (error) {
      this.users.delete(user.apiKey || user.token || '');
      if (this.usersById.get(user.id) === user) this.usersById.delete(user.id);
      throw error;
    }

    return user;
  }

  public async saveUser(user: User): Promise<void> {
    const key = user.apiKey || user.token || '';
    user.apiKey = key;
    user.token = key;
    await this.persistUser(user);
    const current = this.usersById.get(user.id);
    if (current && current !== user) {
      this.users.delete(current.apiKey || current.token || '');
    }
    for (const [existingKey, existingUser] of this.users) {
      if (existingUser.id === user.id && existingKey !== key) this.users.delete(existingKey);
    }
    this.users.set(key, user);
    this.usersById.set(user.id, user);
  }

  private async persistUser(user: User, includeSensitive: boolean = true): Promise<void> {
    if (!this.usersCollection) return;

    const now = new Date();
    const fields = includeSensitive
      ? buildUserFields(user)
      : buildMutableFields(user);
    const unsetFields: Record<string, ''> = { ...LEGACY_USER_FIELDS };

    if (user.planExpiresAt === undefined) unsetFields.planExpiresAt = '';
    if (user.suspensionType === undefined) unsetFields.suspensionType = '';
    if (user.suspendedUntil === undefined) unsetFields.suspendedUntil = '';

    if (includeSensitive) {
      if (user.name === undefined) unsetFields.nameEnc = '';
      if (user.picture === undefined) unsetFields.pictureEnc = '';
      if (user.googleSubjectHash === undefined) unsetFields.googleSubjectHash = '';
      if (user.suspensionReason === undefined) unsetFields.suspensionReasonEnc = '';
    }

    await this.usersCollection.updateOne(
      { _id: user.id },
      {
        $set: {
          ...fields,
          updatedAt: now
        },
        $setOnInsert: {
          createdAt: now
        },
        $unset: unsetFields
      },
      { upsert: includeSensitive }
    );
  }

  private scheduleUserSave(user: User): void {
    if (!this.usersCollection) return;

    void this.persistUser(user, false).catch(error => {
      const message = error instanceof Error ? error.message : String(error);
      Logger.error(`Falha ao salvar usuário ${user.id}: ${message}`, 'MongoDB');
    });
  }

  private getTodayDateString(): string {
    return new Date().toISOString().split('T')[0];
  }

  private getCurrentMonthString(): string {
    return new Date().toISOString().slice(0, 7);
  }

  public findByApiKey(apiKey: string): User | undefined {
    return this.users.get(apiKey);
  }

  public findByToken(token: string): User | undefined {
    return this.findByApiKey(token);
  }

  public findById(id: string): User | undefined {
    return this.usersById.get(id);
  }

  public refreshDailyRequests(user: User): User {
    const today = this.getTodayDateString();
    const month = this.getCurrentMonthString();
    let changed = false;

    if (user.lastResetDate !== today) {
      user.dailyRequests = 0;
      user.lastResetDate = today;
      changed = true;
    }

    if (user.monthlyRequests === undefined || user.lastMonthlyResetMonth !== month) {
      user.monthlyRequests = user.lastMonthlyResetMonth === month ? user.monthlyRequests ?? 0 : 0;
      user.lastMonthlyResetMonth = month;
      changed = true;
    }

    if (changed) {
      this.scheduleUserSave(user);
    }

    return user;
  }

  public refreshUserPlan(user: User): User {
    this.refreshDailyRequests(user);

    if (
      user.role !== 'owner' &&
      user.plan !== 'free' &&
      user.planExpiresAt &&
      Date.parse(user.planExpiresAt) <= Date.now()
    ) {
      user.plan = 'free';
      this.scheduleUserSave(user);
    }

    return user;
  }

  public refreshUserSuspension(user: User): User {
    if (user.isSuspended && user.suspensionType === 'temporary') {
      const expiry = user.suspendedUntil ? Date.parse(user.suspendedUntil) : NaN;
      // Fail closed for malformed/missing expiry; only a valid elapsed deadline unlocks the account.
      if (!Number.isFinite(expiry)) {
        user.suspensionType = 'permanent';
        user.suspendedUntil = undefined;
        this.scheduleUserSave(user);
      } else if (expiry <= Date.now()) {
        user.isSuspended = false;
        user.suspensionType = undefined;
        user.suspendedUntil = undefined;
        user.suspensionReason = undefined;
        this.scheduleUserSave(user);
      }
    }
    return user;
  }

  public async activatePaidPlanFromOrder(userId: string, plan: 'basic' | 'gold', orderId: string): Promise<void> {
    const user = this.findById(userId);
    if (!user || user.lastBillingOrderId === orderId) return;

    const now = new Date();
    const parsedExpiry = user.plan !== 'free' && user.planExpiresAt ? Date.parse(user.planExpiresAt) : NaN;
    const currentExpiry = Number.isFinite(parsedExpiry) ? new Date(Math.max(now.getTime(), parsedExpiry)) : now;
    const nextExpiry = addOneCalendarMonth(currentExpiry).toISOString();

    if (this.usersCollection) {
      const claim = await this.usersCollection.updateOne(
        { _id: user.id, lastBillingOrderId: { $ne: orderId } },
        { $set: { lastBillingOrderId: orderId, plan, planExpiresAt: nextExpiry, monthlyRequests: 0, lastMonthlyResetMonth: this.getCurrentMonthString(), updatedAt: now } }
      );
      if (claim.modifiedCount !== 1) return;
    }
    user.plan = plan;
    user.planExpiresAt = nextExpiry;
    user.lastBillingOrderId = orderId;
    user.monthlyRequests = 0;
    user.lastMonthlyResetMonth = this.getCurrentMonthString();
    await this.saveUser(user);
  }

  public findByEmail(email: string): User | undefined {
    const normalized = normalizeEmail(email);

    return Array.from(this.users.values()).find(
      u => normalizeEmail(u.email) === normalized
    );
  }

  public findByGoogleSubject(subject: string): User | undefined {
    const subjectHash = hashSensitive(subject);

    return Array.from(this.users.values()).find(
      u => u.googleSubjectHash === subjectHash
    );
  }

  public generateApiKey(): string {
    return `orb_${randomBytes(32).toString('base64url')}`;
  }

  public generateToken(): string {
    return this.generateApiKey();
  }

  public generateId(): string {
    return `usr-${randomUUID()}`;
  }

  /**
   * Rotaciona a chave de API de um usuário revogando a anterior de imediato.
   *
   * Não há janela de graça: o caso de uso é vazamento, e manter a chave
   * antiga válida — mesmo por minutos — manteria o acesso de quem a obteve.
   * A nova chave (256 bits) é persistida antes da troca em memória; se a
   * persistência falhar, a chave antiga continua sendo a válida e nada muda.
   * A auditoria registra apenas identificadores, instante e contagem — nunca
   * o valor de qualquer chave.
   */
  public async rotateApiKey(
    userId: string,
    actorId: string,
    options: RotateApiKeyOptions = {}
  ): Promise<RotateApiKeyResult> {
    const user = this.findById(userId);
    if (!user) throw new NotFoundError('Usuário não encontrado.');

    if (this.apiKeyRotationsInFlight.has(userId)) {
      throw new RateLimitError('Uma rotação de chave já está em andamento para esta conta. Aguarde e tente novamente.', 1);
    }

    const now = Date.now();
    if (!options.bypassCooldown && user.apiKeyRotatedAt) {
      const lastRotationAt = Date.parse(user.apiKeyRotatedAt);
      if (Number.isFinite(lastRotationAt)) {
        const elapsedMs = now - lastRotationAt;
        if (elapsedMs < API_KEY_ROTATION_COOLDOWN_MS) {
          const retryAfterSeconds = Math.max(1, Math.ceil((API_KEY_ROTATION_COOLDOWN_MS - elapsedMs) / 1000));
          Logger.warning(
            `Rotação de chave recusada por cooldown: usuário ${userId}, ator ${actorId}, tente novamente em ${retryAfterSeconds}s.`,
            'ApiKeyRotation'
          );
          throw new RateLimitError(
            'A chave foi rotacionada há pouco. Aguarde um minuto antes de rotacionar novamente.',
            retryAfterSeconds
          );
        }
      }
    }

    this.apiKeyRotationsInFlight.add(userId);
    try {
      const nextKey = this.generateApiKey();
      const rotatedAt = new Date(now).toISOString();
      const rotationCount = (user.apiKeyRotationCount ?? 0) + 1;
      const candidate: User = {
        ...user,
        apiKey: nextKey,
        token: nextKey,
        apiKeyRotatedAt: rotatedAt,
        apiKeyRotationCount: rotationCount
      };

      // Persiste primeiro: em caso de falha, memória e chave antiga ficam intactas.
      await this.persistUser(candidate);

      // Troca em memória e revogação imediata de qualquer chave anterior da conta.
      for (const [existingKey, existingUser] of this.users) {
        if (existingUser.id === userId && existingKey !== nextKey) this.users.delete(existingKey);
      }
      user.apiKey = nextKey;
      user.token = nextKey;
      user.apiKeyRotatedAt = rotatedAt;
      user.apiKeyRotationCount = rotationCount;
      this.users.set(nextKey, user);
      this.usersById.set(userId, user);

      Logger.info(
        `Chave de API rotacionada: usuário ${userId}, ator ${actorId}, em ${rotatedAt}, total de rotações ${rotationCount}. Chave anterior revogada imediatamente.`,
        'ApiKeyRotation'
      );

      return { apiKey: nextKey, rotatedAt, rotationCount };
    } finally {
      this.apiKeyRotationsInFlight.delete(userId);
    }
  }

  public getAllUsers(): User[] {
    return Array.from(this.users.values());
  }

  public async deleteUserById(id: string): Promise<boolean> {
    const user = this.findById(id);

    if (!user) return false;

    if (this.usersCollection) {
      await this.usersCollection.deleteOne({ _id: id });
    }

    if (this.requestCollection) {
      await this.requestCollection.deleteMany({ userId: id });
    }

    await sessionManager.destroyByUserId(id);

    this.users.delete(user.apiKey || user.token || '');
    this.usersById.delete(id);
    this.requestHistory.delete(id);
    this.requestDailyUsage.delete(id);
    this.requestEndpointUsage.delete(id);
    this.invalidateUsageCache(id);

    return true;
  }

  public recordRequest(userId: string, input: RequestRecordInput): void {
    const record: RequestRecord = {
      id: `req_${randomUUID()}`,
      ...input
    };

    const history = this.requestHistory.get(userId) ?? [];
    history.push(record);

    if (history.length > 200) {
      history.splice(0, history.length - 200);
    }

    this.requestHistory.set(userId, history);

    const date = new Date(input.timestamp).toISOString().split('T')[0];
    let daily = this.requestDailyUsage.get(userId);

    if (!daily) {
      daily = new Map();
      this.requestDailyUsage.set(userId, daily);
    }

    daily.set(date, (daily.get(date) ?? 0) + 1);

    let endpoints = this.requestEndpointUsage.get(userId);

    if (!endpoints) {
      endpoints = new Map();
      this.requestEndpointUsage.set(userId, endpoints);
    }

    endpoints.set(input.path, (endpoints.get(input.path) ?? 0) + 1);
    this.invalidateUsageCache(userId);

    if (!this.requestCollection) return;

    void this.requestCollection.insertOne({
      _id: record.id,
      userId,
      method: record.method,
      path: record.path,
      status: record.status,
      timestamp: new Date(record.timestamp),
      durationMs: record.durationMs
    }).catch(error => {
      const message = error instanceof Error ? error.message : String(error);
      Logger.error(`Falha ao salvar histórico de requisições: ${message}`, 'MongoDB');
    });
  }

  private invalidateUsageCache(userId: string): void {
    const prefix = `${userId}:`;

    for (const key of this.usageCache.keys()) {
      if (key.startsWith(prefix)) this.usageCache.delete(key);
    }

    for (const key of this.usageInflight.keys()) {
      if (key.startsWith(prefix)) this.usageInflight.delete(key);
    }
  }

  public async getUsageStats(
    userId: string,
    days: number = 14,
    options: UsageStatsOptions = {}
  ): Promise<UsageStats> {
    const normalizedDays = Number.isFinite(days) ? Math.floor(days) : 14;
    const safeDays = Math.min(30, Math.max(1, normalizedDays));
    const requestedPage = options.page ?? 1;
    const requestedLimit = options.limit ?? 10;
    const page = Number.isFinite(requestedPage) ? Math.max(1, Math.floor(requestedPage)) : 1;
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(50, Math.max(1, Math.floor(requestedLimit)))
      : 10;

    const cacheKey = `${userId}:${safeDays}:${page}:${limit}`;
    const cached = this.usageCache.get(cacheKey);

    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }

    const pending = this.usageInflight.get(cacheKey);
    if (pending) return pending;

    const request = (async (): Promise<UsageStats> => {
      let stats: UsageStats;

      if (this.requestCollection) {
        try {
          stats = await this.getUsageStatsFromMongo(userId, safeDays, page, limit);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          Logger.error(`Falha ao consultar uso no MongoDB: ${message}`, 'MongoDB');
          stats = this.getUsageStatsFromMemory(userId, safeDays, page, limit);
        }
      } else {
        stats = this.getUsageStatsFromMemory(userId, safeDays, page, limit);
      }

      this.usageCache.set(cacheKey, {
        expiresAt: Date.now() + USAGE_CACHE_TTL_MS,
        value: stats
      });

      while (this.usageCache.size > USAGE_CACHE_MAX_ENTRIES) {
        const oldest = this.usageCache.keys().next().value;
        if (oldest === undefined) break;
        this.usageCache.delete(oldest);
      }

      return stats;
    })();

    this.usageInflight.set(cacheKey, request);
    const release = () => {
      if (this.usageInflight.get(cacheKey) === request) this.usageInflight.delete(cacheKey);
    };
    void request.then(release, release);

    return request;
  }

  private async getUsageStatsFromMongo(
    userId: string,
    safeDays: number,
    page: number,
    limit: number
  ): Promise<UsageStats> {
    if (!this.requestCollection) {
      return this.getUsageStatsFromMemory(userId, safeDays, page, limit);
    }

    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    since.setUTCDate(since.getUTCDate() - (safeDays - 1));
    const skip = (page - 1) * limit;

    const [facet] = await this.requestCollection.aggregate<{
      daily: Array<{ _id: string; count: number }>;
      recent: RequestRecordDocument[];
      top: Array<{ _id: string; count: number }>;
      total: Array<{ count: number }>;
    }>([
      { $match: { userId } },
      {
        $facet: {
          daily: [
            { $match: { timestamp: { $gte: since } } },
            {
              $group: {
                _id: {
                  $dateToString: {
                    format: '%Y-%m-%d',
                    date: '$timestamp',
                    timezone: 'UTC'
                  }
                },
                count: { $sum: 1 }
              }
            }
          ],
          recent: [
            { $sort: { timestamp: -1 } },
            { $skip: skip },
            { $limit: limit }
          ],
          top: [
            { $group: { _id: '$path', count: { $sum: 1 } } },
            { $sort: { count: -1 } },
            { $limit: 6 }
          ],
          total: [{ $count: 'count' }]
        }
      }
    ]).toArray();

    const dailyRows = facet?.daily ?? [];
    const recentDocuments = facet?.recent ?? [];
    const topRows = facet?.top ?? [];
    const totalRequests = facet?.total[0]?.count ?? 0;

    const dailyCounts = new Map(dailyRows.map(row => [row._id, row.count]));
    const daily: Array<{ date: string; count: number }> = [];
    const cursor = new Date();
    cursor.setUTCHours(0, 0, 0, 0);

    for (let offset = safeDays - 1; offset >= 0; offset--) {
      const date = new Date(cursor);
      date.setUTCDate(cursor.getUTCDate() - offset);
      const key = date.toISOString().split('T')[0];
      daily.push({ date: key, count: dailyCounts.get(key) ?? 0 });
    }

    const recent: RequestRecord[] = recentDocuments.map(document => ({
      id: document._id,
      method: document.method,
      path: document.path,
      status: document.status,
      timestamp: document.timestamp.getTime(),
      durationMs: document.durationMs
    }));

    return {
      daily,
      recent,
      pagination: {
        page,
        limit,
        total: totalRequests,
        hasMore: skip + recent.length < totalRequests
      },
      topEndpoints: topRows.map(row => ({ path: row._id, count: row.count })),
      totalRequests
    };
  }

  private getUsageStatsFromMemory(
    userId: string,
    safeDays: number,
    page: number,
    limit: number
  ): UsageStats {
    const dailyUsage = this.requestDailyUsage.get(userId) ?? new Map<string, number>();
    const daily: Array<{ date: string; count: number }> = [];
    const cursor = new Date();
    cursor.setUTCHours(0, 0, 0, 0);

    for (let offset = safeDays - 1; offset >= 0; offset--) {
      const date = new Date(cursor);
      date.setUTCDate(cursor.getUTCDate() - offset);
      const key = date.toISOString().split('T')[0];
      daily.push({ date: key, count: dailyUsage.get(key) ?? 0 });
    }

    const history = [...(this.requestHistory.get(userId) ?? [])]
      .sort((a, b) => b.timestamp - a.timestamp);
    const recentTotal = history.length;
    const skip = (page - 1) * limit;
    const recent = history.slice(skip, skip + limit);

    const topEndpoints = Array.from(
      (this.requestEndpointUsage.get(userId) ?? new Map<string, number>()).entries()
    )
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([path, count]) => ({ path, count }));

    const totalRequests = Array.from(dailyUsage.values()).reduce(
      (total, count) => total + count,
      0
    );

    return {
      daily,
      recent,
      pagination: {
        page,
        limit,
        total: recentTotal,
        hasMore: skip + recent.length < recentTotal
      },
      topEndpoints,
      totalRequests
    };
  }

  public generateFingerprint(req: Request, socketIp?: string): string {
    // Só confie em cf-connecting-ip atrás de proxy conhecido (mesma condição
    // usada no limite de autenticação); sem proxy confiável, use o IP da
    // conexão direta. Nunca confie em X-Forwarded-For controlado pelo cliente.
    const trustedProxy = process.env.RENDER === 'true';
    const directIp = socketIp?.trim() || requestSocketIps.get(req) || '';
    const clientIp = trustedProxy
      ? req.headers.get('cf-connecting-ip')?.trim() || directIp || 'unknown-client'
      : directIp || 'unknown-client';
    const userAgent = req.headers.get('user-agent') || 'unknown-ua';
    const acceptLang = req.headers.get('accept-language') || 'unknown-lang';
    const acceptEnc = req.headers.get('accept-encoding') || 'unknown-enc';
    const rawSignature = `${clientIp}|${userAgent}|${acceptLang}|${acceptEnc}`;
    return `fp_${createHash('sha256').update(rawSignature).digest('hex')}`;
  }

  private cleanupRateLimitTrackers(now: number): void {
    if (now - this.lastRateLimitCleanupAt < RATE_LIMIT_CLEANUP_INTERVAL_MS) return;
    this.lastRateLimitCleanupAt = now;

    for (const [key, tracker] of this.tokenRateLimits) {
      if (now - tracker.lastSeenAt > RATE_LIMIT_TRACKER_TTL_MS && now >= tracker.tempBlockUntil) {
        this.tokenRateLimits.delete(key);
      }
    }
    for (const [key, tracker] of this.fingerprintRateLimits) {
      if (now - tracker.lastSeenAt > RATE_LIMIT_TRACKER_TTL_MS && now >= tracker.tempBlockUntil) {
        this.fingerprintRateLimits.delete(key);
      }
    }
  }

  private getRateLimitTracker(
    trackers: Map<string, RateLimitTracker>,
    key: string,
    now: number
  ): RateLimitTracker {
    let tracker = trackers.get(key);
    if (tracker) {
      tracker.lastSeenAt = now;
      trackers.delete(key);
      trackers.set(key, tracker);
      return tracker;
    }

    while (trackers.size >= MAX_RATE_LIMIT_TRACKERS) {
      const oldest = trackers.keys().next().value;
      if (oldest === undefined) break;
      trackers.delete(oldest);
    }

    tracker = { timestamps: [], tempBlockUntil: 0, violations: 0, lastSeenAt: now, lastViolationAt: 0 };
    trackers.set(key, tracker);
    return tracker;
  }

  public checkRateLimitAndDDoS(user: User, limiterKey: string, fingerprint: string): void {
    const now = Date.now();
    this.cleanupRateLimitTrackers(now);
    const fpTracker = this.getRateLimitTracker(this.fingerprintRateLimits, fingerprint, now);

    if (now < fpTracker.tempBlockUntil) {
      const remainingSec = Math.ceil((fpTracker.tempBlockUntil - now) / 1000);
      throw new RateLimitError('Muitas requisições. Aguarde um pouco e tente novamente.', remainingSec);
    }

    const tokenTracker = this.getRateLimitTracker(this.tokenRateLimits, limiterKey, now);

    if (now < tokenTracker.tempBlockUntil) {
      const remainingSec = Math.ceil((tokenTracker.tempBlockUntil - now) / 1000);
      throw new RateLimitError('Muitas requisições. Aguarde um pouco e tente novamente.', remainingSec);
    }

    tokenTracker.timestamps = tokenTracker.timestamps.filter(t => now - t < 10000);
    fpTracker.timestamps = fpTracker.timestamps.filter(t => now - t < 10000);

    tokenTracker.timestamps.push(now);
    fpTracker.timestamps.push(now);

    if (tokenTracker.timestamps.length > 15 || fpTracker.timestamps.length > 20) {
      tokenTracker.violations += 1;
      fpTracker.violations += 1;
      if (now - tokenTracker.lastViolationAt > 30 * 60 * 1000) tokenTracker.violations = 1;
      if (now - fpTracker.lastViolationAt > 30 * 60 * 1000) fpTracker.violations = 1;
      tokenTracker.lastViolationAt = now;
      fpTracker.lastViolationAt = now;

      const violations = Math.max(tokenTracker.violations, fpTracker.violations);
      const blockDurationMs = Math.min(30 * 60 * 1000, 60_000 * 2 ** Math.min(violations - 1, 5));
      tokenTracker.tempBlockUntil = now + blockDurationMs;
      fpTracker.tempBlockUntil = now + blockDurationMs;
      Logger.warning(`Limite de requisições excedido para usuário ${user.id}; bloqueio temporário de ${Math.ceil(blockDurationMs / 1000)}s.`, 'RateLimit');
      throw new RateLimitError('Muitas requisições. Aguarde um pouco e tente novamente.', Math.ceil(blockDurationMs / 1000));
    }
  }

  public validateUserAccess(user: User, limiterKey: string, req: Request, consumeToken: boolean = true): User {
    this.refreshUserSuspension(user);
    if (user.isSuspended) {
      throw new AccountSuspendedError(`Esta conta está suspensa. Motivo: ${user.suspensionReason || 'Violação das diretrizes'}`, user.suspensionType !== 'temporary');
    }

    const fingerprint = this.generateFingerprint(req);
    this.checkRateLimitAndDDoS(user, limiterKey, fingerprint);

    this.refreshUserPlan(user);

    if (!consumeToken) {
      return user;
    }

    if (user.plan === 'free' && user.dailyRequests >= FREE_DAILY_LIMIT) {
      throw new ForbiddenError('Limite diário de 100 requisições do plano Free atingido. Reseta às 00:00.');
    }

    if (user.plan === 'basic' && user.monthlyRequests >= BASIC_MONTHLY_LIMIT) {
      throw new ForbiddenError('Limite mensal de 1.500 requisições do plano Basic atingido. O limite é renovado no início do próximo mês.');
    }

    user.dailyRequests += 1;
    user.monthlyRequests += 1;
    this.scheduleUserSave(user);
    return user;
  }

  public validatePreviewAccess(user: User, req: Request): User {
    this.refreshUserPlan(user);
    this.refreshUserSuspension(user);

    if (user.isSuspended) {
      throw new AccountSuspendedError(`Esta conta está suspensa. Motivo: ${user.suspensionReason || 'Violação das diretrizes'}`, user.suspensionType !== 'temporary');
    }

    const fingerprint = this.generateFingerprint(req);
    this.checkRateLimitAndDDoS(user, `preview:${user.id}`, fingerprint);

    const limit = getDocsPreviewDailyLimit();
    const today = this.getTodayDateString();

    if (user.docsPreviewDate !== today) {
      user.docsPreviewDate = today;
      user.docsPreviewCount = 1;
      this.scheduleUserSave(user);
      return user;
    }

    if ((user.docsPreviewCount ?? 0) >= limit) {
      throw new ForbiddenError(`Limite diário de ${limit} pré-visualizações da documentação atingido. Tente novamente amanhã.`);
    }

    user.docsPreviewCount = (user.docsPreviewCount ?? 0) + 1;
    this.scheduleUserSave(user);
    return user;
  }

  public validateAndIncrementApiKey(apiKey: string, req: Request, consumeToken: boolean = true): User {
    const user = this.findByApiKey(apiKey);

    if (!user) {
      throw new UnauthorizedError('API Key inválida.');
    }

    return this.validateUserAccess(user, `api:${apiKey}`, req, consumeToken);
  }

  public validateAndIncrementToken(token: string, req: Request, consumeToken: boolean = true): User {
    return this.validateAndIncrementApiKey(token, req, consumeToken);
  }
}

export const db = new UserDatabase();
