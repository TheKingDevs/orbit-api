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
/**
 * Fuso da janela do dia e do mês do contador. A cota diária renova à
 * meia-noite de São Paulo, como a mensagem ao usuário diz — em UTC ela
 * zerava às 21h locais, no meio da noite de quem usa.
 */
export const DAY_TIME_ZONE = 'America/Sao_Paulo';

const dayKeyFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: DAY_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

/** Data (AAAA-MM-DD) do instante no fuso da janela do dia. */
export function getDayKey(date: Date = new Date()): string {
  const parts = dayKeyFormatter.formatToParts(date);
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** Mês (AAAA-MM) do instante no fuso da janela do dia. */
export function getMonthKey(date: Date = new Date()): string {
  return getDayKey(date).slice(0, 7);
}

/** Últimas `days` datas da janela, da mais antiga para hoje. */
function recentDayKeys(days: number): string[] {
  const [year, month, day] = getDayKey().split('-').map(Number);
  const keys: string[] = [];
  for (let offset = days - 1; offset >= 0; offset--) {
    const date = new Date(Date.UTC(year, month - 1, day - offset));
    keys.push(date.toISOString().split('T')[0]);
  }
  return keys;
}

/** Cota diária consumida sempre inteira entre 0 e o limite gratuito. */
export function sanitizeDailyQuotaUsed(value: number | undefined, dailyRequests: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    // Registro antigo, sem o campo: a cota consumida era o próprio
    // contador do dia, limitado ao teto gratuito.
    return Math.min(FREE_DAILY_LIMIT, Math.max(0, Math.floor(dailyRequests) || 0));
  }
  return Math.min(FREE_DAILY_LIMIT, Math.max(0, Math.floor(value)));
}

/**
 * Recibo do que uma requisição cobrada consumiu, para o estorno
 * (cache integral ou falha do servidor/origem) devolver exatamente
 * aquilo — cota do dia ou crédito pago — sem inferir pelo estado
 * atual da conta e sem fazer o contador do dia cair.
 */
export interface ChargeReceipt {
  kind: 'free-quota' | 'credits' | 'none';
  /** Janela do dia em que a cobrança aconteceu. */
  date: string;
}

const chargeReceipts = new WeakMap<Request, ChargeReceipt>();
/** Recibos já estornados: cada cobrança volta no máximo uma vez. */
const refundedReceipts = new WeakSet<ChargeReceipt>();
export const BASIC_MONTHLY_LIMIT = 1500;
/** Créditos somados ao saldo a cada ciclo Basic pago/concedido. */
export const BASIC_CREDITS_PER_CYCLE = BASIC_MONTHLY_LIMIT;
/**
 * Teto anti-abuso do saldo pago acumulativo (10 ciclos Basic).
 * Compras acima do teto estendem a validade, mas não acumulam além dele.
 */
export const MAX_REQUEST_CREDITS = 15_000;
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
  dailyQuotaUsed?: number;
  lastResetDate: string;
  monthlyRequests?: number;
  lastMonthlyResetMonth?: string;
  planExpiresAt?: string;
  requestCredits?: number;
  creditExpiresAt?: string;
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
  dailyQuotaUsed: number;
  lastResetDate: string;
  monthlyRequests: number;
  lastMonthlyResetMonth: string;
  planExpiresAt?: string;
  requestCredits: number;
  creditExpiresAt?: string;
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
    dailyQuotaUsed: sanitizeDailyQuotaUsed(user.dailyQuotaUsed, user.dailyRequests),
    lastResetDate: user.lastResetDate,
    monthlyRequests: user.monthlyRequests,
    lastMonthlyResetMonth: user.lastMonthlyResetMonth,
    requestCredits: sanitizeCredits(user.requestCredits),
    violationCount: user.violationCount ?? 0
  };

  if (user.planExpiresAt !== undefined) fields.planExpiresAt = user.planExpiresAt;
  if (user.creditExpiresAt !== undefined) fields.creditExpiresAt = user.creditExpiresAt;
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
    dailyQuotaUsed: sanitizeDailyQuotaUsed(document.dailyQuotaUsed, document.dailyRequests),
    lastResetDate: document.lastResetDate,
    monthlyRequests: document.monthlyRequests ?? 0,
    lastMonthlyResetMonth: document.lastMonthlyResetMonth ?? getMonthKey(),
    ...(document.planExpiresAt ? { planExpiresAt: document.planExpiresAt } : {}),
    ...(typeof document.requestCredits === 'number' ? { requestCredits: document.requestCredits } : {}),
    ...(document.creditExpiresAt ? { creditExpiresAt: document.creditExpiresAt } : {}),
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
    document.dailyQuotaUsed === undefined ||
    document.monthlyRequests === undefined ||
    document.lastMonthlyResetMonth === undefined ||
    document.requestCredits === undefined ||
    (document.requestCredits > 0 && !document.creditExpiresAt) ||
    (!document.planExpiresAt && document.plan !== 'free' && document.role !== 'owner') ||
    !document.apiKeyHash ||
    !document.apiKeyEnc ||
    !document.emailHash ||
    !document.emailEnc
  );
}

