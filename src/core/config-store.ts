import { AGENT_IDS as VALID_AGENTS } from '../shared/agents';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { normalizeProviderCredentialEnv } from './engine-profile';
import { isLegacyDshAccountPatch } from './adapters/dsh-adapter';
import type {
  AgentId,
  AppConfig,
  AppDefaultsConfig,
  ApprovalConfig,
  ApprovalMode,
  AppUiConfig,
  BotConfig,
  ChatMode,
  EngineConnectionMode,
} from '../shared/types';
import { detectAllBinaries, findClaudeExe, findOpenCodeExe, managedReplacement } from './detect';
import { readJson, writeJsonAtomic } from './fsjson';
import { normalizeMeetingConfig } from './meeting-protocol';
import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  type SecretCipher,
} from './secret-store';


const VALID_MODES: ChatMode[] = ['direct', 'lead', 'council', 'meeting'];

export function normalizeApprovalConfig(raw?: Partial<ApprovalConfig>): ApprovalConfig {
  const mode = raw?.defaultMode;
  const guardianAgent = VALID_AGENTS.includes(raw?.aiGuardianAgent as AgentId)
    ? (raw?.aiGuardianAgent as AgentId)
    : 'dsh';
  const configuredGuardianModel = typeof raw?.aiGuardianModel === 'string' ? raw.aiGuardianModel.trim() : undefined;
  const guardianModel = guardianAgent === 'dsh'
    ? configuredGuardianModel || 'deepseek-flash'
    : configuredGuardianModel === 'deepseek-flash' ? undefined : configuredGuardianModel || undefined;
  return {
    defaultMode:
      mode === 'read-only' || mode === 'ai-auto' || mode === 'ask' ? mode : 'workspace',
    ...(raw?.desktopFullAccessByDefault === true ? { desktopFullAccessByDefault: true } : {}),
    requireLeadWriteApproval: raw?.requireLeadWriteApproval !== false,
    autoPromptOnBlocked: raw?.autoPromptOnBlocked !== false,
    writeExecutionPolicy: raw?.writeExecutionPolicy === 'sandbox' ? 'sandbox' : 'direct',
    aiGuardianAgent: guardianAgent,
    aiGuardianModel: guardianModel,
  };
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function normalizeUiConfig(ui?: AppUiConfig): AppUiConfig {
  const dock = ui?.workbenchDock;
  return {
    ...(ui?.setupGuideShown === true ? { setupGuideShown: true } : {}),
    workbenchDock: dock === 'bottom' || dock === 'left' || dock === 'top' ? dock : 'right',
    autoOpenTracks: ui?.autoOpenTracks !== false,
    defaultExternalImportMode: 'native',
    minimizeToTray: ui?.minimizeToTray !== false,
    autoCollapseActions: ui?.autoCollapseActions !== false,
    ...([14,16,17,18].includes(ui?.chatFontSize ?? 0) ? {chatFontSize:ui?.chatFontSize} : {}),
    ...(ui?.compactLayout === true ? {compactLayout:true} : {}),
    ...(ui?.reduceMotion === true ? {reduceMotion:true} : {}),
    ...(ui?.keyboardShortcuts === false ? {keyboardShortcuts:false} : {}),
    followUpBehavior: ui?.followUpBehavior === 'redirect' ? 'redirect' : 'queue',
  };
}

const VALID_APPROVAL_MODES: readonly ApprovalMode[] = [
  'read-only',
  'ask',
  'ai-auto',
  'workspace',
];

function cleanString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Fills in safe defaults for every bot channel, including legacy configs without `bots`. */
export function normalizeBotConfig(raw?: BotConfig): BotConfig {
  const telegram = raw?.telegram;
  const feishu = raw?.feishu;
  const generic = raw?.genericWebhook;

  const token = cleanString(telegram?.botToken);
  const workspace = cleanString(telegram?.defaultWorkspace);
  const agent = VALID_AGENTS.includes(telegram?.defaultAgent as AgentId)
    ? (telegram?.defaultAgent as AgentId)
    : 'anti';
  const approvalMode = VALID_APPROVAL_MODES.includes(telegram?.approvalMode as ApprovalMode)
    ? (telegram?.approvalMode as ApprovalMode)
    : 'ask';
  const allowedChatIds = Array.isArray(telegram?.allowedChatIds)
    ? Array.from(
        new Set(
          telegram.allowedChatIds
            .map((id) => (typeof id === 'string' ? id.trim() : ''))
            .filter((id) => id.length > 0),
        ),
      )
    : [];

  return {
    telegram: {
      enabled: telegram?.enabled === true,
      ...(token ? { botToken: token } : {}),
      allowedChatIds,
      ...(workspace ? { defaultWorkspace: workspace } : {}),
      defaultAgent: agent,
      approvalMode,
    },
    feishu: {
      enabled: feishu?.enabled === true,
      ...(cleanString(feishu?.webhookUrl)
        ? { webhookUrl: cleanString(feishu?.webhookUrl)! }
        : {}),
      ...(cleanString(feishu?.secret) ? { secret: cleanString(feishu?.secret)! } : {}),
      notifyOnComplete: feishu?.notifyOnComplete !== false,
      notifyOnApproval: feishu?.notifyOnApproval !== false,
      notifyOnSchedule: feishu?.notifyOnSchedule !== false,
    },
    genericWebhook: {
      enabled: generic?.enabled === true,
      ...(cleanString(generic?.url) ? { url: cleanString(generic?.url)! } : {}),
      notifyOnComplete: generic?.notifyOnComplete !== false,
      notifyOnApproval: generic?.notifyOnApproval !== false,
      notifyOnSchedule: generic?.notifyOnSchedule !== false,
    },
  };
}


export function buildDefaultAppDefaults(): Required<AppDefaultsConfig> {
  return {
    chatMode: 'direct',
    activeAgent: 'anti',
    leadMaxRounds: 2,
    leadMaxDelegations: 6,
    councilParticipants: ['anti', 'codex', 'dsh'],
    councilChair: 'anti',
    councilMaxRounds: 2,
    handoffBudgetChars: 4800,
    councilBudgetChars: 5200,
    autoCheckpoint: true,
    autoCompactThread: true,
    autoCompactThresholdPct: 80,
    meetingConfig: normalizeMeetingConfig(),
  };
}

function mergeEngineConfigs(defaults: AppConfig['engines'], overrides?: Partial<AppConfig['engines']>): AppConfig['engines'] {
  const merged = Object.fromEntries(VALID_AGENTS.map((agent) => [
    agent, {
      ...defaults[agent],
      ...overrides?.[agent],
      connectionMode: overrides?.[agent]?.connectionMode === 'local' ? 'local' : 'isolated',
      maxConcurrent: overrides?.[agent]?.maxConcurrent ?? defaults[agent].maxConcurrent,
    },
  ])) as AppConfig['engines'];
  if (merged.opencode.credentialEnv !== undefined) {
    merged.opencode.credentialEnv = normalizeProviderCredentialEnv(merged.opencode.credentialEnv);
  }
  if (typeof merged.dsh.patchPath === 'string' && isLegacyDshAccountPatch(merged.dsh.patchPath)) {
    merged.dsh.patchPath = '';
  }
  return merged;
}

function normalizeDefaults(raw?: AppDefaultsConfig): Required<AppDefaultsConfig> {
  const base = buildDefaultAppDefaults();
  if (!raw || typeof raw !== 'object') return base;

  const chatMode = VALID_MODES.includes(raw.chatMode as ChatMode)
    ? (raw.chatMode as ChatMode)
    : base.chatMode;
  const activeAgent = VALID_AGENTS.includes(raw.activeAgent as AgentId)
    ? (raw.activeAgent as AgentId)
    : base.activeAgent;

  const rawParticipants = Array.isArray(raw.councilParticipants)
    ? Array.from(
        new Set(
          raw.councilParticipants.filter((a): a is AgentId =>
            VALID_AGENTS.includes(a as AgentId),
          ),
        ),
      )
    : base.councilParticipants;
  const councilParticipants: AgentId[] =
    rawParticipants.length >= 2 ? rawParticipants : [...base.councilParticipants];

  const councilChair =
    VALID_AGENTS.includes(raw.councilChair as AgentId) &&
    councilParticipants.includes(raw.councilChair as AgentId)
      ? (raw.councilChair as AgentId)
      : councilParticipants[0];

  return {
    chatMode,
    activeAgent,
    leadMaxRounds: clampInt(raw.leadMaxRounds, 1, 3, base.leadMaxRounds),
    leadMaxDelegations: clampInt(raw.leadMaxDelegations, 1, 12, base.leadMaxDelegations),
    councilParticipants,
    councilChair,
    councilMaxRounds: clampInt(raw.councilMaxRounds, 1, 3, base.councilMaxRounds),
    handoffBudgetChars: clampInt(raw.handoffBudgetChars, 2000, 16000, base.handoffBudgetChars),
    councilBudgetChars: clampInt(raw.councilBudgetChars, 2400, 16000, base.councilBudgetChars),
    autoCheckpoint: raw.autoCheckpoint !== false,
    autoCompactThread: raw.autoCompactThread !== false,
    autoCompactThresholdPct: clampInt(
      raw.autoCompactThresholdPct,
      55,
      95,
      base.autoCompactThresholdPct,
    ),
    meetingConfig: normalizeMeetingConfig(raw.meetingConfig),
  };
}

const DEFAULT_ENGINE_CONCURRENCY = 4;

export function buildDefaultConfig(appRoot: string, defaultWorkspace = appRoot): AppConfig {
  const detected = detectAllBinaries(appRoot);
  return {
    defaultWorkspace,
    recentWorkspaces: [defaultWorkspace],
    notificationsEnabled: true,
    defaults: buildDefaultAppDefaults(),
    approvals: normalizeApprovalConfig(),
    ui: normalizeUiConfig(),
    bots: normalizeBotConfig(),
    engines: {
      anti: {
        exePath: detected.antiExe,
        defaultModel: '',
        defaultEffort: '',
        defaultMode: 'auto',
        sandbox: false,
        maxConcurrent: DEFAULT_ENGINE_CONCURRENCY,
        timeoutMs: 20 * 60 * 1000,
      },
      codex: {
        exePath: detected.codexExe,
        autoDiscover: true,
        defaultModel: '',
        defaultSandbox: 'read-only',
        defaultReasoningEffort: '',
        allowNetworkAccess: true,
        maxConcurrent: DEFAULT_ENGINE_CONCURRENCY,
        timeoutMs: 10 * 60 * 1000,
      },
      dsh: {
        exePath: detected.dshExe,
        cliPath: detected.dshCliPath,
        profile: 'headless',
        patchPath: '',
        defaultModel: 'deepseek-flash',
        maxConcurrent: DEFAULT_ENGINE_CONCURRENCY,
        timeoutMs: 30 * 60 * 1000,
      },
      opencode: {
        enabled: false,
        exePath: findOpenCodeExe(),
        defaultModel: '',
        maxConcurrent: DEFAULT_ENGINE_CONCURRENCY,
        timeoutMs: 20 * 60 * 1000,
      },
      claude: {
        enabled: false,
        exePath: findClaudeExe(),
        defaultModel: '',
        maxConcurrent: DEFAULT_ENGINE_CONCURRENCY,
        timeoutMs: 20 * 60 * 1000,
      },
    },
  };
}

export class ConfigStore {
  private readonly filePath: string;
  private readonly appRoot: string;
  private readonly defaultWorkspace: string;
  private readonly secretCipher: SecretCipher | null;
  private config: AppConfig;

  constructor(dataDir: string, appRoot: string, secretCipher?: SecretCipher | null, defaultWorkspace = appRoot,
    initialMode: EngineConnectionMode = 'isolated') {
    this.appRoot = appRoot;
    this.defaultWorkspace = defaultWorkspace;
    this.secretCipher = secretCipher ?? null;
    this.filePath = resolve(dataDir, 'config.json');
    this.config = this.load(dataDir, initialMode);
  }

  private load(dataDir: string, initialMode: EngineConnectionMode): AppConfig {
    const defaults = buildDefaultConfig(this.appRoot, this.defaultWorkspace);
    const saved = readJson<Partial<AppConfig> | null>(this.filePath, null);
    if (!saved) {
      const newInstall = !existsSync(this.filePath) && !['sessions', 'engine-profiles', 'claude-managed']
        .some(name => existsSync(resolve(dataDir, name)));
      for (const agent of VALID_AGENTS) defaults.engines[agent].connectionMode = newInstall ? initialMode : 'isolated';
      this.persist(defaults);
      return defaults;
    }
    const merged: AppConfig = {
      defaultWorkspace: saved.defaultWorkspace || defaults.defaultWorkspace,
      recentWorkspaces:
        Array.isArray(saved.recentWorkspaces) && saved.recentWorkspaces.length > 0
          ? saved.recentWorkspaces
          : defaults.recentWorkspaces,
      notificationsEnabled: saved.notificationsEnabled !== false,
      defaults: normalizeDefaults(saved.defaults),
      approvals: normalizeApprovalConfig(saved.approvals),
      ui: normalizeUiConfig(saved.ui),
      bots: normalizeBotConfig(saved.bots),
      engines: mergeEngineConfigs(defaults.engines, saved.engines),
    };
    if (merged.engines.codex.autoDiscover) {
      const codex = merged.engines.codex;
      const fresh = defaults.engines.codex.exePath;
      if (fresh) codex.exePath = !existsSync(codex.exePath) ? fresh : managedReplacement('codex',codex.exePath,fresh);
    }
    merged.engines.opencode.exePath = managedReplacement('opencode',merged.engines.opencode.exePath,defaults.engines.opencode.exePath);
    for (const agent of ['opencode', 'claude'] as const) {
      if (!existsSync(merged.engines[agent].exePath) && defaults.engines[agent].exePath) {
        merged.engines[agent].exePath = defaults.engines[agent].exePath;
      }
    }

    let needsSecretMigration = false;
    const storedApiKey = merged.engines.dsh.apiKey;
    if (typeof storedApiKey === 'string' && isEncryptedSecret(storedApiKey)) {
      const decrypted = decryptSecret(storedApiKey, this.secretCipher);
      // Keep the ciphertext when decryption is temporarily unavailable. Clearing
      // it here would make the next persist (autoDetect/addRecentWorkspace/...)
      // overwrite the only copy of the key with an empty string.
      merged.engines.dsh.apiKey = decrypted.failed ? storedApiKey : decrypted.value;
    } else if (storedApiKey && this.isSecretEncryptionActive()) {
      needsSecretMigration = true;
    }

    // Bot credentials use the exact same encrypt/decrypt pipeline as the DSH key.
    const storedBotToken = merged.bots?.telegram?.botToken;
    if (typeof storedBotToken === 'string' && isEncryptedSecret(storedBotToken)) {
      const decrypted = decryptSecret(storedBotToken, this.secretCipher);
      merged.bots!.telegram!.botToken = decrypted.failed ? storedBotToken : decrypted.value;
    } else if (storedBotToken && this.isSecretEncryptionActive()) {
      needsSecretMigration = true;
    }
    const storedFeishuSecret = merged.bots?.feishu?.secret;
    if (typeof storedFeishuSecret === 'string' && isEncryptedSecret(storedFeishuSecret)) {
      const decrypted = decryptSecret(storedFeishuSecret, this.secretCipher);
      merged.bots!.feishu!.secret = decrypted.failed ? storedFeishuSecret : decrypted.value;
    } else if (storedFeishuSecret && this.isSecretEncryptionActive()) {
      needsSecretMigration = true;
    }

    if (needsSecretMigration) {
      // Migrate legacy plaintext secrets to the encrypted format immediately.
      try {
        this.persist(merged);
      } catch {
        // A read-only config directory must not prevent the app from starting.
      }
    }
    return merged;
  }

  /**
   * Encrypts one credential for disk. When encryption is available but fails we
   * must never fall back to plaintext; keep the previous ciphertext instead.
   */
  private credentialForDisk(
    value: string | undefined,
    previous: string | undefined,
  ): string | undefined {
    if (typeof value !== 'string' || value.length === 0) return undefined;
    const encryptionActive = this.isSecretEncryptionActive();
    const encrypted = encryptSecret(value, this.secretCipher);
    if (encryptionActive && !encrypted.encrypted) {
      return typeof previous === 'string' && isEncryptedSecret(previous) ? previous : undefined;
    }
    return encrypted.value;
  }

  private persist(config: AppConfig): void {
    const diskConfig: AppConfig = {
      ...config,
      ui: normalizeUiConfig(config.ui),
      bots: normalizeBotConfig(config.bots),
      engines: {
        ...config.engines,
        dsh: { ...config.engines.dsh },
      },
    };
    let existingConfig: Partial<AppConfig> | null | undefined;
    const loadExisting = (): Partial<AppConfig> | null => {
      if (existingConfig === undefined) {
        existingConfig = readJson<Partial<AppConfig> | null>(this.filePath, null);
      }
      return existingConfig;
    };

    const apiKey = diskConfig.engines.dsh.apiKey;
    if (typeof apiKey === 'string' && apiKey.length > 0) {
      const encryptedApiKey = encryptSecret(apiKey, this.secretCipher);
      if (this.isSecretEncryptionActive() && !encryptedApiKey.encrypted) {
        // Encryption is available but failed. Never write the plaintext key;
        // preserve the previous ciphertext when the file already has one.
        const existingKey = loadExisting()?.engines?.dsh?.apiKey;
        diskConfig.engines.dsh.apiKey =
          typeof existingKey === 'string' && isEncryptedSecret(existingKey) ? existingKey : '';
      } else {
        diskConfig.engines.dsh.apiKey = encryptedApiKey.value;
      }
    }

    const telegram = diskConfig.bots?.telegram;
    if (telegram) {
      const token = this.credentialForDisk(
        telegram.botToken,
        loadExisting()?.bots?.telegram?.botToken,
      );
      if (token) telegram.botToken = token;
      else delete telegram.botToken;
    }
    const feishu = diskConfig.bots?.feishu;
    if (feishu) {
      const secret = this.credentialForDisk(
        feishu.secret,
        loadExisting()?.bots?.feishu?.secret,
      );
      if (secret) feishu.secret = secret;
      else delete feishu.secret;
    }

    writeJsonAtomic(this.filePath, diskConfig);
  }

  isSecretEncryptionActive(): boolean {
    try {
      return Boolean(this.secretCipher?.isEncryptionAvailable());
    } catch {
      return false;
    }
  }

  getFilePath(): string {
    return this.filePath;
  }

  get(): AppConfig {
    return structuredClone(this.config);
  }

  save(next: AppConfig): AppConfig {
    const defaults = buildDefaultConfig(this.appRoot, this.defaultWorkspace);
    const normalized: AppConfig = {
      defaultWorkspace: next.defaultWorkspace?.trim() || defaults.defaultWorkspace,
      recentWorkspaces:
        Array.isArray(next.recentWorkspaces) && next.recentWorkspaces.length > 0
          ? next.recentWorkspaces.filter((p) => typeof p === 'string' && p.trim().length > 0).slice(0, 12)
          : [next.defaultWorkspace?.trim() || defaults.defaultWorkspace],
      notificationsEnabled: next.notificationsEnabled !== false,
      defaults: normalizeDefaults(next.defaults),
      approvals: normalizeApprovalConfig(next.approvals ?? this.config.approvals),
      ui: normalizeUiConfig({
        ...this.config.ui, ...next.ui,
        setupGuideShown: this.config.ui?.setupGuideShown || next.ui?.setupGuideShown,
      }),
      bots: normalizeBotConfig({
        telegram: {
          ...(this.config.bots?.telegram ?? {}),
          ...(next.bots?.telegram ?? {}),
          enabled:
            next.bots?.telegram?.enabled ??
            this.config.bots?.telegram?.enabled ??
            false,
        },
        feishu: {
          ...(this.config.bots?.feishu ?? {}),
          ...(next.bots?.feishu ?? {}),
          enabled:
            next.bots?.feishu?.enabled ?? this.config.bots?.feishu?.enabled ?? false,
        },
        genericWebhook: {
          ...(this.config.bots?.genericWebhook ?? {}),
          ...(next.bots?.genericWebhook ?? {}),
          enabled:
            next.bots?.genericWebhook?.enabled ??
            this.config.bots?.genericWebhook?.enabled ??
            false,
        },
      }),
      engines: mergeEngineConfigs(defaults.engines, next.engines),
    };
    const codex = normalized.engines.codex;
    if (codex.autoDiscover) {
      // A settings draft may predate the asynchronous Store discovery.
      codex.exePath = managedReplacement('codex', codex.exePath, defaults.engines.codex.exePath);
    }
    const incomingApiKey = normalized.engines.dsh.apiKey;
    if (typeof incomingApiKey === 'string' && isEncryptedSecret(incomingApiKey)) {
      const decrypted = decryptSecret(incomingApiKey, this.secretCipher);
      normalized.engines.dsh.apiKey = decrypted.failed ? incomingApiKey : decrypted.value;
    }
    const incomingBotToken = normalized.bots?.telegram?.botToken;
    if (typeof incomingBotToken === 'string' && isEncryptedSecret(incomingBotToken)) {
      const decrypted = decryptSecret(incomingBotToken, this.secretCipher);
      normalized.bots!.telegram!.botToken = decrypted.failed ? incomingBotToken : decrypted.value;
    }
    const incomingFeishuSecret = normalized.bots?.feishu?.secret;
    if (typeof incomingFeishuSecret === 'string' && isEncryptedSecret(incomingFeishuSecret)) {
      const decrypted = decryptSecret(incomingFeishuSecret, this.secretCipher);
      normalized.bots!.feishu!.secret = decrypted.failed ? incomingFeishuSecret : decrypted.value;
    }
    this.config = structuredClone(normalized);
    this.persist(this.config);
    return this.get();
  }

  reset(): AppConfig {
    const fresh = buildDefaultConfig(this.appRoot, this.defaultWorkspace);
    // Resetting preferences must not switch account or billing source.
    for (const agent of VALID_AGENTS) fresh.engines[agent].connectionMode = this.config.engines[agent].connectionMode;
    if (this.config.ui?.setupGuideShown) {
      fresh.ui = { ...fresh.ui, setupGuideShown: true };
    }
    if (this.config.defaultWorkspace && existsSync(this.config.defaultWorkspace)) {
      fresh.defaultWorkspace = this.config.defaultWorkspace;
    }
    const existingRecent = (this.config.recentWorkspaces ?? []).filter(
      (p) => typeof p === 'string' && p.trim().length > 0 && existsSync(p),
    );
    if (existingRecent.length > 0) {
      fresh.recentWorkspaces = existingRecent.slice(0, 12);
    }
    this.config = fresh;
    this.persist(this.config);
    return this.get();
  }

  markSetupGuideShown(): void {
    if (this.config.ui?.setupGuideShown) return;
    const next = { ...this.config, ui: { ...this.config.ui, setupGuideShown: true } };
    this.persist(next);
    this.config = next;
  }

  addRecentWorkspace(workspacePath: string): AppConfig {
    const norm = resolve(workspacePath);
    const list = [norm, ...this.config.recentWorkspaces.filter((p) => p.toLowerCase() !== norm.toLowerCase())].slice(0, 12);
    this.config.recentWorkspaces = list;
    this.config.defaultWorkspace = norm;
    this.persist(this.config);
    return this.get();
  }

  followCodexUpdate(previous: string, candidate: string) {
    const cli = this.config.engines.codex;
    if (!cli.autoDiscover || cli.exePath !== previous || !candidate || candidate === previous) return;
    const next = previous ? managedReplacement('codex', previous, candidate) : candidate;
    if (next === previous || !existsSync(next)) return;
    // Only the executable changes. Keep the isolated profile and account intact.
    const config = structuredClone(this.config);
    config.engines.codex.exePath = next;
    this.persist(config);
    this.config = config;
  }

  autoDetect(): AppConfig {
    const detected = detectAllBinaries(this.appRoot);
    const { anti, codex, dsh, opencode, claude } = this.config.engines;
    if (!existsSync(anti.exePath) && detected.antiExe) anti.exePath = detected.antiExe;
    if (codex.autoDiscover && !existsSync(codex.exePath) && detected.codexExe) codex.exePath = detected.codexExe;
    if (!existsSync(dsh.exePath) && existsSync(detected.dshExe)) dsh.exePath = detected.dshExe;
    if (!existsSync(dsh.cliPath) && existsSync(detected.dshCliPath)) dsh.cliPath = detected.dshCliPath;
    if (codex.autoDiscover) codex.exePath = managedReplacement('codex',codex.exePath,detected.codexExe);
    const latestOpenCode = findOpenCodeExe();
    opencode.exePath = !existsSync(opencode.exePath) ? latestOpenCode : managedReplacement('opencode',opencode.exePath,latestOpenCode);
    if (!existsSync(claude.exePath)) claude.exePath = findClaudeExe();
    this.persist(this.config);
    return this.get();
  }
}

export function sanitizeConfigForDiagnostics(config: AppConfig): Record<string, unknown> {
  const clone = structuredClone(config) as AppConfig;
  if (clone?.engines?.dsh) {
    clone.engines.dsh.apiKey = clone.engines.dsh.apiKey ? '***CONFIGURED***' : '';
  }
  if (clone?.bots?.telegram) {
    clone.bots.telegram.botToken = clone.bots.telegram.botToken ? '***CONFIGURED***' : '';
  }
  if (clone?.bots?.feishu) {
    clone.bots.feishu.secret = clone.bots.feishu.secret ? '***CONFIGURED***' : '';
    if (clone.bots.feishu.webhookUrl) clone.bots.feishu.webhookUrl = '***CONFIGURED***';
  }
  if (clone?.bots?.genericWebhook?.url) clone.bots.genericWebhook.url = '***CONFIGURED***';
  return clone as unknown as Record<string, unknown>;
}