function parseTimeMs(value: string | undefined): number {
  return value ? Date.parse(value) : NaN;
}

/** Saldo sempre inteiro entre 0 e o teto anti-abuso. */
export function sanitizeCredits(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(MAX_REQUEST_CREDITS, Math.max(0, Math.floor(value)));
}

/**
 * Migração/normalização do saldo pago.
 *
 * Registro antigo (sem requestCredits): quem está no Basic recebe o que
 * restava do ciclo atual, max(0, 1.500 - monthlyRequests), válido até o
 * fim do plano; Free e Gold começam com 0 (Gold é ilimitado e não
 * consome saldo). Saldo presente é saneado e, se positivo sem validade
 * válida, herda a validade do plano (ou um mês, se não houver).
 */
export function normalizeCreditFields(user: User): boolean {
  const beforeCredits = user.requestCredits;
  const beforeExpiry = user.creditExpiresAt;

  if (user.requestCredits === undefined) {
    if (user.plan === 'basic') {
      user.requestCredits = Math.max(0, BASIC_CREDITS_PER_CYCLE - (user.monthlyRequests ?? 0));
      user.creditExpiresAt = user.planExpiresAt ?? addOneCalendarMonth().toISOString();
    } else {
      user.requestCredits = 0;
      user.creditExpiresAt = undefined;
    }
  } else {
    user.requestCredits = sanitizeCredits(user.requestCredits);
    if (user.requestCredits > 0 && !Number.isFinite(parseTimeMs(user.creditExpiresAt))) {
      user.creditExpiresAt = Number.isFinite(parseTimeMs(user.planExpiresAt))
        ? user.planExpiresAt
        : addOneCalendarMonth().toISOString();
    }
    if (user.requestCredits === 0 && !Number.isFinite(parseTimeMs(user.creditExpiresAt))) {
      user.creditExpiresAt = undefined;
    }
  }

  return user.requestCredits !== beforeCredits || user.creditExpiresAt !== beforeExpiry;
}

export interface PlanBalance {
  requestCredits: number;
  creditExpiresAt: string | null;
  /** Basic: saldo pago. Free: cota diária restante + saldo pago. Gold: ilimitado. */
  remainingRequests: number | null;
  dailyRemaining: number;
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
  private planChangeLocks: Map<string, Promise<void>> = new Map();
  private apiKeyRotationsInFlight: Set<string> = new Set();
  private usersCollection: Collection<UserDocument> | null = null;
  private requestCollection: Collection<RequestRecordDocument> | null = null;
  // Gravações agrupadas: cada requisição consumida gerava uma escrita
  // de usuário e uma inserção de histórico no banco. Em rajada, isso
  // é uma fila de escritas disputando a instância pequena.
  private pendingUserSaves = new Map<string, User>();
  private userSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingRequestRecords: RequestRecordDocument[] = [];
  private requestFlushTimer: ReturnType<typeof setTimeout> | null = null;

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
        dailyQuotaUsed: 0,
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
        dailyQuotaUsed: 0,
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
        dailyQuotaUsed: 0,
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
    normalizeCreditFields(user);
    user.dailyQuotaUsed = sanitizeDailyQuotaUsed(user.dailyQuotaUsed, user.dailyRequests);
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
        user.monthlyRequests = this.requestCollection
          ? await this.requestCollection.countDocuments({
              userId: user.id,
              $expr: {
                $eq: [
                  { $dateToString: { format: '%Y-%m', date: '$timestamp', timezone: DAY_TIME_ZONE } },
                  getMonthKey()
                ]
              }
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
      this.requestCollection.createIndex({ userId: 1, path: 1 }),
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
    if (user.creditExpiresAt === undefined) unsetFields.creditExpiresAt = '';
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

    // Coalesce por usuário numa janela curta: o estado em memória é a
    // fonte durante a execução e a escrita já era assíncrona; gravar
    // uma vez por janela em vez de uma por requisição mantém o mesmo
    // comportamento visível com muito menos escritas.
    this.pendingUserSaves.set(user.id, user);
    if (this.userSaveTimer) return;
    this.userSaveTimer = setTimeout(() => {
      this.userSaveTimer = null;
      const users = [...this.pendingUserSaves.values()];
      this.pendingUserSaves.clear();
      for (const pending of users) {
        void this.persistUser(pending, false).catch(error => {
          const message = error instanceof Error ? error.message : String(error);
          Logger.error(`Falha ao salvar usuário ${pending.id}: ${message}`, 'MongoDB');
        });
      }
    }, 2_000);
    this.userSaveTimer.unref?.();
  }

  private getTodayDateString(): string {
    return getDayKey();
  }

  private getCurrentMonthString(): string {
    return getMonthKey();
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
      user.dailyQuotaUsed = 0;
      user.lastResetDate = today;
      changed = true;
    } else if (user.dailyQuotaUsed === undefined) {
      user.dailyQuotaUsed = sanitizeDailyQuotaUsed(undefined, user.dailyRequests);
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

  /**
   * Aplica vencimentos: saldo pago vencido zera e plano pago vencido
   * volta ao Free. Saldo ainda válido sobrevive ao fim do plano (ex.:
   * downgrade manual ou fim do Gold) e continua usável até
   * creditExpiresAt; no Basic, saldo e plano vencem juntos porque a
   * validade do saldo acompanha a do ciclo pago.
   */
  public refreshUserPlan(user: User): User {
    this.refreshDailyRequests(user);
    const now = Date.now();
    let changed = normalizeCreditFields(user);

    const creditExpiry = parseTimeMs(user.creditExpiresAt);
    if (Number.isFinite(creditExpiry) && creditExpiry <= now) {
      if ((user.requestCredits ?? 0) > 0) changed = true;
      user.requestCredits = 0;
      user.creditExpiresAt = undefined;
      changed = true;
    }

    if (
      user.role !== 'owner' &&
      user.plan !== 'free' &&
      user.planExpiresAt &&
      Date.parse(user.planExpiresAt) <= now
    ) {
      user.plan = 'free';
      // Quem já usou o dia no plano pago não ganha uma cota gratuita
      // nova ao vencer: a cota do dia acompanha o contador.
      user.dailyQuotaUsed = Math.max(
        sanitizeDailyQuotaUsed(user.dailyQuotaUsed, user.dailyRequests),
        Math.min(FREE_DAILY_LIMIT, Math.max(0, user.dailyRequests))
      );
      changed = true;
    }

    if (changed) this.scheduleUserSave(user);
    return user;
  }

  /** Saldo real da conta, já com vencimentos aplicados. */
  public getPlanBalance(user: User): PlanBalance {
    this.refreshUserPlan(user);
    const requestCredits = sanitizeCredits(user.requestCredits);
    const dailyRemaining = Math.max(
      0,
      FREE_DAILY_LIMIT - sanitizeDailyQuotaUsed(user.dailyQuotaUsed, user.dailyRequests)
    );
    return {
      requestCredits,
      creditExpiresAt: user.creditExpiresAt ?? null,
      remainingRequests: user.plan === 'gold'
        ? null
        : user.plan === 'basic'
          ? requestCredits
          : dailyRemaining + requestCredits,
      dailyRemaining
    };
  }

  /** Serializa mudanças de plano/saldo do mesmo usuário neste processo. */
  private async withPlanChangeLock<T>(userId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.planChangeLocks.get(userId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const queued = previous.then(() => current);
    this.planChangeLocks.set(userId, queued);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.planChangeLocks.get(userId) === queued) this.planChangeLocks.delete(userId);
    }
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

  /**
   * Ativa/renova plano pago a partir de um pedido confirmado.
   *
   * Basic soma 1.500 créditos ao saldo existente (50 restantes viram
   * 1.550, nunca voltam a 1.500), respeitado o teto anti-abuso, e
   * estende plano e saldo por um mês a partir do maior vencimento
   * vigente — saldo antigo não expira antes do novo ciclo pago.
   * Gold é ilimitado enquanto ativo e não consome saldo: o saldo é
   * preservado com o relógio congelado (a validade é empurrada para
   * depois do fim do Gold pelo tempo que ainda restava), voltando a
   * ser usável no downgrade/expiração. Comprar Basic já estando Gold
   * não rebaixa a conta nem estende o Gold pelo preço do Basic: soma
   * os créditos para uso após o Gold. monthlyRequests é só estatística
   * do mês e não é zerado pela compra.
   *
   * Idempotente por pedido: o mesmo orderId nunca soma duas vezes —
   * checagem em memória, serialização por usuário neste processo e
   * claim atômico no banco incluindo o novo saldo.
   */
  public async activatePaidPlanFromOrder(userId: string, plan: 'basic' | 'gold', orderId: string): Promise<void> {
    await this.withPlanChangeLock(userId, async () => {
      const user = this.findById(userId);
      if (!user || user.lastBillingOrderId === orderId) return;

      this.refreshUserPlan(user);
      const now = new Date();
      const nowMs = now.getTime();
      const credits = sanitizeCredits(user.requestCredits);
      const creditExpiryMs = parseTimeMs(user.creditExpiresAt);
      const planExpiryMs = user.plan !== 'free' ? parseTimeMs(user.planExpiresAt) : NaN;
      const futurePlanExpiry = Number.isFinite(planExpiryMs) && planExpiryMs > nowMs ? planExpiryMs : NaN;
      const futureCreditExpiry = credits > 0 && Number.isFinite(creditExpiryMs) && creditExpiryMs > nowMs
        ? creditExpiryMs
        : NaN;

      let nextPlan: User['plan'] = plan;
      let nextPlanExpiresAt: string;
      let nextCredits = credits;
      let nextCreditExpiresAt: string | undefined;

      if (plan === 'basic' && user.plan === 'gold' && Number.isFinite(futurePlanExpiry)) {
        nextPlan = 'gold';
        nextPlanExpiresAt = user.planExpiresAt as string;
        nextCredits = sanitizeCredits(credits + BASIC_CREDITS_PER_CYCLE);
        const afterGold = addOneCalendarMonth(new Date(futurePlanExpiry)).getTime();
        nextCreditExpiresAt = new Date(Math.max(afterGold, futureCreditExpiry || 0)).toISOString();
      } else if (plan === 'basic') {
        const base = Math.max(nowMs, futurePlanExpiry || 0, futureCreditExpiry || 0);
        nextPlanExpiresAt = addOneCalendarMonth(new Date(base)).toISOString();
        nextCredits = sanitizeCredits(credits + BASIC_CREDITS_PER_CYCLE);
        nextCreditExpiresAt = nextPlanExpiresAt;
      } else {
        const base = Math.max(nowMs, futurePlanExpiry || 0);
        nextPlanExpiresAt = addOneCalendarMonth(new Date(base)).toISOString();
        const frozenRemainingMs = Number.isFinite(futureCreditExpiry) ? futureCreditExpiry - nowMs : 0;
        nextCreditExpiresAt = credits > 0
          ? new Date(Date.parse(nextPlanExpiresAt) + frozenRemainingMs).toISOString()
          : undefined;
      }

      if (this.usersCollection) {
        const claim = await this.usersCollection.updateOne(
          { _id: user.id, lastBillingOrderId: { $ne: orderId } },
          {
            $set: {
              lastBillingOrderId: orderId,
              plan: nextPlan,
              planExpiresAt: nextPlanExpiresAt,
              requestCredits: nextCredits,
              ...(nextCreditExpiresAt ? { creditExpiresAt: nextCreditExpiresAt } : {}),
              updatedAt: now
            },
            ...(nextCreditExpiresAt ? {} : { $unset: { creditExpiresAt: '' as const } })
          }
        );
        if (claim.modifiedCount !== 1) return;
      }
      user.plan = nextPlan;
      user.planExpiresAt = nextPlanExpiresAt;
      user.requestCredits = nextCredits;
      user.creditExpiresAt = nextCreditExpiresAt;
      user.lastBillingOrderId = orderId;
      await this.saveUser(user);
    });
  }

  /**
   * Mudança manual de plano (painel administrativo/proprietário),
   * compartilhando as regras de saldo da compra:
   * - entrar no Basic concede +1.500 uma vez por transição; repetir
   *   Basic já ativo não concede de novo (anti-farm);
   * - entrar no Gold preserva o saldo com o relógio congelado;
   * - voltar ao Free não confisca saldo pago antes da validade dele.
   * Validade explícita no passado não concede créditos novos.
   */
  public async applyPlanChange(
    user: User,
    newPlan: User['plan'],
    options: { planExpiresAt?: string } = {}
  ): Promise<User> {
    return this.withPlanChangeLock(user.id, async () => {
      this.refreshUserPlan(user);
      const nowMs = Date.now();
      const previousPlan = user.plan;
      const credits = sanitizeCredits(user.requestCredits);
      const creditExpiryMs = parseTimeMs(user.creditExpiresAt);
      const futureCreditExpiry = credits > 0 && Number.isFinite(creditExpiryMs) && creditExpiryMs > nowMs
        ? creditExpiryMs
        : NaN;
      const explicitExpiryMs = parseTimeMs(options.planExpiresAt);
      const hasExplicitExpiry = Number.isFinite(explicitExpiryMs);

      if (newPlan === 'free') {
        user.plan = 'free';
        user.planExpiresAt = undefined;
        if (previousPlan !== 'free') {
          // Downgrade não concede cota gratuita nova no mesmo dia.
          user.dailyQuotaUsed = Math.max(
            sanitizeDailyQuotaUsed(user.dailyQuotaUsed, user.dailyRequests),
            Math.min(FREE_DAILY_LIMIT, Math.max(0, user.dailyRequests))
          );
        }
        // Saldo pago preservado até creditExpiresAt.
      } else if (newPlan === previousPlan) {
        // Mesmo plano já ativo: sem concessão nova. Só a validade
        // explícita pode mudar, e o saldo acompanha se ela for maior.
        if (hasExplicitExpiry) {
          user.planExpiresAt = new Date(explicitExpiryMs).toISOString();
          if (credits > 0 && explicitExpiryMs > nowMs) {
            user.creditExpiresAt = new Date(Math.max(explicitExpiryMs, futureCreditExpiry || 0)).toISOString();
          }
        }
      } else if (newPlan === 'basic') {
        const planExpiryMs = hasExplicitExpiry
          ? explicitExpiryMs
          : Number.isFinite(parseTimeMs(user.planExpiresAt)) && parseTimeMs(user.planExpiresAt) > nowMs
            ? parseTimeMs(user.planExpiresAt)
            : addOneCalendarMonth().getTime();
        user.plan = 'basic';
        user.planExpiresAt = new Date(planExpiryMs).toISOString();
        if (planExpiryMs > nowMs) {
          user.requestCredits = sanitizeCredits(credits + BASIC_CREDITS_PER_CYCLE);
          user.creditExpiresAt = new Date(Math.max(planExpiryMs, futureCreditExpiry || 0)).toISOString();
        }
      } else {
        const planExpiryMs = hasExplicitExpiry
          ? explicitExpiryMs
          : Number.isFinite(parseTimeMs(user.planExpiresAt)) && parseTimeMs(user.planExpiresAt) > nowMs
            ? parseTimeMs(user.planExpiresAt)
            : addOneCalendarMonth().getTime();
        user.plan = 'gold';
        user.planExpiresAt = new Date(planExpiryMs).toISOString();
        if (credits > 0 && planExpiryMs > nowMs) {
          const frozenRemainingMs = Number.isFinite(futureCreditExpiry) ? futureCreditExpiry - nowMs : 0;
          user.creditExpiresAt = new Date(planExpiryMs + frozenRemainingMs).toISOString();
        }
      }

      await this.saveUser(user);
      return this.refreshUserPlan(user);
    });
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

    const date = getDayKey(new Date(input.timestamp));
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

    // Histórico em lote: insere de 25 em 25 ou a cada 2s, em vez de
    // uma ida ao banco por requisição atendida.
    this.pendingRequestRecords.push({
      _id: record.id,
      userId,
      method: record.method,
      path: record.path,
      status: record.status,
      timestamp: new Date(record.timestamp),
      durationMs: record.durationMs
    });
    if (this.pendingRequestRecords.length >= 25) {
      void this.flushRequestRecords();
      return;
    }
    if (!this.requestFlushTimer) {
      this.requestFlushTimer = setTimeout(() => {
        this.requestFlushTimer = null;
        void this.flushRequestRecords();
      }, 2_000);
      this.requestFlushTimer.unref?.();
    }
  }

  private async flushRequestRecords(): Promise<void> {
    if (!this.requestCollection || this.pendingRequestRecords.length === 0) return;
    const records = this.pendingRequestRecords;
    this.pendingRequestRecords = [];
    try {
      await this.requestCollection.insertMany(records, { ordered: false });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      Logger.error(`Falha ao salvar histórico de requisições: ${message}`, 'MongoDB');
    }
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
    const page = Number.isFinite(requestedPage) ? Math.min(200, Math.max(1, Math.floor(requestedPage))) : 1;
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

    // Descarga do lote pendente antes de consultar: o uso mostrado
    // inclui as requisições que acabaram de acontecer.
    await this.flushRequestRecords();

    // Folga de um dia: o recorte exato é feito pelas chaves de data
    // da janela local abaixo, sem depender do deslocamento do fuso.
    const since = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000);
    const skip = (page - 1) * limit;

    // Consultas separadas e paralelas, cada uma usando seu índice
    // (usuário+data, usuário+caminho): a agregação única anterior
    // varria todo o histórico do usuário em cada ramo.
    const [dailyRows, recentDocuments, topRows, totalRequests] = await Promise.all([
      this.requestCollection.aggregate<{ _id: string; count: number }>([
        { $match: { userId, timestamp: { $gte: since } } },
        {
          $group: {
            _id: {
              $dateToString: { format: '%Y-%m-%d', date: '$timestamp', timezone: DAY_TIME_ZONE }
            },
            count: { $sum: 1 }
          }
        }
      ]).toArray(),
      this.requestCollection
        .find({ userId })
        .sort({ timestamp: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      this.requestCollection.aggregate<{ _id: string; count: number }>([
        { $match: { userId } },
        { $group: { _id: '$path', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 6 }
      ]).toArray(),
      this.requestCollection.countDocuments({ userId })
    ]);


    const dailyCounts = new Map(dailyRows.map(row => [row._id, row.count]));
    const daily = recentDayKeys(safeDays).map(key => ({
      date: key,
      count: dailyCounts.get(key) ?? 0
    }));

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
    const daily = recentDayKeys(safeDays).map(key => ({
      date: key,
      count: dailyUsage.get(key) ?? 0
    }));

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

  /** Limpa os limitadores entre testes (estado compartilhado da suíte). */
  resetRateLimitsForTests(): void {
    this.tokenRateLimits.clear();
    this.fingerprintRateLimits.clear();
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

    // Consumo síncrono: o débito acontece antes de qualquer await, então
    // requisições simultâneas nunca gastam o mesmo crédito duas vezes.
    // Gold ativo é ilimitado e não consome saldo. Basic consome 1
    // crédito por requisição, sem reset mensal de saldo
    // (monthlyRequests é só estatística). Free usa primeiro a cota
    // diária gratuita e, esgotada ela, o saldo pago ainda válido.
    // dailyRequests/monthlyRequests contam as requests feitas e só
    // sobem até a virada da janela; quem estorna (cache ou falha do
    // servidor/origem) é a cota (dailyQuotaUsed) ou o crédito, nunca
    // o contador exibido.
    const credits = sanitizeCredits(user.requestCredits);
    const quotaUsed = sanitizeDailyQuotaUsed(user.dailyQuotaUsed, user.dailyRequests);
    let receiptKind: ChargeReceipt['kind'] = 'none';
    if (user.plan === 'basic') {
      if (credits <= 0) {
        throw new ForbiddenError('Seu saldo de requisições acabou. Renove o plano para continuar.');
      }
      user.requestCredits = credits - 1;
      receiptKind = 'credits';
    } else if (user.plan === 'free' && quotaUsed >= FREE_DAILY_LIMIT) {
      if (credits <= 0) {
        throw new ForbiddenError('Você usou as 100 requisições de hoje do plano Free. Elas renovam à meia-noite.');
      }
      user.requestCredits = credits - 1;
      receiptKind = 'credits';
    } else if (user.plan === 'free') {
      user.dailyQuotaUsed = quotaUsed + 1;
      receiptKind = 'free-quota';
    }

    user.dailyRequests += 1;
    user.monthlyRequests += 1;
    chargeReceipts.set(req, { kind: receiptKind, date: user.lastResetDate });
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
      throw new ForbiddenError('Você atingiu o limite de testes de hoje. Tente novamente amanhã.');
    }

    user.docsPreviewCount = (user.docsPreviewCount ?? 0) + 1;
    this.scheduleUserSave(user);
    return user;
  }

  /**
   * Recibo da cobrança feita nesta requisição, consumido uma vez.
   * Quem cria trabalho guarda o recibo e estorna com ele quando o
   * trabalho termina em cache ou falha por culpa do
   * servidor/origem, mesmo minutos depois.
   */
  public takeChargeReceipt(req: Request): ChargeReceipt | undefined {
    const receipt = chargeReceipts.get(req);
    chargeReceipts.delete(req);
    return receipt;
  }

  /**
   * Estorna exatamente o que o recibo diz que a requisição consumiu:
   * resposta integral do cache e falha do servidor/origem não
   * consomem cota. Só a cota do dia ou o crédito pago voltam — o
   * contador de requests do dia e do mês é estatística do que foi
   * feito e nunca cai, então painel, saldo, uso e admin contam a
   * mesma história. Sem recibo não há prova do que foi cobrado (o
   * recibo pode já estar guardado por um trabalho), então nada é
   * inferido pelo plano atual; e o mesmo recibo nunca estorna duas
   * vezes, mesmo se cache e falha disputarem o mesmo desfecho.
   */
  public refundRequest(user: User, receipt?: ChargeReceipt): void {
    if (!receipt || refundedReceipts.has(receipt)) return;
    refundedReceipts.add(receipt);
    if (receipt.kind === 'credits') {
      user.requestCredits = Math.min(
        MAX_REQUEST_CREDITS,
        sanitizeCredits(user.requestCredits) + 1
      );
    } else if (receipt.kind === 'free-quota') {
      // Cobrança de uma janela anterior não devolve cota do dia atual:
      // a virada já zerou a cota e o estorno tardio não cria folga nova.
      if (receipt.date === user.lastResetDate) {
        const quotaUsed = sanitizeDailyQuotaUsed(user.dailyQuotaUsed, user.dailyRequests);
        user.dailyQuotaUsed = Math.max(0, quotaUsed - 1);
      }
    } else {
      return;
    }
    this.scheduleUserSave(user);
  }

  public validateAndIncrementApiKey(apiKey: string, req: Request, consumeToken: boolean = true): User {
    const user = this.findByApiKey(apiKey);

    if (!user) {
      throw new UnauthorizedError('API Key inválida.');
    }

    return this.validateUserAccess(user, `api:${createHash('sha256').update(apiKey).digest('hex')}`, req, consumeToken);
  }

  public validateAndIncrementToken(token: string, req: Request, consumeToken: boolean = true): User {
    return this.validateAndIncrementApiKey(token, req, consumeToken);
  }
}

export const db = new UserDatabase();
